"""The queue and session side of the follow-up reply flow (issue #2637, At a Glance AG9).

``FollowUpService`` owns every rule; this adapter only reaches the coordinator's queue and
session state, and forwards the pending store's transitions and the session's turn end to the
service. The outcome of a reply is always read from the queue item's saved status.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from .session_lifecycle import is_errored

if TYPE_CHECKING:
    from .pending_store import PendingItem
    from .session_coordinator import SessionCoordinator

STAMP_KEY = "followup_reply"


class FollowUpReplyPort:
    def __init__(self, coordinator: SessionCoordinator) -> None:
        self._coordinator = coordinator

    def wire(self) -> None:
        coord = self._coordinator
        coord.followups.bind_reply_port(self)
        coord.pending_store.observers.append(self._on_pending_event)
        coord._processing_change_callbacks.append(self._on_processing_change)
        coord._session_reset_callbacks.append(self._on_session_reset)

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
