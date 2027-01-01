"""Issue #2616: per-schedule "Mark session unread when a scheduled run finishes" (default off)."""

import uuid
from pathlib import Path

import pytest

from backend.history_index import is_display_user
from backend.models.schedule_models import Schedule
from backend.session_config import SessionConfig
from backend.session_coordinator import SessionCoordinator
from backend.session_manager import SessionManager, is_unread
from backend.tests.test_session_coordinator import sample_session_config, temp_coordinator  # noqa: F401


def _sched(**kw) -> Schedule:
    return Schedule(schedule_id="s", legion_id="l", name="n", cron_expression="* * * * *", prompt="p", **kw)


def test_schedule_defaults_off_and_roundtrips():
    s = _sched()
    assert s.mark_unread is False and s.to_dict()["mark_unread"] is False
    assert Schedule.from_dict(_sched(mark_unread=True).to_dict()).mark_unread is True
    old = s.to_dict()
    old.pop("mark_unread")  # a schedules.json written before the setting existed
    assert Schedule.from_dict(old).mark_unread is False


async def _mgr(tmp_path: Path):
    mgr = SessionManager(tmp_path)
    await mgr.initialize()
    sid = str(uuid.uuid4())
    await mgr.create_session(sid, config=SessionConfig(working_directory="/p"))
    return mgr, sid


async def _finish(mgr, sid, n, *, quiet):
    from datetime import UTC, datetime
    mgr.note_turn_origin(sid, quiet)
    await mgr.mark_completion(sid, datetime.now(UTC), result_id=f"r{n}")
    return await mgr.get_session_info(sid)


@pytest.mark.asyncio
async def test_quiet_turn_keeps_a_read_session_read(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    await _finish(mgr, sid, 1, quiet=False)
    await mgr.mark_read(sid)
    info = await _finish(mgr, sid, 2, quiet=True)
    assert info.finished_turn_count == 2 and info.read_up_to == 2
    assert not is_unread(info.finished_turn_count, info.read_up_to)
    # legacy predicate (old builds / dual write) agrees
    assert not (info.last_completion_at > info.read_through_at)


@pytest.mark.asyncio
async def test_quiet_turn_keeps_an_unread_session_unread(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    await _finish(mgr, sid, 1, quiet=False)  # unread (owner never looked)
    info = await _finish(mgr, sid, 2, quiet=True)
    assert info.finished_turn_count == 2 and info.read_up_to == 0
    assert is_unread(info.finished_turn_count, info.read_up_to)


@pytest.mark.asyncio
async def test_loud_turn_after_a_quiet_one_counts_normally(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    await _finish(mgr, sid, 1, quiet=False)
    await mgr.mark_read(sid)
    await _finish(mgr, sid, 2, quiet=True)
    info = await _finish(mgr, sid, 3, quiet=False)  # the owner started this one
    assert is_unread(info.finished_turn_count, info.read_up_to) and info.read_up_to == 2


def _user(meta):
    return {"type": "user", "content": "Run the check", "session_id": "x", "metadata": meta}


@pytest.mark.asyncio
@pytest.mark.parametrize("meta,quiet", [
    ({"schedule_id": "s1", "schedule_mark_unread": False}, True),
    ({"schedule_id": "s1"}, True),  # item enqueued before the setting existed: default off
    ({"schedule_id": "s1", "schedule_mark_unread": True}, False),
    ({"schedule_id": "s1", "auto_resume": True, "schedule_mark_unread": True}, False),
    ({}, False),
])
async def test_pipeline_marks_turn_origin_from_user_record(temp_coordinator, sample_session_config, meta, quiet):  # noqa: F811
    coord: SessionCoordinator = temp_coordinator
    sid = await coord.create_session(**sample_session_config)
    cb = coord._message_pipeline.create_message_callback(sid)
    assert is_display_user(_user(meta))
    await cb(_user(meta))
    assert (sid in coord.session_manager._quiet_turn_sessions) is quiet


@pytest.mark.asyncio
async def test_owner_message_during_a_scheduled_turn_ends_quiet(temp_coordinator, sample_session_config):  # noqa: F811
    coord = temp_coordinator
    sid = await coord.create_session(**sample_session_config)
    cb = coord._message_pipeline.create_message_callback(sid)
    await cb(_user({"schedule_id": "s1"}))
    assert sid in coord.session_manager._quiet_turn_sessions
    await cb(_user({}))  # the owner interjects: what follows counts normally
    assert sid not in coord.session_manager._quiet_turn_sessions
    # tool-result carrier records are not display-user and change nothing
    await cb(_user({"schedule_id": "s1"}))
    await cb({"type": "user", "content": "Tool results: 1 result", "session_id": sid, "metadata": {"has_tool_results": True}})
    assert sid in coord.session_manager._quiet_turn_sessions


# ---- scheduler: create / update / fire metadata ------------------------------------------------


@pytest.mark.asyncio
async def test_scheduler_create_update_and_fire_carry_the_setting():
    from backend.tests.test_scheduler_service import _make_schedule, _make_svc

    svc = _make_svc()
    created = await svc.create_schedule(legion_id="l", name="n", cron_expression="*/5 * * * *", prompt="p", minion_id="m")
    assert created.mark_unread is False
    on = await svc.create_schedule(
        legion_id="l", name="n2", cron_expression="*/5 * * * *", prompt="p", minion_id="m", mark_unread=True
    )
    assert on.mark_unread is True
    updated = await svc.update_schedule(created.schedule_id, mark_unread=True)
    assert updated.mark_unread is True

    schedule = _make_schedule()
    svc._schedules[schedule.schedule_id] = schedule
    await svc._fire_permanent_schedule(schedule, 1000.0)
    meta = svc.system.session_port.enqueue_message.call_args.kwargs["metadata"]
    assert meta["schedule_id"] == schedule.schedule_id and meta["schedule_mark_unread"] is False
    schedule.mark_unread = True
    await svc._fire_permanent_schedule(schedule, 1001.0)
    assert svc.system.session_port.enqueue_message.call_args.kwargs["metadata"]["schedule_mark_unread"] is True
