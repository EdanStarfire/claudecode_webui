"""Issue #2635 (AG7): follow-up tools for agents."""

import json
import logging
import tempfile
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from backend.followups import FollowUpService
from backend.mcp.followups_mcp_tools import FollowUpsMCPTools
from backend.models.permission_mode import PermissionMode
from backend.permission_service import PermissionService
from backend.session_coordinator import SessionCoordinator
from backend.session_manager import SessionConfig

TODAY = datetime(2026, 12, 28, 10, 0).astimezone()


@pytest.fixture
def env(tmp_path):
    sessions = tmp_path / "sessions"
    for sid in ("s1", "s2"):
        (sessions / sid).mkdir(parents=True)

    async def lookup(sid):
        return SimpleNamespace(is_ephemeral=False) if sid in ("s1", "s2") else None

    svc = FollowUpService(sessions, lookup, lambda: TODAY)
    events = []
    svc.emit = events.append
    return SimpleNamespace(svc=svc, tools=FollowUpsMCPTools(svc), events=events)


def text(res):
    return res["content"][0]["text"]


def payload(res):
    t = text(res)
    return json.loads(t[t.index("\n\n") + 2:])


async def add(env, sid="s1", **kw):
    kw.setdefault("what", "review PR #2420")
    res = await env.tools._add(sid, kw)
    assert not res["is_error"], text(res)
    return payload(res)


# ------------------------------------------------------------------ T1 tools


async def test_add_list_today_and_source(env):
    item = await add(env, why="ready", due="2026-12-30")
    assert item["source"] == "agent" and item["status"] == "open" and item["direction"] == "you"
    res = await env.tools._list("s1", {})
    assert "Today is 2026-12-28." in text(res)
    assert [i["followup_id"] for i in payload(res)] == [item["followup_id"]]
    assert len(env.events) == 1  # the same live event the owner path emits


async def test_add_validation_errors_say_what_to_fix(env):
    for args, needle in [
        ({}, "what"),
        ({"what": "x", "direction": "others"}, "who"),
        ({"what": "x", "direction": "others", "who": "Legal"}, "due"),
        ({"what": "x", "due": "tomorrow"}, "YYYY-MM-DD"),
        ({"what": "x", "direction": "sideways"}, "direction"),
        ({"what": "x" * 501}, "500"),
    ]:
        res = await env.tools._add("s1", args)
        assert res["is_error"] and needle in text(res) and "call again" in text(res), args
    assert not env.events


async def test_waiting_on_others(env):
    item = await add(
        env, what="confirm data residency", direction="others", who="Legal", due="2026-01-05"
    )
    assert item["direction"] == "others" and item["who"] == "Legal"


async def test_update_open_sets_flag_and_history(env):
    item = await add(env)
    res = await env.tools._update(
        "s1", {"followup_id": item["followup_id"], "due": "2026-12-31", "note": "moved"}
    )
    new = payload(res)
    assert new["due"] == "2026-12-31" and new["agent_updated"] is True
    hist = await env.svc.history("s1", item["followup_id"])
    assert hist[-1]["actor"] == "agent" and hist[-1]["reason"] == "moved"


async def test_update_note_only_and_empty(env):
    item = await add(env)
    res = await env.tools._update("s1", {"followup_id": item["followup_id"], "note": "still open"})
    assert not res["is_error"] and payload(res)["agent_updated"] is True
    res = await env.tools._update("s1", {"followup_id": item["followup_id"]})
    assert res["is_error"] and "at least one" in text(res)
    res = await env.tools._update("s1", {"note": "x"})
    assert res["is_error"] and "followup_id" in text(res)


async def test_update_clear_due_and_validation(env):
    item = await add(env, due="2026-12-30")
    res = await env.tools._update("s1", {"followup_id": item["followup_id"], "due": ""})
    assert payload(res)["due"] is None
    res = await env.tools._update(
        "s1", {"followup_id": item["followup_id"], "direction": "others"}
    )
    assert res["is_error"] and "who" in text(res)


async def test_update_snoozed_returns_to_open(env):
    item = await add(env, due="2026-12-30")
    fid = item["followup_id"]
    await env.svc.snooze("s1", fid, actor="owner", until="2026-12-30")
    res = await env.tools._update("s1", {"followup_id": fid, "note": "PR changed"})
    assert payload(res)["status"] == "open" and payload(res)["agent_updated"] is True


async def test_update_ignored_stays_ignored_with_flag(env):
    fid = (await add(env))["followup_id"]
    await env.svc.ignore("s1", fid, actor="owner", reason="not needed")
    res = await env.tools._update("s1", {"followup_id": fid, "what": "review PR #2421"})
    new = payload(res)
    assert new["status"] == "ignored" and new["agent_updated"] is True
    assert new["what"] == "review PR #2421"
    assert [i["followup_id"] for i in env.svc.list_fleet()] == [fid]


async def test_update_done_refused_names_closer_and_reason(env):
    fid = (await add(env))["followup_id"]
    await env.svc.complete("s1", fid, actor="owner", reason="merged by me")
    before = await env.svc.get("s1", fid)
    res = await env.tools._update("s1", {"followup_id": fid, "note": "x"})
    assert res["is_error"] and "owner" in text(res) and "merged by me" in text(res)
    assert await env.svc.get("s1", fid) == before


async def test_update_replied_not_blocked(env):
    fid = (await add(env))["followup_id"]
    env.svc._find("s1", fid)["status"] = "replied"  # AG9 owns the transition into it
    res = await env.tools._update("s1", {"followup_id": fid, "note": "thanks"})
    assert not res["is_error"] and payload(res)["status"] == "open"  # an update returns it (AG9)
    env.svc._find("s1", fid)["status"] = "replied"
    res = await env.tools._close("s1", {"followup_id": fid, "reason": "answered"})
    assert not res["is_error"] and payload(res)["status"] == "done"


async def test_close_every_status(env):
    # open
    fid = (await add(env))["followup_id"]
    res = await env.tools._close("s1", {"followup_id": fid, "reason": "PR merged"})
    done = payload(res)
    assert done["status"] == "done" and done["closed_by"] == "agent"
    assert done["close_reason"] == "PR merged"
    # again by the agent: no change, no new event
    n = len(env.events)
    res = await env.tools._close("s1", {"followup_id": fid})
    assert not res["is_error"] and "nothing changed" in text(res) and len(env.events) == n
    # snoozed
    fid = (await add(env, due="2026-12-30"))["followup_id"]
    await env.svc.snooze("s1", fid, actor="owner", until="2026-12-30")
    assert payload(await env.tools._close("s1", {"followup_id": fid}))["status"] == "done"
    # owner-done and owner-ignored: refused with who/why
    fid = (await add(env))["followup_id"]
    await env.svc.complete("s1", fid, actor="owner", reason="did it")
    res = await env.tools._close("s1", {"followup_id": fid})
    assert res["is_error"] and "owner" in text(res) and "did it" in text(res)
    fid = (await add(env))["followup_id"]
    await env.svc.ignore("s1", fid, actor="owner", reason="noise")
    res = await env.tools._close("s1", {"followup_id": fid})
    assert res["is_error"] and "noise" in text(res)
    assert (await env.svc.get("s1", fid))["status"] == "ignored"


async def test_list_closed_option_shows_closer_and_reason(env):
    a = (await add(env, what="a"))["followup_id"]
    b = (await add(env, what="b"))["followup_id"]
    await env.svc.complete("s1", a, actor="owner", reason="did it")
    open_only = payload(await env.tools._list("s1", {}))
    assert [i["followup_id"] for i in open_only] == [b]
    with_closed = payload(await env.tools._list("s1", {"include_closed": True}))
    closed = next(i for i in with_closed if i["followup_id"] == a)
    assert closed["closed_by"] == "owner" and closed["close_reason"] == "did it"
    assert closed["closed_at"]


# ------------------------------------------------------------------ T2 isolation


async def test_isolation_between_sessions(env):
    mine = (await add(env, "s1"))["followup_id"]
    other = (await add(env, "s2", what="other"))["followup_id"]
    assert [i["followup_id"] for i in payload(await env.tools._list("s1", {"include_closed": True}))] == [mine]
    unknown = await env.tools._update("s1", {"followup_id": "no-such-id", "note": "x"})
    for call in (
        env.tools._update("s1", {"followup_id": other, "note": "x"}),
        env.tools._close("s1", {"followup_id": other}),
    ):
        res = await call
        assert res["is_error"] and text(res) == text(unknown)
    closed_unknown = await env.tools._close("s1", {"followup_id": "no-such-id"})
    assert text(closed_unknown) == text(unknown)
    assert (await env.svc.get("s2", other))["status"] == "open"
    assert (await env.svc.get("s2", other))["agent_updated"] is False


# ------------------------------------------------------------------ T4 concurrency


async def test_owner_close_then_agent_update_one_clear_result(env):
    fid = (await add(env))["followup_id"]
    await env.svc.complete("s1", fid, actor="owner", reason="done by me")
    res = await env.tools._update("s1", {"followup_id": fid, "note": "x"})
    assert res["is_error"] and "owner" in text(res)
    hist = await env.svc.history("s1", fid)
    assert [(h["actor"], h["to"]) for h in hist] == [("owner", "done")]


async def test_agent_update_then_owner_close_both_in_history(env):
    import asyncio

    fid = (await add(env))["followup_id"]
    r_update, r_close = await asyncio.gather(
        env.tools._update("s1", {"followup_id": fid, "note": "new date"}),
        env.svc.complete("s1", fid, actor="owner", reason="enough"),
    )
    assert not r_update["is_error"]
    hist = await env.svc.history("s1", fid)
    assert [h["actor"] for h in hist] == ["agent", "owner"]
    assert (await env.svc.get("s1", fid))["status"] == "done"


# ------------------------------------------------------------------ AC9, AC11


async def test_descriptions_carry_the_guidance():
    server = FollowUpsMCPTools(Mock()).create_mcp_server_for_session("s1")
    entry = server["instance"].get_request_handler("tools/list")
    tools = {t.name: t.description for t in (await entry.handler(None, None)).tools}
    assert set(tools) == {"list_followups", "add_followup", "update_followup", "close_followup"}
    for desc in tools.values():
        for needle in ("one item per distinct", "non-blocking", "Do NOT record", "answered now",
                       "work you will do", "today's date"):
            assert needle in desc, needle
    assert "WAITING ON OTHERS" in tools["add_followup"]
    assert "duplicate" in tools["add_followup"] and "BEFORE adding" in tools["list_followups"]
    assert "resolved" in tools["close_followup"]


async def test_no_followup_text_in_logs(env, caplog):
    caplog.set_level(logging.DEBUG)
    secret = "zzz-secret-ask-text"
    fid = (await add(env, what=secret, why=secret))["followup_id"]
    await env.tools._update("s1", {"followup_id": fid, "note": secret})
    await env.tools._update("s1", {"followup_id": "nope", "note": secret})
    await env.tools._close("s1", {"followup_id": fid, "reason": secret})
    assert secret not in caplog.text


# ------------------------------------------------------------------ T3 no prompts


@pytest.mark.parametrize("mode", list(PermissionMode))
@pytest.mark.parametrize("tool", ["list_followups", "add_followup", "update_followup", "close_followup"])
async def test_permission_callback_never_prompts(mode, tool):
    coord = Mock()
    coord.session_manager.get_session_info = AsyncMock(
        return_value=SimpleNamespace(current_permission_mode=mode, is_ephemeral=False)
    )
    svc = PermissionService(coordinator=coord, session_queues={})
    svc.request_decision = AsyncMock(side_effect=AssertionError("prompted"))
    cb = svc.create_permission_callback("s1")
    assert await cb(f"mcp__followups__{tool}", {}, None) == {"behavior": "allow"}
    assert not svc.pending_permissions
    svc.request_decision.assert_not_called()


# ------------------------------------------------------------------ AC8, AC12 launch


@pytest.fixture
async def coordinator():
    with tempfile.TemporaryDirectory() as tmp:
        coord = SessionCoordinator(Path(tmp))
        await coord.initialize()
        yield coord
        await coord.cleanup()


async def _launch(coordinator, ephemeral):
    project = await coordinator.project_manager.create_project(
        name="P", working_directory="/test/project"
    )
    sid = "11111111-1111-1111-1111-111111111111"
    await coordinator.create_session(
        session_id=sid, project_id=project.project_id, config=SessionConfig()
    )
    info = await coordinator.session_manager.get_session_info(sid)
    info.is_ephemeral = ephemeral
    sdk = AsyncMock()
    sdk.start.return_value = True
    sdk.is_running.return_value = False
    factory = Mock(return_value=sdk)
    coordinator.set_sdk_factory(factory)
    await coordinator.start_session(sid)
    return factory.call_args.kwargs


async def test_launch_attaches_and_auto_allows(coordinator):
    kw = await _launch(coordinator, ephemeral=False)
    assert "followups" in kw["mcp_servers"] and "links" in kw["mcp_servers"]
    allowed = kw["config"].allowed_tools
    assert "mcp__followups" in allowed and "mcp__links" in allowed


async def test_launch_ephemeral_gets_no_followup_tools(coordinator):
    kw = await _launch(coordinator, ephemeral=True)
    assert "followups" not in kw["mcp_servers"]
    assert "mcp__followups" not in kw["config"].allowed_tools
    assert "links" in kw["mcp_servers"]
