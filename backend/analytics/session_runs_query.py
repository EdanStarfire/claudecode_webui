"""Run list of one session for the turn panel (issue #2548): audit reset rows + archive directory facts."""
from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING, Any

from ..session_runs import MAX_RUNS, build_runs, match_archives
from .stints_query import AUTOMATED_RESET_SOURCES

if TYPE_CHECKING:
    from .database import AnalyticsDB


def _owner_reset_condition() -> str:
    automated = ",".join(f"'{s}'" for s in sorted(AUTOMATED_RESET_SOURCES))
    return (
        "event_type='reset' AND (json_extract(extra_json, '$.source') IS NULL "
        f"OR json_extract(extra_json, '$.source') NOT IN ({automated}))"
    )


async def current_run(db: AnalyticsDB, session_id: str) -> int | None:
    """Number of the session's current run (owner resets + 1); None when the audit is unavailable."""
    if not db._initialized or db._read_conn is None:
        return None
    total = await db.execute_scalar(
        f"SELECT COUNT(*) FROM audit_events INDEXED BY idx_audit_session_type_ts WHERE session_id=? AND {_owner_reset_condition()}",
        [session_id],
    )
    return int(total or 0) + 1


async def load_session_runs(db: AnalyticsDB, coordinator: Any, info: Any) -> dict[str, Any]:
    sid = info.session_id
    cond = _owner_reset_condition()
    total = int(await db.execute_scalar(
        f"SELECT COUNT(*) FROM audit_events INDEXED BY idx_audit_session_type_ts WHERE session_id=? AND {cond}",
        [sid],
    ) or 0)
    rows = await db.execute_read(
        "SELECT timestamp FROM audit_events INDEXED BY idx_audit_session_type_ts "
        f"WHERE session_id=? AND {cond} ORDER BY timestamp DESC LIMIT ?",
        [sid, MAX_RUNS],
    )
    boundaries = sorted(float(r["timestamp"]) for r in rows)
    truncated = total > len(boundaries)
    first = await db.execute_read(
        "SELECT MIN(timestamp) AS t FROM audit_events WHERE session_id=? AND event_type='lifecycle'",
        [sid],
    )
    first_seen = float(first[0]["t"]) if first and first[0]["t"] is not None else None
    if first_seen is None and getattr(info, "created_at", None) is not None:
        first_seen = info.created_at.timestamp()

    archive_manager = getattr(getattr(coordinator, "legion_system", None), "archive_manager", None)
    names: list[str] = []
    facts: dict[str, dict] = {}
    if archive_manager is not None and boundaries:
        names = await asyncio.to_thread(archive_manager.archive_names, sid)

    def _facts(name: str) -> dict:
        if name not in facts:
            facts[name] = archive_manager.archive_run_info(sid, name)
        return facts[name]

    def _matched() -> dict[int, str]:
        return match_archives(boundaries, names, lambda n: _facts(n).get("reason") == "reset")

    matched = await asyncio.to_thread(_matched) if names else {}
    first_number = total - len(boundaries) + 1
    runs = await asyncio.to_thread(build_runs, boundaries, first_seen, matched, _facts, first_number)
    return {
        "session_id": sid,
        "run": total + 1,
        "runs": runs,
        "run_count": total,
        "truncated": truncated,
    }
