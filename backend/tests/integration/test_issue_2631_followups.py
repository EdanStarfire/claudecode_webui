"""Issue #2631 (AG6): follow-up rules, storage, REST and events."""

import asyncio
import json
from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest

from backend.followups import FollowUpError, FollowUpService, snooze_return_at


class Clock:
    def __init__(self, now):
        self.now = now

    def __call__(self):
        return self.now


@pytest.fixture
def env(tmp_path):
    sessions = tmp_path / "sessions"
    for sid in ("s1", "s2", "eph"):
        (sessions / sid).mkdir(parents=True)
    known = {"s1": False, "s2": False, "eph": True}

    async def lookup(sid):
        return SimpleNamespace(is_ephemeral=known[sid]) if sid in known else None

    clock = Clock(datetime(2026, 12, 28, 10, 0).astimezone())
    svc = FollowUpService(sessions, lookup, clock)
    events = []
    svc.emit = events.append
    return SimpleNamespace(svc=svc, clock=clock, events=events, sessions=sessions)


async def mk(env, sid="s1", **kw):
    kw.setdefault("what", "check it")
    return await env.svc.create(sid, actor="owner", **kw)


async def test_validation(env):
    for kw, field in [
        ({"what": "  "}, "what"),
        ({"what": "x" * 501}, "what"),
        ({"direction": "others", "due": "2026-12-30"}, "who"),
        ({"direction": "others", "who": "Dana"}, "due"),
        ({"due": "2026-12-30T10:00"}, "due"),
        ({"due": "2026-02-30"}, "due"),
        ({"why": "x" * 2001}, "why"),
        ({"who": "x" * 201}, "who"),
    ]:
        with pytest.raises(FollowUpError) as ei:
            await mk(env, **kw)
        assert ei.value.code == "validation" and ei.value.field == field
        assert field in str(ei.value)
    with pytest.raises(FollowUpError) as ei:
        await mk(env, "ghost")
    assert ei.value.code == "session_not_found"
    with pytest.raises(FollowUpError) as ei:
        await mk(env, "eph")
    assert ei.value.code == "ephemeral_session"
    assert not env.events
    item = await mk(env, what="<b>x</b>", due="2026-12-20")  # overdue and markup are stored
    assert item["what"] == "<b>x</b>" and item["status"] == "open" and item["source"] == "owner"


async def test_lifecycle_matrix(env):
    s = env.svc
    ops = {
        "done": lambda i: s.complete("s1", i, actor="owner", reason="r"),
        "ignore": lambda i: s.ignore("s1", i, actor="owner"),
        "snooze": lambda i: s.snooze("s1", i, actor="owner", until="2026-12-31"),
        "pre_snooze": lambda i: s.snooze("s1", i, actor="owner", until="2026-12-30"),
        "reopen": lambda i: s.reopen("s1", i, actor="owner"),
    }
    reach = {
        "open": [],
        "snoozed": ["pre_snooze"],
        "done": ["done"],
        "ignored": ["ignore"],
    }
    # expected (status after, changed) or None = refused
    table = {
        "open": {"done": ("done", True), "ignore": ("ignored", True),
                 "snooze": ("snoozed", True), "reopen": ("open", False)},
        "snoozed": {"done": ("done", True), "ignore": ("ignored", True),
                    "snooze": ("snoozed", True), "reopen": ("open", True)},
        "done": {"done": ("done", False), "ignore": None, "snooze": None,
                 "reopen": ("open", True)},
        "ignored": {"done": None, "ignore": ("ignored", False), "snooze": None,
                    "reopen": ("open", True)},
    }
    for start, row in table.items():
        for op, expected in row.items():
            item = await mk(env, due="2026-12-29")
            fid = item["followup_id"]
            for step in reach[start]:
                await ops[step](fid)
            before = (await s.history("s1", fid), env.svc._find("s1", fid)["revision"])
            n_events = len(env.events)
            if expected is None:
                with pytest.raises(FollowUpError) as ei:
                    await ops[op](fid)
                assert ei.value.code == "invalid_transition"
                assert len(env.events) == n_events
                assert (await s.history("s1", fid), s._find("s1", fid)["revision"]) == before
                continue
            res, changed = await ops[op](fid)
            assert (res["status"], changed) == expected, (start, op)
            assert len(env.events) == n_events + (1 if changed else 0)
            assert len(await s.history("s1", fid)) == len(before[0]) + (1 if changed else 0)
    # snoozed re-snooze to the same date is a no-op; replied cannot be snoozed
    item = await mk(env, due="2026-12-29")
    await s.snooze("s1", item["followup_id"], actor="owner", until="2026-12-31")
    _, changed = await s.snooze("s1", item["followup_id"], actor="owner", until="2026-12-31")
    assert not changed
    s._find("s1", item["followup_id"])["status"] = "replied"
    with pytest.raises(FollowUpError):
        await s.snooze("s1", item["followup_id"], actor="owner", until="2027-01-02")
    res, _ = await s.complete("s1", item["followup_id"], actor="owner")
    assert res["status"] == "done" and res["closed_by"] == "owner"


async def test_history_fields_and_close_details(env):
    item = await mk(env)
    fid = item["followup_id"]
    res, _ = await env.svc.ignore("s1", fid, actor="owner", reason="not needed")
    assert res["close_reason"] == "not needed" and res["closed_at"]
    hist = await env.svc.history("s1", fid)
    assert [(h["from"], h["to"], h["actor"], h["reason"]) for h in hist] == [
        ("open", "ignored", "owner", "not needed")
    ]
    res, _ = await env.svc.reopen("s1", fid, actor="owner")
    assert res["closed_at"] is None and res["close_reason"] is None
    assert len(await env.svc.history("s1", fid)) == 2
    closed = await env.svc.list_closed("s1")
    assert closed["total"] == 0


async def test_snooze_rules(env):
    s = env.svc
    nodue = await mk(env)
    for bad in ("2026-12-28", "2026-12-01", "tomorrow"):
        item = await mk(env, due="2026-12-29")
        with pytest.raises(FollowUpError) as ei:
            await s.snooze("s1", item["followup_id"], actor="owner", until=bad)
        assert ei.value.field == "until"
    with pytest.raises(FollowUpError) as ei:
        await s.snooze("s1", nodue["followup_id"], actor="owner", until="2026-12-30")
    assert ei.value.field == "until"


async def test_snooze_return_once_and_after_downtime(env):
    s = env.svc
    item = await mk(env, due="2026-12-29")
    fid = item["followup_id"]
    await s.snooze("s1", fid, actor="owner", until="2026-12-30")
    env.events.clear()
    assert await s.sweep_snoozes() == []
    env.clock.now = snooze_return_at(datetime(2026, 12, 30).date()) - timedelta(minutes=1)
    assert await s.sweep_snoozes() == []
    # "server was down" over the moment: first sweep after start returns it, once
    env.clock.now = snooze_return_at(datetime(2026, 12, 30).date()) + timedelta(days=2)
    restarted = FollowUpService(env.sessions, None, env.clock)
    restarted.emit = env.events.append
    assert await restarted.sweep_snoozes() == [fid]
    assert await restarted.sweep_snoozes() == []
    assert len(env.events) == 1 and env.events[0]["followup"]["status"] == "open"
    hist = await restarted.history("s1", fid)
    assert hist[-1]["actor"] == "system" and hist[-1]["reason"] == "snooze_expired"
    assert env.events[0]["followup"]["due"] == "2026-12-30"


async def test_edit_rules(env):
    s = env.svc
    item = await mk(env, due="2026-12-29")
    fid = item["followup_id"]
    with pytest.raises(FollowUpError) as ei:
        await s.edit("s1", fid, actor="owner", changes={"direction": "others"})
    assert ei.value.field == "who"
    res, changed = await s.edit(
        "s1", fid, actor="owner", changes={"direction": "others", "who": "Dana"}
    )
    assert changed and res["direction"] == "others"
    _, changed = await s.edit("s1", fid, actor="owner", changes={"who": "Dana"})
    assert not changed
    with pytest.raises(FollowUpError):
        await s.edit("s1", fid, actor="owner", changes={"due": None})
    with pytest.raises(FollowUpError) as ei:
        await s.edit("s1", fid, actor="owner", changes={"source": "agent"})
    assert ei.value.field == "source"
    # clearing the due date of a snoozed "you" item reopens it
    other = await mk(env, due="2026-12-29")
    await s.snooze("s1", other["followup_id"], actor="owner", until="2026-12-31")
    res, _ = await s.edit("s1", other["followup_id"], actor="owner", changes={"due": None})
    assert res["status"] == "open" and res["due"] is None
    assert (await s.history("s1", other["followup_id"]))[-1]["reason"] == "due_cleared"
    # editing a closed item is refused
    await s.complete("s1", fid, actor="owner")
    with pytest.raises(FollowUpError) as ei:
        await s.edit("s1", fid, actor="owner", changes={"what": "z"})
    assert ei.value.code == "invalid_transition"


async def test_concurrency_and_revision(env):
    s = env.svc
    item = await mk(env, due="2026-12-29")
    fid = item["followup_id"]
    results = await asyncio.gather(
        s.complete("s1", fid, actor="owner"),
        s.ignore("s1", fid, actor="owner"),
        return_exceptions=True,
    )
    assert sum(isinstance(r, FollowUpError) for r in results) == 1
    assert len(await s.history("s1", fid)) == 1
    other = await mk(env)
    with pytest.raises(FollowUpError) as ei:
        await s.edit("s1", other["followup_id"], actor="owner", changes={"what": "a"},
                     expected_revision=99)
    assert ei.value.code == "revision_conflict"
    # two edits of different fields both survive
    await asyncio.gather(
        s.edit("s1", other["followup_id"], actor="owner", changes={"what": "A"}),
        s.edit("s1", other["followup_id"], actor="owner", changes={"why": "B"}),
    )
    cur = s._find("s1", other["followup_id"])
    assert (cur["what"], cur["why"]) == ("A", "B")


async def test_agent_flag_and_fleet(env):
    s = env.svc
    a = await s.create("s1", actor="agent", what="agent item")
    assert a["source"] == "agent"
    done = await mk(env)
    await s.complete("s1", done["followup_id"], actor="owner")
    ign = await mk(env, "s2")
    await s.ignore("s2", ign["followup_id"], actor="owner")
    ids = {i["followup_id"] for i in s.list_fleet()}
    assert ids == {a["followup_id"]}
    s._find("s2", ign["followup_id"])["agent_updated"] = True
    fleet = s.list_fleet()
    assert {i["followup_id"] for i in fleet} == {a["followup_id"], ign["followup_id"]}
    assert all("history" not in i and i["session_id"] for i in fleet)
    await s.reopen("s2", ign["followup_id"], actor="owner")
    assert s._find("s2", ign["followup_id"])["agent_updated"] is False


async def test_persistence_and_damaged_file(env, caplog):
    s = env.svc
    item = await mk(env, what="secret text", due="2026-12-29")
    await s.snooze("s1", item["followup_id"], actor="owner", until="2026-12-31")
    keep = await mk(env, "s2")
    again = FollowUpService(env.sessions, None, env.clock)
    got = {i["followup_id"]: i for i in again.list_fleet()}
    assert got[item["followup_id"]]["status"] == "snoozed"
    assert len(await again.history("s1", item["followup_id"])) == 1
    # unknown fields survive a rewrite
    path = env.sessions / "s1" / "followups.json"
    doc = json.loads(path.read_text())
    doc["items"][0]["x_future"] = {"queue_id": "q"}
    path.write_text(json.dumps(doc))
    svc2 = FollowUpService(env.sessions, None, env.clock)
    await svc2.reopen("s1", item["followup_id"], actor="owner")
    assert json.loads(path.read_text())["items"][0]["x_future"] == {"queue_id": "q"}
    # truncated file: only that session is affected
    path.write_text('{"version": 1, "items": [{"what": "secret te')
    with caplog.at_level("WARNING"):
        broken = FollowUpService(env.sessions, None, env.clock)
    assert {i["followup_id"] for i in broken.list_fleet()} == {keep["followup_id"]}
    assert len(list((env.sessions / "s1").glob("followups.corrupt-*.json"))) == 1
    assert "secret" not in caplog.text and any(r.levelname == "WARNING" for r in caplog.records)


async def test_closed_pagination(env):
    s = env.svc
    for n in range(5):
        i = await mk(env, what=f"w{n}")
        env.clock.now += timedelta(seconds=1)
        await s.complete("s1", i["followup_id"], actor="owner")
    page = await s.list_closed("s1", limit=2, offset=0)
    assert page["total"] == 5 and [i["what"] for i in page["followups"]] == ["w4", "w3"]


# ---------------------------------------------------------------- REST + events + delete


async def test_rest_flow_events_and_delete(api_integration_env):
    env = api_integration_env
    c = env["client"]
    coord = env["coordinator"]
    p = await env["create_test_project"]("P")
    s1 = (await env["create_test_session"](p["project_id"], "s1"))["session_id"]
    eph = (await env["create_test_session"](p["project_id"], "eph"))["session_id"]
    coord.session_manager._active_sessions[eph].is_ephemeral = True
    q = env["webui"].ui_queue
    start = q.current_cursor

    base = f"/api/sessions/{s1}/followups"
    r = await c.post(base, json={"what": "check", "due": "2099-01-01"})
    assert r.status_code == 200
    fid = r.json()["followup"]["followup_id"]
    assert (await c.post(base, json={"what": " "})).status_code == 422
    r = await c.post(base, json={"what": "x", "direction": "others"})
    assert r.status_code == 422 and r.json()["detail"]["field"] == "who"
    assert (await c.post(f"/api/sessions/{eph}/followups", json={"what": "x"})).status_code == 409
    assert (await c.post("/api/sessions/ghost/followups", json={"what": "x"})).status_code == 404

    r = await c.patch(f"{base}/{fid}", json={"why": "because", "expected_revision": 1})
    assert r.json()["followup"]["why"] == "because" and r.json()["changed"]
    r = await c.patch(f"{base}/{fid}", json={"why": "z", "expected_revision": 1})
    assert r.status_code == 409 and r.json()["detail"]["code"] == "revision_conflict"
    r = await c.post(f"{base}/{fid}/snooze", json={"until": "2099-02-01"})
    assert r.json()["followup"]["status"] == "snoozed"
    r = await c.post(f"{base}/{fid}/done", json={"reason": "ok"})
    assert r.json()["followup"]["status"] == "done"
    r = await c.post(f"{base}/{fid}/done", json={})
    assert r.status_code == 200 and r.json()["changed"] is False
    assert (await c.post(f"{base}/{fid}/ignore", json={})).status_code == 409
    events, _, _ = q.events_since(start)
    fu = [e for e in events if e["type"] == "followup_updated"]
    # create, edit, snooze, done; refusals, conflicts and no-ops emit nothing
    assert [e["data"]["followup"]["status"] for e in fu] == ["open", "open", "snoozed", "done"]

    r = await c.get(f"{base}/closed")
    assert r.json()["total"] == 1
    r = await c.get(f"{base}/{fid}/history")
    assert [h["to"] for h in r.json()["history"]] == ["snoozed", "done"]
    assert (await c.get(f"{base}/nope/history")).status_code == 404
    fleet_body = (await c.get("/api/followups")).json()
    assert fleet_body["followups"] == []
    assert len(fleet_body["today"]) == 10 and isinstance(fleet_body["utc_offset_minutes"], int)
    await c.post(f"{base}/{fid}/reopen", json={})
    fleet = (await c.get("/api/followups")).json()["followups"]
    assert [f["followup_id"] for f in fleet] == [fid] and fleet[0]["session_id"] == s1

    result = await coord.delete_session(s1)
    assert result["success"]
    assert (await c.get("/api/followups")).json()["followups"] == []


async def test_fleet_scale_reads_no_history(tmp_path):
    sessions = tmp_path / "sessions"

    async def lookup(sid):
        return SimpleNamespace(is_ephemeral=False)

    svc = FollowUpService(sessions, lookup)
    for n in range(100):
        (sessions / f"s{n}").mkdir(parents=True)
        for k in range(5):
            await svc.create(f"s{n}", actor="owner", what=f"w{k}")
    reloaded = FollowUpService(sessions)  # no lookup: nothing but followups.json is read
    assert len(reloaded.list_fleet()) == 500


async def test_edit_text_of_snoozed_item_due_today_not_refused(env):
    item = await mk(env, due="2026-12-29")
    await env.svc.snooze("s1", item["followup_id"], actor="owner", until="2026-12-30")
    env.clock.now = datetime(2026, 12, 30, 7, 0).astimezone()  # due date reached, before 08:00
    res, changed = await env.svc.edit(
        "s1", item["followup_id"], actor="owner", changes={"what": "new"}
    )
    assert changed and res["status"] == "snoozed"
