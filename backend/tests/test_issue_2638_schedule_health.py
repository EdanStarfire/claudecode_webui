"""Issue #2638: schedule health (pause reason, last failure, missed runs, fleet request)."""

import json
import time
from unittest.mock import AsyncMock, MagicMock

import pytest

from backend.models.schedule_models import Schedule, ScheduleStatus, get_next_run
from backend.session_manager import SessionState
from backend.tests.test_scheduler_service import _make_svc, _make_system

NOW = 1_800_000_000.0


def _sched(**kw) -> Schedule:
    base = dict(
        schedule_id="s1", legion_id="p1", name="Nightly", cron_expression="*/1 * * * *",
        prompt="secret prompt", minion_id="sess-1", next_run=get_next_run("*/1 * * * *"),
    )
    base.update(kw)
    return Schedule(**base)


def _svc(**kw):
    svc = _make_svc(**kw)
    sp = svc.system.session_port
    sp.project_manager.get_project = AsyncMock(return_value=MagicMock())
    sp.project_manager.get_project.return_value.name = "Proj"
    sp.session_manager.get_session_info.return_value.name = "Sess"
    return svc


@pytest.mark.asyncio
async def test_prompt_failure_recorded_while_retrying_then_auto_paused():
    svc = _svc(enqueue_raises=ValueError("Queue full"))
    s = _sched(max_retries=1)
    svc._schedules["s1"] = s

    await svc._fire_permanent_schedule(s, NOW)
    assert s.status == ScheduleStatus.ACTIVE and s.last_failure_at is not None
    assert s.last_failure_message == "Queue full"
    health = await svc.get_health()
    assert [p["kind"] for p in health["problems"]] == ["failing"]
    p = health["problems"][0]
    assert (p["retries_used"], p["retries_left"]) == (0, 1)
    assert "secret prompt" not in json.dumps(health)

    await svc._fire_permanent_schedule(s, NOW + 100)
    assert s.status == ScheduleStatus.PAUSED and s.paused_reason == "failures"
    health = await svc.get_health()
    assert [p["kind"] for p in health["problems"]] == ["auto_paused"]
    assert health["problems"][0]["retries_left"] == 0
    assert health["total"] == 1


@pytest.mark.asyncio
async def test_good_run_clears_failing_and_resume_clears_pause():
    svc = _svc()
    s = _sched(failure_count=2, last_status="failed", last_failure_at=NOW, last_failure_message="x")
    svc._schedules["s1"] = s
    await svc._fire_permanent_schedule(s, NOW)
    assert s.last_failure_at is None
    assert (await svc.get_health())["problems"] == []

    s.status = ScheduleStatus.PAUSED
    s.paused_reason, s.last_failure_at = "failures", NOW
    await svc.resume_schedule("s1")
    assert s.paused_reason is None and s.paused_at is None and s.last_failure_at is None


@pytest.mark.asyncio
async def test_owner_and_agent_pauses_are_not_listed():
    svc = _svc()
    s1, s2 = _sched(schedule_id="a"), _sched(schedule_id="b")
    svc._schedules.update(a=s1, b=s2)
    await svc.pause_schedule("a")
    await svc.pause_schedule("b", reason="agent")
    assert (s1.paused_reason, s2.paused_reason) == ("owner", "agent")
    health = await svc.get_health()
    assert health["problems"] == [] and health["total"] == 2


def test_legacy_paused_schedule_reason_derived():
    base = _sched(status=ScheduleStatus.PAUSED, max_retries=3).to_dict()
    for k in ("paused_reason", "paused_at"):
        base.pop(k)
    assert Schedule.from_dict({**base, "failure_count": 0}).paused_reason == "owner"
    assert Schedule.from_dict({**base, "failure_count": 3}).paused_reason == "owner"
    assert Schedule.from_dict({**base, "failure_count": 4}).paused_reason == "failures"


@pytest.mark.asyncio
async def test_previous_run_still_queued_is_missed_until_it_clears():
    svc = _svc()
    s = _sched(last_queue_id="q-0")
    svc._schedules["s1"] = s
    item = MagicMock(status="pending")
    svc.system.session_port.pending_store.get_item.return_value = item
    await svc._fire_permanent_schedule(s, NOW)
    assert (s.missed_cause, s.missed_count) == ("still_queued", 1)
    assert svc.system.session_port.enqueue_message.await_count == 1  # still runs (AC10)
    assert [p["kind"] for p in (await svc.get_health())["problems"]] == ["missed"]

    item.status = "delivered"
    await svc._fire_permanent_schedule(s, NOW + 60)
    assert s.missed_at is None and s.missed_count == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "state,cause",
    [
        (SessionState.ACTIVE, "session_busy"),
        (SessionState.PAUSED, "session_waiting"),
        (SessionState.ERROR, "session_error"),
    ],
)
async def test_ephemeral_skip_is_missed(state, cause):
    svc = _svc()
    info = svc.system.session_port.session_manager.get_session_info.return_value
    info.state = state
    s = _sched(minion_id=None, session_config={"x": 1}, ephemeral_agent_id="eph-1")
    svc._schedules["s1"] = s
    await svc._fire_ephemeral_schedule(s, NOW)
    assert s.missed_cause == cause
    p = (await svc.get_health())["problems"][0]
    assert p["kind"] == "missed" and p["can_open"] is False


@pytest.mark.asyncio
async def test_downtime_missed_recorded_once_with_count(tmp_path):
    system = _make_system(data_dir=tmp_path)
    svc = _svc(system=system)
    (tmp_path / "legions" / "p1").mkdir(parents=True)
    # due 3 hours ago on an every-minute cron: many runs missed
    s = _sched(next_run=time.time() - 3 * 3600)
    (tmp_path / "legions" / "p1" / "schedules.json").write_text(json.dumps([s.to_dict()]))
    await svc._load_schedules("p1")
    loaded = svc._schedules["s1"]
    assert loaded.missed_cause == "downtime" and loaded.missed_count >= 170
    svc._append_execution.assert_awaited_once()
    assert svc._append_execution.await_args.args[1].status == "missed"
    assert (await svc.get_health())["problems"][0]["missed_count"] == loaded.missed_count


@pytest.mark.asyncio
async def test_cron_edit_clears_missed_and_auto_resume_excluded():
    svc = _svc()
    s = _sched(missed_at=NOW, missed_cause="downtime", missed_count=2)
    svc._schedules["s1"] = s
    await svc.update_schedule("s1", cron_expression="0 3 * * *")
    assert s.missed_at is None and s.missed_count == 0
    svc._schedules["ar"] = _sched(schedule_id="ar", schedule_type="auto_resume",
                                  last_failure_at=NOW, failure_count=1, last_status="failed")
    health = await svc.get_health()
    assert health["total"] == 1 and health["problems"] == []


@pytest.mark.asyncio
async def test_order_auto_paused_failing_missed():
    svc = _svc()
    svc._schedules["m"] = _sched(schedule_id="m", missed_at=NOW, missed_cause="downtime", missed_count=1)
    svc._schedules["f"] = _sched(schedule_id="f", last_failure_at=NOW, last_failure_message="boom",
                                 failure_count=1, last_status="failed")
    svc._schedules["a"] = _sched(schedule_id="a", status=ScheduleStatus.PAUSED,
                                 paused_reason="failures", last_failure_at=NOW)
    kinds = [p["kind"] for p in (await svc.get_health())["problems"]]
    assert kinds == ["auto_paused", "failing", "missed"]
