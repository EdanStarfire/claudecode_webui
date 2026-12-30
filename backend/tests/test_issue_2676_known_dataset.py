"""Issue #2676 (H7): the known follow-up data set of `followup_history_demo.py --known` has the hand-counted numbers of
`KNOWN_RULES`, and the independent oracle (`followup_report_oracle.py`, raw files only) agrees with the real report code."""

import asyncio
from datetime import date

import pytest

from backend.analytics.database import AnalyticsDB
from backend.followup_report import Period, build_report, followup_side, owner_action_counts
from backend.followups import FollowUpService
from backend.tests import followup_history_demo, followup_report_oracle

# [new, completed, by owner, by agent, ignored, responses, turns, prompts] counted by hand from KNOWN_RULES
HAND = {7: (17, 12, 9, 3, 2, 7, 17, 3), 14: (31, 21, 16, 5, 5, 14, 35, 5), 30: (63, 42, 32, 10, 10, 30, 75, 10)}


@pytest.fixture(scope="module")
def known(tmp_path_factory):
    data_dir = tmp_path_factory.mktemp("fhk")
    asyncio.run(followup_history_demo.seed(data_dir, 20, False, known=True))
    return data_dir


@pytest.mark.parametrize("days", [7, 14, 30])
def test_report_equals_hand_count_and_oracle(known, days):
    async def real():
        db = AnalyticsDB(known / "analytics.db")
        await db.initialize()
        try:
            svc = FollowUpService(known / "sessions")
            svc._load_kept_all()
            period = Period(date.today(), days)
            per_day, per_session = await owner_action_counts(db, period)
            side = followup_side(svc.iter_records(), period)
            return build_report(side, per_day, per_session, period, 0.0, lambda sid: {
                "session_name": None, "project_id": None, "project_name": None, "deleted": False})
        finally:
            await db.close()

    t = asyncio.run(real())["totals"]
    got = (t["new"], t["completed"]["total"], t["completed"]["by_owner"], t["completed"]["by_agent"], t["ignored"],
           t["followup_responses"], t["turns_started"], t["prompts_answered"])
    assert got == HAND[days]
    exp = followup_report_oracle.expected(known, days, date.today(), 0.0)["period"]
    assert (exp["new"], exp["done"], exp["by_owner"], exp["by_agent"], exp["ignored"], exp["fr"], exp["ts"], exp["pa"]) == HAND[days]
    assert t["median_close_seconds"] == exp["median"] == 18000
