"""Issue #2488 (PR-A): characterization of the timestamp-based unread state BEFORE the
turn-counter change. Pins today's behavior of mark_completion / mark_viewed / mark_read /
mark_unread, load, the #1513 self-heal, restart and reset, so the dual-write change can
be compared against it. Uses tmp_path only."""

import json
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from backend.session_config import SessionConfig
from backend.session_coordinator import SessionCoordinator
from backend.session_manager import SessionManager, SessionState

T0 = datetime(2026, 1, 1, 12, 0, tzinfo=UTC)


def _unread(info) -> bool:
    """The predicate every consumer applies today."""
    return bool(
        info.last_completion_at
        and (info.last_viewed_at is None or info.last_completion_at > info.last_viewed_at)
    )


def _cfg():
    return SessionConfig(working_directory="/test/project", permission_mode="acceptEdits")


async def _mgr(tmp_path: Path) -> tuple[SessionManager, str]:
    mgr = SessionManager(tmp_path)
    await mgr.initialize()
    sid = str(uuid.uuid4())
    await mgr.create_session(sid, config=_cfg())
    return mgr, sid


def _disk(tmp_path: Path, sid: str) -> dict:
    return json.loads((tmp_path / "sessions" / sid / "state.json").read_text())


async def _reload(tmp_path: Path) -> SessionManager:
    mgr = SessionManager(tmp_path)
    await mgr.initialize()
    return mgr


@pytest.mark.asyncio
async def test_mark_completion_sets_and_persists(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    assert await mgr.mark_completion(sid, T0)
    assert mgr._active_sessions[sid].last_completion_at == T0
    assert _disk(tmp_path, sid)["last_completion_at"] == T0.isoformat()
    assert _unread(mgr._active_sessions[sid])


@pytest.mark.asyncio
async def test_mark_completion_ignores_equal_or_older_timestamp(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    await mgr.mark_completion(sid, T0)
    assert await mgr.mark_completion(sid, T0)
    assert await mgr.mark_completion(sid, T0 - timedelta(hours=1))
    # #2488: a real result is no longer swallowed; the timestamp stays strictly increasing
    info = mgr._active_sessions[sid]
    assert info.finished_turn_count == 3
    assert info.last_completion_at == T0 + timedelta(microseconds=2)


@pytest.mark.asyncio
async def test_mark_completion_missing_session_false(tmp_path):
    mgr, _ = await _mgr(tmp_path)
    assert await mgr.mark_completion("nope", T0) is False


@pytest.mark.asyncio
async def test_viewed_without_completion_is_noop_true(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    assert await mgr.mark_viewed(sid) is True
    assert mgr._active_sessions[sid].last_viewed_at is None


@pytest.mark.asyncio
async def test_viewed_sets_now_and_clears_unread(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    now = datetime.now(UTC)
    await mgr.mark_completion(sid, now - timedelta(seconds=5))
    assert await mgr.mark_viewed(sid)
    info = mgr._active_sessions[sid]
    assert info.last_viewed_at >= now
    assert not _unread(info)


@pytest.mark.asyncio
async def test_viewed_second_call_does_not_write(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    await mgr.mark_completion(sid, datetime.now(UTC) - timedelta(seconds=5))
    await mgr.mark_viewed(sid)
    first = mgr._active_sessions[sid].last_viewed_at
    await mgr.mark_viewed(sid)
    assert mgr._active_sessions[sid].last_viewed_at == first


@pytest.mark.asyncio
async def test_mark_read_aligns_viewed_with_completion(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    assert await mgr.mark_read(sid) is False  # no completion
    await mgr.mark_completion(sid, T0)
    assert await mgr.mark_read(sid)
    info = mgr._active_sessions[sid]
    assert info.last_viewed_at == T0
    assert not _unread(info)


@pytest.mark.asyncio
async def test_mark_unread_clears_viewed(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    assert await mgr.mark_unread(sid) is False  # no completion
    await mgr.mark_completion(sid, T0)
    await mgr.mark_read(sid)
    assert await mgr.mark_unread(sid)
    info = mgr._active_sessions[sid]
    assert info.last_viewed_at is None
    assert _unread(info)


@pytest.mark.asyncio
async def test_state_survives_reload(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    await mgr.mark_completion(sid, T0)
    await mgr.mark_read(sid)
    await mgr.mark_completion(sid, T0 + timedelta(minutes=1))
    mgr2 = await _reload(tmp_path)
    info = mgr2._active_sessions[sid]
    assert info.last_completion_at == T0 + timedelta(minutes=1)
    assert info.last_viewed_at == T0
    assert _unread(info)


@pytest.mark.asyncio
async def test_load_self_heals_completion_from_jsonl(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    state_file = tmp_path / "sessions" / sid / "state.json"
    data = json.loads(state_file.read_text())
    assert data["last_completion_at"] is None
    for key in ("finished_turn_count", "read_up_to", "last_counted_result_id"):
        data.pop(key, None)  # #2488: a state.json written by the old build
    state_file.write_text(json.dumps(data))
    (tmp_path / "sessions" / sid / "messages.jsonl").write_text(
        json.dumps({"type": "result", "timestamp": T0.isoformat()}) + "\n"
    )
    mgr2 = await _reload(tmp_path)
    info = mgr2._active_sessions[sid]
    assert info.last_completion_at == T0
    assert info.last_viewed_at == T0  # #2488: the all-read cutover (was unread before)
    assert not _unread(info)
    assert (info.finished_turn_count, info.read_up_to) == (1, 1)
    assert _disk(tmp_path, sid)["last_completion_at"] == T0.isoformat()


@pytest.mark.asyncio
async def test_load_without_completion_stays_clean(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    mgr2 = await _reload(tmp_path)
    info = mgr2._active_sessions[sid]
    assert info.last_completion_at is None and info.last_viewed_at is None
    assert not _unread(info)


@pytest.fixture
async def coordinator(tmp_path):
    coord = SessionCoordinator(tmp_path)
    await coord.initialize()
    yield coord
    await coord.cleanup()


async def _coord_session(coord) -> str:
    project = await coord.project_manager.create_project(
        name="P", working_directory="/test/project"
    )
    sid = str(uuid.uuid4())
    await coord.create_session(session_id=sid, project_id=project.project_id, config=_cfg())
    return sid


@pytest.mark.asyncio
async def test_restart_keeps_read_state(coordinator, monkeypatch):
    sid = await _coord_session(coordinator)
    sm = coordinator.session_manager
    await sm._update_session_state(sid, SessionState.ACTIVE)
    await sm.mark_completion(sid, T0)
    await sm.mark_read(sid)
    monkeypatch.setattr(coordinator._session_launcher, "start_session", AsyncMock(return_value=True))
    assert await coordinator.restart_session(sid)
    info = sm._active_sessions[sid]  # #2488: restart no longer clears anything
    assert info.last_completion_at == T0 and info.last_viewed_at == T0
    assert (info.finished_turn_count, info.read_up_to) == (1, 1)


@pytest.mark.asyncio
async def test_reset_clears_timestamps(coordinator, monkeypatch):
    sid = await _coord_session(coordinator)
    sm = coordinator.session_manager
    await sm.mark_completion(sid, T0)
    monkeypatch.setattr(coordinator._session_launcher, "start_session", AsyncMock(return_value=True))
    coordinator.legion_system = None
    assert await coordinator.reset_session(sid)
    info = sm._active_sessions[sid]
    assert info.last_completion_at is None and info.last_viewed_at is None
    assert (info.finished_turn_count, info.read_up_to, info.last_counted_result_id) == (0, 0, None)
