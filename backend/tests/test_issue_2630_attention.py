"""Issue #2630 (At a Glance AG3): fleet attention data — prompts, errors, unread headlines — in
one memory-only request plus the ``attention_changed`` event."""

from __future__ import annotations

import asyncio
import json
import time
from unittest.mock import patch

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from backend.attention import AttentionService
from backend.permission_service import PermissionService
from backend.routers import attention as attention_router
from backend.session_config import SessionConfig
from backend.session_manager import SessionManager, SessionState
from backend.tests.test_history_turns import (
    SID,
    Clock,
    assistant,
    build,
    error_record,
    interrupt,
    result,
    simple_turn,
    user,
)
from backend.tests.test_permission_service_session_grouping import (
    _make_context,
    _make_coordinator,
    _make_tool_call,
)

SECRET = "ZXQ-SECRET-HEADLINE-4417"


async def make_sm(tmp_path, *names):
    sm = SessionManager(tmp_path)
    await sm.initialize()
    for name in names:
        await sm.create_session(
            session_id=name, config=SessionConfig(working_directory=str(tmp_path)), name=name
        )
    return sm


def make_unread(sm, sid, count=1):
    info = sm.peek_session(sid)
    info.finished_turn_count, info.read_up_to = count, count - 1
    info.last_counted_result_id = f"r{count}"
    return info


def with_events(service):
    events: list[dict] = []
    service.emitter = events.append
    return events


@pytest.fixture(autouse=True)
def _real_permission_models(monkeypatch):
    import backend.models.messages as models
    import backend.permission_service as ps

    for name in ("PermissionInfo", "PermissionRequestMessage", "PermissionResponseMessage"):
        monkeypatch.setattr(ps, name, getattr(models, name))


async def settle(pred, tries=50):
    for _ in range(tries):
        if pred():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("condition not reached")


def prompt_env(sm):
    coord = _make_coordinator()
    coord.attention = AttentionService(sm)
    svc = PermissionService(coordinator=coord, session_queues={})
    return coord, svc, with_events(coord.attention)


# ------------------------------------------------------------------ T1 / T2 prompts


async def test_prompt_lifecycle_answered_denied_cancelled_abandoned(tmp_path):
    sm = await make_sm(tmp_path, "s1")
    coord, svc, events = prompt_env(sm)
    for name, inp in (("Bash", {"command": f"echo {SECRET}\nrm -rf x"}), ("Read", {"file_path": "/a"})):
        coord._tool_calls[name] = _make_tool_call("s1", name, inp)
    cb = svc.create_permission_callback("s1")
    t_bash = asyncio.create_task(cb("Bash", {"command": f"echo {SECRET}\nrm -rf x"}, _make_context("Bash")))
    await settle(lambda: svc.open_permission_count("s1") == 1)
    entry = coord.attention.entry_for(sm.peek_session("s1"))
    [p] = entry["prompts"]
    assert p["kind"] == "permission" and p["tool"] == "Bash"
    assert p["summary"] == f"Wants to run Bash: echo {SECRET}"  # first line only, headline rule
    assert "\n" not in p["summary"] and p["raised_at"]
    assert "input" not in p
    first_raised = p["raised_at"]

    t_read = asyncio.create_task(cb("Read", {"file_path": "/a"}, _make_context("Read")))
    await settle(lambda: svc.open_permission_count("s1") == 2)
    assert len(coord.attention.entry_for(sm.peek_session("s1"))["prompts"]) == 2

    rid = next(r for r in svc.pending_by_session["s1"]
               if coord.attention._prompts["s1"][r]["tool"] == "Read")
    assert svc.resolve(rid, {"behavior": "deny"})
    await t_read
    [left] = coord.attention.entry_for(sm.peek_session("s1"))["prompts"]
    assert left["tool"] == "Bash" and left["raised_at"] == first_raised  # T2
    assert events[-1]["reason"] == "prompt_denied"
    assert [e["reason"] for e in events].count("prompt_raised") == 2

    await svc.deny_for_session("s1")
    await t_bash
    assert events[-1]["reason"] == "prompt_cancelled"
    assert events[-1]["attention"] is None
    assert coord.attention.open_prompt_count("s1") == 0


async def test_answered_question_and_session_stop_abandon(tmp_path):
    sm = await make_sm(tmp_path, "s1")
    coord, svc, events = prompt_env(sm)
    q = {"questions": [{"question": "Which\nbranch?", "options": []}, {"question": "b"}]}
    coord._tool_calls["AskUserQuestion"] = _make_tool_call("s1", "AskUserQuestion", q)
    cb = svc.create_permission_callback("s1")
    task = asyncio.create_task(cb("AskUserQuestion", q, _make_context("AskUserQuestion")))
    await settle(lambda: svc.open_permission_count("s1") == 1)
    [p] = coord.attention.entry_for(sm.peek_session("s1"))["prompts"]
    assert p["kind"] == "question" and p["summary"] == "Which branch? (+1 more)"
    svc.cleanup_pending_for_session("s1")  # session stopped / restarted
    await task
    assert events[-1]["reason"] == "prompt_abandoned"
    assert coord.attention.entry_for(sm.peek_session("s1")) is None  # nothing left behind


async def test_relay_prompt_kind_and_allow(tmp_path):
    sm = await make_sm(tmp_path, "s1")
    svc = AttentionService(sm)
    events = with_events(svc)
    svc.prompt_raised("s1", "r1", "mcp__relay_slack__post", {"text": "hi"}, relay=True)
    [p] = svc.entry_for(sm.peek_session("s1"))["prompts"]
    assert p["kind"] == "relay" and p["tool"] == "mcp__relay_slack__post"
    svc.prompt_closed("s1", "r1", "answered")
    svc.prompt_closed("s1", "r1", "answered")  # idempotent: reported once
    assert [e["reason"] for e in events] == ["prompt_raised", "prompt_answered"]


# ------------------------------------------------------------------ T3 errors


async def test_error_time_persists_is_replaced_and_cleared(tmp_path):
    sm = await make_sm(tmp_path, "s1")
    svc = AttentionService(sm)
    assert await sm.transition_to_error("s1", "first\nfailure")
    first = svc.entry_for(sm.peek_session("s1"))["error"]
    assert first["message"] == "first failure" and first["at_known"] and first["at"]

    sm2 = SessionManager(tmp_path)  # server restart
    await sm2.initialize()
    assert sm2.peek_session("s1").state == SessionState.ERROR
    assert AttentionService(sm2).entry_for(sm2.peek_session("s1"))["error"]["at"] == first["at"]

    await asyncio.sleep(0.01)
    assert await sm2.transition_to_error("s1", "second")
    second = AttentionService(sm2).entry_for(sm2.peek_session("s1"))["error"]
    assert second["at"] > first["at"] and second["message"] == "second"

    await sm2._update_session_state("s1", SessionState.TERMINATED)
    assert sm2.peek_session("s1").error_at is None
    assert AttentionService(sm2).entry_for(sm2.peek_session("s1")) is None


async def test_pre_upgrade_error_has_no_invented_time(tmp_path):
    sm = await make_sm(tmp_path, "s1")
    await sm.transition_to_error("s1", "old failure")
    state_file = tmp_path / "sessions" / "s1" / "state.json"
    data = json.loads(state_file.read_text())
    data.pop("error_at")
    data.pop("finished_headline")
    state_file.write_text(json.dumps(data))
    sm2 = SessionManager(tmp_path)
    await sm2.initialize()
    error = AttentionService(sm2).entry_for(sm2.peek_session("s1"))["error"]
    assert error["at"] is None and error["at_known"] is False and error["message"] == "old failure"


async def test_error_events_and_payload_has_no_config(tmp_path):
    sm = await make_sm(tmp_path, "s1")
    svc = AttentionService(sm)
    events = with_events(svc)
    await sm.transition_to_error("s1", "boom")
    svc.on_state_changed("s1")
    await sm._update_session_state("s1", SessionState.TERMINATED)
    svc.on_state_changed("s1")
    assert [e["reason"] for e in events] == ["error_entered", "error_cleared"]
    assert events[0]["attention"]["error"]["message"] == "boom" and events[1]["attention"] is None
    assert "config" not in json.dumps(events[0])


# ------------------------------------------------------------------ T4 headlines


@pytest.mark.parametrize("kind", ["done", "error_result", "error_record", "interrupted", "no_text"])
async def test_stored_headline_equals_turns_api(tmp_path, kind):
    c = Clock()
    base = simple_turn(1, c, "Earlier answer.")
    if kind == "done":
        tail = simple_turn(2, c, f"Fixed it. {SECRET} was removed.")
    elif kind == "error_result":
        tail = [user(2, c), result(2, c, is_error=True, errors=["Rate limited\nretry"], subtype="error_during_execution")]
    elif kind == "error_record":
        tail = [user(2, c), error_record(2, c, "kaput")]
    elif kind == "interrupted":
        tail = [user(2, c), assistant(2, c, "partial work in progress"), interrupt(2, c)]
    else:
        tail = [user(2, c), result(2, c)]
    coordinator, _ = await build(tmp_path, base + tail)
    api = (await coordinator.get_session_turns(SID, limit=1, view="headlines"))["turns"][0]
    found = await coordinator.latest_turn_headline(SID)
    assert found["headline"] == api["headline"]
    assert found["finished_at"] == api["ended_at"]
    assert found["turn"] == api["number"] and found["trigger"] == api["trigger"]


async def test_record_turn_finished_stores_and_reports(tmp_path):
    sm = await make_sm(tmp_path, "s1")
    info = make_unread(sm, "s1", 2)
    calls = []

    async def reader(sid):
        calls.append(sid)
        return {"headline": {"text": "All done", "rule": "short_message"}, "finished_at": 1_800_000_000.0}

    svc = AttentionService(sm, headline_reader=reader)
    events = with_events(svc)
    before = svc.entry_for(info)["unread"]
    assert before["headline"] is None and before["headline_missing"] is True
    assert await svc.record_turn_finished("s1")
    unread = svc.entry_for(info)["unread"]
    assert unread["headline"] == {"text": "All done", "rule": "short_message"}
    assert unread["headline_missing"] is False and unread["finished_at"]
    assert events[-1]["reason"] == "headline_changed"
    sm2 = SessionManager(tmp_path)  # survives a restart
    await sm2.initialize()
    assert AttentionService(sm2).entry_for(sm2.peek_session("s1"))["unread"]["headline"]["text"] == "All done"
    # the next finished turn invalidates it until recomputed
    info.finished_turn_count, info.last_counted_result_id = 3, "r3"
    assert svc.entry_for(info)["unread"]["headline_missing"] is True


async def test_unread_part_carries_turn_and_trigger_and_catch_up_refills_old_rows(tmp_path):
    sm = await make_sm(tmp_path, "s1")
    info = make_unread(sm, "s1", 2)

    async def reader(sid):
        return {"headline": {"text": "Done", "rule": "short_message"}, "finished_at": None,
                "turn": 2, "trigger": "followup_reply"}

    svc = AttentionService(sm, headline_reader=reader)
    assert svc.entry_for(info)["unread"]["trigger"] is None  # unknown until stored
    assert await svc.record_turn_finished("s1")
    unread = svc.entry_for(info)["unread"]
    assert unread["trigger"] == "followup_reply" and unread["latest_turn"] == 2
    # a headline stored before the trigger was kept is read once more by the catch-up
    del info.finished_headline["trigger"]
    svc.start_catch_up()
    await svc._catch_up_task
    assert svc.entry_for(info)["unread"]["trigger"] == "followup_reply"


async def test_read_state_change_event_and_new_turn_keeps_headline_of_finished(tmp_path):
    sm = await make_sm(tmp_path, "s1")
    make_unread(sm, "s1")
    svc = AttentionService(sm)
    events = with_events(svc)
    svc.on_metadata_changed("s1")
    assert events[-1]["reason"] == "read_state_changed" and events[-1]["attention"]["unread"]
    sm.peek_session("s1").read_up_to = 1
    svc.on_metadata_changed("s1")
    assert events[-1]["attention"] is None
    svc.on_metadata_changed("s1")
    assert len(events) == 2  # unchanged entries are not re-reported


# ------------------------------------------------------------------ T5 upgrade / T6 scale


async def test_catch_up_is_bounded_and_request_never_waits(tmp_path):
    names = [f"s{i}" for i in range(6)]
    sm = await make_sm(tmp_path, *names)
    for n in names[:4]:
        make_unread(sm, n)
    gate = asyncio.Event()
    seen = []

    async def reader(sid):
        seen.append(sid)
        await gate.wait()
        return {"headline": {"text": f"h-{sid}", "rule": "short_message"}, "finished_at": None}

    svc = AttentionService(sm, headline_reader=reader)
    svc.start_catch_up()
    snapshot = svc.build_all()  # returns while the catch-up is blocked on history
    assert [e["unread"]["headline_missing"] for e in snapshot["sessions"]] == [True] * 4
    gate.set()
    await svc._catch_up_task
    done = {e["session_id"]: e for e in svc.build_all()["sessions"]}
    assert sorted(done) == names[:4]
    assert all(not e["unread"]["headline_missing"] for e in done.values())
    assert sorted(seen) == names[:4]  # only unread sessions


async def test_request_reads_no_history_and_carries_no_config_100_sessions(tmp_path):
    names = [f"s{i:03d}" for i in range(100)]
    sm = await make_sm(tmp_path, *names)
    for n in names[:30]:
        info = make_unread(sm, n)
        info.finished_headline = {
            "text": "x" * 500, "rule": "sentence", "finished_at": 1.0, "turn": 1, "result_id": "r1",
        }
    svc = AttentionService(sm)
    for n in names[30:40]:
        svc.prompt_raised(n, f"req-{n}", "Bash", {"command": "ls " + "a" * 5000})
    app = FastAPI()

    class Web:
        service = type("S", (), {"get_attention": staticmethod(svc.build_all)})()

    app.include_router(attention_router.build_router(Web()))
    with patch("backend.message_history_reader.FileMessageHistoryReader.__init__",
               side_effect=AssertionError("history read")):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as client:
            started = time.perf_counter()
            resp = await client.get("/api/attention")
            elapsed = time.perf_counter() - started
    assert resp.status_code == 200 and resp.headers["cache-control"] == "no-store"
    body = resp.json()
    assert len(body["sessions"]) == 40
    assert elapsed < 1.0 and len(resp.content) < 100_000
    text = resp.text
    for forbidden in ("config", "links", "secret", "working_directory", "command"):
        assert forbidden not in text
    unread = [e for e in body["sessions"] if e["unread"]]
    assert len(unread) == 30 and all(len(e["unread"]["headline"]["text"]) <= 200 for e in unread)


async def test_ephemeral_sessions_are_left_out(tmp_path):
    sm = await make_sm(tmp_path, "s1")
    info = make_unread(sm, "s1")
    info.is_ephemeral = True
    svc = AttentionService(sm)
    assert svc.entry_for(info) is None
    assert svc.build_all()["sessions"] == []


async def test_delete_and_reset_events_and_no_text_in_logs(tmp_path, caplog):
    caplog.set_level("DEBUG")
    sm = await make_sm(tmp_path, "s1")
    info = make_unread(sm, "s1")
    info.finished_headline = {"text": SECRET, "rule": "x", "finished_at": 1.0, "turn": 1, "result_id": "r1"}
    svc = AttentionService(sm)
    events = with_events(svc)
    svc.prompt_raised("s1", "r1", "Bash", {"command": f"echo {SECRET}"})
    await svc.on_session_reset("s1")
    assert events[-1]["reason"] == "session_reset"
    assert events[-1]["attention"]["unread"]["headline_missing"] is True  # headline dropped
    svc.on_session_deleted("s1")
    assert events[-1] == {"session_id": "s1", "reason": "session_deleted", "attention": None}
    assert SECRET not in caplog.text
