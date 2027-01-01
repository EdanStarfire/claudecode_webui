"""Issue #2488 (PR-A): turn-counter read state: counting, migration, operations, rollback parity."""

import asyncio
import json
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from backend.session_config import SessionConfig
from backend.session_coordinator import SessionCoordinator
from backend.session_manager import SessionManager, SessionState, is_unread

T0 = datetime(2026, 1, 1, 12, 0, tzinfo=UTC)


def new_unread(info) -> bool:
    return is_unread(info.finished_turn_count, info.read_up_to)


async def _mgr(tmp_path: Path):
    mgr = SessionManager(tmp_path)
    await mgr.initialize()
    sid = str(uuid.uuid4())
    await mgr.create_session(sid, config=SessionConfig(working_directory="/p"))
    return mgr, sid


async def _reload(tmp_path: Path) -> SessionManager:
    mgr = SessionManager(tmp_path)
    await mgr.initialize()
    return mgr


def _state_path(tmp_path, sid) -> Path:
    return tmp_path / "sessions" / sid / "state.json"


def _disk(tmp_path, sid) -> dict:
    return json.loads(_state_path(tmp_path, sid).read_text())


def _write_old_state(tmp_path, sid, **fields):
    """Rewrite a session's state.json as the pre-#2488 build wrote it."""
    data = _disk(tmp_path, sid)
    for key in ("finished_turn_count", "read_up_to", "last_counted_result_id"):
        data.pop(key, None)
    data.update(fields)
    _state_path(tmp_path, sid).write_text(json.dumps(data))


def _assert_invariants(info):
    assert 0 <= info.read_up_to <= info.finished_turn_count


# --- counting -------------------------------------------------------------


@pytest.mark.asyncio
async def test_new_session_starts_zero_zero_and_persists_keys(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    disk = _disk(tmp_path, sid)
    assert (disk["finished_turn_count"], disk["read_up_to"]) == (0, 0)
    assert "unread" not in disk
    assert mgr._active_sessions[sid].to_dict()["unread"] is False


@pytest.mark.asyncio
async def test_duplicate_result_id_counts_once_distinct_ids_count(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    await mgr.mark_completion(sid, T0, result_id="r1")
    await mgr.mark_completion(sid, T0, result_id="r1")
    assert mgr._active_sessions[sid].finished_turn_count == 1
    await mgr.mark_completion(sid, T0, result_id="r2")  # same timestamp, new id: counts
    info = mgr._active_sessions[sid]
    assert info.finished_turn_count == 2
    assert info.last_completion_at == T0
    assert info.to_dict()["unread"] is True


@pytest.mark.asyncio
async def test_last_counted_result_id_survives_restart(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    await mgr.mark_completion(sid, T0, result_id="r1")
    mgr2 = await _reload(tmp_path)
    await mgr2.mark_completion(sid, T0, result_id="r1")
    info = mgr2._active_sessions[sid]
    assert info.finished_turn_count == 1 and info.last_counted_result_id == "r1"


@pytest.mark.asyncio
async def test_result_without_id_always_counts(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    await mgr.mark_completion(sid, T0)
    await mgr.mark_completion(sid, T0 + timedelta(seconds=1))
    assert mgr._active_sessions[sid].finished_turn_count == 2


@pytest.mark.asyncio
async def test_pipeline_dispatching_same_result_record_twice_counts_once(tmp_path):
    coord = SessionCoordinator(tmp_path)
    await coord.initialize()
    try:
        project = await coord.project_manager.create_project(
            name="P", working_directory="/test/project"
        )
        sid = str(uuid.uuid4())
        await coord.create_session(
            session_id=sid, project_id=project.project_id,
            config=SessionConfig(working_directory="/test/project"),
        )
        await coord.session_manager._update_session_state(sid, SessionState.ACTIVE)
        cb = coord._create_message_callback(sid)
        msg = {"type": "result", "content": "", "session_id": sid,
               "timestamp": 1234567890.0, "message_id": "rec-1"}
        await cb(dict(msg))
        await cb(dict(msg))
        assert coord.session_manager._active_sessions[sid].finished_turn_count == 1
        await cb({**msg, "message_id": "rec-2"})
        assert coord.session_manager._active_sessions[sid].finished_turn_count == 2
    finally:
        await coord.cleanup()


# --- viewed ---------------------------------------------------------------


@pytest.mark.asyncio
async def test_viewed_n_below_count_leaves_unread_then_catches_up(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    for i in range(3):
        await mgr.mark_completion(sid, T0 + timedelta(minutes=i), result_id=f"r{i}")
    await mgr.mark_viewed(sid, 2)  # UC2: a third turn finished between render and report
    info = mgr._active_sessions[sid]
    assert info.read_up_to == 2 and new_unread(info)
    await mgr.mark_viewed(sid, 3)
    assert info.read_up_to == 3 and not new_unread(info)
    assert info.read_through_at >= info.last_completion_at


@pytest.mark.asyncio
async def test_viewed_duplicate_out_of_order_and_overshoot(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    for i in range(3):
        await mgr.mark_completion(sid, T0 + timedelta(minutes=i), result_id=f"r{i}")
    await mgr.mark_viewed(sid, 2)
    await mgr.mark_viewed(sid, 1)  # older report never lowers
    assert mgr._active_sessions[sid].read_up_to == 2
    await mgr.mark_viewed(sid, 2)
    assert mgr._active_sessions[sid].read_up_to == 2
    await mgr.mark_viewed(sid, 99)  # clamped to the counter
    assert mgr._active_sessions[sid].read_up_to == 3
    await mgr.mark_viewed(sid, 0)
    assert mgr._active_sessions[sid].read_up_to == 3


@pytest.mark.asyncio
async def test_two_writers_converge_on_max(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    for i in range(4):
        await mgr.mark_completion(sid, T0 + timedelta(minutes=i), result_id=f"r{i}")
    await asyncio.gather(mgr.mark_viewed(sid, 3), mgr.mark_viewed(sid, 2), mgr.mark_viewed(sid, 1))
    info = mgr._active_sessions[sid]
    assert info.read_up_to == 3
    _assert_invariants(info)


@pytest.mark.asyncio
async def test_mark_unread_then_stale_viewed_cannot_reread_newer_turns(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    for i in range(3):
        await mgr.mark_completion(sid, T0 + timedelta(minutes=i), result_id=f"r{i}")
    await mgr.mark_read(sid)
    await mgr.mark_unread(sid)
    info = mgr._active_sessions[sid]
    assert info.read_up_to == 2 and new_unread(info)
    await mgr.mark_viewed(sid, 2)  # what the browser displayed before Mark unread
    assert info.read_up_to == 2 and new_unread(info)
    await mgr.mark_viewed(sid, 3)
    assert not new_unread(info)


@pytest.mark.asyncio
async def test_viewed_before_any_turn_and_unknown_session(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    assert await mgr.mark_viewed(sid, 5) is True
    assert mgr._active_sessions[sid].read_up_to == 0
    assert await mgr.mark_viewed("missing", 1) is False


@pytest.mark.asyncio
async def test_concurrent_completion_and_viewed_keep_invariant(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    jobs = []
    for i in range(10):
        jobs.append(mgr.mark_completion(sid, T0 + timedelta(seconds=i), result_id=f"r{i}"))
        jobs.append(mgr.mark_viewed(sid, i))
    await asyncio.gather(*jobs)
    info = mgr._active_sessions[sid]
    assert info.finished_turn_count == 10
    _assert_invariants(info)
    assert _disk(tmp_path, sid)["finished_turn_count"] == 10


@pytest.mark.asyncio
async def test_mark_read_unread_edges(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    assert await mgr.mark_read(sid) is False
    assert await mgr.mark_unread(sid) is False
    await mgr.mark_completion(sid, T0, result_id="r1")
    assert await mgr.mark_unread(sid)  # one turn: read_up_to 0
    info = mgr._active_sessions[sid]
    assert info.read_up_to == 0 and info.read_through_at is None
    assert await mgr.mark_read(sid)
    assert await mgr.mark_read(sid)
    assert info.read_up_to == 1 and info.read_through_at == info.last_completion_at


# --- migration -----------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "case",
    ["never_completed", "completed_read", "completed_unread", "completed_never_viewed"],
)
async def test_migration_grid(tmp_path, case):
    mgr, sid = await _mgr(tmp_path)
    done = T0.isoformat()
    fields = {
        "never_completed": {},
        "completed_read": {"last_completion_at": done, "last_viewed_at": done},
        "completed_unread": {
            "last_completion_at": done,
            "last_viewed_at": (T0 - timedelta(hours=1)).isoformat(),
        },
        "completed_never_viewed": {"last_completion_at": done},
    }[case]
    _write_old_state(tmp_path, sid, **fields)
    info = (await _reload(tmp_path))._active_sessions[sid]
    expect = 0 if case == "never_completed" else 1
    assert (info.finished_turn_count, info.read_up_to) == (expect, expect)
    assert not new_unread(info)
    if expect:
        assert info.read_through_at == info.last_completion_at
    disk = _disk(tmp_path, sid)
    assert (disk["finished_turn_count"], disk["read_up_to"]) == (expect, expect)


@pytest.mark.asyncio
@pytest.mark.parametrize("state", [SessionState.ACTIVE, SessionState.PAUSED, SessionState.ERROR])
async def test_migration_in_any_boot_state(tmp_path, state):
    mgr, sid = await _mgr(tmp_path)
    _write_old_state(tmp_path, sid, state=state.value, is_processing=True,
                     last_completion_at=T0.isoformat())
    info = (await _reload(tmp_path))._active_sessions[sid]
    assert (info.finished_turn_count, info.read_up_to) == (1, 1)
    assert info.is_processing is False


@pytest.mark.asyncio
async def test_migration_with_self_healed_completion(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    _write_old_state(tmp_path, sid)
    (tmp_path / "sessions" / sid / "messages.jsonl").write_text(
        json.dumps({"type": "result", "timestamp": T0.isoformat()}) + "\n"
    )
    info = (await _reload(tmp_path))._active_sessions[sid]
    assert info.last_completion_at == T0
    assert (info.finished_turn_count, info.read_up_to) == (1, 1)
    assert info.read_through_at == T0


@pytest.mark.asyncio
async def test_migration_is_idempotent_second_load_is_a_noop(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    _write_old_state(tmp_path, sid, last_completion_at=T0.isoformat())
    first = await _reload(tmp_path)
    await first.mark_completion(sid, T0 + timedelta(minutes=1), result_id="r9")  # unread now
    before = _state_path(tmp_path, sid).read_text()
    second = (await _reload(tmp_path))._active_sessions[sid]
    assert (second.finished_turn_count, second.read_up_to) == (2, 1)  # not re-cut-over
    assert _state_path(tmp_path, sid).read_text() == before  # nothing rewritten


@pytest.mark.asyncio
async def test_restored_archive_without_counters_migrates_like_any_old_state(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    _write_old_state(tmp_path, sid, last_completion_at=T0.isoformat())  # archive snapshot
    info = (await _reload(tmp_path))._active_sessions[sid]
    assert (info.finished_turn_count, info.read_up_to) == (1, 1)


@pytest.mark.asyncio
async def test_load_clamps_corrupt_read_up_to(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    await mgr.mark_completion(sid, T0, result_id="r1")
    data = _disk(tmp_path, sid)
    data["read_up_to"] = 9
    _state_path(tmp_path, sid).write_text(json.dumps(data))
    info = (await _reload(tmp_path))._active_sessions[sid]
    assert (info.finished_turn_count, info.read_up_to) == (1, 1)


@pytest.mark.asyncio
async def test_non_integer_counter_is_treated_as_unmigrated(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    _write_old_state(tmp_path, sid, finished_turn_count="3", last_completion_at=T0.isoformat())
    info = (await _reload(tmp_path))._active_sessions[sid]
    assert (info.finished_turn_count, info.read_up_to) == (1, 1)


# --- restart / reset --------------------------------------------------------------


@pytest.fixture
async def coordinator(tmp_path):
    coord = SessionCoordinator(tmp_path)
    await coord.initialize()
    yield coord
    await coord.cleanup()


async def _coord_session(coord) -> str:
    project = await coord.project_manager.create_project(name="P", working_directory="/test/project")
    sid = str(uuid.uuid4())
    await coord.create_session(
        session_id=sid, project_id=project.project_id,
        config=SessionConfig(working_directory="/test/project"),
    )
    return sid


@pytest.mark.asyncio
async def test_restart_leaves_counters_unchanged_and_reset_clears_all(coordinator, monkeypatch):
    sid = await _coord_session(coordinator)
    sm = coordinator.session_manager
    await sm._update_session_state(sid, SessionState.ACTIVE)
    await sm.mark_completion(sid, T0, result_id="a")
    await sm.mark_completion(sid, T0, result_id="b")
    await sm.mark_viewed(sid, 1)
    monkeypatch.setattr(coordinator._session_launcher, "start_session", AsyncMock(return_value=True))
    assert await coordinator.restart_session(sid)
    info = sm._active_sessions[sid]
    assert (info.finished_turn_count, info.read_up_to, info.last_counted_result_id) == (2, 1, "b")
    _assert_invariants(info)

    coordinator.legion_system = None
    assert await coordinator.reset_session(sid)
    assert (info.finished_turn_count, info.read_up_to, info.last_counted_result_id) == (0, 0, None)
    assert info.last_completion_at is None and info.read_through_at is None
    await sm.mark_viewed(sid, 4)  # stale N after a reset is clamped
    assert info.read_up_to == 0


@pytest.mark.asyncio
async def test_viewed_writes_now_not_completion_time_like_before(tmp_path):
    """Turn-panel boundary: a catch-up stamps read_through_at = now(), so a turn that ended
    after the last completion without a ResultMessage (interrupt/error) counts as seen."""
    mgr, sid = await _mgr(tmp_path)
    done = datetime.now(UTC) - timedelta(minutes=10)
    await mgr.mark_completion(sid, done, result_id="r1")
    before = datetime.now(UTC)
    await mgr.mark_viewed(sid, 1)
    info = mgr._active_sessions[sid]
    assert info.read_through_at >= before and info.read_through_at > info.last_completion_at
    stamp = info.read_through_at
    await mgr.mark_viewed(sid, 1)  # repeat: no rewrite
    assert info.read_through_at == stamp


# --- issue #2489: read_through_at (panel boundary), legacy files ---------------------------


async def _stamp(mgr, sid, *ops):
    """Run ('c'ompletion | ('v'iewed, n) | 'u'nread | 'r'ead | 'q'uiet completion); return the boundary."""
    n = mgr._active_sessions[sid].finished_turn_count or 0
    for op in ops:
        if op == "c":
            n += 1
            await mgr.mark_completion(sid, T0 + timedelta(minutes=n), result_id=f"r{n}")
        elif op == "q":
            n += 1
            mgr.note_turn_origin(sid, True)
            await mgr.mark_completion(sid, T0 + timedelta(minutes=n), result_id=f"r{n}")
            mgr.note_turn_origin(sid, False)
        elif op == "u":
            await mgr.mark_unread(sid)
        elif op == "r":
            await mgr.mark_read(sid)
        else:
            await mgr.mark_viewed(sid, op[1])
    return mgr._active_sessions[sid].read_through_at


@pytest.mark.asyncio
async def test_issue_2489_boundary_behaviour_table(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    assert await _stamp(mgr, sid) is None  # never viewed: boundary 0
    assert await _stamp(mgr, sid, "c", "c") is None  # unread turns do not move it
    assert await _stamp(mgr, sid, ("v", 1)) is None  # partial read: boundary stays
    full = await _stamp(mgr, sid, ("v", 2))
    assert full is not None and full > mgr._active_sessions[sid].last_completion_at
    assert await _stamp(mgr, sid, ("v", 2)) == full  # repeat: not rewritten
    assert await _stamp(mgr, sid, "c") == full  # new unread turn: unchanged
    assert await _stamp(mgr, sid, "u") is None  # Mark unread clears it
    info = mgr._active_sessions[sid]
    assert await _stamp(mgr, sid, "r") == info.last_completion_at  # mark read aligns with completion
    assert await _stamp(mgr, sid, "q") == info.last_completion_at  # quiet turn on a read session follows
    assert not new_unread(info)
    await _stamp(mgr, sid, "u")
    assert await _stamp(mgr, sid, "q") is None  # quiet turn on an unread session: stays unread
    assert new_unread(info)


@pytest.mark.asyncio
async def test_issue_2489_boundary_survives_reload_and_reset_clears_it(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    await _stamp(mgr, sid, "c", ("v", 1))
    stamp = mgr._active_sessions[sid].read_through_at
    assert stamp is not None
    reloaded = (await _reload(tmp_path))._active_sessions[sid]
    assert reloaded.read_through_at == stamp
    assert _disk(tmp_path, sid)["read_through_at"] == stamp.isoformat()
    assert reloaded.to_dict()["read_through_at"] == stamp.isoformat()
    assert "last_viewed_at" not in reloaded.to_dict()


@pytest.mark.asyncio
async def test_issue_2489_legacy_fields_load_seed_once_and_are_not_resurrected(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    viewed = T0 - timedelta(hours=1)
    data = _disk(tmp_path, sid)
    data.update(finished_turn_count=2, read_up_to=1, last_completion_at=T0.isoformat(),
                last_viewed_at=viewed.isoformat())
    data.pop("read_through_at", None)
    _state_path(tmp_path, sid).write_text(json.dumps(data))
    info = (await _reload(tmp_path))._active_sessions[sid]
    assert info.read_through_at == viewed  # same boundary as before the cleanup
    assert (info.finished_turn_count, info.read_up_to) == (2, 1)
    disk = _disk(tmp_path, sid)
    assert "last_viewed_at" not in disk and disk["read_through_at"] == viewed.isoformat()
    assert "last_viewed_at" not in info.to_dict()
    # Mark unread clears it for good: the legacy value never comes back
    mgr2 = await _reload(tmp_path)
    await mgr2.mark_unread(sid)
    assert "last_viewed_at" not in _disk(tmp_path, sid)
    assert (await _reload(tmp_path))._active_sessions[sid].read_through_at is None


@pytest.mark.asyncio
async def test_issue_2489_legacy_never_viewed_and_garbage_values(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    data = _disk(tmp_path, sid)
    data.update(finished_turn_count=1, read_up_to=0, last_completion_at=T0.isoformat(),
                last_viewed_at=None)
    data.pop("read_through_at", None)
    _state_path(tmp_path, sid).write_text(json.dumps(data))
    assert (await _reload(tmp_path))._active_sessions[sid].read_through_at is None
    data["read_through_at"] = "garbage"
    _state_path(tmp_path, sid).write_text(json.dumps(data))
    assert (await _reload(tmp_path))._active_sessions[sid].read_through_at is None
