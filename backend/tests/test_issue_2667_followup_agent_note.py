"""Issue #2667: the latest agent note is exposed on every follow-up payload."""

import json
from datetime import datetime
from types import SimpleNamespace

import pytest

from backend.followups import MAX_REASON, FollowUpService, public_item
from backend.mcp.followups_mcp_tools import FollowUpsMCPTools

TODAY = datetime(2026, 12, 28, 10, 0).astimezone()


@pytest.fixture
def env(tmp_path):
    sessions = tmp_path / "sessions"
    (sessions / "s1").mkdir(parents=True)

    async def lookup(sid):
        return SimpleNamespace(is_ephemeral=False)

    svc = FollowUpService(sessions, lookup, lambda: TODAY)
    events = []
    svc.emit = events.append
    return SimpleNamespace(svc=svc, tools=FollowUpsMCPTools(svc), events=events)


def payload(res):
    t = res["content"][0]["text"]
    return json.loads(t[t.index("\n\n") + 2:])


async def make(env):
    item = await env.svc.create("s1", actor="agent", what="review PR", direction="you", due="2026-12-30")
    return item["followup_id"]


async def test_issue_2667_never_updated_has_no_note(env):
    fid = await make(env)
    assert (await env.svc.get("s1", fid))["agent_note"] is None
    assert env.svc.list_fleet()[0]["agent_note"] is None
    assert payload(await env.tools._list("s1", {}))[0]["agent_note"] is None


async def test_issue_2667_latest_note_on_fleet_event_and_list(env):
    fid = await make(env)
    await env.svc.agent_update("s1", fid, changes={}, note="first")
    item, _ = await env.svc.agent_update("s1", fid, changes={}, note="vendor answers Friday")
    assert item["agent_note"]["text"] == "vendor answers Friday" and item["agent_note"]["at"]
    assert "history" not in item
    assert env.svc.list_fleet()[0]["agent_note"]["text"] == "vendor answers Friday"
    assert env.events[-1]["followup"]["agent_note"]["text"] == "vendor answers Friday"
    listed = payload(await env.tools._list("s1", {}))
    assert listed[0]["agent_note"]["text"] == "vendor answers Friday"


async def test_issue_2667_snoozed_returned_to_open_keeps_note(env):
    fid = await make(env)
    await env.svc.snooze("s1", fid, actor="owner", until="2026-12-30")
    item, _ = await env.svc.agent_update("s1", fid, changes={}, note="new date")
    assert item["status"] == "open" and item["agent_note"]["text"] == "new date"


async def test_issue_2667_note_less_return_to_open_is_not_a_note(env):
    fid = await make(env)
    await env.svc.snooze("s1", fid, actor="owner", until="2026-12-30")
    item, _ = await env.svc.agent_update("s1", fid, changes={"what": "review PR 2"})
    assert item["status"] == "open" and item["agent_note"] is None


async def test_issue_2667_ignored_but_updated_and_closed_items(env):
    fid = await make(env)
    await env.svc.ignore("s1", fid, actor="owner", reason="not needed")
    item, _ = await env.svc.agent_update("s1", fid, changes={}, note="still relevant")
    assert item["status"] == "ignored" and item["agent_note"]["text"] == "still relevant"
    assert env.svc.list_fleet()[0]["agent_note"]["text"] == "still relevant"
    closed = payload(await env.tools._list("s1", {"include_closed": True}))
    assert closed[0]["agent_note"]["text"] == "still relevant"


async def test_issue_2667_owner_reasons_and_closes_are_not_notes(env):
    fid = await make(env)
    await env.svc.agent_update("s1", fid, changes={}, note="agent said")
    await env.svc.complete("s1", fid, actor="owner", reason="owner reason")
    item = await env.svc.get("s1", fid)
    assert item["agent_note"]["text"] == "agent said" and item["close_reason"] == "owner reason"


async def test_issue_2667_old_item_derives_from_history_and_is_capped(env):
    fid = await make(env)
    raw = env.svc._find("s1", fid)
    raw["history"].append({
        "at": "2026-12-01T10:00:00+00:00", "actor": "agent", "from": "open", "to": "open",
        "reason": "x" * (MAX_REASON + 50), "update": True,
    })
    note = public_item(raw)["agent_note"]
    assert len(note["text"]) == MAX_REASON and note["at"] == "2026-12-01T10:00:00+00:00"
