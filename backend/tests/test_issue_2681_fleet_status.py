"""Issue #2681: fleet status line data (quiet threshold setting, fleet activity, next scheduled run)."""

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest

from backend.application_service import ApplicationService as _Svc
from backend.config_manager import AppConfig, normalize_quiet_minutes
from backend.message_parser import MessageParser, MessageProcessor
from backend.message_pipeline import turn_activity_label
from backend.models.schedule_models import Schedule, ScheduleStatus
from backend.session_manager import SessionManager
from backend.tests.test_issue_2630_attention import make_sm
from backend.tests.test_scheduler_service import _make_svc


def test_quiet_threshold_setting_roundtrip_and_bounds():
    assert AppConfig().at_a_glance.quiet_threshold_minutes == 10
    cfg = AppConfig.from_dict({"at_a_glance": {"quiet_threshold_minutes": 45}})
    assert AppConfig.from_dict(cfg.to_dict()).at_a_glance.quiet_threshold_minutes == 45
    for bad in (0, 121, -3, True, "5", 2.5, None):
        assert normalize_quiet_minutes(bad) == 10
    assert normalize_quiet_minutes(1) == 1 and normalize_quiet_minutes(120) == 120


def _info(sid, **kw):
    base = dict(session_id=sid, is_ephemeral=False, is_processing=False,
                last_activity_at=None, processing_since=None,
                turn_activity=None, turn_started_by=None, turn_started_by_name=None)
    base.update(kw)
    return SimpleNamespace(**base)


def test_fleet_status_lists_only_sessions_with_activity_and_no_content():
    now = datetime.now(UTC)
    infos = [
        _info("a", last_activity_at=now, is_processing=True, processing_since=now - timedelta(seconds=90)),
        _info("b"),
        _info("c", last_activity_at=now, is_ephemeral=True),
        _info("d", last_activity_at=now, processing_since=now),  # not processing: no turn start
    ]
    svc = SimpleNamespace(coordinator=SimpleNamespace(
        session_manager=SimpleNamespace(snapshot_sessions=lambda: infos)))
    out = _Svc.get_fleet_status(svc, 7)
    assert out["quiet_threshold_minutes"] == 7
    assert [e["session_id"] for e in out["sessions"]] == ["a", "d"]
    assert set(out["sessions"][0]) == {
        "session_id", "last_activity_at", "processing_since", "doing", "started_by", "started_by_name",
    }
    assert out["sessions"][0]["processing_since"] == pytest.approx(now.timestamp() - 90)
    assert out["sessions"][1]["processing_since"] is None


@pytest.mark.asyncio
async def test_health_next_run_skips_paused_and_auto_resume():
    svc = _make_svc()
    mk = lambda i, nr, **kw: Schedule(schedule_id=i, legion_id="p", name=i, cron_expression="* * * * *",  # noqa: E731
                                      prompt="x", minion_id="m", next_run=nr, **kw)
    assert svc._next_active_run() is None
    svc._schedules["a"] = mk("a", 500.0)
    svc._schedules["b"] = mk("b", 100.0, status=ScheduleStatus.PAUSED)
    svc._schedules["c"] = mk("c", 50.0, schedule_type="auto_resume")
    svc._schedules["d"] = mk("d", 900.0)
    assert svc._next_active_run() == 500.0


# ---- what the running turn is doing / what started it (memory only, names only) ----


SECRET = "ZZ-SECRET-TEXT-2681"


def _parsed(record):
    return MessageProcessor(MessageParser()).process_message(record, source="sdk")


def _assistant(content, tool_uses=None):
    return {
        "type": "assistant", "timestamp": 1.0, "session_id": "s", "message_id": "m", "content": content,
        "metadata": {"tool_uses": tool_uses or [], "has_tool_uses": bool(tool_uses)},
    }


def test_activity_label_is_a_tool_name_or_fixed_phrase_never_content():
    uses = [{"id": "t1", "name": "Bash", "input": {"command": SECRET}}]
    assert turn_activity_label(_parsed(_assistant("Assistant response", uses))) == "Bash"
    long = [{"id": "t", "name": "mcp__" + "x" * 80, "input": {}}]
    label = turn_activity_label(_parsed(_assistant("", long)))
    assert label.startswith("mcp__") and len(label) <= 40
    assert turn_activity_label(_parsed(_assistant(SECRET))) == "Writing the answer"
    assert turn_activity_label(_parsed(_assistant("   "))) == "Thinking"
    result = {"type": "user", "timestamp": 1.0, "session_id": "s", "message_id": "u",
              "content": f"Tool results: {SECRET}", "metadata": {"has_tool_results": True, "tool_results": [{"tool_use_id": "t1", "content": SECRET}]}}
    assert turn_activity_label(_parsed(result)) == "Thinking"
    assert turn_activity_label(_parsed({"type": "system", "timestamp": 1.0, "session_id": "s",
                                        "message_id": "y", "content": "x"})) is None
    assert SECRET not in "".join(
        filter(None, [turn_activity_label(_parsed(_assistant("Assistant response", uses)))])
    )


@pytest.mark.asyncio
async def test_turn_runtime_is_stamped_once_reported_and_cleared_at_every_ending(tmp_path):
    sm = await make_sm(tmp_path, "a", "b", "c")
    info = sm.peek_session("a")
    assert isinstance(sm, SessionManager)

    await sm.start_turn("a")
    sm.note_turn_trigger("a", "comm", "Planner")
    sm.note_turn_trigger("a", "user", None)  # a message folded into the running turn keeps the first
    sm.note_turn_activity("a", "Edit")
    assert (info.turn_started_by, info.turn_started_by_name, info.turn_activity) == ("comm", "Planner", "Edit")
    assert info.processing_since is not None

    svc = SimpleNamespace(coordinator=SimpleNamespace(session_manager=sm))
    row = _Svc.get_fleet_status(svc, 10)["sessions"][0]
    assert (row["doing"], row["started_by"], row["started_by_name"]) == ("Edit", "comm", "Planner")
    assert set(row) == {"session_id", "last_activity_at", "processing_since", "doing", "started_by", "started_by_name"}

    await sm.end_turn("a")  # result / interrupt end the turn through end_turn
    assert (info.turn_started_by, info.turn_activity, info.processing_since) == (None, None, None)
    assert _Svc.get_fleet_status(svc, 10)["sessions"] == []  # nothing running, nothing reported

    for sid, ending in (("b", "error"), ("c", "recover")):
        await sm.start_turn(sid)
        sm.note_turn_trigger(sid, "schedule", "Nightly")
        sm.note_turn_activity(sid, "Read")
        if ending == "error":
            await sm.transition_to_error(sid, "boom")
        else:
            await sm.recover_session(sid)
        got = sm.peek_session(sid)
        assert (got.turn_started_by, got.turn_started_by_name, got.turn_activity, got.processing_since) == (None,) * 4


@pytest.mark.asyncio
async def test_pipeline_stamps_trigger_and_activity_and_clears_at_result(tmp_path):
    import uuid

    from backend.session_config import SessionConfig
    from backend.session_coordinator import SessionCoordinator

    coordinator = SessionCoordinator(tmp_path)
    await coordinator.initialize()
    try:
        project = await coordinator.project_manager.create_project(name="P", working_directory="/tmp")
        sid = str(uuid.uuid4())
        await coordinator.create_session(session_id=sid, project_id=project.project_id, config=SessionConfig())
        callback = coordinator._create_message_callback(sid)
        info = coordinator.session_manager.peek_session(sid)
        svc = SimpleNamespace(coordinator=coordinator)

        comm = {"from_display_name": "Planner", "from_name": "planner"}
        await callback({"type": "user", "session_id": sid, "message_id": "u1", "timestamp": 1.0,
                        "content": f"please {SECRET}", "metadata": {"comm": comm}})
        await callback({"type": "assistant", "session_id": sid, "message_id": "a1", "timestamp": 2.0,
                        "content": "Assistant response",
                        "metadata": {"tool_uses": [{"id": "t1", "name": "Bash", "input": {"command": SECRET}}]}})
        row = _Svc.get_fleet_status(svc, 10)["sessions"][0]
        assert (row["doing"], row["started_by"], row["started_by_name"]) == ("Bash", "comm", "Planner")
        assert SECRET not in str(_Svc.get_fleet_status(svc, 10))

        await callback({"type": "result", "session_id": sid, "message_id": "r1", "timestamp": 3.0})
        assert (info.turn_activity, info.turn_started_by, info.processing_since) == (None, None, None)
    finally:
        await coordinator.cleanup()
