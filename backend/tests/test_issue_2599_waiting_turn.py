"""Issue #2599: a request left open when a comm starts a new turn stays on its own turn."""

from __future__ import annotations

from unittest.mock import MagicMock

import pytest

from backend.tests.test_history_turns import (
    SID,
    Clock,
    assistant,
    awaiting,
    build,
    interrupt,
    result,
    simple_turn,
    system,
    tool,
    user,
)
from backend.tests.test_history_turns import (
    turns as _turns,
)


async def turns(coordinator, **params):
    return await _turns(coordinator, **{"limit": 10, **params})


ASK = {"questions": [{"question": "Which db?", "header": "DB", "multiSelect": False,
                      "options": [{"label": "pg", "description": "P"},
                                  {"label": "lite", "description": "L"}]}]}


def _live(coordinator, *ids):
    if not isinstance(getattr(coordinator, "permission_service", None), MagicMock):
        coordinator.permission_service = MagicMock()
    coordinator.permission_service.pending_permissions = {i: object() for i in ids}


def _paused_then_comm(c, tid="t1", rid="q1", name="AskUserQuestion", tin=ASK):
    return [user(1, c), assistant(1, c, "Let me ask", has_tool_uses=True),
            awaiting(tid, name, tin, c, request_id=rid),
            user(2, c, "comm from Builder", sender="Builder-BE")]


@pytest.mark.asyncio
async def test_issue_2599_question_then_comm_keeps_prompt_on_its_turn(tmp_path):  # T1
    c = Clock()
    coordinator, _ = await build(tmp_path, _paused_then_comm(c))
    _live(coordinator, "q1")
    page = await turns(coordinator)
    later, first = page["turns"]
    assert page["waiting_on_turn"] == 1
    assert first["status"] == "waiting_on_you" and first["continued_in"] is None
    assert first["ended_at"] is None and first["ended_by"] is None
    (prompt,) = first["pending_prompts"]
    assert prompt["request_id"] == "q1" and prompt["kind"] == "question"
    assert prompt["answerable"] is True
    assert first["headline"] == {"text": "Which db?", "rule": "question"}
    # AC3: the comm's turn does not claim the prompt and does not read as running
    assert later["pending_prompts"] == []
    assert later["status"] == "waiting_on_you" and later["waiting_on_turn"] == 1
    assert later["headline"]["rule"] == "waiting_elsewhere"


@pytest.mark.asyncio
async def test_issue_2599_permission_then_queued_message(tmp_path):  # T2
    c = Clock()
    records = _paused_then_comm(c, name="Bash", tin={"command": "ls"}, rid="p1")
    records[3] = user(2, c, "later", queue_item_id="x")
    coordinator, _ = await build(tmp_path, records)
    _live(coordinator, "p1")
    page = await turns(coordinator)
    assert page["turns"][1]["status"] == "waiting_on_you"
    assert page["turns"][1]["pending_prompts"][0]["kind"] == "permission"
    assert page["turns"][0]["status"] == "waiting_on_you"


@pytest.mark.asyncio
async def test_issue_2599_several_later_turns_and_pointer_outside_page(tmp_path):  # T3
    c = Clock()
    records = _paused_then_comm(c) + [user(3, c, "second comm")]
    coordinator, _ = await build(tmp_path, records)
    _live(coordinator, "q1")
    page = await turns(coordinator, limit=1)  # only the latest turn is in the page
    assert [t["number"] for t in page["turns"]] == [3]
    assert page["waiting_on_turn"] == 1
    assert page["turns"][0]["waiting_on_turn"] == 1
    full = await turns(coordinator)
    assert [t["status"] for t in full["turns"]] == ["waiting_on_you", "continued", "waiting_on_you"]
    assert full["turns"][1]["pending_prompts"] == [] and full["turns"][2]["pending_prompts"][0]


@pytest.mark.asyncio
async def test_issue_2599_headlines_view_agrees(tmp_path):
    c = Clock()
    coordinator, _ = await build(tmp_path, _paused_then_comm(c))
    _live(coordinator, "q1")
    page = await turns(coordinator, view="headlines")
    later, first = page["turns"]
    assert first["status"] == "waiting_on_you" and first["pending_kinds"] == ["question"]
    assert later["status"] == "waiting_on_you" and page["waiting_on_turn"] == 1


@pytest.mark.asyncio
async def test_issue_2599_resolution_paths_clear_the_waiting_state(tmp_path):  # T4
    c = Clock()
    coordinator, _ = await build(tmp_path, _paused_then_comm(c))
    _live(coordinator, "q1")
    assert (await turns(coordinator))["turns"][1]["status"] == "waiting_on_you"
    # answered / denied / cancelled / stopped / reset: the live request is gone
    _live(coordinator)
    page = await turns(coordinator)
    assert page["waiting_on_turn"] is None
    assert page["turns"][1]["status"] == "continued" and page["turns"][1]["pending_prompts"] == []
    assert page["turns"][0]["status"] == "running"


@pytest.mark.asyncio
async def test_issue_2599_interrupt_record_clears_waiting(tmp_path):
    c = Clock()
    coordinator, _ = await build(tmp_path, _paused_then_comm(c) + [interrupt(1, c)])
    _live(coordinator)  # an interrupt cancels the pending future
    page = await turns(coordinator)
    assert page["turns"][1]["status"] == "continued"
    assert page["turns"][0]["status"] == "interrupted"


@pytest.mark.asyncio
async def test_issue_2599_after_answer_turns_read_as_usual(tmp_path):
    c = Clock()
    records = _paused_then_comm(c) + [
        tool("t1", "AskUserQuestion", ASK, c, status="completed"),
        assistant(2, c, "continuing"), result(2, c), assistant(3, c, "handled comm"), result(3, c)]
    coordinator, _ = await build(tmp_path, records)
    _live(coordinator)
    page = await turns(coordinator)
    assert [t["status"] for t in page["turns"]] == ["done", "continued"]
    assert page["waiting_on_turn"] is None


@pytest.mark.asyncio
async def test_issue_2599_stale_file_record_without_live_request_shows_nothing(tmp_path):
    c = Clock()
    coordinator, _ = await build(tmp_path, _paused_then_comm(c))
    _live(coordinator, "some-other-session-request")
    page = await turns(coordinator)
    assert page["waiting_on_turn"] is None
    assert page["turns"][1]["pending_prompts"] == []
    assert page["turns"][1]["status"] == "continued"


@pytest.mark.asyncio
async def test_issue_2599_regression_prompt_on_latest_turn_unchanged(tmp_path):  # T6
    c = Clock()
    records = simple_turn(1, c) + [user(2, c), assistant(2, c, "x"),
                                   awaiting("t1", "Bash", {"command": "ls"}, c, request_id="p1")]
    coordinator, _ = await build(tmp_path, records)
    _live(coordinator, "p1")
    page = await turns(coordinator)
    latest, first = page["turns"]
    assert latest["status"] == "waiting_on_you" and latest["pending_prompts"][0]["answerable"]
    assert page["waiting_on_turn"] == 2 and first["status"] == "done"
    _live(coordinator)
    page = await turns(coordinator)
    assert page["waiting_on_turn"] is None
    assert page["turns"][0]["pending_prompts"][0]["answerable"] is False


@pytest.mark.asyncio
async def test_issue_2599_two_prompts_in_one_turn(tmp_path):
    c = Clock()
    records = [user(1, c), awaiting("t1", "AskUserQuestion", ASK, c, request_id="q1"),
               awaiting("t2", "Edit", {"file_path": "/a"}, c, request_id="p2"),
               user(2, c, "comm")]
    coordinator, _ = await build(tmp_path, records)
    _live(coordinator, "q1", "p2")
    first = (await turns(coordinator))["turns"][1]
    assert [p["request_id"] for p in first["pending_prompts"]] == ["q1", "p2"]
    _live(coordinator, "p2")  # one answered
    first = (await turns(coordinator))["turns"][1]
    assert [p["request_id"] for p in first["pending_prompts"]] == ["p2"]
    assert first["status"] == "waiting_on_you"


@pytest.mark.asyncio
async def test_issue_2599_subagent_prompt(tmp_path):
    c = Clock()
    records = [user(1, c), awaiting("t1", "Bash", {"command": "ls"}, c, request_id="sub1",
                                    parent_tool_use_id="task-1"), user(2, c, "comm")]
    records[1]["metadata"] = {"parent_tool_use_id": "task-1"}
    coordinator, _ = await build(tmp_path, records)
    _live(coordinator, "sub1")
    first = (await turns(coordinator))["turns"][1]
    assert first["status"] == "waiting_on_you" and first["pending_prompts"][0]["request_id"] == "sub1"


@pytest.mark.asyncio
async def test_issue_2599_relay_prompt_is_never_kept_on_a_later_turn(tmp_path):
    c = Clock()
    records = [user(1, c), awaiting("t1", "mcp__relay_slack__send", {}, c, request_id="r1",
                                    relay_prompt={"x": 1}), user(2, c, "comm")]
    coordinator, _ = await build(tmp_path, records)
    _live(coordinator, "r1")
    page = await turns(coordinator)
    assert page["turns"][1]["status"] == "continued" and page["waiting_on_turn"] is None


@pytest.mark.asyncio
async def test_issue_2599_archived_turns_have_no_waiting_state(tmp_path):
    from backend.history_turns import read_turn  # noqa: F401  (archive path covered below)

    c = Clock()
    coordinator, _ = await build(tmp_path, _paused_then_comm(c))
    _live(coordinator, "q1")
    state, reader = await coordinator._session_query.get_history_index_state(SID)
    reads, _, _ = coordinator._session_query._read_turns_sync(
        "arch", reader, state, [1, 2], "full", 2, state.end, True)
    assert all(r.candidates == [] for r in reads)
    assert all(not r.turn["pending_prompts"] for r in reads)
    assert system  # silence unused helper import
