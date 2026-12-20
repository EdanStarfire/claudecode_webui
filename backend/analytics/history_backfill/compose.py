"""Gap-fill composition of derived stints against existing lifecycle rows (issue #2437).

Live (and earlier backfilled) rows are never read-modified: the coverage they already draw
(``build_session_stints``, the shipped builder) is subtracted from each derived stint and only the
uncovered pieces become rows. A rerun therefore recomputes the same pieces, finds them covered and
writes nothing; the ``bf:`` message_id key plus the partial unique index are a second guard.
"""
from __future__ import annotations

import bisect
import json
import sqlite3
from collections.abc import Iterable

from ..stints_query import LifecycleRow, build_session_stints
from .derive import ERROR, PAUSED, PROCESSING, Stint
from .store import BACKFILL_PREFIX, Coverage

NEAR_SECONDS = 2.0
MIN_TRIMMED_PIECE_SECONDS = 2.0
NUDGE = 1e-6
READ_MARGIN_SECONDS = 3600.0
TIGHT_MARGIN_SECONDS = 60.0
EXISTING_ROW_CAP = 200_000
_COLS = ("id", "timestamp", "status", "extra_json")

_STATE = {PROCESSING: ("active", True), PAUSED: ("paused", True), ERROR: ("error", False)}
_END = ("active", False)


class TooManyRowsError(Exception):
    """The session has too many lifecycle rows around a chunk to hold in memory."""


def _subtract(
    start: float, end: float, coverage: list[tuple[float, float]], starts: list[float]
) -> list[tuple[float, float]]:
    pieces: list[tuple[float, float]] = []
    cursor = start
    i = max(bisect.bisect_right(starts, start) - 1, 0)
    while i < len(coverage) and coverage[i][0] < end:
        cs, ce = coverage[i]
        i += 1
        if ce <= cursor:
            continue
        if cs > cursor:
            pieces.append((cursor, min(cs, end)))
        cursor = max(cursor, ce)
        if cursor >= end:
            break
    if cursor < end:
        pieces.append((cursor, end))
    return pieces


def _merged_coverage(rows: list[LifecycleRow]) -> list[tuple[float, float]]:
    stints = build_session_stints(rows, float("-inf"), float("inf"), None, None)
    out: list[tuple[float, float]] = []
    for s in sorted(stints, key=lambda s: s["start"]):
        if s["end"] is None:
            continue
        if out and s["start"] <= out[-1][1]:
            out[-1] = (out[-1][0], max(out[-1][1], s["end"]))
        else:
            out.append((s["start"], s["end"]))
    return out


def _row(
    ts: float, session_id: str, project_id: str | None, state: str, processing: bool, key: str
) -> tuple:
    extra = json.dumps(
        {"state": state, "is_processing": processing, "backfilled": True, "backfill_v": 1},
        separators=(",", ":"),
    )
    return (
        ts, None, session_id, project_id, None, None, "lifecycle", None, state,
        f"Session state → {state}", key, extra,
    )


def plan_rows(
    session_id: str, project_id: str | None, stints: Iterable[Stint],
    existing: list[LifecycleRow], region_end: float,
) -> list[tuple]:
    """Insert tuples (audit_events column order, minus id) for the uncovered parts of ``stints``."""
    coverage = _merged_coverage(existing)
    cov_starts = [c[0] for c in coverage]
    existing_ts = sorted(r.timestamp for r in existing)
    existing_start_ts: dict[str, list[float]] = {}
    for r in sorted(existing, key=lambda r: r.timestamp):
        if r.state == "active" and r.is_processing:
            kind = PROCESSING
        elif r.state in (PAUSED, ERROR):
            kind = r.state
        else:
            continue
        existing_start_ts.setdefault(kind, []).append(r.timestamp)

    def existing_within(times: list[float], lo: float, hi: float) -> bool:
        i = bisect.bisect_left(times, lo)
        return i < len(times) and times[i] <= hi

    pieces: list[Stint] = []
    for st in stints:
        s, e = st.start, min(st.end, region_end)
        if e <= s:
            continue
        parts = _subtract(s, e, coverage, cov_starts)
        trimmed = parts != [(s, e)]
        for ps, pe in parts:
            if pe <= ps or (trimmed and pe - ps < MIN_TRIMMED_PIECE_SECONDS):
                continue
            pieces.append(Stint(st.kind, ps, pe, st.start_key, st.end_key))

    rows: list[tuple] = []
    used = set(existing_ts)
    for i, p in enumerate(pieces):
        prev = pieces[i - 1] if i else None
        nxt = pieces[i + 1] if i + 1 < len(pieces) else None
        joined_prev = prev is not None and prev.end == p.start and prev.kind == p.kind
        joined_next = nxt is not None and nxt.start == p.end and nxt.kind == p.kind
        state, proc = _STATE[p.kind]
        same_type_near = existing_within(
            existing_start_ts.get(p.kind, []), p.start - NEAR_SECONDS, p.start + NEAR_SECONDS
        )
        if not joined_prev and not same_type_near:
            t = p.start
            while t in used:
                t += NUDGE
            used.add(t)
            rows.append(_row(
                t, session_id, project_id, state, proc,
                f"{BACKFILL_PREFIX}{p.start_key}:{int(p.start * 1e6)}",
            ))
        contiguous = nxt is not None and nxt.start == p.end
        if joined_next or contiguous:
            continue  # the next piece's start row ends this one
        if existing_within(existing_ts, p.end, p.end + NEAR_SECONDS):
            continue  # a live row already ends it
        t = p.end
        while t in used:
            t += NUDGE
        used.add(t)
        rows.append(_row(
            t, session_id, project_id, *_END,
            f"{BACKFILL_PREFIX}{p.end_key}:{int(p.end * 1e6)}",
        ))
    return rows


def _read_existing(
    conn: sqlite3.Connection, session_id: str, lo: float, hi: float
) -> list[LifecycleRow]:
    for margin in (READ_MARGIN_SECONDS, TIGHT_MARGIN_SECONDS):
        cur = conn.execute(
            "SELECT id, timestamp, status, extra_json FROM audit_events "
            "WHERE session_id=? AND event_type='lifecycle' AND timestamp>=? AND timestamp<=? "
            "LIMIT ?", (session_id, lo - margin, hi + margin, EXISTING_ROW_CAP + 1),
        )
        got = cur.fetchall()
        if len(got) <= EXISTING_ROW_CAP:
            break
    else:
        raise TooManyRowsError(session_id)
    rows = [LifecycleRow.from_db(dict(zip(_COLS, r, strict=True)))
            for r in got]
    # one row either side so an edge stint is not mistaken for open-ended
    for sql, bound in (
        ("SELECT id, timestamp, status, extra_json FROM audit_events WHERE session_id=? AND "
         "event_type='lifecycle' AND timestamp<? ORDER BY timestamp DESC, id DESC LIMIT 1",
         lo - margin),
        ("SELECT id, timestamp, status, extra_json FROM audit_events WHERE session_id=? AND "
         "event_type='lifecycle' AND timestamp>? ORDER BY timestamp ASC, id ASC LIMIT 1",
         hi + margin),
    ):
        edge = conn.execute(sql, (session_id, bound)).fetchone()
        if edge is not None:
            rows.append(LifecycleRow.from_db(
                dict(zip(_COLS, edge, strict=True))
            ))
    return rows


def apply_chunk(
    conn: sqlite3.Connection, session_id: str, project_id: str | None, stints: list[Stint],
    region_end: float, checkpoint: Coverage,
) -> tuple[int, Coverage]:
    """Read existing rows, insert the missing ones and upsert the checkpoint in ONE transaction.

    Must run under the AnalyticsDB write lock (``AnalyticsDB.locked_write``). Returns the number
    of rows inserted and the saved checkpoint (``rows_written`` updated).
    """
    inserted = 0
    try:
        if stints:
            lo = min(s.start for s in stints)
            hi = max(min(s.end, region_end) for s in stints)
            existing = _read_existing(conn, session_id, lo, hi)
            rows = plan_rows(session_id, project_id, stints, existing, region_end)
            before = conn.total_changes
            conn.executemany(
                "INSERT OR IGNORE INTO audit_events (timestamp, source_ts, session_id, "
                "project_id, legion_id, turn_id, event_type, tool_name, status, summary, "
                "message_id, extra_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", rows,
            )
            inserted = conn.total_changes - before
        saved = checkpoint.with_(rows_written=checkpoint.rows_written + inserted)
        sql, params = saved.upsert_statement()
        conn.execute(sql, params)
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
    return inserted, saved


def existing_pieces_for_dry_run(
    conn: sqlite3.Connection, session_id: str, stints: list[Stint], region_end: float
) -> list[tuple]:
    """Read-only variant used by the analyzer: the rows that WOULD be written."""
    if not stints:
        return []
    lo = min(s.start for s in stints)
    hi = max(min(s.end, region_end) for s in stints)
    existing = _read_existing(conn, session_id, lo, hi)
    return plan_rows(session_id, None, stints, existing, region_end)


__all__ = ["TooManyRowsError", "apply_chunk", "plan_rows", "existing_pieces_for_dry_run"]
