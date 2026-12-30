"""The queue and session side of the follow-up reply flow (issue #2637, At a Glance AG9).

``FollowUpService`` owns every rule; this adapter only reaches the coordinator's queue and
session state, and forwards the pending store's transitions and the session's turn end to the
service. The outcome of a reply is always read from the queue item's saved status.
"""

from __future__ import annotations

import asyncio
import logging
from typing import TYPE_CHECKING, Any

from .analytics.stints_query import AUTOMATED_RESET_SOURCES
from .history_index import is_display_user
from .session_lifecycle import is_errored

if TYPE_CHECKING:
    from .pending_store import PendingItem
    from .session_coordinator import SessionCoordinator

logger = logging.getLogger(__name__)

STAMP_KEY = "followup_reply"
MAX_WINDOW_TURNS = 5000  # turns read per session by the one-time history backfill
WINDOW_PAGE = 50


class FollowUpReplyPort:
    def __init__(self, coordinator: SessionCoordinator) -> None:
        self._coordinator = coordinator
        self._run_locks: dict[str, asyncio.Lock] = {}  # per-session run counter updates

    def wire(self) -> FollowUpReplyPort:
        coord = self._coordinator
        coord.followups.bind_reply_port(self)
        coord.pending_store.observers.append(self._on_pending_event)
        coord._processing_change_callbacks.append(self._on_processing_change)
        coord._session_reset_callbacks.append(self._on_session_reset)
        return self

    # ------------------------------------------------------------------ run counter (#2670)

    async def _owner_reset_count(self, session_id: str) -> int | None:
        """Owner resets in the audit rows (the run boundaries of ``session_runs``), ``None`` when
        the audit database cannot answer."""
        db = getattr(self._coordinator._audit_writer, "_db", None)
        if db is None:
            return None
        automated = ",".join(f"'{s}'" for s in sorted(AUTOMATED_RESET_SOURCES))
        try:
            return int(await db.execute_scalar(
                "SELECT COUNT(*) FROM audit_events INDEXED BY idx_audit_session_type_ts "
                "WHERE session_id=? AND event_type='reset' AND "
                "(json_extract(extra_json, '$.source') IS NULL "
                f"OR json_extract(extra_json, '$.source') NOT IN ({automated}))",
                [session_id],
            ) or 0)
        except Exception:
            logger.exception("Owner reset count failed for %s (non-fatal)", session_id)
            return None

    async def current_run(self, session_id: str) -> int | None:
        """The session's run number (1 + owner resets). A session from before the counter
        existed is counted once from the audit rows; ``None`` while that is not possible."""
        async with self._run_locks.setdefault(session_id, asyncio.Lock()):
            manager = self._coordinator.session_manager
            info = await manager.get_session_info(session_id)
            if info is None:
                return None
            if info.run_number is not None:
                return info.run_number
            count = await self._owner_reset_count(session_id)
            if count is None:
                return None
            await manager.set_run_number(session_id, count + 1)
            return count + 1

    async def advance_run(self, session_id: str, source: str) -> None:
        """An owner reset starts the next run. Called before the reset's audit row is queued, so
        a first-time count from the audit rows never includes this reset."""
        if source in AUTOMATED_RESET_SOURCES:
            return
        try:
            async with self._run_locks.setdefault(session_id, asyncio.Lock()):
                manager = self._coordinator.session_manager
                info = await manager.get_session_info(session_id)
                if info is None:
                    return
                run = info.run_number
                if run is None:
                    count = await self._owner_reset_count(session_id)
                    if count is None:
                        return  # stays unknown: never guessed
                    run = count + 1
                await manager.set_run_number(session_id, run + 1)
        except Exception:
            logger.exception("Run counter update failed for %s (non-fatal)", session_id)

    # ------------------------------------------------------------------ session delete (#2670)

    async def preserve(self, session_id: str, info: Any, project: Any) -> None:
        """Before a delete: write the session's follow-ups with the session and project names
        (raises when it cannot, so the delete does not go on)."""
        await self._coordinator.followups.preserve_for_delete(
            session_id,
            session_name=getattr(info, "name", None),
            project_id=getattr(project, "project_id", None) or getattr(info, "project_id", None),
            project_name=getattr(project, "name", None),
        )

    async def settle_delete(self, session_id: str, success: bool) -> None:
        """After a delete: the records become read-only, or (delete failed) the copy is dropped."""
        if success:
            self._run_locks.pop(session_id, None)
        try:
            if success:
                await self._coordinator.followups.on_session_deleted(session_id)
            else:
                await self._coordinator.followups.discard_preserved(session_id)
        except Exception:
            logger.exception("Follow-up records of session %s not settled", session_id)

    async def position(self, session_id: str) -> tuple[int, int] | None:
        """``(turn, run)`` the session is in now: the latest turn of the live history (turn N =
        Nth display-user record) and the run counter. ``None`` when either is unknown."""
        coord = self._coordinator
        run = await self.current_run(session_id)
        if run is None:
            return None
        try:
            state, _ = await coord._session_query.get_history_index_state(session_id)
        except Exception:
            return None  # index still building: the action simply records no turn
        if state is None or state.turn_count < 1:
            return None
        return state.turn_count, run

    async def turn_windows(self, session_id: str, earliest: float) -> dict[str, Any] | None:
        """The current run's turns, newest first, back to the one covering ``earliest`` (epoch
        seconds) or ``MAX_WINDOW_TURNS``: ``{run, turns: [{number, started_at, ended_at, status,
        queue_id}]}``. ``None`` when they cannot be read now (the caller retries later)."""
        coord = self._coordinator
        run = await self.current_run(session_id)
        if run is None:
            return None
        turns: list[dict[str, Any]] = []
        before: int | None = None
        try:
            while len(turns) < MAX_WINDOW_TURNS:
                page = await coord._session_query.get_session_turns(
                    session_id, before=before, limit=WINDOW_PAGE, view="headlines"
                )
                if page is None:
                    return None
                got = page.get("turns") or []
                turns.extend(
                    {k: t.get(k) for k in ("number", "started_at", "ended_at", "status", "queue_id")}
                    for t in got
                )
                oldest = got[-1].get("started_at") if got else None
                if (
                    not got or not page.get("has_more_before")
                    or (oldest is not None and oldest <= earliest)
                ):
                    break
                before = page.get("next_before")
                if before is None:
                    break
                await asyncio.sleep(0)
        except Exception:
            return None
        return {"run": run, "turns": turns}

    def attach_feed(self, storage_manager: Any, session_id: str) -> None:
        """Watch the session's appended records for the one that starts a follow-up reply's turn
        (idempotent per storage manager)."""
        if getattr(storage_manager, "_followup_reply_fed", False):
            return
        storage_manager._followup_reply_fed = True

        async def _on_append(_sid, _project_id, record) -> None:
            meta = record.get("metadata") if record.get("type") == "user" else None
            stamp = meta.get(STAMP_KEY) if isinstance(meta, dict) else None
            if not isinstance(stamp, dict) or not is_display_user(record):
                return
            start = storage_manager.last_append_range[0]  # valid inside the writer's lock only
            task = asyncio.get_running_loop().create_task(
                self._reply_turn_started(session_id, stamp, start)
            )
            self._coordinator.followups.track_task(task)

        storage_manager.on_append.append(_on_append)

    async def _reply_turn_started(self, session_id: str, stamp: dict[str, Any], start: int) -> None:
        """The record at byte ``start`` opened a turn: tell the service which one."""
        try:
            fid, reply_id = stamp.get("followup_id"), stamp.get("reply_id")
            if not isinstance(fid, str) or not isinstance(reply_id, str):
                return
            coord = self._coordinator
            run = await self.current_run(session_id)
            state, _ = await coord._session_query.get_history_index_state(session_id)
            if run is None or state is None:
                return
            lo, hi = 0, state.turn_count - 1  # turns ascend by byte offset
            while lo <= hi:
                mid = (lo + hi) // 2
                offset = state.turn_offset(mid)
                if offset == start:
                    await coord.followups.reply_started(session_id, fid, reply_id, mid + 1, run)
                    return
                lo, hi = (mid + 1, hi) if offset < start else (lo, mid - 1)
        except Exception:
            logger.exception("Could not record the turn of a follow-up reply for %s", session_id)

    def running_sessions(self) -> list[str]:
        return list(self._coordinator._active_sdks)

    async def session_status(self, session_id: str) -> dict[str, Any] | None:
        info = await self._coordinator.session_manager.get_session_info(session_id)
        if info is None:
            return None
        return {"error": is_errored(info.state)}

    async def is_processing(self, session_id: str) -> bool:
        info = await self._coordinator.session_manager.get_session_info(session_id)
        return bool(info and info.is_processing)

    async def enqueue(
        self, session_id: str, content: str, stamp: dict[str, Any], queue_id: str
    ) -> None:
        await self._coordinator.enqueue_message(
            session_id, content, reset_session=False, metadata={STAMP_KEY: stamp}, comm_id=queue_id
        )

    async def queue_item(self, session_id: str, queue_id: str) -> tuple[str, str | None] | None:
        item = self._coordinator.pending_store.get_item(session_id, queue_id)
        return (item.status, item.error) if item else None

    def _on_pending_event(self, event: str, item: PendingItem) -> None:
        stamp = (item.comm.metadata or {}).get(STAMP_KEY)
        if isinstance(stamp, dict):
            self._coordinator.followups.queue_event(
                event, item.session_id, item.comm.comm_id, stamp, item.error
            )

    async def _on_processing_change(self, session_id: str, is_processing: bool) -> None:
        if not is_processing:
            await self._coordinator.followups.turn_ended(session_id)

    async def _on_session_reset(self, session_id: str) -> None:
        await self._coordinator.followups.turn_ended(session_id)
