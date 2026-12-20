"""Coverage store for the history backfill (issue #2437): the ``history_backfill`` table.

One row per session. ``status`` is ``pending | running | complete | unrebuildable``;
``running`` means a checkpoint exists (``scan_offset`` > 0) but the scan has not reached the
end. The API coverage mapping lives in :func:`api_coverage`.
"""
from __future__ import annotations

import time
from dataclasses import dataclass, replace
from typing import Any

ALGO_VERSION = 1
BACKFILL_PREFIX = "bf:"

PENDING = "pending"
RUNNING = "running"
COMPLETE = "complete"
UNREBUILDABLE = "unrebuildable"

_COLUMNS = (
    "session_id", "status", "history_id", "scan_offset", "scan_size", "region_end", "first_ts",
    "last_ts", "turns", "rows_written", "skipped_lines", "reason", "algo_version", "updated_at",
)


@dataclass(frozen=True)
class Coverage:
    session_id: str
    status: str = PENDING
    history_id: str | None = None
    scan_offset: int = 0
    scan_size: int = 0
    region_end: float | None = None
    first_ts: float | None = None
    last_ts: float | None = None
    turns: int = 0
    rows_written: int = 0
    skipped_lines: int = 0
    reason: str | None = None
    algo_version: int = ALGO_VERSION
    updated_at: float = 0.0

    @classmethod
    def from_row(cls, row: dict[str, Any]) -> Coverage:
        return cls(**{k: row[k] for k in _COLUMNS})

    def with_(self, **changes: Any) -> Coverage:
        return replace(self, updated_at=time.time(), **changes)

    def upsert_statement(self) -> tuple[str, tuple]:
        marks = ",".join("?" for _ in _COLUMNS)
        updates = ",".join(f"{c}=excluded.{c}" for c in _COLUMNS[1:])
        sql = (
            f"INSERT INTO history_backfill ({','.join(_COLUMNS)}) VALUES ({marks}) "
            f"ON CONFLICT(session_id) DO UPDATE SET {updates}"
        )
        return sql, tuple(getattr(self, c) for c in _COLUMNS)


def needs_scan(cov: Coverage | None, history_id: str, size: int) -> str | None:
    """Why a session must be (re)scanned, or None when its coverage stands.

    ``new`` (no row), ``resume`` (pending / checkpointed), ``changed`` (file replaced, shrunk, or
    algorithm bumped: full rescan; ``unrebuildable`` retries only on a changed fingerprint).
    """
    if cov is None:
        return "new"
    if cov.algo_version != ALGO_VERSION:
        return "changed"
    if cov.status in (COMPLETE, UNREBUILDABLE):
        if cov.history_id != history_id or size < cov.scan_size:
            return "changed"
        if cov.status == UNREBUILDABLE and size != cov.scan_size:
            return "changed"
        return None
    if cov.history_id and cov.history_id != history_id:
        return "changed"
    return "resume"


def api_coverage(cov: Coverage | None, active_session_id: str | None) -> dict[str, Any]:
    """The per-session ``history`` object of the stints API."""
    if cov is None:
        return {"coverage": "pending", "covered_from": None}
    out: dict[str, Any] = {"covered_from": cov.first_ts if cov.status != PENDING else None}
    if cov.status == COMPLETE:
        out["coverage"] = "complete"
    elif cov.status == UNREBUILDABLE:
        out["coverage"] = "unrebuildable"
        out["covered_from"] = None
        if cov.reason:
            out["reason"] = cov.reason
    elif cov.session_id == active_session_id:
        out["coverage"] = "rebuilding"
    elif cov.status == RUNNING:
        out["coverage"] = "partial"
    else:
        out["coverage"] = "pending"
    return out


async def load_all(db: Any) -> dict[str, Coverage]:
    rows = await db.execute_read(f"SELECT {','.join(_COLUMNS)} FROM history_backfill")
    return {r["session_id"]: Coverage.from_row(r) for r in rows}


async def load_many(db: Any, session_ids: list[str]) -> dict[str, Coverage]:
    out: dict[str, Coverage] = {}
    for i in range(0, len(session_ids), 400):
        chunk = session_ids[i:i + 400]
        marks = ",".join("?" for _ in chunk)
        rows = await db.execute_read(
            f"SELECT {','.join(_COLUMNS)} FROM history_backfill WHERE session_id IN ({marks})",
            chunk,
        )
        out.update({r["session_id"]: Coverage.from_row(r) for r in rows})
    return out


async def save(db: Any, cov: Coverage) -> None:
    sql, params = cov.upsert_statement()
    await db.execute_write(sql, params)


async def delete_backfilled_rows(db: Any, session_id: str) -> int:
    """Delete one session's backfilled lifecycle rows (forced full rebuild)."""
    return await db.execute_transaction([(
        "DELETE FROM audit_events WHERE session_id=? AND event_type='lifecycle' "
        "AND message_id LIKE 'bf:%'", (session_id,),
    )])
