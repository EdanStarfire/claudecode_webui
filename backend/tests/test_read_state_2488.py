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
from backend.session_read_state_dryrun import scan

T0 = datetime(2026, 1, 1, 12, 0, tzinfo=UTC)


def old_unread(info) -> bool:
    """What an old build (timestamps only) computes."""
    return bool(
        info.last_completion_at
        and (info.last_viewed_at is None or info.last_completion_at > info.last_viewed_at)
    )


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
    assert old_unread(info) == new_unread(info)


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
    assert info.last_completion_at > T0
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
    assert info.read_up_to == 2 and new_unread(info) and old_unread(info)
    await mgr.mark_viewed(sid, 3)
    assert info.read_up_to == 3 and not new_unread(info) and not old_unread(info)
    assert info.last_viewed_at >= info.last_completion_at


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
    assert info.read_up_to == 2 and new_unread(info) and old_unread(info)
    await mgr.mark_viewed(sid, 2)  # what the browser displayed before Mark unread
    assert info.read_up_to == 2 and new_unread(info)
    await mgr.mark_viewed(sid, 3)
    assert not new_unread(info)


@pytest.mark.asyncio
async def test_viewed_without_turn_reads_everything_and_is_counted(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    await mgr.mark_completion(sid, T0, result_id="r1")
    await mgr.mark_completion(sid, T0, result_id="r2")
    assert await mgr.mark_viewed(sid)
    info = mgr._active_sessions[sid]
    assert info.read_up_to == 2 and not old_unread(info)
    assert mgr.viewed_without_turn_total == 1
    await mgr.mark_viewed(sid, 2)
    assert mgr.viewed_without_turn_total == 1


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
    assert info.read_up_to == 0 and info.last_viewed_at is None
    assert await mgr.mark_read(sid)
    assert await mgr.mark_read(sid)
    assert info.read_up_to == 1 and info.last_viewed_at == info.last_completion_at


# --- rollback parity + clock skew ------------------------------------------


@pytest.mark.asyncio
async def test_old_predicate_matches_after_every_operation_and_after_reload(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    steps = [
        ("c", None), ("v", 1), ("c", None), ("c", None), ("v", 2), ("u", None),
        ("v", 3), ("r", None), ("c", None), ("v", None), ("u", None), ("c", None),
    ]
    n = 0
    for op, arg in steps:
        if op == "c":
            n += 1
            await mgr.mark_completion(sid, T0 + timedelta(minutes=n), result_id=f"r{n}")
        elif op == "v":
            await mgr.mark_viewed(sid, arg)
        elif op == "u":
            await mgr.mark_unread(sid)
        else:
            await mgr.mark_read(sid)
        info = mgr._active_sessions[sid]
        assert 0 <= info.read_up_to <= info.finished_turn_count
        assert old_unread(info) == new_unread(info)
        # restart persistence: the reloaded session decides identically
        reloaded = (await _reload(tmp_path))._active_sessions[sid]
        assert new_unread(reloaded) == new_unread(info)
        assert old_unread(reloaded) == old_unread(info)
        # an old build only keeps the timestamps it reads
        disk = _disk(tmp_path, sid)
        assert "unread" not in disk


@pytest.mark.asyncio
async def test_clock_skew_does_not_change_decision(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    for skew in (timedelta(hours=-5), timedelta(hours=7)):
        await mgr.mark_completion(sid, datetime.now(UTC) + skew)
        info = mgr._active_sessions[sid]
        assert new_unread(info)
        await mgr.mark_viewed(sid, info.finished_turn_count)
        assert not new_unread(info)
        # Legacy timestamps are written exactly as before (viewed = now()), so a completion
        # stamped in the future stays "unread" for an old build, as it always did.
        assert old_unread(info) == (skew > timedelta(0))
    # timestamps shifted by hours in the file: the counters still decide
    data = _disk(tmp_path, sid)
    data["last_viewed_at"] = (T0 - timedelta(days=30)).isoformat()
    _state_path(tmp_path, sid).write_text(json.dumps(data))
    reloaded = (await _reload(tmp_path))._active_sessions[sid]
    assert not new_unread(reloaded)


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
    assert not new_unread(info) and not old_unread(info)
    if expect:
        assert info.last_viewed_at == info.last_completion_at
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
    assert info.last_viewed_at == T0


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
    assert info.last_completion_at is None and info.last_viewed_at is None
    await sm.mark_viewed(sid, 4)  # stale N after a reset is clamped
    assert info.read_up_to == 0


# --- dry-run tool -----------------------------------------------------------------


@pytest.mark.asyncio
async def test_dryrun_counts_and_writes_nothing(tmp_path):
    mgr, a = await _mgr(tmp_path)
    b, c, d = (str(uuid.uuid4()) for _ in range(3))
    for sid in (b, c, d):
        await mgr.create_session(sid, config=SessionConfig(working_directory="/p"))
    done = T0.isoformat()
    _write_old_state(tmp_path, a)  # never completed
    _write_old_state(tmp_path, b, last_completion_at=done, last_viewed_at=done)  # read
    _write_old_state(tmp_path, c, last_completion_at=done)  # unread -> flips
    (tmp_path / "sessions" / d / "messages.jsonl").write_text(
        json.dumps({"type": "result", "timestamp": done}) + "\n"
    )
    _write_old_state(tmp_path, d)  # self-heal -> unread -> flips
    (tmp_path / "sessions" / "junk").mkdir()
    (tmp_path / "sessions" / "junk" / "state.json").write_text("{not json")
    snapshot = {p: p.read_bytes() for p in (tmp_path / "sessions").rglob("*") if p.is_file()}

    counts = scan(tmp_path)

    assert counts["sessions"] == 5 and counts["unparseable_state"] == 1
    assert counts["would_migrate"] == 4 and counts["already_migrated"] == 0
    assert counts["with_completion_field"] == 2 and counts["with_completion_derivable"] == 1 and counts["would_self_heal"] == 1
    assert counts["would_migrate_unread_flip_to_read"] == 2
    assert counts["would_migrate_read_stays_read"] == 1
    assert snapshot == {p: p.read_bytes() for p in (tmp_path / "sessions").rglob("*") if p.is_file()}
    # and the real loader agrees on what flips
    await _reload(tmp_path)
    after = scan(tmp_path)
    assert after["would_migrate"] == 0 and after["already_migrated"] == 4


@pytest.mark.asyncio
async def test_viewed_writes_now_not_completion_time_like_before(tmp_path):
    """Turn-panel boundary: a catch-up stamps last_viewed_at = now(), so a turn that ended
    after the last completion without a ResultMessage (interrupt/error) counts as seen."""
    mgr, sid = await _mgr(tmp_path)
    done = datetime.now(UTC) - timedelta(minutes=10)
    await mgr.mark_completion(sid, done, result_id="r1")
    before = datetime.now(UTC)
    await mgr.mark_viewed(sid, 1)
    info = mgr._active_sessions[sid]
    assert info.last_viewed_at >= before and info.last_viewed_at > info.last_completion_at
    stamp = info.last_viewed_at
    await mgr.mark_viewed(sid, 1)  # repeat: no rewrite
    await mgr.mark_viewed(sid)
    assert info.last_viewed_at == stamp


@pytest.mark.asyncio
async def test_old_tab_viewed_rewrites_stale_timestamp_like_before(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    await mgr.mark_completion(sid, T0, result_id="r1")
    await mgr.mark_read(sid)
    mgr._active_sessions[sid].last_viewed_at = T0 - timedelta(hours=1)  # legacy-only drift
    await mgr.mark_viewed(sid)
    assert mgr._active_sessions[sid].last_viewed_at > T0
