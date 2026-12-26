"""Issue #2584: a session must never stay in TERMINATING; the owner always has a way out."""

from __future__ import annotations

import asyncio
import json
import uuid
from unittest.mock import AsyncMock, MagicMock

import pytest

from backend import session_launcher as launcher_mod
from backend.session_config import SessionConfig
from backend.session_launcher import SessionLauncher
from backend.session_lifecycle import (
    STARTABLE_STATES,
    LifecycleEvent,
    SessionState,
    is_restartable,
    transition,
)
from backend.session_manager import SessionManager


def _config() -> SessionConfig:
    return SessionConfig(working_directory="/test/project", permission_mode="acceptEdits")


async def _active_session(manager: SessionManager) -> str:
    sid = str(uuid.uuid4())
    await manager.create_session(sid, config=_config())
    await manager.start_session(sid)
    await manager.mark_session_active(sid)
    return sid


def _force_state_on_disk(manager: SessionManager, sid: str, state: str) -> None:
    path = manager.sessions_dir / sid / "state.json"
    data = json.loads(path.read_text())
    data["state"] = state
    path.write_text(json.dumps(data))


@pytest.fixture
async def manager(tmp_path):
    mgr = SessionManager(tmp_path)
    await mgr.initialize()
    return mgr


def _launcher(manager: SessionManager) -> SessionLauncher:
    coordinator = MagicMock()
    coordinator.session_manager = manager
    coordinator._active_sdks = {}
    coordinator._launch_snapshots = {}
    coordinator._watchdog = None
    return SessionLauncher(coordinator=coordinator, callbacks=MagicMock())


class TestBootNormalization:
    @pytest.mark.parametrize("state", list(SessionState))
    def test_boot_matrix(self, state):
        expected = {
            SessionState.ACTIVE: SessionState.CREATED,
            SessionState.STARTING: SessionState.CREATED,
            SessionState.TERMINATING: SessionState.TERMINATED,
        }.get(state, state)
        assert transition(state, LifecycleEvent.BOOT_NORMALIZED) is expected

    async def test_terminating_file_boots_terminated_and_startable(self, tmp_path):
        first = SessionManager(tmp_path)
        await first.initialize()
        sid = await _active_session(first)
        await first.update_claude_code_session_id(sid, "cc-123")
        _force_state_on_disk(first, sid, "terminating")

        second = SessionManager(tmp_path)
        await second.initialize()
        info = await second.get_session_info(sid)
        assert info.state is SessionState.TERMINATED
        assert info.claude_code_session_id == "cc-123"
        assert info.state in STARTABLE_STATES
        assert is_restartable(info.state)
        assert await second.start_session(sid) is True

    async def test_unreadable_state_does_not_crash_boot(self, tmp_path):
        first = SessionManager(tmp_path)
        await first.initialize()
        sid = await _active_session(first)
        _force_state_on_disk(first, sid, "bogus")
        second = SessionManager(tmp_path)
        await second.initialize()  # must not raise


class TestTerminate:
    async def test_terminate_from_terminating_completes(self, manager):
        sid = await _active_session(manager)
        await manager._update_session_state(sid, SessionState.TERMINATING)
        assert await manager.terminate_session(sid) is True
        assert (await manager.get_session_info(sid)).state is SessionState.TERMINATED

    async def test_terminate_terminated_is_noop(self, manager):
        sid = await _active_session(manager)
        await manager.terminate_session(sid)
        emissions = []

        async def _capture(session_id, new_state, is_processing, **kwargs):
            emissions.append(new_state)

        manager.add_state_change_callback(_capture)
        assert await manager.terminate_session(sid) is True
        assert emissions == []

    async def test_interrupted_terminate_never_leaves_terminating(self, manager, monkeypatch):
        """Cancellation between the two writes still persists TERMINATED."""
        sid = await _active_session(manager)
        started = asyncio.Event()

        async def _hang(_delay):
            started.set()
            await asyncio.Event().wait()

        monkeypatch.setattr("backend.session_manager.asyncio.sleep", _hang)
        task = asyncio.create_task(manager.terminate_session(sid))
        await started.wait()
        assert (await manager.get_session_info(sid)).state is SessionState.TERMINATING
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert (await manager.get_session_info(sid)).state is SessionState.TERMINATED
        on_disk = json.loads((manager.sessions_dir / sid / "state.json").read_text())
        assert on_disk["state"] == "terminated"
        assert not manager.is_terminate_in_flight(sid)

    async def test_cleanup_failure_ends_in_error_not_terminating(self, manager, monkeypatch):
        sid = await _active_session(manager)

        async def _boom(_delay):
            raise RuntimeError("cleanup failed")

        monkeypatch.setattr("backend.session_manager.asyncio.sleep", _boom)
        assert await manager.terminate_session(sid) is False
        assert (await manager.get_session_info(sid)).state is SessionState.ERROR

    async def test_hung_sdk_teardown_times_out_into_terminated(self, manager, monkeypatch):
        sid = await _active_session(manager)
        launcher = _launcher(manager)
        launcher._reap_docker_sidecars = AsyncMock()
        launcher._active_sdks[sid] = MagicMock()

        async def _hang(*_a, **_k):
            await asyncio.Event().wait()

        launcher.teardown_active_sdk = _hang
        monkeypatch.setattr(launcher_mod, "TERMINATE_TEARDOWN_TIMEOUT_SECONDS", 0.05)
        await launcher._teardown_for_terminate(sid)
        assert sid not in launcher._active_sdks
        assert await manager.terminate_session(sid) is True
        assert (await manager.get_session_info(sid)).state is SessionState.TERMINATED


class TestStaleTerminatingActions:
    async def test_recover_stale_terminating(self, manager):
        sid = await _active_session(manager)
        await manager._update_session_state(sid, SessionState.TERMINATING)
        assert await manager.recover_stale_terminating(sid) is True
        assert (await manager.get_session_info(sid)).state is SessionState.TERMINATED

    async def test_in_flight_termination_is_refused_and_untouched(self, manager):
        sid = await _active_session(manager)
        await manager._update_session_state(sid, SessionState.TERMINATING)
        assert manager.begin_terminate(sid) is True
        assert await manager.recover_stale_terminating(sid) is False
        assert (await manager.get_session_info(sid)).state is SessionState.TERMINATING
        manager.end_terminate(sid)
        assert await manager.recover_stale_terminating(sid) is True

    async def test_start_from_stale_terminating_recovers_then_starts(self, manager):
        sid = await _active_session(manager)
        await manager._update_session_state(sid, SessionState.TERMINATING)
        assert await manager.recover_stale_terminating(sid)
        assert await manager.start_session(sid) is True
        assert (await manager.get_session_info(sid)).state is SessionState.STARTING

    @pytest.mark.parametrize("action", ["start", "restart", "reset"])
    async def test_launcher_refuses_while_termination_in_flight(self, manager, action):
        sid = await _active_session(manager)
        await manager._update_session_state(sid, SessionState.TERMINATING)
        manager.begin_terminate(sid)
        launcher = _launcher(manager)
        result = await getattr(launcher, f"{action}_session")(sid)
        assert result is False
        assert (await manager.get_session_info(sid)).state is SessionState.TERMINATING

    async def test_restart_from_stale_terminating_recovers_and_starts(self, manager):
        sid = await _active_session(manager)
        await manager._update_session_state(sid, SessionState.TERMINATING)
        launcher = _launcher(manager)
        launcher.start_session = AsyncMock(return_value=True)
        launcher.teardown_active_sdk = AsyncMock(return_value=False)
        assert await launcher.restart_session(sid) is True
        launcher.start_session.assert_awaited_once()
        assert (await manager.get_session_info(sid)).state is SessionState.TERMINATED


@pytest.mark.parametrize("action", ["start", "restart", "reset"])
async def test_routes_return_409_while_termination_in_flight(tmp_path, action):
    from unittest.mock import Mock, patch

    from httpx import ASGITransport, AsyncClient

    from backend.web_server import BackendApp

    webui = BackendApp(data_dir=tmp_path)
    sid = "sess-2584"
    info = Mock()
    info.state = SessionState.TERMINATING
    manager = webui.coordinator.session_manager
    manager._active_sessions[sid] = info
    manager.begin_terminate(sid)
    with patch.object(manager, "get_session_info", new_callable=AsyncMock, return_value=info):
        async with AsyncClient(
            transport=ASGITransport(app=webui.app), base_url="http://test"
        ) as client:
            response = await client.post(f"/api/sessions/{sid}/{action}")
    assert response.status_code == 409
    assert "still stopping" in response.json()["detail"]


class TestStateChangedAt:
    async def test_set_only_on_a_real_state_change(self, manager):
        sid = await _active_session(manager)
        info = await manager.get_session_info(sid)
        first = info.state_changed_at
        assert first is not None
        await manager._update_session_state(sid, SessionState.ACTIVE)  # same state: not a change
        assert (await manager.get_session_info(sid)).state_changed_at == first
        await manager._update_session_state(sid, SessionState.TERMINATING)
        changed = (await manager.get_session_info(sid)).state_changed_at
        assert changed > first
        await manager.update_claude_code_session_id(sid, "unrelated-write")  # bumps updated_at
        assert (await manager.get_session_info(sid)).state_changed_at == changed

    async def test_round_trips_and_is_in_the_payload(self, tmp_path):
        first = SessionManager(tmp_path)
        await first.initialize()
        sid = await _active_session(first)
        await first._update_session_state(sid, SessionState.TERMINATING)
        stamp = (await first.get_session_info(sid)).state_changed_at
        second = SessionManager(tmp_path)
        await second.initialize()  # boot normalizes TERMINATING -> TERMINATED, a real change
        info = await second.get_session_info(sid)
        assert info.state_changed_at >= stamp
        assert info.to_dict()["state_changed_at"] == info.state_changed_at.isoformat()

    async def test_old_state_file_without_the_field_loads(self, tmp_path):
        first = SessionManager(tmp_path)
        await first.initialize()
        sid = await _active_session(first)
        await first.terminate_session(sid)  # TERMINATED: boot leaves it alone
        path = first.sessions_dir / sid / "state.json"
        data = json.loads(path.read_text())
        data.pop("state_changed_at", None)
        path.write_text(json.dumps(data))
        second = SessionManager(tmp_path)
        await second.initialize()
        info = await second.get_session_info(sid)
        assert info.state_changed_at is None and info.to_dict()["state_changed_at"] is None
