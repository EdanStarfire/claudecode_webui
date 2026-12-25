"""Issue #2568: answered AskUserQuestion calls on the turns API (live + archive), the call fold and
the legacy result-text fallback."""
from __future__ import annotations

import json
import logging

import pytest

from backend.history_tool_calls import (
    ANSWERED_MAX_BYTES,
    MAX_QUESTION_CALLS,
    fold_call,
    new_fold,
    parse_result_answers,
    question_view,
)
from backend.tests.test_archive_turns_2548 import ARCHIVE, attach, write_archive
from backend.tests.test_history_turns import (
    SECRET,
    SID,
    Clock,
    assistant,
    awaiting,
    build,
    carrier,
    result,
    tool,
    user,
)

QS1 = [{"question": "Which rollout?", "header": "Rollout", "multiSelect": False, "options": [
    {"label": "Canary", "description": "Slow."}, {"label": "Blue/green", "description": "Fast."}]}]
QS2 = QS1 + [{"question": "Which checks?", "header": "Checks", "multiSelect": True, "options": [
    {"label": "Lint, types", "description": "Static."}, {"label": "Unit", "description": "Tests."},
    {"label": "E2E", "description": "Browser."}]}]
ANSWER_TEXT = ". You can now continue with these answers in mind."


def ask(tid, c, questions, *, answers=None, annotations=None, end="completed", result_text=None,
        request_id="req-1"):
    """The record sequence the Backend writes for one AskUserQuestion call."""
    inp = {"questions": questions}
    recs = [
        tool(tid, "AskUserQuestion", {}, c, status="pending"),
        tool(tid, "AskUserQuestion", inp, c, status="pending"),
        awaiting(tid, "AskUserQuestion", inp, c, request_id=request_id),
    ]
    if answers is not None:
        ui = {"questions": questions, "answers": answers}
        if annotations:
            ui["annotations"] = annotations
        recs.append(tool(tid, "AskUserQuestion", inp, c, status="running", permission_granted=True,
                         _triggering_message={"request_id": request_id, "decision": "allow",
                                              "updated_input": ui, "timestamp": c.t}))
    if end == "completed":
        recs.append(tool(tid, "AskUserQuestion", inp, c, status="completed", result=result_text or "ok",
                         _triggering_message={"tool_use_id": tid, "content": result_text or "ok",
                                              "is_error": None, "timestamp": c.t}))
    elif end == "denied":
        recs.append(tool(tid, "AskUserQuestion", inp, c, status="failed", error="User denied permission",
                         result="User denied permission", permission_granted=False))
    elif end in ("interrupted", "failed"):
        recs.append(tool(tid, "AskUserQuestion", inp, c, status=end, error="boom"))
    return recs


def turn_of(c, calls, *, text="Done.", n=1, final=True):
    out = [user(n, c), assistant(f"{n}a", c, "Asking", has_tool_uses=True)]
    for call in calls:
        out += call
    if final:
        out += [carrier(n, c), assistant(f"{n}b", c, text), result(n, c)]
    return out


async def read(tmp_path, records, **kw):
    coordinator, _ = await build(tmp_path, records)
    data = await coordinator.get_session_turns(SID, limit=10, **kw)
    return coordinator, data["turns"]


@pytest.mark.asyncio
async def test_single_answer_from_the_running_record(tmp_path):
    c = Clock()
    recs = turn_of(c, [ask("q1", c, QS1, answers={"Which rollout?": "Canary"},
                           result_text=f'Your questions have been answered: "Which rollout?"="Canary"{ANSWER_TEXT}')])
    _, turns = await read(tmp_path, recs)
    item = turns[0]["answered_questions"][0]
    assert item["outcome"] == "answered" and item["answers"] == {"Which rollout?": "Canary"}
    assert item["answers_source"] == "permission_response" and item["annotations"] is None
    assert item["questions"][0]["options"][1] == {"label": "Blue/green", "description": "Fast."}
    assert item["questions"][0]["multi_select"] is False and item["asked_at"] is not None
    assert turns[0]["answered_questions_truncated"] is False
    assert turns[0]["tool_calls"][0]["name"] == "AskUserQuestion"  # still listed


@pytest.mark.asyncio
async def test_multi_own_words_notes_and_skipped(tmp_path):
    c = Clock()
    answers = {"Which rollout?": "Something else entirely", "Which checks?": "Lint, types, Unit"}
    notes = {"Which rollout?": {"notes": "Only on weekdays"}, "Which checks?": {"notes": "  "}}
    recs = turn_of(c, [ask("q1", c, QS2, answers=answers, annotations=notes)])
    _, turns = await read(tmp_path, recs)
    item = turns[0]["answered_questions"][0]
    assert item["answers"] == answers
    assert item["annotations"] == {"Which rollout?": {"notes": "Only on weekdays"}}
    assert item["questions"][1]["multi_select"] is True
    skipped = turn_of(Clock(T), [ask("q2", Clock(T), QS2, answers={"Which rollout?": "Canary"})])
    _, turns = await read(tmp_path / "s", skipped)
    assert turns[0]["answered_questions"][0]["answers"] == {"Which rollout?": "Canary"}  # key missing = skipped


T = 1_800_100_000.0


@pytest.mark.asyncio
async def test_list_valued_answers_are_joined(tmp_path):
    c = Clock()
    recs = turn_of(c, [ask("q1", c, QS2, answers={"Which checks?": ["Unit", "E2E"]})])
    _, turns = await read(tmp_path, recs)
    assert turns[0]["answered_questions"][0]["answers"] == {"Which checks?": "Unit, E2E"}


@pytest.mark.asyncio
async def test_several_calls_keep_file_order(tmp_path):
    c = Clock()
    recs = turn_of(c, [ask("q1", c, QS1, answers={"Which rollout?": "Canary"}),
                       ask("q2", c, QS1, answers={"Which rollout?": "Blue/green"}, request_id="req-2")])
    _, turns = await read(tmp_path, recs)
    assert [i["tool_use_id"] for i in turns[0]["answered_questions"]] == ["q1", "q2"]
    assert turns[0]["answered_questions"][1]["answers"]["Which rollout?"] == "Blue/green"


@pytest.mark.asyncio
@pytest.mark.parametrize("end,outcome", [("denied", "denied"), ("interrupted", "interrupted"), ("failed", "failed")])
async def test_not_answered_outcomes(tmp_path, end, outcome):
    c = Clock()
    recs = turn_of(c, [ask("q1", c, QS1, end=end)])
    _, turns = await read(tmp_path, recs)
    item = turns[0]["answered_questions"][0]
    assert item["outcome"] == outcome and item["answers"] is None
    assert item["questions"][0]["question"] == "Which rollout?"
    assert item["reason"]


@pytest.mark.asyncio
async def test_waiting_question_matches_the_pending_prompt(tmp_path):
    c = Clock()
    recs = turn_of(c, [ask("q1", c, QS1, end=None)], final=False)
    _, turns = await read(tmp_path, recs)
    t = turns[0]
    assert t["status"] == "waiting_on_you"
    assert t["answered_questions"][0]["outcome"] == "waiting"
    assert t["pending_prompts"][0]["tool_use_id"] == "q1"
    assert t["pending_prompts"][0]["questions"] == t["answered_questions"][0]["questions"]


@pytest.mark.asyncio
async def test_legacy_string_only_result(tmp_path):
    c = Clock()
    text = f'Your questions have been answered: "Which rollout?"="Canary", "Which checks?"="Unit, E2E"{ANSWER_TEXT}'
    recs = turn_of(c, [ask("q1", c, QS2, answers=None, result_text=text)])
    _, turns = await read(tmp_path, recs)
    item = turns[0]["answered_questions"][0]
    assert item["outcome"] == "answered" and item["answers_source"] == "result_text"
    assert item["answers"] == {"Which rollout?": "Canary", "Which checks?": "Unit, E2E"}
    assert item["annotations"] is None


@pytest.mark.asyncio
async def test_legacy_unparsable_result_keeps_the_text(tmp_path):
    c = Clock()
    recs = turn_of(c, [ask("q1", c, QS1, answers=None, result_text="Something nobody can parse")])
    _, turns = await read(tmp_path, recs)
    item = turns[0]["answered_questions"][0]
    assert item["outcome"] == "unknown" and item["answers"] is None
    assert item["result_text"] == "Something nobody can parse"


@pytest.mark.asyncio
async def test_result_missing(tmp_path):
    c = Clock()
    recs = turn_of(c, [[tool("q1", "AskUserQuestion", {"questions": QS1}, c, status="completed", result=None)]])
    _, turns = await read(tmp_path, recs)
    item = turns[0]["answered_questions"][0]
    assert item["outcome"] == "unknown" and item["answers"] is None and item["result_text"] is None


def test_parse_result_answers_formats():
    qs = [{"question": 'Say "hi", ok?'}, {"question": "Second?"}]
    own = 'The user answered: "Say "hi", ok?"="I prefer "x", then y", "Second?"="B" notes: why not. Read the answers carefully - go'
    parsed = parse_result_answers(own, qs)
    assert parsed == {'Say "hi", ok?': 'I prefer "x", then y', "Second?": "B"}
    assert parse_result_answers('Your questions have been answered: "Second?"=(no option selected)' + ANSWER_TEXT, qs) is None
    assert parse_result_answers("The user did not answer the questions.", qs) == {}
    assert parse_result_answers("Hello", qs) is None


def test_fold_takes_updated_input_from_any_record_and_last_state():
    st = new_fold()
    fold_call(st, {"name": "AskUserQuestion", "input": {}, "status": "pending", "created_at": 1})
    fold_call(st, {"input": {"questions": QS1}, "status": "running",
                   "_triggering_message": {"updated_input": {"answers": {"Which rollout?": "Canary"}}, "timestamp": 5}})
    fold_call(st, {"status": "completed", "completed_at": 9, "result": "x",
                   "_triggering_message": {"tool_use_id": "q", "content": "x"}})
    assert st["updated_input"]["answers"] == {"Which rollout?": "Canary"} and st["answered_at"] == 5
    assert st["status"] == "completed" and st["created_at"] == 1 and st["input"] == {"questions": QS1}
    assert question_view("q", st)["outcome"] == "answered"


@pytest.mark.asyncio
async def test_question_beyond_the_tool_call_list_cap_is_still_returned(tmp_path):
    c = Clock()
    reads = [tool(f"r{i}", "Read", {"file_path": f"/x/{i}"}, c) for i in range(205)]
    recs = turn_of(c, [reads, ask("q1", c, QS1, answers={"Which rollout?": "Canary"})])
    _, turns = await read(tmp_path, recs)
    t = turns[0]
    assert t["tool_calls_truncated"] is True and len(t["tool_calls"]) == 200
    assert all(call["tool_use_id"] != "q1" for call in t["tool_calls"])
    assert t["answered_questions"][0]["tool_use_id"] == "q1" and t["answered_questions"][0]["outcome"] == "answered"


@pytest.mark.asyncio
async def test_call_count_and_size_caps(tmp_path):
    c = Clock()
    calls = [ask(f"q{i}", c, QS1, answers={"Which rollout?": "Canary"}) for i in range(MAX_QUESTION_CALLS + 3)]
    _, turns = await read(tmp_path, turn_of(c, calls))
    assert len(turns[0]["answered_questions"]) == MAX_QUESTION_CALLS
    assert turns[0]["answered_questions_truncated"] is True
    big = [{"question": f"Q{i}?", "header": "h", "multiSelect": False,
            "options": [{"label": f"L{j}", "description": "d" * 1000} for j in range(12)]} for i in range(8)]
    c2 = Clock()
    calls = [ask(f"b{i}", c2, big, answers={"Q0?": "x" * 4000, "Q1?": "y" * 4000}) for i in range(20)]
    _, turns = await read(tmp_path / "big", turn_of(c2, calls))
    t = turns[0]
    assert t["answered_questions_truncated"] is True
    assert len(json.dumps(t["answered_questions"])) <= ANSWERED_MAX_BYTES
    assert 0 < len(t["answered_questions"]) < 20


@pytest.mark.asyncio
async def test_archive_twin_returns_the_same_field(tmp_path):
    c = Clock()
    recs = turn_of(c, [ask("q1", c, QS2, answers={"Which rollout?": "Canary"}, annotations={"Which rollout?": {"notes": "n"}})])
    coordinator, turns = await read(tmp_path / "live", recs)
    write_archive(tmp_path, recs)
    attach(coordinator, tmp_path)
    arch = await coordinator.get_archive_turns(SID, ARCHIVE, limit=10)
    assert arch["turns"][0]["answered_questions"] == turns[0]["answered_questions"]
    assert arch["turns"][0]["answered_questions_truncated"] is False


@pytest.mark.asyncio
async def test_no_answer_text_in_logs(tmp_path, caplog):
    caplog.set_level(logging.DEBUG)
    c = Clock()
    recs = turn_of(c, [ask("q1", c, QS1, answers={"Which rollout?": SECRET}, annotations={"Which rollout?": {"notes": SECRET}})])
    await read(tmp_path, recs)
    assert SECRET not in "\n".join(r.getMessage() for r in caplog.records)


@pytest.mark.asyncio
async def test_real_permission_answer_persists_the_answers_for_the_turns_api(tmp_path):
    """Round trip through the real router + PermissionService + ToolCallTracker + storage: the running
    record written for the owner's answer carries ``updated_input`` (the one assumption of the design)."""
    import asyncio
    from unittest.mock import patch

    from backend.tests.test_permission_service_session_grouping import (
        _make_context,
        _make_coordinator,
    )
    from backend.tests.test_permission_session_ownership_2461 import _build

    c = Clock()
    real, storage = await build(tmp_path, [user(1, c), assistant("1a", c, "Asking", has_tool_uses=True)])
    real.create_tool_call(SID, "tu_AskUserQuestion", "AskUserQuestion", {"questions": QS2}, requires_permission=True)
    coord = _make_coordinator()
    coord.get_tool_call_by_id.side_effect = lambda sid, tid: real.get_tool_call_by_id(sid, tid)
    coord.update_tool_call_permission_response.side_effect = real.update_tool_call_permission_response
    coord.tenant_context.backend_id = "b"
    svc, client = _build(coord)
    ctx = _make_context("AskUserQuestion")
    with patch("backend.permission_service.PermissionRequestMessage"), patch("backend.permission_service.PermissionInfo"):
        task = asyncio.create_task(svc.create_permission_callback(SID)("AskUserQuestion", {"questions": QS2}, ctx))
        for _ in range(50):
            await asyncio.sleep(0.01)
            if svc.pending_by_session.get(SID):
                break
        rid = next(iter(svc.pending_by_session[SID]))
        body = {"decision": "allow", "updated_input": {
            "questions": QS2, "answers": {"Which rollout?": "Canary", "Which checks?": "Unit, E2E"},
            "annotations": {"Which rollout?": {"notes": "weekdays only"}}}}
        assert (await client.post(f"/api/sessions/{SID}/permission/{rid}", json=body)).status_code == 200
        await task
    await asyncio.sleep(0.1)
    real.update_tool_call_result(
        SID, "tu_AskUserQuestion", 'The user answered: "Which rollout?"="Canary" notes: weekdays only' + ANSWER_TEXT,
        triggering_message={"tool_use_id": "tu_AskUserQuestion", "content": "done", "is_error": None, "timestamp": c.t})
    await asyncio.sleep(0.1)
    for rec in [carrier(1, c), assistant("1b", c, "Done"), result(1, c)]:
        await storage.append_message(dict(rec))
    data = await real.get_session_turns(SID, limit=1)
    item = data["turns"][0]["answered_questions"][0]
    assert item["outcome"] == "answered" and item["answers_source"] == "permission_response"
    assert item["answers"] == {"Which rollout?": "Canary", "Which checks?": "Unit, E2E"}
    assert item["annotations"] == {"Which rollout?": {"notes": "weekdays only"}}
