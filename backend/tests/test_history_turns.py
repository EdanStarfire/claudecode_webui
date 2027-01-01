"""Issue #2459 (Portfolio P10): the per-session turns API — status / headline / tool calls /
pending prompts / final message / resources / links per turn, paging and cost bounds, error
mapping and the no-content-in-logs rule."""

from __future__ import annotations

import asyncio
import json
import logging
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from backend.history_index import HistoryIndexBuildingError
from backend.session_query import TurnsBusyError

SID = "turns-session"
T0 = 1_800_000_000.0
SECRET = "ZXQ-SECRET-PAYLOAD-7731"  # must never reach a log line


class Clock:
    def __init__(self, t=T0):
        self.t = t

    def tick(self, dt=1.0):
        self.t += dt
        return self.t


def user(n, clock, text=None, **meta):
    rec = {"type": "user", "timestamp": clock.tick(), "session_id": SID, "message_id": f"u{n}",
           "content": text or f"prompt {n}"}
    if meta:
        rec["metadata"] = meta
    return rec


def carrier(n, clock):
    return {"type": "user", "timestamp": clock.tick(0.1), "session_id": SID,
            "message_id": f"c{n}", "content": "Tool results: 1 results",
            "metadata": {"has_tool_results": True, "tool_results": []}}


def assistant(n, clock, text="reply", **meta):
    return {"type": "assistant", "timestamp": clock.tick(0.1), "session_id": SID,
            "message_id": f"a{n}", "content": text,
            "metadata": {"tool_uses": [], "has_tool_uses": False, **meta}}


def result(n, clock, is_error=False, errors=None, subtype="success"):
    return {"type": "result", "timestamp": clock.tick(0.1), "session_id": SID,
            "message_id": f"r{n}", "content": "Conversation success",
            "metadata": {"subtype": subtype, "is_error": is_error, "errors": errors}}


def error_record(n, clock, text="boom"):
    return {"type": "error", "timestamp": clock.tick(0.1), "session_id": SID,
            "message_id": f"e{n}", "content": text, "metadata": {"error": text}}


def interrupt(n, clock):
    return {"type": "system", "subtype": "interrupt", "timestamp": clock.tick(0.1),
            "session_id": SID, "message_id": f"i{n}", "content": "Interrupted"}


def system(n, clock, subtype):
    return {"type": "system", "subtype": subtype, "timestamp": clock.tick(0.1),
            "session_id": SID, "message_id": f"s{n}", "content": subtype}


def tool(tid, name, tool_input, clock, status="completed", **extra):
    ts = clock.tick(0.1)
    rec = {"type": "tool_call", "timestamp": ts, "session_id": SID, "message_id": f"tc-{tid}-{status}",
           "tool_use_id": tid, "name": name, "input": tool_input, "status": status,
           "created_at": ts, "requires_permission": False}
    if status == "completed":
        rec["completed_at"] = ts
        rec["result"] = "R" * 50
    rec.update(extra)
    return rec


def awaiting(tid, name, tool_input, clock, request_id="req-1", **perm):
    return tool(tid, name, tool_input, clock, status="awaiting_permission", request_id=request_id,
                requires_permission=True,
                permission={"message": f"Allow {name}?", "suggestions": [{"type": "addRules"}],
                            "risk_level": "high", **perm})


def simple_turn(n, clock, text="all done", resolved_tools=()):
    out = [user(n, clock), assistant(f"{n}a", clock, "Assistant response", has_tool_uses=True)]
    out += [tool(t, "Read", {"file_path": f"/x/{t}.py"}, clock) for t in resolved_tools]
    out += [carrier(n, clock), assistant(f"{n}b", clock, text), result(n, clock)]
    return out


async def build(tmp_path, records, *, sid=SID):
    import backend.session_coordinator as sc_module
    from backend.session_coordinator import SessionCoordinator

    coordinator = SessionCoordinator(data_dir=tmp_path)
    session_dir = tmp_path / "sessions" / sid
    session_dir.mkdir(parents=True, exist_ok=True)
    storage = sc_module.DataStorageManager(session_dir)
    await storage.initialize()
    coordinator._apply_history_index_feed(storage, sid)
    for rec in records:
        await storage.append_message(dict(rec))
    coordinator._storage_managers[sid] = storage
    return coordinator, storage


async def turns(coordinator, **params):
    return await coordinator.get_session_turns(SID, **params)


# ------------------------------------------------------------------ pure helpers


# ------------------------------------------------------------------ edge turns


@pytest.mark.asyncio
async def test_basic_done_turns_newest_first_with_fields(tmp_path):
    c = Clock()
    records = simple_turn(1, c, "First answer.", ("t1", "t2")) + simple_turn(2, c, "Second answer.")
    coordinator, _ = await build(tmp_path, records)
    page = await turns(coordinator, limit=10)
    assert page["schema_version"] == 1 and page["total_turns"] == 2 and page["latest_turn"] == 2
    assert [t["number"] for t in page["turns"]] == [2, 1]
    newest, oldest = page["turns"]
    assert newest["status"] == "done" and newest["ended_by"] == "result"
    assert newest["headline"] == {"text": "Second answer.", "rule": "short_message"}
    assert newest["trigger"] == "user" and newest["message_id"] == "u2"
    assert newest["cursor"].startswith("b:")
    assert oldest["final_message"]["text"] == "First answer."
    assert [tc["tool_use_id"] for tc in oldest["tool_calls"]] == ["t1", "t2"]
    assert oldest["tool_calls"][0]["summary"] == "/x/t1.py"
    assert "input" not in oldest["tool_calls"][0] and "result" not in oldest["tool_calls"][0]
    assert oldest["duration_s"] > 0 and oldest["ended_at"] > oldest["started_at"]
    assert page["leading_unprompted_segments"] == 0 and page["has_more_before"] is False


@pytest.mark.asyncio
async def test_no_turns_and_assistant_only_file(tmp_path):
    coordinator, _ = await build(tmp_path, [])
    page = await turns(coordinator)
    assert page["turns"] == [] and page["total_turns"] == 0 and page["next_before"] is None
    c = Clock()
    coordinator, _ = await build(tmp_path / "b", [assistant(1, c), result(1, c)])
    page = await turns(coordinator)
    assert page["turns"] == [] and page["leading_unprompted_segments"] == 1


@pytest.mark.asyncio
async def test_interrupted_error_and_result_is_error(tmp_path):
    c = Clock()
    records = (
        [user(1, c), assistant("1a", c, "partial"), interrupt(1, c)]
        + [user(2, c), assistant("2a", c, "x"), result(2, c, is_error=True, errors=["Bad key\nmore"])]
        + [user(3, c), error_record(3, c, "Connection lost")]
        + [user(4, c), result(4, c, subtype="error_during_execution")]
    )
    coordinator, _ = await build(tmp_path, records)
    page = await turns(coordinator, limit=10)
    by = {t["number"]: t for t in page["turns"]}
    assert (by[1]["status"], by[1]["ended_by"]) == ("interrupted", "interrupt")
    assert (by[2]["status"], by[2]["ended_by"]) == ("error", "result")
    assert by[2]["headline"] == {"text": "Bad key", "rule": "error"}
    assert (by[3]["status"], by[3]["ended_by"]) == ("error", "error")
    assert by[3]["headline"]["text"] == "Connection lost"
    assert by[4]["status"] == "error"


@pytest.mark.asyncio
async def test_compaction_continuation_is_not_a_turn_and_queued_message_is(tmp_path):
    c = Clock()
    cont = {"type": "user", "timestamp": c.tick(), "message_id": "cont",
            "content": "This session is being continued from a previous conversation that ran out"}
    records = [user(1, c), assistant(1, c, "a"), user(2, c, "queued while busy"), cont,
               assistant(2, c, "later"), result(1, c)]
    coordinator, _ = await build(tmp_path, records)
    page = await turns(coordinator, limit=10)
    assert [t["message_id"] for t in page["turns"]] == ["u2", "u1"]
    first = page["turns"][1]
    assert (first["status"], first["ended_by"], first["continued_in"]) == ("continued", "next_turn", 2)
    assert page["turns"][0]["status"] == "done" and page["turns"][0]["continued_in"] is None


@pytest.mark.asyncio
async def test_non_latest_turn_without_terminal_is_continued_with_trigger_text_headline(tmp_path):
    c = Clock()
    records = [user(1, c), assistant("1", c, "Assistant response", has_tool_uses=True),
               user(2, c), assistant(2, c, "ok"), result(2, c)]
    coordinator, _ = await build(tmp_path, records)
    page = await turns(coordinator, limit=10)
    old = page["turns"][1]
    assert old["status"] == "continued" and old["ended_by"] == "next_turn"
    assert old["continued_in"] == 2 and old["final_message"] is None
    assert old["headline"] == {"text": "prompt 1", "rule": "trigger_text"}


@pytest.mark.asyncio
async def test_boundary_ends_turn_unless_a_result_precedes_it(tmp_path):
    c = Clock()
    died = [user(1, c), assistant(1, c, "working"), system(1, c, "client_launched")]
    done_then_restart = [user(2, c), assistant(2, c, "fine"), result(2, c),
                         system(2, c, "client_launched")]
    coordinator, _ = await build(tmp_path, died + done_then_restart + [user(3, c)])
    page = await turns(coordinator, limit=10)
    by = {t["number"]: t for t in page["turns"]}
    assert (by[1]["status"], by[1]["ended_by"]) == ("interrupted", "boundary")
    assert (by[2]["status"], by[2]["ended_by"]) == ("done", "result")
    assert by[3]["status"] == "running" and by[3]["ended_at"] is None and by[3]["duration_s"] is None


@pytest.mark.asyncio
async def test_turn_in_progress_does_not_read_a_torn_trailing_line(tmp_path):
    c = Clock()
    coordinator, storage = await build(tmp_path, [user(1, c), assistant(1, c, "thinking aloud")])
    with open(storage.messages_file, "ab") as f:  # a partial write in progress
        f.write(b'{"type": "assistant", "content": "' + SECRET.encode())
    coordinator._session_query.drop_history_index(SID)
    page = await turns(coordinator)
    turn = page["turns"][0]
    assert turn["status"] == "running" and turn["ended_at"] is None
    assert turn["final_message"]["text"] == "thinking aloud"
    assert turn["as_of_offset"] < storage.messages_file.stat().st_size
    assert SECRET not in json.dumps(page)


@pytest.mark.asyncio
async def test_unprompted_tail_after_last_user_belongs_to_latest_turn(tmp_path):
    c = Clock()
    records = simple_turn(1, c, "Prompted answer.") + [
        assistant("bg", c, "Background task finished: 3 files."), result("bg", c)]
    coordinator, _ = await build(tmp_path, records)
    turn = (await turns(coordinator))["turns"][0]
    assert turn["final_message"]["text"] == "Background task finished: 3 files."
    assert turn["segments"] == 2 and turn["unprompted_segments"] == 1
    # an unprompted segment still running re-opens the turn
    coordinator, _ = await build(tmp_path / "b", simple_turn(1, c) + [assistant("bg2", c, "more")])
    assert (await turns(coordinator))["turns"][0]["status"] == "running"


@pytest.mark.asyncio
async def test_leading_unprompted_records_belong_to_no_turn(tmp_path):
    c = Clock()
    records = [assistant("l1", c), result("l1", c), assistant("l2", c), result("l2", c)]
    records += simple_turn(1, c)
    coordinator, _ = await build(tmp_path, records)
    page = await turns(coordinator)
    assert page["leading_unprompted_segments"] == 2 and page["total_turns"] == 1
    assert page["turns"][0]["segments"] == 1


@pytest.mark.asyncio
async def test_subagent_text_and_placeholder_never_become_the_final_message(tmp_path):
    c = Clock()
    sub = assistant("s", c, "SUBAGENT TEXT", parent_tool_use_id="toolu_parent")
    records = [user(1, c), assistant("real", c, "Real answer."), sub,
               assistant("ph", c, "Assistant response", has_thinking=True), result(1, c)]
    coordinator, _ = await build(tmp_path, records)
    turn = (await turns(coordinator))["turns"][0]
    assert turn["final_message"]["text"] == "Real answer."


@pytest.mark.asyncio
async def test_final_message_capped_at_code_point_boundary(tmp_path):
    c = Clock()
    text = ("para one\n\n" + "é" * 30) * 3000
    coordinator, _ = await build(tmp_path, [user(1, c), assistant(1, c, text), result(1, c)])
    fm = (await turns(coordinator))["turns"][0]["final_message"]
    assert fm["truncated"] is True and fm["total_chars"] == len(text) and len(fm["text"]) <= 64_000
    assert text.startswith(fm["text"])


@pytest.mark.asyncio
async def test_trigger_per_source_from_stored_metadata(tmp_path):
    c = Clock()
    records = []
    metas = [{}, {"comm": {"from_display_name": "Dev"}}, {"schedule_id": "s", "schedule_name": "N"},
             {"queue": {"queue_id": "q"}}, {"relay_inbound": {"mode": "monitor"}}]
    for i, m in enumerate(metas, 1):
        records += [user(i, c, **m), assistant(i, c, "ok"), result(i, c)]
    coordinator, _ = await build(tmp_path, records)
    page = await turns(coordinator, limit=10)
    got = {t["number"]: (t["trigger"], t["trigger_detail"]) for t in page["turns"]}
    assert got == {1: ("user", None), 2: ("comm", "Dev"), 3: ("schedule", "N"),
                   4: ("queue", None), 5: ("comm", "relay:monitor")}


@pytest.mark.asyncio
async def test_issue_2613_turn_carries_queue_id(tmp_path):
    c = Clock()
    metas = [{}, {"queue": {"queue_id": "q-own"}},
             {"queue": {"queue_id": "q-sched", "schedule_id": "s", "schedule_name": "N"}}]
    records = []
    for i, m in enumerate(metas, 1):
        records += [user(i, c, **m), assistant(i, c, "ok"), result(i, c)]
    coordinator, _ = await build(tmp_path, records)
    for view in ("full", "headlines"):
        page = await turns(coordinator, limit=10, view=view)
        got = {t["number"]: t["queue_id"] for t in page["turns"]}
        assert got == {1: None, 2: "q-own", 3: "q-sched"}


# ------------------------------------------------------------------ starting message (issue #2511)


ATTACH_SEP = "\n\n---\nAttached files (use Read tool to access, or embed via markdown URL):\n"


@pytest.mark.asyncio
async def test_starting_message_per_trigger_type(tmp_path):
    c = Clock()
    comm_meta = {"comm": {"from_display_name": "Dev", "from_minion_id": "m1", "comm_type": "task",
                          "summary": "Fix it", "content": "Please fix **bug**"}}
    specs = [
        ("plain prompt", {}),
        ("**Task from Minion #Dev:** Fix it\n\nPlease fix **bug**\n\n---\nAlways send...", comm_meta),
        ("run nightly", {"schedule_id": "s", "schedule_name": "Nightly"}),
        ("queued text", {"queue": {"queue_id": "q"}}),
        ("\U0001F4E5 Slack instruction from the owner\n\nbody", {"relay_inbound": {"kind": "instruction"}}),
    ]
    records = []
    for i, (text, meta) in enumerate(specs, 1):
        records += [user(i, c, text, **meta), assistant(i, c, "ok"), result(i, c)]
    coordinator, _ = await build(tmp_path, records)
    page = await turns(coordinator, limit=10)
    got = {t["number"]: t["starting_message"] for t in page["turns"]}
    assert got[1]["text"] == "plain prompt" and got[1]["source"] == "user" and got[1]["sender"] is None
    assert got[1]["message_id"] == "u1" and got[1]["timestamp"] > T0
    assert got[1]["truncated"] is False and got[1]["total_chars"] == len("plain prompt")
    assert got[1]["attachments"] == [] and got[1]["attachments_count"] == 0
    assert got[2]["source"] == "comm" and got[2]["text"] == "Please fix **bug**"
    assert got[2]["sender"] == {"name": "Dev", "minion_id": "m1"}
    assert got[2]["comm_type"] == "task" and got[2]["comm_summary"] == "Fix it"
    assert got[3]["source"] == "schedule" and got[3]["schedule_name"] == "Nightly"
    assert got[4]["source"] == "queue" and got[4]["queued"] is True
    assert got[5]["slack"] == {"kind": "instruction"} and got[5]["text"].startswith("\U0001F4E5 Slack")


@pytest.mark.asyncio
async def test_starting_message_cap_attachments_and_empty_text(tmp_path):
    c = Clock()
    long_text = "x" * 70_000
    block = ATTACH_SEP + "- shot.png (12.0 KB): /p/shot.png\n  Resource ID: abc\n- notes.txt (1.0 KB): /p/notes.txt"
    structured = [{"filename": "a.pdf", "stored_path": "/secret/a.pdf", "resource_id": "rid1"}]
    records = [
        user(1, c, long_text), assistant(1, c), result(1, c),
        user(2, c, "look" + block), assistant(2, c), result(2, c),
        user(3, c, "", attachments=structured), assistant(3, c), result(3, c),
    ]
    coordinator, _ = await build(tmp_path, records)
    page = await turns(coordinator, limit=10)
    got = {t["number"]: t["starting_message"] for t in page["turns"]}
    assert got[1]["truncated"] is True and got[1]["total_chars"] == 70_000 and len(got[1]["text"]) <= 64_000
    assert got[2]["text"] == "look" and got[2]["attachments_count"] == 2
    assert [a["name"] for a in got[2]["attachments"]] == ["shot.png", "notes.txt"]
    assert got[2]["attachments"][0]["is_image"] is True and got[2]["attachments"][1]["type"] == "text/plain"
    assert got[3]["attachments_count"] == 1 and got[3]["attachments"][0]["resource_id"] == "rid1"
    assert "stored_path" not in str(got[3]) and "/secret" not in str(got[3])


@pytest.mark.asyncio
async def test_starting_message_headlines_unchanged_and_leading_records_ignored(tmp_path):
    c = Clock()
    records = [assistant("l1", c), result("l1", c)] + simple_turn(1, c, "done")
    coordinator, _ = await build(tmp_path, records)
    page = await turns(coordinator, view="headlines")
    assert "starting_message" not in page["turns"][0]
    full = (await turns(coordinator))["turns"][0]
    assert full["starting_message"]["message_id"] == "u1"
    assert full["starting_message"]["text"] == "prompt 1"


# ------------------------------------------------------------------ tool calls


@pytest.mark.asyncio
async def test_tool_calls_last_record_wins_failed_and_subagent_flags(tmp_path):
    c = Clock()
    records = [user(1, c), tool("t1", "Bash", {"command": "ls"}, c, status="pending"),
               tool("t1", "Bash", {"command": "ls"}, c, status="completed"),
               tool("t2", "Bash", {"command": "false"}, c, status="failed", error="exit 1"),
               tool("t3", "Read", {"file_path": "/s.py"}, c, parent_tool_use_id="toolu_agent"),
               assistant(1, c, "done"), result(1, c)]
    coordinator, _ = await build(tmp_path, records)
    calls = (await turns(coordinator))["turns"][0]["tool_calls"]
    assert [(t["tool_use_id"], t["status"], t["is_error"]) for t in calls] == [
        ("t1", "completed", False), ("t2", "failed", True), ("t3", "completed", False)]
    assert calls[2]["subagent"] is True and calls[2]["parent_tool_use_id"] == "toolu_agent"


@pytest.mark.asyncio
async def test_tool_call_cap_reports_total_and_truncation(tmp_path):
    c = Clock()
    records = [user(1, c)] + [tool(f"t{i}", "Read", {"file_path": f"/f{i}"}, c) for i in range(230)]
    records += [assistant(1, c, "x"), result(1, c)]
    coordinator, _ = await build(tmp_path, records)
    turn = (await turns(coordinator))["turns"][0]
    assert len(turn["tool_calls"]) == 200 and turn["tool_calls_total"] == 230
    assert turn["tool_calls_truncated"] is True


@pytest.mark.asyncio
async def test_links_from_register_link_calls_last_write_per_label(tmp_path):
    c = Clock()
    records = [user(1, c),
               tool("l1", "mcp__links__register_link", {"label": "PR", "url": "http://a"}, c),
               tool("l2", "mcp__links__register_link", {"label": "PR", "url": "http://b"}, c),
               tool("l3", "mcp__links__register_link", {"label": "Docs", "url": "http://d"}, c),
               tool("r1", "mcp__resources__register_resource", {"file_path": "/x"}, c),
               assistant(1, c, "ok"), result(1, c)]
    coordinator, _ = await build(tmp_path, records)
    turn = (await turns(coordinator))["turns"][0]
    assert {link["label"]: link["url"] for link in turn["links"]} == {
        "PR": "http://b", "Docs": "http://d"}
    assert turn["resource_calls"] == 1


# ------------------------------------------------------------------ pending prompts


@pytest.mark.asyncio
async def test_pending_permission_prompt_full_input_and_answerable(tmp_path):
    c = Clock()
    big_input = {"command": "echo " + "x" * 50_000}
    records = [user(1, c), assistant(1, c, "Let me run it"),
               awaiting("t1", "Bash", big_input, c, request_id="req-A", decision_reason="r",
                        blocked_path="/p", title="T", display_name="D", description="Desc")]
    coordinator, _ = await build(tmp_path, records)
    coordinator.permission_service = MagicMock()
    coordinator.permission_service.pending_permissions = {"req-A": object()}
    turn = (await turns(coordinator))["turns"][0]
    assert turn["status"] == "waiting_on_you" and turn["ended_at"] is None
    (prompt,) = turn["pending_prompts"]
    assert prompt["kind"] == "permission" and prompt["request_id"] == "req-A"
    assert prompt["input"] == big_input and prompt["input_truncated"] is False
    assert prompt["suggestions"] == [{"type": "addRules"}] and prompt["risk_level"] == "high"
    assert (prompt["blocked_path"], prompt["title"], prompt["display_name"]) == ("/p", "T", "D")
    assert prompt["answerable"] is True
    assert turn["headline"]["rule"] == "permission"
    assert turn["headline"]["text"].startswith("Wants to run Bash: echo xxxx")
    coordinator.permission_service.pending_permissions = {}
    turn = (await turns(coordinator))["turns"][0]
    assert turn["pending_prompts"][0]["answerable"] is False  # crashed / answered elsewhere


@pytest.mark.asyncio
async def test_oversized_prompt_input_is_flagged_not_returned(tmp_path):
    c = Clock()
    records = [user(1, c), awaiting("t1", "Write", {"content": "y" * 300_000}, c)]
    coordinator, _ = await build(tmp_path, records)
    (prompt,) = (await turns(coordinator))["turns"][0]["pending_prompts"]
    assert prompt["input"] is None and prompt["input_truncated"] is True


@pytest.mark.asyncio
async def test_ask_user_question_and_two_simultaneous_prompts(tmp_path):
    c = Clock()
    ask_input = {"questions": [{"question": "Which db?", "header": "DB", "multiSelect": True,
                                "options": [{"label": "pg", "description": "Postgres"},
                                            {"label": "sqlite", "description": "Lite"}]}]}
    records = [user(1, c), awaiting("t1", "AskUserQuestion", ask_input, c, request_id="q1"),
               awaiting("t2", "Edit", {"file_path": "/a"}, c, request_id="p2")]
    coordinator, _ = await build(tmp_path, records)
    turn = (await turns(coordinator))["turns"][0]
    kinds = [(p["kind"], p["request_id"]) for p in turn["pending_prompts"]]
    assert kinds == [("question", "q1"), ("permission", "p2")]
    q = turn["pending_prompts"][0]["questions"][0]
    assert q["multi_select"] is True and q["options"][1] == {"label": "sqlite", "description": "Lite"}
    assert turn["headline"] == {"text": "Which db?", "rule": "question"}
    assert (await turns(coordinator, view="headlines"))["turns"][0]["pending_kinds"] == [
        "question", "permission"]


@pytest.mark.asyncio
async def test_resolved_prompt_and_stale_older_turn_prompt_are_not_pending(tmp_path):
    c = Clock()
    records = [user(1, c), awaiting("t1", "Bash", {"command": "ls"}, c, request_id="old"),
               user(2, c), awaiting("t2", "Bash", {"command": "ls"}, c, request_id="r2"),
               tool("t2", "Bash", {"command": "ls"}, c, status="completed"),
               assistant(2, c, "finished"), result(2, c)]
    coordinator, _ = await build(tmp_path, records)
    page = await turns(coordinator, limit=10)
    assert [t["pending_prompts"] for t in page["turns"]] == [[], []]
    assert page["turns"][0]["status"] == "done"
    assert page["turns"][1]["status"] == "continued"  # no terminal record: message 2 arrived mid-turn


@pytest.mark.asyncio
async def test_paused_seconds_counts_the_permission_wait(tmp_path):
    c = Clock()
    records = [user(1, c), awaiting("t1", "Bash", {"command": "ls"}, c)]
    c.tick(30)
    records += [tool("t1", "Bash", {"command": "ls"}, c, status="completed"),
                assistant(1, c, "ok"), result(1, c)]
    coordinator, _ = await build(tmp_path, records)
    assert (await turns(coordinator))["turns"][0]["paused_s"] == pytest.approx(30.1, abs=0.5)


@pytest.mark.asyncio
async def test_resources_joined_by_turn_window_and_removed_excluded(tmp_path):
    c = Clock()
    records = simple_turn(1, c) + simple_turn(2, c)
    coordinator, storage = await build(tmp_path, records)
    t1 = records[0]["timestamp"]
    t2 = [r for r in records if r["message_id"] == "u2"][0]["timestamp"]
    for rid, ts in (("in1", t1 + 0.2), ("in2", t2 + 0.2), ("gone", t2 + 0.3)):
        storage.resources_dir.mkdir(parents=True, exist_ok=True)
        with open(storage.resources_metadata_file, "a") as f:
            f.write(json.dumps({"resource_id": rid, "original_name": f"{rid}.txt",
                                "timestamp": ts, "title": rid}) + "\n")
    with open(storage.resources_metadata_file, "a") as f:
        f.write(json.dumps({"type": "remove", "resource_id": "gone"}) + "\n")
    page = await turns(coordinator, limit=2)
    ids = {t["number"]: [r["resource_id"] for r in t["resources"]] for t in page["turns"]}
    assert ids == {2: ["in2"], 1: ["in1"]}


# ------------------------------------------------------------------ paging and cost


def _many_turns(n, pad=0):
    c = Clock()
    out = []
    for i in range(1, n + 1):
        turn = simple_turn(i, c, f"Answer {i}.", (f"t{i}",))
        if pad:
            turn[2]["result"] = "P" * pad
        out += turn
    return out


@pytest.mark.asyncio
async def test_paging_is_contiguous_without_overlap_and_next_before(tmp_path):
    coordinator, _ = await build(tmp_path, _many_turns(30))
    seen = []
    before = None
    while True:
        page = await turns(coordinator, before=before, limit=7)
        seen += [t["number"] for t in page["turns"]]
        if not page["has_more_before"]:
            assert page["next_before"] is None
            break
        before = page["next_before"]
        assert before == page["turns"][-1]["number"]
    assert seen == list(range(30, 0, -1))
    page = await turns(coordinator, after=25, limit=3)
    assert [t["number"] for t in page["turns"]] == [30, 29, 28]
    assert (await turns(coordinator, after=30))["turns"] == []
    assert (await turns(coordinator, before=1))["turns"] == []
    assert len((await turns(coordinator, limit=50))["turns"]) == 10  # full-view cap


@pytest.mark.asyncio
async def test_headlines_view_is_slim_and_reads_only_tails(tmp_path):
    coordinator, _ = await build(tmp_path, _many_turns(40))
    page = await turns(coordinator, view="headlines")
    assert len(page["turns"]) == 20
    assert set(page["turns"][0]) == {
        "number", "message_id", "cursor", "started_at", "ended_at", "status", "trigger",
        "headline", "ended_by", "continued_in", "pending_kinds", "queue_id"}


@pytest.mark.asyncio
async def test_warm_calls_do_not_rebuild_the_index_or_read_the_whole_file(tmp_path, monkeypatch):
    from backend.message_history_reader import FileMessageHistoryReader as R

    coordinator, storage = await build(tmp_path, _many_turns(300, pad=9000))
    size = storage.messages_file.stat().st_size
    await turns(coordinator)  # warm
    forward = []
    original = R.iter_records_with_offsets

    def counting(self, prefilters, **kw):
        forward.append((kw.get("start", 0), kw.get("end")))
        return original(self, prefilters, **kw)

    monkeypatch.setattr(R, "iter_records_with_offsets", counting)
    stats_seen = []
    original_back = R.iter_lines_backward

    def counting_back(self, start, end, **kw):
        stats = kw.setdefault("stats", [0])
        stats_seen.append(stats)
        return original_back(self, start, end, **kw)

    monkeypatch.setattr(R, "iter_lines_backward", counting_back)
    await turns(coordinator, before=150, limit=5)
    assert forward and all(end is not None and end < size for _s, end in forward), forward
    assert sum(s[0] for s in stats_seen) < size // 4  # tails only, never the whole file


@pytest.mark.asyncio
async def test_finished_turn_cache_is_used_and_dropped_on_reset(tmp_path):
    coordinator, _ = await build(tmp_path, _many_turns(5))
    query = coordinator._session_query
    first = await turns(coordinator, before=5, limit=2)
    assert len(query._turn_cache) >= 2
    again = await turns(coordinator, before=5, limit=2)
    assert first["turns"] == again["turns"]
    query.clear_task_list(SID)
    assert not [k for k in query._turn_cache if k[0] == SID]


@pytest.mark.asyncio
async def test_latest_turn_grows_live_and_is_never_cached(tmp_path):
    c = Clock()
    coordinator, storage = await build(tmp_path, [user(1, c), assistant(1, c, "step one")])
    assert (await turns(coordinator))["turns"][0]["final_message"]["text"] == "step one"
    for rec in (assistant(2, c, "step two"), result(1, c)):
        await storage.append_message(dict(rec))
    turn = (await turns(coordinator))["turns"][0]
    assert turn["final_message"]["text"] == "step two" and turn["status"] == "done"
    await storage.append_message(dict(user(2, c)))
    page = await turns(coordinator, limit=2)
    assert page["total_turns"] == 2
    assert [t["status"] for t in page["turns"]] == ["running", "done"]


@pytest.mark.asyncio
async def test_skipped_unparsable_lines_warn_without_failing(tmp_path):
    c = Clock()
    coordinator, storage = await build(tmp_path, [user(1, c), assistant(1, c, "hello")])
    with open(storage.messages_file, "ab") as f:
        f.write(b'{"type": "tool_call", "tool_use_id": "x" BROKEN\n')
    coordinator._session_query.drop_history_index(SID)
    await storage.append_message(dict(result(1, c)))
    coordinator._session_query.drop_history_index(SID)
    page = await turns(coordinator)
    assert page["warnings"] == ["skipped_lines"] and page["turns"][0]["skipped_lines"] >= 1
    assert page["turns"][0]["status"] == "done"


@pytest.mark.asyncio
async def test_unknown_session_returns_none(tmp_path):
    coordinator, _ = await build(tmp_path, [])
    assert await coordinator.get_session_turns("missing") is None


# ------------------------------------------------------------------ logs


@pytest.mark.asyncio
async def test_no_message_content_in_logs(tmp_path, caplog):
    caplog.set_level(logging.DEBUG)
    c = Clock()
    records = [user(1, c, f"please {SECRET}"), assistant(1, c, f"answer {SECRET}"),
               tool("t1", "Bash", {"command": f"echo {SECRET}"}, c),
               awaiting("t2", "Write", {"file_path": f"/{SECRET}", "content": SECRET}, c),
               ]
    coordinator, storage = await build(tmp_path, records)
    with open(storage.messages_file, "ab") as f:
        f.write(f'{{"type": "assistant", "content": "{SECRET}" BROKEN\n'.encode())
    coordinator._session_query.drop_history_index(SID)
    await turns(coordinator, limit=5)
    await turns(coordinator, view="headlines")
    text = "\n".join(r.getMessage() for r in caplog.records)
    assert SECRET not in text
    assert any(r.getMessage().startswith("turns: session=") for r in caplog.records)


# ------------------------------------------------------------------ route


def _app(service):
    from backend.routers.sessions import build_router

    webui = MagicMock()
    webui.service = service
    app = FastAPI()
    app.include_router(build_router(webui))
    return app


async def _get(app, path):
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as client:
        return await client.get(path)


@pytest.mark.asyncio
async def test_route_status_codes_and_validation():
    from backend.models.messages import LegacyMessageFormatError

    service = MagicMock()
    service.get_session_exists = AsyncMock(return_value=True)
    service.get_session_turns = AsyncMock(return_value={"schema_version": 1, "turns": []})
    service.summarizer.annotate_turns = AsyncMock()
    app = _app(service)
    ok = await _get(app, f"/api/sessions/{SID}/turns?limit=3&view=headlines&before=9")
    assert ok.status_code == 200 and ok.json()["schema_version"] == 1
    service.get_session_turns.assert_awaited_with(
        SID, before=9, after=None, limit=3, view="headlines")
    assert (await _get(app, f"/api/sessions/{SID}/turns?before=3&after=1")).status_code == 400
    assert (await _get(app, f"/api/sessions/{SID}/turns?before=abc")).status_code == 422
    assert (await _get(app, f"/api/sessions/{SID}/turns?view=zzz")).status_code == 422
    service.get_session_turns.side_effect = HistoryIndexBuildingError(SID)
    r = await _get(app, f"/api/sessions/{SID}/turns")
    assert r.status_code == 503 and r.json()["detail"] == "index_building"
    assert r.headers["retry-after"] == "5"
    service.get_session_turns.side_effect = TurnsBusyError(SID)
    r = await _get(app, f"/api/sessions/{SID}/turns")
    assert r.status_code == 503 and r.json()["detail"] == "turns_busy"
    service.get_session_turns.side_effect = LegacyMessageFormatError(SID, "x")
    r = await _get(app, f"/api/sessions/{SID}/turns")
    assert r.status_code == 422 and r.json()["detail"] == {"code": "legacy_format"}
    service.get_session_exists = AsyncMock(return_value=False)
    assert (await _get(app, f"/api/sessions/{SID}/turns")).status_code == 404


@pytest.mark.asyncio
async def test_legacy_format_record_maps_to_422_end_to_end(tmp_path):
    from backend.application_service import ApplicationService

    coordinator, storage = await build(tmp_path, [])
    with open(storage.messages_file, "ab") as f:
        f.write(b'{"_type": "UserMessage", "role": "user", "content": "old"}\n')
    service = ApplicationService(coordinator)
    service.get_session_exists = AsyncMock(return_value=True)
    r = await _get(_app(service), f"/api/sessions/{SID}/turns")
    assert r.status_code == 422 and r.json()["detail"] == {"code": "legacy_format"}


@pytest.mark.asyncio
async def test_busy_per_session_semaphore_answers_turns_busy(tmp_path, monkeypatch):
    import backend.session_query as sq

    coordinator, _ = await build(tmp_path, _many_turns(3))
    monkeypatch.setattr(sq, "TURNS_BUSY_WAIT_S", 0.05)
    query = coordinator._session_query
    sem = asyncio.Semaphore(0)
    query._turn_sems[SID] = sem
    with pytest.raises(TurnsBusyError):
        await turns(coordinator)




@pytest.mark.asyncio
async def test_comm_arrives_mid_turn_then_second_turn_completes(tmp_path):
    c = Clock()
    records = [user(1, c), assistant(1, c, "Working on the first request, here is progress."),
               user(2, c, "Message from Dev: also do Y", comm={"from_display_name": "Dev"}),
               assistant(2, c, "Done with both."), result(2, c)]
    coordinator, _ = await build(tmp_path, records)
    page = await turns(coordinator, limit=10)
    first, second = page["turns"][1], page["turns"][0]
    assert (first["status"], first["continued_in"]) == ("continued", 2)
    assert first["headline"]["rule"] != "fallback"  # real assistant text wins over trigger_text
    assert (second["status"], second["trigger"]) == ("done", "comm")
    heads = await turns(coordinator, view="headlines", limit=10)
    assert [(t["status"], t["continued_in"]) for t in heads["turns"]] == [
        ("done", None), ("continued", 2)]


@pytest.mark.asyncio
async def test_queued_message_mid_turn_then_interrupt(tmp_path):
    c = Clock()
    records = [user(1, c, "first thing"), tool("t1", "Bash", {"command": "ls"}, c),
               user(2, c, "queued thing"), interrupt(2, c)]
    coordinator, _ = await build(tmp_path, records)
    page = await turns(coordinator, limit=10)
    first, second = page["turns"][1], page["turns"][0]
    assert (first["status"], first["continued_in"]) == ("continued", 2)
    assert first["headline"] == {"text": "first thing", "rule": "trigger_text"}
    assert (second["status"], second["ended_by"]) == ("interrupted", "interrupt")


@pytest.mark.asyncio
async def test_mid_turn_message_then_session_failed(tmp_path):
    c = Clock()
    records = [user(1, c), assistant(1, c, "x"), user(2, c, "second"),
               system(2, c, "session_failed")]
    coordinator, _ = await build(tmp_path, records)
    page = await turns(coordinator, limit=10)
    assert page["turns"][1]["status"] == "continued"
    assert (page["turns"][0]["status"], page["turns"][0]["ended_by"]) == ("interrupted", "boundary")


@pytest.mark.asyncio
async def test_interrupted_only_from_interrupt_or_boundary_records(tmp_path):
    c = Clock()
    records = []
    for i in range(1, 8):  # every message arrives while the previous turn still runs
        records += [user(i, c), assistant(i, c, "partial")]
    coordinator, _ = await build(tmp_path, records)
    page = await turns(coordinator, limit=10)
    assert [t["status"] for t in page["turns"]] == ["running"] + ["continued"] * 6
    assert not [t for t in page["turns"] if t["status"] == "interrupted"]
