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
MAX_STINTS = 20_000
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
    """
    if not rows and live_type is None:
        return []
    ordered = sorted(rows, key=lambda r: (r.timestamp, r.id))
    # Identical timestamps: the later id wins (the earlier one would be zero length)
    rows_u: list[LifecycleRow] = []
    for r in ordered:
        if rows_u and rows_u[-1].timestamp == r.timestamp:
            rows_u[-1] = r
        else:
            rows_u.append(r)

    last_type = row_type(rows_u[-1].state, rows_u[-1].is_processing) if rows_u else None
    segments: list[dict[str, Any]] = []
    for i, r in enumerate(rows_u):
        t = row_type(r.state, r.is_processing)
        if t is None:
            continue
        seg: dict[str, Any] = {"type": t, "start": r.timestamp}
        if i + 1 < len(rows_u):
            seg["end"] = rows_u[i + 1].timestamp
        elif live_type == t:
            seg["end"] = None
        else:
            end = max(r.timestamp, inferred_end) if inferred_end is not None else r.timestamp
            if end <= r.timestamp:
                continue
            seg["end"] = end
            seg["end_inferred"] = True
        # Merge with an immediately preceding stint of the same type (D-C)
        prev = segments[-1] if segments else None
        if prev and prev["type"] == t and prev["end"] == seg["start"]:
            prev["end"] = seg["end"]
            if seg.get("end_inferred"):
                prev["end_inferred"] = True
            continue
        segments.append(seg)

    last_ts = rows_u[-1].timestamp if rows_u else 0.0
    # Only when the last row is the session's true last (no later row beyond `until`)
    if live_type is not None and live_type != last_type and last_ts <= until:
        start = max(last_ts, live_since) if live_since is not None else last_ts
        if start > 0:
            segments.append({"type": live_type, "start": start, "end": None})

    return [
        s for s in segments
        if s["start"] < until and (s["end"] is None or s["end"] > since)
    ]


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
        self, since: float, until: float, project_id: str | None = None
    ) -> dict[str, Any]:
        server_time = time.time()
        sessions = [
            s for s in list(self._sm._active_sessions.values())
            if project_id is None or s.project_id == project_id
        ]
        sessions.sort(key=lambda s: (_epoch(s.created_at) or 0.0, s.session_id))
        if len(sessions) > MAX_SESSIONS:
            raise _too_large("sessions", MAX_SESSIONS, len(sessions))
        ids = [s.session_id for s in sessions]

        window: dict[str, list[LifecycleRow]] = {}
        used = 0
        for chunk in _chunks(ids, _ID_CHUNK * 2):
            marks = ",".join("?" for _ in chunk)
            limit = MAX_ROWS - used + 1
            got = await self._db.execute_read(
                "SELECT id, session_id, timestamp, status, extra_json FROM audit_events "
                f"WHERE event_type='lifecycle' AND session_id IN ({marks}) "
                "AND timestamp >= ? AND timestamp <= ? LIMIT ?",
                [*chunk, since, until, limit],
            )
            used += len(got)
            if used > MAX_ROWS:
                raise _too_large("rows", MAX_ROWS, used)
            for row in got:
                window.setdefault(row["session_id"], []).append(LifecycleRow.from_db(row))

        prior = await self._edge_rows(ids, since, before=True)
        after = await self._edge_rows(ids, until, before=False)
        first_seen = await self._first_seen(ids)
        coverage = await self._coverage(ids)

        out: list[dict[str, Any]] = []
        total_stints = 0
        for s in sessions:
            sid = s.session_id
            state = s.state.value if hasattr(s.state, "value") else str(s.state)
            live_proc = bool(s.is_processing)
            rows = [*prior.get(sid, []), *window.get(sid, []), *after.get(sid, [])]
            updated = _epoch(getattr(s, "updated_at", None))
            inferred = min(updated, server_time) if updated is not None else None
            stints = build_session_stints(
                rows, since, until, row_type(state, live_proc), inferred, updated
            )
            total_stints += len(stints)
            if total_stints > MAX_STINTS:
                raise _too_large("stints", MAX_STINTS, total_stints)
            created = _epoch(s.created_at)
            first = first_seen.get(sid)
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
                "history": coverage.get(sid, dict(UNKNOWN_HISTORY)),
            })

        return {
            "server_time": server_time,
            "since": since,
            "until": until,
            "limits": {
                "max_window_days": 90, "max_sessions": MAX_SESSIONS,
                "max_rows": MAX_ROWS, "max_stints": MAX_STINTS,
            },
            "sessions": out,
            "history_rebuild": (
                self._backfill.history_rebuild() if self._backfill is not None
                else dict(IDLE_REBUILD)
            ),
        }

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
