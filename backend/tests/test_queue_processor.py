"""Tests for QueueProcessor (issue #500)."""

import asyncio
import tempfile
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from backend.delivery_gate import DeliveryGate, DeliveryResult
from backend.queue_manager import QueueManager
from backend.queue_processor import QueueProcessor
from backend.session_manager import SessionInfo, SessionState


def _make_session_info(
    session_id="s1",
    state=SessionState.ACTIVE,
    is_processing=False,
    queue_paused=False,
    queue_config=None,
):
    """Build a minimal SessionInfo-like object for tests."""
    info = MagicMock(spec=SessionInfo)
    info.session_id = session_id
    info.state = state
    info.is_processing = is_processing
    info.queue_paused = queue_paused
    info.queue_config = queue_config
    return info


def _make_coordinator(session_info, session_dir):
    """Build a mock SessionCoordinator with wired QueueManager."""
    coord = MagicMock()
    coord.session_manager = AsyncMock()
    coord.session_manager.get_session_info = AsyncMock(return_value=session_info)
    coord.session_manager.get_session_directory = AsyncMock(return_value=session_dir)
    coord.send_message = AsyncMock(return_value=True)
    coord.start_session = AsyncMock(return_value=True)
    coord.reset_session = AsyncMock(return_value=True)
    coord._permission_callback_factory = None
    coord.queue_manager = QueueManager()
    # Single-agent coordinator: no Legion wiring, so _wait_for_idle's
    # scripts-inflight check must see None, not an auto-generated truthy
    # MagicMock (which would make has_inflight_scripts() always "truthy"
    # and idle-wait never complete — latent even before this PR, but newly
    # load-bearing now that mark_sent/broadcast("sent") wait for the full
    # DeliveryResult instead of firing immediately after send_message()).
    coord.legion_system = None
    # Issue #2189 (coordinator-split PR 10): _process_loop now calls through
    # delivery_gate.deliver(), which internally calls back out to this same
    # mock coordinator's send_message/start_session/session_manager — a real
    # DeliveryGate bound to the mock keeps those the exercised mocked seams.
    coord.delivery_gate = DeliveryGate(coord)
    return coord


class TestQueueProcessorLifecycle:
    """Lifecycle: ensure_running, stop, is_running."""

    def test_not_running_initially(self):
        coord = MagicMock()
        coord.queue_manager = QueueManager()
        proc = QueueProcessor(coord)
        assert proc.is_running("s1") is False

    @pytest.mark.asyncio
    async def test_ensure_running_starts_task(self):
        with tempfile.TemporaryDirectory() as tmp:
            sdir = Path(tmp)
            info = _make_session_info()
            coord = _make_coordinator(info, sdir)
            proc = QueueProcessor(coord)

            # Need at least one pending item so the loop doesn't exit immediately
            await coord.queue_manager.enqueue("s1", sdir, "test")

            # Pause so the loop doesn't actually send anything
            info.queue_paused = True

            proc.ensure_running("s1")
            assert proc.is_running("s1") is True

            proc.stop("s1")
            await asyncio.sleep(0.1)
            assert proc.is_running("s1") is False

    @pytest.mark.asyncio
    async def test_ensure_running_idempotent(self):
        with tempfile.TemporaryDirectory() as tmp:
            sdir = Path(tmp)
            info = _make_session_info(queue_paused=True)
            coord = _make_coordinator(info, sdir)
            proc = QueueProcessor(coord)
            await coord.queue_manager.enqueue("s1", sdir, "test")

            proc.ensure_running("s1")
            task1 = proc._tasks.get("s1")
            proc.ensure_running("s1")
            task2 = proc._tasks.get("s1")
            assert task1 is task2  # Same task, not replaced

            proc.stop("s1")

    @pytest.mark.asyncio
    async def test_stop_nonexistent_is_safe(self):
        coord = MagicMock()
        coord.queue_manager = QueueManager()
        proc = QueueProcessor(coord)
        proc.stop("nonexistent")  # Should not raise


class TestQueueProcessorPause:
    """Pause behavior."""

    @pytest.mark.asyncio
    async def test_paused_queue_does_not_send(self):
        with tempfile.TemporaryDirectory() as tmp:
            sdir = Path(tmp)
            info = _make_session_info(queue_paused=True)
            coord = _make_coordinator(info, sdir)
            proc = QueueProcessor(coord)
            await coord.queue_manager.enqueue("s1", sdir, "paused msg")

            proc.ensure_running("s1")
            await asyncio.sleep(0.3)
            proc.stop("s1")

            coord.send_message.assert_not_called()


class TestQueueProcessorErrorHalt:
    """Error state halts processing."""

    @pytest.mark.asyncio
    async def test_error_state_halts_processor(self):
        with tempfile.TemporaryDirectory() as tmp:
            sdir = Path(tmp)
            info = _make_session_info(state=SessionState.ERROR)
            coord = _make_coordinator(info, sdir)
            proc = QueueProcessor(coord)
            await coord.queue_manager.enqueue("s1", sdir, "error msg")

            proc.ensure_running("s1")
            await asyncio.sleep(0.3)

            # Processor should have exited
            assert proc.is_running("s1") is False
            coord.send_message.assert_not_called()


class TestQueueProcessorDelivery:
    """Message delivery flow."""

    @pytest.mark.asyncio
    async def test_delivers_message_when_active_and_idle(self):
        with tempfile.TemporaryDirectory() as tmp:
            sdir = Path(tmp)
            # Start active, not processing
            info = _make_session_info(state=SessionState.ACTIVE, is_processing=False)
            coord = _make_coordinator(info, sdir)

            # Use very short timing for tests
            info.queue_config = {"min_wait_seconds": 0, "min_idle_seconds": 0}

            proc = QueueProcessor(coord)
            await coord.queue_manager.enqueue("s1", sdir, "deliver me", reset_session=False)

            proc.ensure_running("s1")
            # Wait for delivery cycle
            await asyncio.sleep(1.5)
            proc.stop("s1")

            coord.send_message.assert_called_once_with("s1", "deliver me", inject_timestamp=True)

    @pytest.mark.asyncio
    async def test_auto_starts_terminated_session(self):
        with tempfile.TemporaryDirectory() as tmp:
            sdir = Path(tmp)
            # First two calls return TERMINATED, subsequent calls return ACTIVE.
            # Issue #2189 (coordinator-split PR 10): _process_loop's own
            # pause/is_errored precheck fetch is now a separate get_session_info()
            # call from delivery_gate.deliver()'s own internal fetch that drives
            # the actual auto-start decision — two calls see the pre-auto-start
            # TERMINATED state before start_session() flips it to ACTIVE.
            call_count = 0

            async def dynamic_info(sid):
                nonlocal call_count
                call_count += 1
                if call_count <= 2:
                    return _make_session_info(
                        state=SessionState.TERMINATED,
                        queue_config={"min_wait_seconds": 0, "min_idle_seconds": 0},
                    )
                return _make_session_info(
                    state=SessionState.ACTIVE,
                    is_processing=False,
                    queue_config={"min_wait_seconds": 0, "min_idle_seconds": 0},
                )

            coord = _make_coordinator(
                _make_session_info(state=SessionState.TERMINATED),
                sdir,
            )
            coord.session_manager.get_session_info = AsyncMock(side_effect=dynamic_info)

            proc = QueueProcessor(coord)
            await coord.queue_manager.enqueue("s1", sdir, "auto-start msg", reset_session=False)

            proc.ensure_running("s1")
            await asyncio.sleep(2)
            proc.stop("s1")

            coord.start_session.assert_called_once()

    @pytest.mark.asyncio
    async def test_reset_then_wait_timeout_does_not_mark_item_failed(self):
        """Regression test (issue #2189): a verbatim pre-PR asymmetry — when
        reset_session() succeeds but the session doesn't become active again
        within the post-reset wait, the item is left pending for the next run,
        NOT permanently marked failed. Every other delivery failure in this
        path DOES mark_failed; only this one doesn't."""
        with tempfile.TemporaryDirectory() as tmp:
            sdir = Path(tmp)
            info = _make_session_info(
                state=SessionState.ACTIVE,
                is_processing=False,
                queue_config={"min_wait_seconds": 0, "min_idle_seconds": 0},
            )
            coord = _make_coordinator(info, sdir)
            proc = QueueProcessor(coord)
            await coord.queue_manager.enqueue("s1", sdir, "reset msg", reset_session=True)

            with patch.object(coord.delivery_gate, "_wait_for_active", AsyncMock(return_value=False)):
                proc.ensure_running("s1")
                for _ in range(50):
                    await asyncio.sleep(0)
                    if not proc.is_running("s1"):
                        break
                proc.stop("s1")

            coord.reset_session.assert_called_once()
            coord.send_message.assert_not_called()
            items = coord.queue_manager.get_queue("s1")
            assert len(items) == 1
            assert items[0].status == "pending"

    @pytest.mark.asyncio
    async def test_reset_session_called_when_flag_true(self):
        with tempfile.TemporaryDirectory() as tmp:
            sdir = Path(tmp)
            info = _make_session_info(
                state=SessionState.ACTIVE,
                is_processing=False,
                queue_config={"min_wait_seconds": 0, "min_idle_seconds": 0},
            )
            coord = _make_coordinator(info, sdir)
            proc = QueueProcessor(coord)
            await coord.queue_manager.enqueue("s1", sdir, "reset msg", reset_session=True)

            proc.ensure_running("s1")
            await asyncio.sleep(2)
            proc.stop("s1")

            coord.reset_session.assert_called_once()


class TestQueueProcessorBroadcast:
    """Broadcast callback."""

    @pytest.mark.asyncio
    async def test_broadcast_callback_invoked(self):
        with tempfile.TemporaryDirectory() as tmp:
            sdir = Path(tmp)
            info = _make_session_info(
                state=SessionState.ACTIVE,
                is_processing=False,
                queue_config={"min_wait_seconds": 0, "min_idle_seconds": 0},
            )
            coord = _make_coordinator(info, sdir)
            proc = QueueProcessor(coord)

            callback = AsyncMock()
            proc.set_broadcast_callback(callback)

            await coord.queue_manager.enqueue("s1", sdir, "bc msg", reset_session=False)

            proc.ensure_running("s1")
            await asyncio.sleep(2)
            proc.stop("s1")

            # Should have been called with "sent" action
            assert callback.called
            calls = [c for c in callback.call_args_list if c[0][1] == "sent"]
            assert len(calls) >= 1

    @pytest.mark.asyncio
    async def test_mark_sent_fires_before_idle_wait_completes(self):
        """Regression test (issue #2189 review): pre-PR, mark_sent()/
        broadcast("sent") fired immediately after send_message() succeeded,
        BEFORE the post-send min_idle_seconds busy-wait — not after it. Pins
        this by making wait_until_idle() block indefinitely and asserting
        mark_sent/broadcast("sent") already happened while it's still pending."""
        with tempfile.TemporaryDirectory() as tmp:
            sdir = Path(tmp)
            info = _make_session_info(
                state=SessionState.ACTIVE,
                is_processing=False,
                queue_config={"min_wait_seconds": 0, "min_idle_seconds": 0},
            )
            coord = _make_coordinator(info, sdir)
            proc = QueueProcessor(coord)

            callback = AsyncMock()
            proc.set_broadcast_callback(callback)

            await coord.queue_manager.enqueue("s1", sdir, "deliver me", reset_session=False)

            still_waiting = asyncio.Event()

            async def block_forever(comm):
                still_waiting.set()
                await asyncio.Event().wait()  # never set — blocks until cancelled
                return DeliveryResult(success=True)

            with patch.object(coord.delivery_gate, "wait_until_idle", AsyncMock(side_effect=block_forever)):
                proc.ensure_running("s1")
                for _ in range(50):
                    await asyncio.sleep(0)
                    if still_waiting.is_set():
                        break

                # wait_until_idle() is confirmed still pending (it just set the
                # event and is now blocked on its own never-set Event) —
                # mark_sent/broadcast("sent") must already have fired by now.
                coord.send_message.assert_called_once()
                sent_calls = [c for c in callback.call_args_list if c[0][1] == "sent"]
                assert len(sent_calls) == 1

                items = coord.queue_manager.get_queue("s1")
                assert items[0].status == "sent"

                proc.stop("s1")


class TestQueueProcessorPausedState:
    """Issue #1918 regression: queue_processor.py already correctly excludes
    PAUSED from AUTO_START_STATES — pin that a session paused mid-permission-wait
    is not force-started by the queue processor."""

    @pytest.mark.asyncio
    async def test_paused_session_not_auto_started(self):
        with tempfile.TemporaryDirectory() as tmp:
            sdir = Path(tmp)
            info = _make_session_info(state=SessionState.PAUSED)
            coord = _make_coordinator(info, sdir)
            proc = QueueProcessor(coord)
            await coord.queue_manager.enqueue("s1", sdir, "paused mid-permission msg")

            # Issue #2189 (coordinator-split PR 10): the unbounded _wait_for_active
            # poll this exercises now lives in delivery_gate.py, not queue_processor.py.
            with patch("backend.delivery_gate.asyncio.sleep", new=AsyncMock()):
                proc.ensure_running("s1")
                for _ in range(50):
                    await asyncio.sleep(0)
                    if not proc.is_running("s1"):
                        break
                proc.stop("s1")

            coord.start_session.assert_not_called()


class TestQueueProcessorWaitTimeoutByState:
    """Issue #2159: only PAUSED gets the unbounded (timeout=None) wait — every
    other non-ACTIVE state (including an in-flight STARTING/TERMINATING found
    already in progress, not just a freshly auto-started CREATED/TERMINATED)
    must keep the original bounded 120s wait. A prior version of this fix let
    STARTING/TERMINATING fall through to the unbounded branch by accident,
    which would wedge the queue forever on a hung SDK start/stop instead of
    failing after 120s."""

    @pytest.mark.asyncio
    @pytest.mark.parametrize("state", [SessionState.STARTING, SessionState.TERMINATING])
    async def test_in_flight_state_gets_bounded_wait(self, state):
        with tempfile.TemporaryDirectory() as tmp:
            sdir = Path(tmp)
            info = _make_session_info(state=state)
            coord = _make_coordinator(info, sdir)
            proc = QueueProcessor(coord)
            await coord.queue_manager.enqueue("s1", sdir, "msg")

            with patch.object(coord.delivery_gate, "_wait_for_active", AsyncMock(return_value=False)) as wait_mock:
                proc.ensure_running("s1")
                for _ in range(50):
                    await asyncio.sleep(0)
                    if not proc.is_running("s1"):
                        break
                proc.stop("s1")

            wait_mock.assert_awaited_once_with("s1", timeout=120)
            coord.start_session.assert_not_called()

    @pytest.mark.asyncio
    async def test_paused_gets_unbounded_wait(self):
        with tempfile.TemporaryDirectory() as tmp:
            sdir = Path(tmp)
            info = _make_session_info(state=SessionState.PAUSED)
            coord = _make_coordinator(info, sdir)
            proc = QueueProcessor(coord)
            await coord.queue_manager.enqueue("s1", sdir, "msg")

            with patch.object(coord.delivery_gate, "_wait_for_active", AsyncMock(return_value=False)) as wait_mock:
                proc.ensure_running("s1")
                for _ in range(50):
                    await asyncio.sleep(0)
                    if not proc.is_running("s1"):
                        break
                proc.stop("s1")

            wait_mock.assert_awaited_once_with("s1", timeout=None)

    @pytest.mark.asyncio
    @pytest.mark.parametrize("state", [SessionState.CREATED, SessionState.TERMINATED])
    async def test_auto_started_state_gets_bounded_wait(self, state):
        with tempfile.TemporaryDirectory() as tmp:
            sdir = Path(tmp)
            info = _make_session_info(state=state)
            coord = _make_coordinator(info, sdir)
            proc = QueueProcessor(coord)
            await coord.queue_manager.enqueue("s1", sdir, "msg")

            with patch.object(coord.delivery_gate, "_wait_for_active", AsyncMock(return_value=False)) as wait_mock:
                proc.ensure_running("s1")
                for _ in range(50):
                    await asyncio.sleep(0)
                    if not proc.is_running("s1"):
                        break
                proc.stop("s1")

            coord.start_session.assert_awaited_once_with("s1", None)
            wait_mock.assert_awaited_once_with("s1", timeout=120)


class TestQueueStampIssue2459:
    """The delivered user record carries metadata.queue (forward-only provenance)."""

    def test_queue_stamp_shape(self):
        from backend.queue_processor import _queue_stamp

        item = MagicMock()
        item.queue_id = "q1"
        item.metadata = None
        assert _queue_stamp(item) == {"queue_id": "q1"}
        item.metadata = {"schedule_id": "sc1", "schedule_name": "Nightly", "source": "cron"}
        assert _queue_stamp(item) == {
            "queue_id": "q1", "schedule_id": "sc1", "schedule_name": "Nightly",
        }

    @pytest.mark.asyncio
    async def test_stamp_reaches_coordinator_before_send_without_changing_send_call(self):
        with tempfile.TemporaryDirectory() as tmp:
            sdir = Path(tmp)
            info = _make_session_info(state=SessionState.ACTIVE, is_processing=False)
            coord = _make_coordinator(info, sdir)
            info.queue_config = {"min_wait_seconds": 0, "min_idle_seconds": 0}
            order = []
            coord.stamp_next_user_message = MagicMock(
                side_effect=lambda *a, **k: order.append("stamp")
            )
            coord.send_message = AsyncMock(
                side_effect=lambda *a, **k: order.append("send") or True
            )
            proc = QueueProcessor(coord)
            await coord.queue_manager.enqueue("s1", sdir, "hello", reset_session=False)
            proc.ensure_running("s1")
            await asyncio.sleep(1.5)
            proc.stop("s1")
            assert order == ["stamp", "send"]
            (sid, stamp), _ = coord.stamp_next_user_message.call_args
            assert sid == "s1" and set(stamp) == {"queue"} and "queue_id" in stamp["queue"]
            coord.send_message.assert_called_once_with("s1", "hello", inject_timestamp=True)

    @pytest.mark.asyncio
    async def test_issue_2532_queued_attachments_reach_the_user_record_stamp(self):
        """A queued reply's structured attachments are stamped onto the delivered user record (whitelisted keys only)."""
        with tempfile.TemporaryDirectory() as tmp:
            sdir = Path(tmp)
            info = _make_session_info(state=SessionState.ACTIVE, is_processing=False)
            coord = _make_coordinator(info, sdir)
            info.queue_config = {"min_wait_seconds": 0, "min_idle_seconds": 0}
            coord.stamp_next_user_message = MagicMock()
            coord.send_message = AsyncMock(return_value=True)
            proc = QueueProcessor(coord)
            att = {"filename": "a.png", "resource_id": "r1", "size": 3, "type": "image/png", "stored_path": "/x/a.png", "evil": {"k": 1}}
            await coord.queue_manager.enqueue(
                "s1", sdir, "hello", reset_session=False, metadata={"attachments": [att, "junk"], "other": 1}
            )
            proc.ensure_running("s1")
            await asyncio.sleep(1.5)
            proc.stop("s1")
            (sid, stamp), _ = coord.stamp_next_user_message.call_args
            assert sid == "s1" and set(stamp) == {"queue", "attachments"}
            assert stamp["attachments"] == [{k: v for k, v in att.items() if k != "evil"}]

    @pytest.mark.asyncio
    async def test_coordinator_merges_and_consumes_stamp(self):
        from backend.session_coordinator import SessionCoordinator

        coord = SessionCoordinator.__new__(SessionCoordinator)
        coord._user_stamps = {}
        coord._active_sdks = {}
        coord.stamp_next_user_message("s1", {"queue": {"queue_id": "q"}})
        assert await coord.send_message("s1", "x") is False  # no SDK: still consumed
        assert coord._user_stamps == {}

    @pytest.mark.asyncio
    async def test_coordinator_passes_stamp_to_sdk_metadata(self):
        from backend.session_coordinator import SessionCoordinator

        coord = SessionCoordinator.__new__(SessionCoordinator)
        coord._user_stamps = {}
        sdk = MagicMock()
        sdk.inject_timestamps_enabled = False
        sdk.send_message = AsyncMock(return_value=True)
        coord._active_sdks = {"s1": sdk}
        coord.session_manager = MagicMock()
        coord.session_manager.record_activity = MagicMock()
        coord.session_manager.start_turn = AsyncMock()
        coord.stamp_next_user_message("s1", {"queue": {"queue_id": "q"}})
        assert await coord.send_message("s1", "x", {"a": 1}) is True
        sdk.send_message.assert_awaited_once_with(
            "x", metadata={"a": 1, "queue": {"queue_id": "q"}}
        )
        await coord.send_message("s1", "y")
        assert sdk.send_message.await_args.kwargs["metadata"] is None  # stamp not reused
