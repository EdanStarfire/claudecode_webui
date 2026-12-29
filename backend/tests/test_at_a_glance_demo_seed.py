"""Issue #2640: the At a Glance acceptance seed (backend/tests/at_a_glance_demo.py) produces the data set it
promises, and the real readers (attention rules, schedule health rules, follow-up service, digest query) agree
with the numbers it reports."""

import asyncio
import json

import pytest

from backend.analytics.database import AnalyticsDB
from backend.analytics.digest_query import compute_digest
from backend.config_manager import PricingConfig
from backend.followups import FollowUpService
from backend.legion.scheduler_service import SchedulerService
from backend.models.schedule_models import Schedule
from backend.session_manager import SessionManager, is_unread
from backend.tests import at_a_glance_demo


@pytest.fixture(scope="module")
def seeded(tmp_path_factory):
    data_dir = tmp_path_factory.mktemp("aag")
    return data_dir, asyncio.run(at_a_glance_demo.seed(data_dir))


def test_session_counts(seeded):
    data_dir, expected = seeded

    async def load():
        sm = SessionManager(data_dir)
        await sm.initialize()
        return await sm.list_sessions()

    sessions = asyncio.run(load())
    listed = [s for s in sessions if not s.is_ephemeral]
    assert len(listed) == expected["sessions"] == 100
    assert sum(is_unread(s.finished_turn_count, s.read_up_to) for s in listed) == 40
    assert sum(s.state.value == "error" for s in listed) == 6
    assert sum((s.name or "").startswith("prompt-") for s in listed) == 20
    assert sum(1 for s in sessions if s.is_ephemeral) == 2


def test_followups_and_digest_counts(seeded):
    data_dir, expected = seeded
    service = FollowUpService(data_dir / "sessions")
    items = [i for sid in service._items for i in service._items[sid]]
    assert len(items) == 300
    by_status: dict[str, int] = {}
    for i in items:
        by_status[i["status"]] = by_status.get(i["status"], 0) + 1
    assert by_status == expected["followup_status"]
    assert {i["direction"] for i in items} == {"you", "others"}

    async def digest():
        db = AnalyticsDB(data_dir / "analytics.db")
        await db.initialize()
        try:
            return await compute_digest(db, PricingConfig(), service.digest_counts())
        finally:
            await db.close()

    got = asyncio.run(digest())
    want = expected["digest"]
    assert got["turns_to_review"] == want["turns_to_review"]
    assert got["turns_to_review_complete"] is True
    assert got["sessions_waited"] == want["sessions_waited"]
    assert got["errors"] == want["errors"]
    assert got["followups_due"] == want["followups_due"]
    assert got["new_asks"] == want["new_asks"]
    assert got["spend"]["turns"] == want["spend_turns"]
    assert got["spend"]["usd"] == pytest.approx(want["spend_usd"], abs=1e-6)


def test_schedule_health_kinds(seeded):
    data_dir, expected = seeded
    files = list((data_dir / "legions").glob("*/schedules.json"))
    assert len(files) == 1
    schedules = [Schedule.from_dict(d) for d in json.loads(files[0].read_text())]
    counted = [s for s in schedules if s.schedule_type != "auto_resume"]
    assert len(counted) == expected["schedule_total"]
    kinds: dict[str, int] = {}
    for s in counted:
        problem = SchedulerService._classify(s)
        if problem:
            kinds[problem[0]] = kinds.get(problem[0], 0) + 1
    # a missed-while-down schedule is recorded by the scheduler when the Backend loads it, so it is not classified yet
    assert kinds == {"auto_paused": 2, "failing": 2, "missed": 5}
    assert expected["schedule_problems"] == {"auto_paused": 2, "failing": 2, "missed": 6}


def test_seed_refuses_a_used_data_dir(seeded):
    data_dir, _ = seeded
    with pytest.raises(SystemExit):
        asyncio.run(at_a_glance_demo.seed(data_dir))
