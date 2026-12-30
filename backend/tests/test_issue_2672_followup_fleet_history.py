"""Issue #2672 (follow-up history H3): recently closed, actions list and the 7/14/30-day report,
checked by hand against a known data set."""

from datetime import date, datetime, timedelta
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend import followup_report as fr
from backend.analytics.database import AnalyticsDB
from backend.config_manager import AppConfig
from backend.followups import FollowUpService
from backend.routers import followups as router_mod

NOW = datetime(2026, 12, 30, 12, 0).astimezone()


def at(day: int, hour: int = 10, month: int = 12, minute: int = 0) -> str:
    return datetime(2026, month, day, hour, minute).astimezone().isoformat()


def ts(day: int, hour: int = 10, month: int = 12, minute: int = 0) -> float:
    return datetime(2026, month, day, hour, minute).astimezone().timestamp()


def entry(when, actor, frm, to, **extra):
    return {"at": when, "actor": actor, "from": frm, "to": to, "reason": None,
            "turn": None, "run": None, **extra}


def mk(fid, sid, created, source="agent", status="open", closed_at=None, closed_by=None,
       history=(), who=None, direction="you", what=None):
    return {
        "followup_id": fid, "session_id": sid, "direction": direction, "who": who,
        "what": what or f"task {fid}", "why": None, "due": None, "status": status,
        "source": source, "closed_by": closed_by, "close_reason": None, "close_sent": False,
        "created_at": created, "updated_at": created, "closed_at": closed_at,
        "agent_updated": False, "reply": None, "undelivered_reply": None,
        "created_turn": None, "created_run": None, "turn_backfill": True, "revision": 1,
        "history": list(history),
    }


def build(tmp_path, items=(), kept=()):
    svc = FollowUpService(tmp_path / "sessions", None, lambda: NOW)
    for it in items:
        svc._items.setdefault(it["session_id"], []).append(it)
    for sid, its in kept:
        svc._kept[sid] = {"meta": {"session_name": "Gone", "project_id": "p9",
                                   "project_name": "Old project", "deleted_at": at(25)},
                          "items": its}
    names = {"s1": ("One", "p1", "Proj"), "s2": ("Two", "p1", "Proj")}
    svc.name_lookup = lambda sid: names.get(sid)
    return svc


def dataset():
    ia = mk("A", "s1", at(26), closed_at=at(27), closed_by="owner", status="done",
           history=[entry(at(27), "owner", "open", "done")])
    ib = mk("B", "s1", at(20, 9), source="owner", closed_at=at(24, 9), closed_by="agent",
           status="done", history=[entry(at(24, 9), "agent", "open", "done")])
    ic = mk("C", "s2", at(29, 8))
    id_ = mk("D", "s2", at(1), source="owner")
    if_ = mk("F", "s2", at(10), source="owner", status="ignored", closed_at=at(28),
           closed_by="owner", history=[entry(at(28), "owner", "open", "ignored")], who="Dana",
           direction="others")
    ig = mk("G", "s1", at(25, 8), source="owner", status="done", closed_at=at(29, 18),
           closed_by="agent", history=[
               entry(at(26), "owner", "open", "done"), entry(at(27), "owner", "done", "open"),
               entry(at(29, 18), "agent", "open", "done"),
               entry(at(29, 19), "system", "done", "done")])
    ie = mk("E", "s9", at(18), closed_at=at(19), closed_by="owner", status="done",
           history=[entry(at(19), "owner", "open", "done")])
    return ia, ib, ic, id_, if_, ig, ie


@pytest.fixture
def svc(tmp_path):
    ia, ib, ic, id_, if_, ig, ie = dataset()
    return build(tmp_path, [ia, ib, ic, id_, if_, ig], [("s9", [ie])])


@pytest.fixture
async def db(tmp_path):
    d = AnalyticsDB(tmp_path / "a.db")
    await d.initialize()
    await d.execute_write(
        "INSERT OR REPLACE INTO digest_meta (key, value) VALUES ('owner_actions_since', ?)",
        (str(ts(1, month=11)),))
    rows = [
        (ts(30, 2), "s1", "followup_response"), (ts(30, 3), "s1", "followup_response"),
        (ts(28), "s1", "prompt_answered"), (ts(28, 11), "s1", "prompt_answered"),
        (ts(28, 12), "s1", "prompt_answered"), (ts(28), "s2", "turn_started"),
        (ts(24, 0), "s2", "turn_started"),                 # first minute of the period
        (ts(23, 23, minute=59), "s2", "turn_started"),     # last minute before it
        (ts(20), "s9", "followup_response"), (ts(20, 11), "s1", "prompt_answered"),
        (ts(5), "s2", "turn_started"),                      # only inside the 30-day periods
    ]
    for i, (t, sid, cls) in enumerate(rows):
        await d.execute_write(
            "INSERT INTO owner_actions (ts, session_id, class, key) VALUES (?,?,?,?)",
            (t, sid, cls, f"k{i}"))
    yield d
    await d.close()


def client(svc, db):
    app = FastAPI()
    webui = SimpleNamespace(
        service=SimpleNamespace(followups=svc), analytics_db=db,
        tenant_context=SimpleNamespace(load_config=lambda: AppConfig()),
    )
    app.include_router(router_mod.build_router(webui))
    return TestClient(app)


def test_period_boundaries_are_local_days():
    p = fr.Period(date(2026, 12, 30), 7)
    assert p.lo == ts(24, 0) and p.hi == ts(31, 0) and p.prev_lo == ts(17, 0)
    assert p.locate(ts(24, 0)) == 7 and p.locate(ts(23, 23, minute=59)) == 6
    assert p.locate(ts(31, 0)) is None and p.locate(ts(16, 23)) is None


def test_period_across_dst_change_uses_real_midnights():
    p = fr.Period(date(2026, 3, 30), 30)  # spans the spring DST change in many zones
    days = [datetime.fromtimestamp(b).date() for b in p.bounds]
    assert days == [date(2026, 3, 30) - timedelta(days=59) + timedelta(days=i) for i in range(61)]
    assert all(datetime.fromtimestamp(b).time().hour == 0 for b in p.bounds)


async def test_report_7_days_by_hand(svc, db):
    body = client(svc, db).get("/api/followups/report?days=7").json()
    t = body["totals"]
    assert t["completed"] == {"total": 3, "by_owner": 1, "by_agent": 2, "by_system": 0}
    assert t["ignored"] == 1 and t["new"] == 3
    assert t["median_close_seconds"] == 345600  # [1d, 4d, 4d10h]
    assert (t["followup_responses"], t["prompts_answered"], t["turns_started"]) == (2, 3, 2)
    assert t["agent_asked_first"] == pytest.approx(5 / 7)
    pt = body["previous_totals"]
    assert pt["completed"]["total"] == 1 and pt["completed"]["by_owner"] == 1
    assert pt["new"] == 2 and pt["median_close_seconds"] == 86400
    assert (pt["followup_responses"], pt["prompts_answered"], pt["turns_started"]) == (1, 1, 1)
    assert pt["agent_asked_first"] == pytest.approx(2 / 3)
    days = {d["date"]: d for d in body["per_day"]}
    assert len(days) == 7 and list(days)[0] == "2026-12-24" and list(days)[-1] == "2026-12-30"
    assert days["2026-12-24"]["completed_by_agent"] == 1 and days["2026-12-24"]["turn_started"] == 1
    assert days["2026-12-28"]["ignored"] == 1 and days["2026-12-28"]["prompt_answered"] == 3
    assert days["2026-12-29"]["completed"] == 1 and days["2026-12-30"]["followup_response"] == 2
    assert days["2026-12-29"]["new"] == 1 and days["2026-12-26"]["new"] == 1
    # totals equal the sums of the per-day and per-session numbers
    for key, tot in (("completed", 3), ("new", 3), ("ignored", 1), ("followup_response", 2),
                     ("prompt_answered", 3), ("turn_started", 2)):
        assert sum(d[key] for d in body["per_day"]) == tot
    sessions = {s["session_id"]: s for s in body["per_session"]}
    assert sessions["s1"]["prompt_answered"] == 3 and sessions["s1"]["followup_response"] == 2
    assert sessions["s2"]["turn_started"] == 2 and sessions["s1"]["session_name"] == "One"
    for cls, tot in (("followup_response", 2), ("prompt_answered", 3), ("turn_started", 2)):
        assert sum(s[cls] for s in body["per_session"]) == tot
    # items: A has 2 actions (creation + close), G 4 (creation owner, done, reopen, done; system
    # not counted), B 1; C open with 1 action; D no action
    comp = body["completed_with_actions"]
    assert comp["total"] == 3
    assert [(r["followup_id"], r["action_count"]) for r in comp["items"]] == [
        ("G", 4), ("A", 2), ("B", 1)]
    assert [(r["followup_id"], r["action_count"]) for r in body["open_with_actions"]["items"]] == [
        ("C", 1)]
    assert body["open_without_action"] == 1
    assert body["period"]["starts_before_data"] is False
    assert body["previous_period"]["available"] is True


async def test_report_14_and_30_days(svc, db):
    c = client(svc, db)
    b14 = c.get("/api/followups/report?days=14").json()
    t = b14["totals"]
    # current 17..30: A, B, G, E completed; new A, B, C, G, E
    assert t["completed"]["total"] == 4 and t["new"] == 5 and t["ignored"] == 1
    assert t["median_close_seconds"] == statistics_median([86400, 345600, 382800, 86400])
    assert (t["followup_responses"], t["prompts_answered"], t["turns_started"]) == (3, 4, 3)
    assert b14["previous_totals"]["new"] == 1 and b14["previous_totals"]["ignored"] == 0  # F created
    b30 = c.get("/api/followups/report?days=30").json()
    assert b30["totals"]["new"] == 7 and b30["totals"]["turns_started"] == 4
    # recording began Nov 1 10:00, after the previous period's first midnight: not covered
    assert b30["previous_totals"] is None and b30["period"]["starts_before_data"] is False
    assert len(b30["per_day"]) == 30


def statistics_median(values):
    values = sorted(values)
    mid = len(values) // 2
    return values[mid] if len(values) % 2 else (values[mid - 1] + values[mid]) / 2


async def test_partial_data_marks_period_and_hides_previous(svc, db):
    await db.execute_write(
        "UPDATE digest_meta SET value=? WHERE key='owner_actions_since'", (str(ts(26)),))
    body = client(svc, db).get("/api/followups/report?days=7").json()
    assert body["period"]["starts_before_data"] is True
    assert body["previous_period"]["available"] is False and body["previous_totals"] is None
    assert body["data_complete_from"] == ts(26) and body["totals"]["completed"]["total"] == 3


async def test_no_activity_agent_asked_first_is_empty(tmp_path, db):
    await db.execute_write("DELETE FROM owner_actions")
    body = client(build(tmp_path), db).get("/api/followups/report?days=7").json()
    assert body["totals"]["agent_asked_first"] is None
    assert body["totals"]["median_close_seconds"] is None
    assert body["totals"]["completed"]["total"] == 0 and body["open_without_action"] == 0
    assert body["per_session"] == [] and len(body["per_day"]) == 7


async def test_report_validation_and_unavailable(svc, db):
    c = client(svc, db)
    assert c.get("/api/followups/report?days=5").status_code == 422
    assert client(svc, None).get("/api/followups/report").status_code == 503


def test_actions_list_filters_and_paging(svc, db):
    c = client(svc, db)
    body = c.get("/api/followups/actions?days=7").json()
    assert [r["followup_id"] for r in body["followups"]] == ["G", "A", "C", "F", "B"]
    ids = {r["followup_id"] for r in body["followups"]}
    assert ids == {"A", "B", "C", "F", "G"} and body["total"] == 5  # D and E: no action
    assert c.get("/api/followups/actions?days=14").json()["total"] == 6  # E (deleted) joins
    e = [r for r in c.get("/api/followups/actions?days=14").json()["followups"]
         if r["followup_id"] == "E"][0]
    assert e["session_deleted"] is True and e["session_name"] == "Gone"
    assert c.get("/api/followups/actions?status=ignored").json()["total"] == 1
    assert c.get("/api/followups/actions?status=done,open").json()["total"] == 4
    assert c.get("/api/followups/actions?direction=others").json()["total"] == 1
    assert c.get("/api/followups/actions?person=dan").json()["total"] == 1
    assert c.get("/api/followups/actions?session=two").json()["total"] == 2
    assert c.get("/api/followups/actions?project=proj").json()["total"] == 5
    assert c.get("/api/followups/actions?q=TASK C").json()["total"] == 1
    page = c.get("/api/followups/actions?limit=2&offset=2").json()
    assert len(page["followups"]) == 2 and page["total"] == 5
    assert c.get("/api/followups/actions?limit=0").status_code == 422
    assert c.get("/api/followups/actions?order=bogus").status_code == 422
    assert c.get("/api/followups/actions?status=bogus").status_code == 422
    first = body["followups"][0]
    assert first["action_count"] == 4 and "history" not in first


def test_actions_list_order_latest_pages_stably(svc, db):
    c = client(svc, db)
    by_actions = c.get("/api/followups/actions?days=14").json()["followups"]
    latest = c.get("/api/followups/actions?days=14&order=latest").json()["followups"]
    assert {r["followup_id"] for r in latest} == {r["followup_id"] for r in by_actions}
    keys = [(r["last_action_at"], r["action_count"], r["followup_id"]) for r in latest]
    assert keys == sorted(keys, reverse=True)
    paged = []
    for off in range(0, len(latest), 2):
        paged += c.get(f"/api/followups/actions?days=14&order=latest&limit=2&offset={off}").json()["followups"]
    assert [r["followup_id"] for r in paged] == [r["followup_id"] for r in latest]
    assert c.get("/api/followups/actions?days=14&order=actions").json()["followups"] == by_actions


def test_recently_closed(svc, db):
    c = client(svc, db)
    body = c.get("/api/followups/closed").json()  # default keep days = 3: Dec 28..30
    assert body["days"] == 3 and body["keep_days"] == 3
    assert [r["followup_id"] for r in body["followups"]] == ["G", "F"]
    g = body["followups"][0]
    assert g["closed_by"] == "agent" and g["closed_how"] == "agent" and g["sent_to_session"] is False
    wide = c.get("/api/followups/closed?days=14").json()
    assert [r["followup_id"] for r in wide["followups"]] == ["G", "F", "A", "B", "E"]
    assert wide["followups"][-1]["session_deleted"] is True
    assert c.get("/api/followups/closed?days=3&limit=1&offset=1").json()["followups"][0][
        "followup_id"] == "F"
    assert c.get("/api/followups/closed?days=15").status_code == 422


def test_reopened_item_is_not_closed_and_closed_again_counts_once(tmp_path):
    h = [entry(at(26), "owner", "open", "done"), entry(at(27), "owner", "done", "open")]
    reopened = mk("R", "s1", at(25), status="open", history=h)
    again = mk("T", "s1", at(25), status="done", closed_at=at(29), closed_by="owner",
               history=[*h, entry(at(29), "owner", "open", "done")])
    s = build(tmp_path, [reopened, again])
    got = fr.recently_closed(s.iter_records(), ts(24), 50, 0)
    assert [r["followup_id"] for r in got["followups"]] == ["T"]
    side = fr.followup_side(s.iter_records(), fr.Period(date(2026, 12, 30), 7))
    assert sum(d["completed"] for d in side["per_day"]) == 1


def test_config_setting_roundtrip():
    from backend.config_manager import normalize_completed_keep_days

    assert AppConfig().followups.completed_keep_days == 3
    cfg = AppConfig.from_dict({"followups": {"completed_keep_days": 7}})
    assert AppConfig.from_dict(cfg.to_dict()).followups.completed_keep_days == 7
    assert normalize_completed_keep_days(5) == 3 and normalize_completed_keep_days(True) == 3
