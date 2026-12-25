"""Stints query for the Portfolio timeline (issue #2430).

Builds per-session stints (processing / paused / error segments) from the
``lifecycle`` rows of ``audit_events``. Read-only: rows are never modified or
pruned. ``build_session_stints`` is pure; ``StintsQueryService`` does the
bounded, indexed reads.
"""
from __future__ import annotations

import json
import math
import time
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from .history_backfill import store

if TYPE_CHECKING:
    from .database import AnalyticsDB

MAX_WINDOW_SECONDS = 90 * 86400
MAX_SESSIONS = 1000
MAX_ROWS = 200_000
# Rows read for a merged request (resolution_ms > 0): rows are streamed, never held, so the cap
# only bounds time. Value from the #2546 benchmark (see the Portfolio perf tests).
MAX_ROWS_MERGED = 1_000_000
MAX_STINTS = 20_000
MAX_RESOLUTION_MS = 86_400_000
# Issue #2537: resets returned per session (the newest in the window); ``reset_count`` stays exact.
MAX_RESETS_PER_SESSION = 200
# Reset sources that are NOT run boundaries (queue / schedule / comm ``reset_first`` resets and
# ``archive_and_clear_session``): drawn as muted ticks only. Owner decision D1-B; adding "owner" here
# would make every reset a run boundary (D1-A).
AUTOMATED_RESET_SOURCES = frozenset({"queue", "clear"})
RUNS_MODES = ("all", "current")
# Window rows per keyset page
ROW_PAGE = 5000
# Sessions per SQL statement (compound-select and parameter limits)
_ID_CHUNK = 200

STINT_TYPES = ("processing", "paused", "error")

# Issue #2437: additive history fields; both degrade to these when the backfill is unavailable
UNKNOWN_HISTORY: dict[str, Any] = {"coverage": "unknown", "covered_from": None}
IDLE_REBUILD: dict[str, Any] = {
    "state": "idle", "sessions_total": 0, "sessions_done": 0, "sessions_unrebuildable": 0,
    "generation": 0,
}


class StintsError(Exception):
    """Request/size error carrying the HTTP status and the ``detail`` body."""

    def __init__(self, code: str, status: int, message: str, **extra: Any) -> None:
        super().__init__(message)
        self.status = status
        self.detail: dict[str, Any] = {"code": code, "message": message, **extra}


def _parse_iso(name: str, text: str) -> float:
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        dt = None
    if dt is None:
        raise StintsError(
            "invalid_time", 400,
            f"'{name}' must be epoch seconds or ISO-8601 with an offset", param=name,
        )
    if dt.tzinfo is None:
        raise StintsError(
            "invalid_time", 400, f"'{name}' must carry an explicit UTC offset or 'Z'", param=name,
        )
    return dt.timestamp()


def _parse_time(name: str, raw: str | None) -> float:
    if raw is None or not str(raw).strip():
        raise StintsError("invalid_time", 400, f"'{name}' is required", param=name)
    text = str(raw).strip()
    try:
        value = float(text)
    except ValueError:
        value = _parse_iso(name, text)
    if not math.isfinite(value):
        raise StintsError("invalid_time", 400, f"'{name}' must be a finite number", param=name)
    return value


def parse_window(since: str | None, until: str | None) -> tuple[float, float]:
    """Validate the request window; raises ``StintsError`` (400)."""
    s = _parse_time("since", since)
    u = _parse_time("until", until)
    if s >= u:
        raise StintsError("invalid_window", 400, "'since' must be earlier than 'until'")
    if u - s > MAX_WINDOW_SECONDS:
        raise StintsError(
            "window_too_large", 400, "window exceeds the maximum of 90 days", max_window_days=90
        )
    return s, u


def parse_resolution(raw: str | None) -> int:
    """Validate ``resolution_ms`` (0 / absent = exact); raises ``StintsError`` (400)."""
    if raw is None or not str(raw).strip():
        return 0
    text = str(raw).strip()
    try:
        value = int(text)
    except ValueError:
        value = -1
    if not 0 <= value <= MAX_RESOLUTION_MS:
        raise StintsError(
            "invalid_resolution", 400,
            f"'resolution_ms' must be an integer from 0 to {MAX_RESOLUTION_MS}",
            param="resolution_ms",
        )
    return value


def parse_runs(raw: str | None) -> str:
    """Validate ``runs`` (``all`` default | ``current``); raises ``StintsError`` (400)."""
    if raw is None or not str(raw).strip():
        return "all"
    text = str(raw).strip()
    if text not in RUNS_MODES:
        raise StintsError(
            "invalid_runs", 400, "'runs' must be 'all' or 'current'", param="runs",
        )
    return text


def reset_source(extra_json: str | None) -> str | None:
    """``source`` of a reset row (None when absent or unreadable)."""
    if not extra_json:
        return None
    try:
        data = json.loads(extra_json)
    except (ValueError, TypeError):
        return None
    value = data.get("source") if isinstance(data, dict) else None
    return value if isinstance(value, str) else None


def is_boundary_source(source: str | None) -> bool:
    """A run boundary is any reset whose source is not an automated one (unknown = owner)."""
    return source not in AUTOMATED_RESET_SOURCES


def row_type(state: str | None, is_processing: bool) -> str | None:
    """Stint type of a lifecycle row, None when the row produces no stint."""
    if state == "active" and is_processing:
        return "processing"
    if state == "paused":
        return "paused"
    if state == "error":
        return "error"
    return None


def _is_processing(extra_json: str | None) -> bool:
    if not extra_json:
        return False
    # Fast path for the writer's flat compact shape (most rows of a long history): a single
    # object whose last key is is_processing. Quotes inside string values are escaped, so an
    # unescaped suffix match is a real top-level key. Anything else is decoded.
    if extra_json.count("{") == 1:
        if extra_json.endswith('"is_processing":true}'):
            return True
        if extra_json.endswith('"is_processing":false}'):
            return False
    try:
        data = json.loads(extra_json)
    except (ValueError, TypeError):
        return False
    return isinstance(data, dict) and data.get("is_processing") is True


@dataclass(frozen=True)
class LifecycleRow:
    timestamp: float
    id: int
    state: str | None
    is_processing: bool

    @classmethod
    def from_db(cls, row: dict[str, Any]) -> LifecycleRow:
        return cls(
            float(row["timestamp"]), int(row["id"]), row.get("status"),
            _is_processing(row.get("extra_json")),
        )


class StintStreamBuilder:
    """Streaming equivalent of the stint build of one session (issue #2546).

    Rows are fed in ``(timestamp, id)`` order (prior edge rows, window rows, next edge rows);
    ``feed`` returns the stints that became final, ``finish`` the remainder. State is one
    pending row plus the last stint (O(1) per session), so a session of any length streams
    through without materialising its rows. Semantics are exactly those of the former list
    builder: the later id wins at identical timestamps, touching same-type stints merge (D-C),
    the last row's stint is open (live), inferred-closed or dropped, and the final stints are
    clipped to ``(since, until)``.
    """

    def __init__(
        self, since: float, until: float, live_type: str | None,
        inferred_end: float | None, live_since: float | None = None,
    ) -> None:
        self._since = since
        self._until = until
        self._live_type = live_type
        self._inferred_end = inferred_end
        self._live_since = live_since
        self._pending: LifecycleRow | None = None
        self._last: dict[str, Any] | None = None  # newest stint, still open to the D-C merge

    def _visible(self, seg: dict[str, Any]) -> bool:
        return seg["start"] < self._until and (seg["end"] is None or seg["end"] > self._since)

    def _add(self, seg: dict[str, Any], out: list[dict[str, Any]]) -> None:
        prev = self._last
        if prev and prev["type"] == seg["type"] and prev["end"] == seg["start"]:
            prev["end"] = seg["end"]
            if seg.get("end_inferred"):
                prev["end_inferred"] = True
            return
        if prev is not None and self._visible(prev):
            out.append(prev)
        self._last = seg

    def feed(self, row: LifecycleRow) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        pending = self._pending
        if pending is not None and pending.timestamp == row.timestamp:
            self._pending = row  # identical timestamps: the later id wins
            return out
        if pending is not None:
            t = row_type(pending.state, pending.is_processing)
            if t is not None:
                self._add({"type": t, "start": pending.timestamp, "end": row.timestamp}, out)
        self._pending = row
        return out

    def finish(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        last = self._pending
        live_type = self._live_type
        last_type = row_type(last.state, last.is_processing) if last else None
        if last is not None and last_type is not None:
            seg: dict[str, Any] = {"type": last_type, "start": last.timestamp}
            keep = True
            if live_type == last_type:
                seg["end"] = None
            else:
                inferred = self._inferred_end
                end = max(last.timestamp, inferred) if inferred is not None else last.timestamp
                if end <= last.timestamp:
                    keep = False
                else:
                    seg["end"] = end
                    seg["end_inferred"] = True
            if keep:
                self._add(seg, out)
        if self._last is not None and self._visible(self._last):
            out.append(self._last)
        last_ts = last.timestamp if last else 0.0
        # Only when the last row is the session's true last (no later row beyond `until`)
        if live_type is not None and live_type != last_type and last_ts <= self._until:
            live_since = self._live_since
            start = max(last_ts, live_since) if live_since is not None else last_ts
            live = {"type": live_type, "start": start, "end": None}
            if start > 0 and self._visible(live):  # never merged with the stint before it
                out.append(live)
        self._last = None
        self._pending = None
        return out


def build_session_stints(
    rows: list[LifecycleRow],
    since: float,
    until: float,
    live_type: str | None,
    inferred_end: float | None,
    live_since: float | None = None,
) -> list[dict[str, Any]]:
    """Build the stints of one session.

    ``rows`` holds the window rows plus the prior and next row (any order).
    ``live_type`` is the stint type of the live session; ``inferred_end`` is the
    close time used when the last row's stint is no longer live; ``live_since`` is when
    the live state began (the session's last update), used to open a live stint that has
    no lifecycle row yet (flip not flushed, or started before processing flips were audited).
    Thin wrapper over ``StintStreamBuilder`` (sort, feed, finish).
    """
    if not rows and live_type is None:
        return []
    builder = StintStreamBuilder(since, until, live_type, inferred_end, live_since)
    out: list[dict[str, Any]] = []
    for r in sorted(rows, key=lambda r: (r.timestamp, r.id)):
        out.extend(builder.feed(r))
    out.extend(builder.finish())
    return out


class ResolutionMerger:
    """Merges stints closer than ``resolution_s`` per type (issue #2546).

    Same rule as the client ``mergeStints``: ``next.start - cur.end < resolution_s`` (strict)
    chains stints of one type; types are chained independently and an open stint ends a chain.
    Only a stint that absorbed another becomes a hull ``{..., merged, count, total_s[,
    open_start]}``; every other stint passes through unchanged (same dict). ``push`` takes the
    stints of one session in start order; ``flush`` returns the output sorted by start.
    """

    def __init__(self, resolution_s: float) -> None:
        self._res = resolution_s
        self._cur: dict[str, dict[str, Any]] = {}
        self._out: list[dict[str, Any]] = []

    @staticmethod
    def _hull(run: dict[str, Any]) -> dict[str, Any]:
        if run["count"] == 1:
            return run["first"]
        first, last = run["first"], run["last"]
        hull: dict[str, Any] = {"type": first["type"], "start": first["start"], "end": last["end"]}
        if run["inferred"]:
            hull["end_inferred"] = True
        hull["merged"] = True
        hull["count"] = run["count"]
        hull["total_s"] = run["total"]
        if last["end"] is None:
            hull["open_start"] = last["start"]
        return hull

    def push(self, stint: dict[str, Any]) -> None:
        t = stint["type"]
        run = self._cur.get(t)
        if self._res > 0 and run is not None:
            prev_end = run["last"]["end"]
            if prev_end is not None and stint["start"] - prev_end < self._res:
                run["count"] += 1
                if stint["end"] is not None:
                    run["total"] += stint["end"] - stint["start"]
                run["inferred"] = run["inferred"] or bool(stint.get("end_inferred"))
                run["last"] = stint
                return
        if run is not None:
            self._out.append(self._hull(run))
        total = 0.0 if stint["end"] is None else stint["end"] - stint["start"]
        self._cur[t] = {
            "first": stint, "last": stint, "count": 1, "total": total,
            "inferred": bool(stint.get("end_inferred")),
        }

    def flush(self) -> list[dict[str, Any]]:
        for run in self._cur.values():
            self._out.append(self._hull(run))
        self._cur = {}
        out, self._out = self._out, []
        out.sort(key=lambda s: s["start"])
        return out


_PAGE_COLS = (
    "SELECT id, session_id, timestamp, status, extra_json FROM audit_events "
    "INDEXED BY idx_audit_session_type_ts "  # the planner may pick idx_audit_event_type_ts
    "WHERE session_id=? AND event_type='lifecycle' AND timestamp >= ? AND timestamp <= ? "
)
_PAGE_SQL = _PAGE_COLS + "ORDER BY timestamp, id LIMIT ?"
_PAGE_SQL_AFTER = _PAGE_COLS + "AND (timestamp, id) > (?, ?) ORDER BY timestamp, id LIMIT ?"


def _row_key(r: LifecycleRow) -> tuple[float, int]:
    return (r.timestamp, r.id)


def _epoch(dt: datetime | None) -> float | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return dt.timestamp()


def _chunks(items: list[str], n: int):
    for i in range(0, len(items), n):
        yield items[i:i + n]


class StintsQueryService:
    """Read-only stints query over the audit store."""

    def __init__(self, db: AnalyticsDB, session_manager: Any, backfill: Any = None) -> None:
        self._db = db
        self._sm = session_manager
        self._backfill = backfill  # HistoryBackfillService | None (issue #2437)

    async def query(
        self, since: float, until: float, project_id: str | None = None,
        resolution_ms: int = 0, runs: str = "all", session_id: str | None = None,
    ) -> dict[str, Any]:
        server_time = time.time()
        resolution_s = resolution_ms / 1000.0
        sessions = [
            s for s in list(self._sm._active_sessions.values())
            if (project_id is None or s.project_id == project_id)
            and (session_id is None or s.session_id == session_id)
        ]
        sessions.sort(key=lambda s: (_epoch(s.created_at) or 0.0, s.session_id))
        if len(sessions) > MAX_SESSIONS:
            raise _too_large("sessions", MAX_SESSIONS, len(sessions))
        ids = [s.session_id for s in sessions]
        max_rows = MAX_ROWS_MERGED if resolution_ms > 0 else MAX_ROWS

        reset_stats = await self._reset_stats(ids, until)
        current_only = runs == "current"
        prior = await self._edge_rows(ids, since, before=True)
        after = await self._edge_rows(ids, until, before=False)
        first_seen = await self._first_seen(ids)
        coverage = await self._coverage(ids)

        out: list[dict[str, Any]] = []
        total_stints = 0
        used = 0
        for s in sessions:
            sid = s.session_id
            state = s.state.value if hasattr(s.state, "value") else str(s.state)
            live_proc = bool(s.is_processing)
            updated = _epoch(getattr(s, "updated_at", None))
            inferred = min(updated, server_time) if updated is not None else None
            stat = reset_stats.get(sid)
            run_start = stat["run_started_at"] if stat else None
            # runs=current: only rows from the latest run boundary on (earlier rows are never read,
            # not even the prior edge row, which would belong to the earlier run)
            clipped = current_only and run_start is not None and run_start > since
            sid_since = run_start if clipped else since
            builder = StintStreamBuilder(
                sid_since, until, row_type(state, live_proc), inferred, updated
            )
            merger = ResolutionMerger(resolution_s) if resolution_ms > 0 else None
            stints: list[dict[str, Any]] = []

            def take(done: list[dict[str, Any]], merger=merger, stints=stints) -> None:
                if merger is None:
                    stints.extend(done)
                else:
                    for item in done:
                        merger.push(item)

            for r in sorted([] if clipped else prior.get(sid, []), key=_row_key):
                take(builder.feed(r))
            async for page in self._window_pages(sid, sid_since, until):
                used += len(page)
                if used > max_rows:
                    raise _too_large("rows", max_rows, used)
                for r in page:
                    take(builder.feed(r))
            for r in sorted(after.get(sid, []), key=_row_key):
                take(builder.feed(r))
            take(builder.finish())
            if merger is not None:
                stints = merger.flush()
            total_stints += len(stints)
            if total_stints > MAX_STINTS:
                raise _too_large("stints", MAX_STINTS, total_stints)
            created = _epoch(s.created_at)
            first = first_seen.get(sid)
            resets_info = await self._resets_for(sid, stat, since, until)
            if run_start is None:
                resets_info["run_started_at"] = first if first is not None else created
            out.append({
                "session_id": sid,
                "project_id": s.project_id,
                "created_at": created,
                "first_seen_at": first if first is not None else created,
                "has_lifecycle_rows": first is not None,
                "last_activity_at": _epoch(getattr(s, "last_activity_at", None)),
                "current_state": state,
                "current_is_processing": live_proc,
                "stints": stints,
                **resets_info,
                "history": coverage.get(sid, dict(UNKNOWN_HISTORY)),
            })

        return {
            "server_time": server_time,
            "since": since,
            "until": until,
            "resolution_ms": resolution_ms,
            "runs": runs,
            "limits": {
                "max_window_days": 90, "max_sessions": MAX_SESSIONS,
                "max_rows": MAX_ROWS, "max_rows_merged": MAX_ROWS_MERGED,
                "max_stints": MAX_STINTS, "max_resets_per_session": MAX_RESETS_PER_SESSION,
            },
            "sessions": out,
            "history_rebuild": (
                self._backfill.history_rebuild() if self._backfill is not None
                else dict(IDLE_REBUILD)
            ),
        }

    async def _reset_stats(self, ids: list[str], until: float) -> dict[str, dict[str, Any]]:
        """Per session with reset rows: all-time ``total`` rows, ``boundary`` count, the latest
        boundary timestamp and the boundary count after ``until`` (issue #2537). Sessions that never
        reset are absent (one grouped query per id chunk over the session / type index)."""
        automated = ",".join(f"'{src}'" for src in sorted(AUTOMATED_RESET_SOURCES))
        auto = f"json_extract(extra_json, '$.source') IN ({automated})"
        stats: dict[str, dict[str, Any]] = {}
        for chunk in _chunks(ids, _ID_CHUNK * 2):
            marks = ",".join("?" for _ in chunk)
            rows = await self._db.execute_read(
                "SELECT session_id, COUNT(*) AS total, "
                f"SUM(CASE WHEN {auto} THEN 0 ELSE 1 END) AS boundary, "
                f"MAX(CASE WHEN {auto} THEN NULL ELSE timestamp END) AS last_boundary, "
                f"SUM(CASE WHEN {auto} OR timestamp <= ? THEN 0 ELSE 1 END) AS boundary_after "
                "FROM audit_events INDEXED BY idx_audit_session_type_ts "
                f"WHERE event_type='reset' AND session_id IN ({marks}) GROUP BY session_id",
                [until, *chunk],
            )
            for r in rows:
                stats[r["session_id"]] = {
                    "total": int(r["total"]),
                    "boundary": int(r["boundary"] or 0),
                    "boundary_after": int(r["boundary_after"] or 0),
                    "run_started_at": (
                        float(r["last_boundary"]) if r["last_boundary"] is not None else None
                    ),
                }
        return stats

    async def _resets_for(
        self, sid: str, stat: dict[str, Any] | None, since: float, until: float
    ) -> dict[str, Any]:
        """``resets`` (newest ``MAX_RESETS_PER_SESSION`` in the window, oldest first), ``reset_count``
        (all-time boundary resets), ``run`` (current run number), ``run_started_at`` and
        ``resets_truncated``. The run that STARTS at a boundary reset is the number of boundary
        resets up to and including it, plus one, derived here from the rows (never stored)."""
        info: dict[str, Any] = {
            "resets": [], "reset_count": 0, "run": 1,
            "run_started_at": None, "resets_truncated": False,
        }
        if not stat:
            return info
        info["reset_count"] = stat["boundary"]
        info["run"] = stat["boundary"] + 1
        info["run_started_at"] = stat["run_started_at"]
        rows = await self._db.execute_read(
            "SELECT timestamp, status, extra_json FROM audit_events "
            "INDEXED BY idx_audit_session_type_ts "
            "WHERE session_id=? AND event_type='reset' AND timestamp >= ? AND timestamp <= ? "
            "ORDER BY timestamp DESC, id DESC LIMIT ?",
            [sid, since, until, MAX_RESETS_PER_SESSION + 1],
        )
        info["resets_truncated"] = len(rows) > MAX_RESETS_PER_SESSION
        k = stat["boundary"] - stat["boundary_after"]  # boundary resets up to the newest in-window row
        resets: list[dict[str, Any]] = []
        for r in rows[:MAX_RESETS_PER_SESSION]:
            source = reset_source(r["extra_json"])
            boundary = is_boundary_source(source)
            run = None
            if boundary:
                run = k + 1
                k -= 1
            resets.append({
                "at": float(r["timestamp"]), "kind": r["status"] or "reset",
                "source": source or "owner", "boundary": boundary, "run": run,
            })
        resets.reverse()
        info["resets"] = resets
        return info

    async def _window_pages(self, sid: str, since: float, until: float):
        """Keyset-paged window rows of one session in ``(timestamp, id)`` order.

        One page (``ROW_PAGE`` rows) is in memory at a time; awaiting between pages lets other
        reads interleave on the shared read connection. The plan is a range scan of
        ``idx_audit_session_type_ts`` (a partial sort only within identical timestamps).
        """
        after: tuple[float, int] | None = None
        while True:
            if after is None:
                rows = await self._db.execute_read(_PAGE_SQL, [sid, since, until, ROW_PAGE])
            else:
                rows = await self._db.execute_read(
                    _PAGE_SQL_AFTER, [sid, since, until, after[0], after[1], ROW_PAGE]
                )
            if rows:
                yield [LifecycleRow.from_db(r) for r in rows]
            if len(rows) < ROW_PAGE:
                return
            after = (float(rows[-1]["timestamp"]), int(rows[-1]["id"]))

    async def _coverage(self, ids: list[str]) -> dict[str, dict[str, Any]]:
        """Per-session ``history`` objects (issue #2437); ``{}`` (-> unknown) when unavailable."""
        if self._backfill is None:
            return {}
        try:
            rows = await store.load_many(self._db, ids)
        except Exception:
            return {}
        active = self._backfill.active_session_id
        out: dict[str, dict[str, Any]] = {}
        for sid in ids:
            out[sid] = store.api_coverage(rows.get(sid), active)
        return out

    async def _edge_rows(
        self, ids: list[str], bound: float, before: bool
    ) -> dict[str, list[LifecycleRow]]:
        """Newest lifecycle rows before ``bound`` (or oldest after it), per session.

        Selects every row tied at the edge timestamp so the builder can apply the
        id tie-break.
        """
        agg, cmp_ = ("MAX", "<") if before else ("MIN", ">")
        branch = (
            "SELECT id, session_id, timestamp, status, extra_json FROM audit_events "
            "WHERE session_id=? AND event_type='lifecycle' AND timestamp = ("
            f"SELECT {agg}(timestamp) FROM audit_events "
            f"WHERE session_id=? AND event_type='lifecycle' AND timestamp {cmp_} ?)"
        )
        result: dict[str, list[LifecycleRow]] = {}
        for chunk in _chunks(ids, _ID_CHUNK):
            sql = " UNION ALL ".join(f"SELECT * FROM ({branch})" for _ in chunk)
            params: list[Any] = []
            for sid in chunk:
                params.extend([sid, sid, bound])
            for row in await self._db.execute_read(sql, params):
                result.setdefault(row["session_id"], []).append(LifecycleRow.from_db(row))
        return result

    async def _first_seen(self, ids: list[str]) -> dict[str, float]:
        branch = (
            "SELECT ? AS session_id, MIN(timestamp) AS first_ts FROM audit_events "
            "WHERE session_id=? AND event_type='lifecycle'"
        )
        result: dict[str, float] = {}
        for chunk in _chunks(ids, _ID_CHUNK):
            sql = " UNION ALL ".join(f"SELECT * FROM ({branch})" for _ in chunk)
            params: list[Any] = []
            for sid in chunk:
                params.extend([sid, sid])
            for row in await self._db.execute_read(sql, params):
                if row["first_ts"] is not None:
                    result[row["session_id"]] = float(row["first_ts"])
        return result


def _too_large(limit: str, maximum: int, actual: int) -> StintsError:
    return StintsError(
        "response_too_large", 413, f"result exceeds the {limit} limit",
        limit=limit, max=maximum, actual=actual,
        hint="narrow the window or filter by project_id",
    )
