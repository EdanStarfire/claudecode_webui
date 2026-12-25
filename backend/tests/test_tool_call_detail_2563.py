"""Issue #2563 (PR 2): the tool call detail route, live and archive: one turn range read, every record of
the call folded, caps and flags, error codes, no cache, nothing logged but sizes, files never modified."""
from __future__ import annotations

import base64
import json
import logging
from unittest.mock import AsyncMock

import pytest

from backend.history_index import HistoryIndexBuildingError
from backend.history_tool_calls import (
    DETAIL_SCAN_MAX_BYTES,
    IMAGE_INLINE_MAX,
    INPUT_LEAF_CHARS,
    INPUT_MAX_BYTES,
    cap_input,
    fold_call,
    new_fold,
    normalize_result,
    question_view,
)
from backend.history_turns import TURN_SCAN_MAX_BYTES
from backend.session_query import ToolCallNotFoundError, TurnsBusyError
from backend.tests.test_archive_turns_2548 import ARCHIVE, app_for, attach, write_archive
from backend.tests.test_history_tool_calls import ANSWER_TEXT, QS1, QS2, ask
from backend.tests.test_history_turns import (
    SECRET,
    SID,
    Clock,
    _app,
    _get,
    assistant,
    build,
    carrier,
    result,
    simple_turn,
    tool,
    user,
)

BIG = 5 * 1024 * 1024


def lifecycle(tid, name, tool_input, c, *, end="completed", res="ok", **extra):
    """pending -> running -> terminal records of one call."""
    recs = [tool(tid, name, {}, c, status="pending"), tool(tid, name, tool_input, c, status="running", **extra)]
    if end == "completed":
        recs.append(tool(tid, name, tool_input, c, status="completed", result=res))
    elif end:
        recs.append(tool(tid, name, tool_input, c, status=end, result=res, error=res if end == "failed" else None))
    return recs


def turn_with(c, calls, n=1, final=True):
    out = [user(n, c), assistant(f"{n}a", c, "Working", has_tool_uses=True)]
    for call in calls:
        out += call
    if final:
        out += [carrier(n, c), assistant(f"{n}b", c, "Done"), result(n, c)]
    return out


async def detail(coordinator, n, tid):
    return await coordinator.get_tool_call_detail(SID, n, tid)


# ------------------------------------------------------------------ shapes per tool type

@pytest.mark.asyncio
async def test_tool_type_shapes(tmp_path):
    c = Clock()
    calls = [
        lifecycle("bash", "Bash", {"command": "ls -la", "description": "list"}, c, res="total 0\nfile"),
        lifecycle("read", "Read", {"file_path": "/x/a.py", "offset": 3, "limit": 20}, c, res="1\tprint(1)"),
        lifecycle("edit", "Edit", {"file_path": "/x/a.py", "old_string": "a", "new_string": "b"}, c,
                  res="The file /x/a.py has been updated."),
        lifecycle("write", "Write", {"file_path": "/x/b.py", "content": "x" * 50}, c, res="created"),
        lifecycle("grep", "Grep", {"pattern": "foo", "path": "/x"}, c, res=[{"type": "text", "text": "a.py:1:foo"}]),
        lifecycle("web", "WebFetch", {"url": "https://example.com", "prompt": "summarise"}, c, res="Example page"),
        lifecycle("mcp", "mcp__srv__tool", {"a": {"b": [1, 2]}}, c, res={"content": [{"type": "text", "text": "r"}]}),
    ]
    coordinator, _ = await build(tmp_path, turn_with(c, calls))
    for tid, name in (("bash", "Bash"), ("read", "Read"), ("edit", "Edit"), ("write", "Write"), ("grep", "Grep"),
                      ("web", "WebFetch"), ("mcp", "mcp__srv__tool")):
        d = await detail(coordinator, 1, tid)
        assert d["name"] == name and d["status"] == "completed" and d["is_error"] is False
        assert d["tool_use_id"] == tid and d["turn"] == 1 and d["session_id"] == SID
        assert d["result_available"] is True and d["input"] and d["answered_question"] is None
        assert d["open_in_session"] == {"tool_use_id": tid}
    bash = await detail(coordinator, 1, "bash")
    assert bash["input"] == {"command": "ls -la", "description": "list"}
    assert bash["result"] == {"blocks": [{"type": "text", "text": "total 0\nfile", "truncated": False, "total_chars": 12}],
                              "total_chars": 12, "truncated": False}
    assert (await detail(coordinator, 1, "grep"))["result"]["blocks"][0]["text"] == "a.py:1:foo"
    assert (await detail(coordinator, 1, "mcp"))["result"]["blocks"][0]["text"] == "r"


@pytest.mark.asyncio
async def test_subagent_call_carries_its_parent(tmp_path):
    c = Clock()
    calls = [lifecycle("agent", "Agent", {"prompt": "go", "subagent_type": "x"}, c, res="report"),
             lifecycle("child", "Read", {"file_path": "/y"}, c, parent_tool_use_id="agent")]
    coordinator, _ = await build(tmp_path, turn_with(c, calls))
    child = await detail(coordinator, 1, "child")
    assert child["parent_tool_use_id"] == "agent" and child["subagent"] is True
    assert (await detail(coordinator, 1, "agent"))["subagent"] is False


@pytest.mark.asyncio
async def test_ask_user_question_equals_the_turns_field(tmp_path):
    c = Clock()
    recs = turn_with(c, [ask("q1", c, QS2, answers={"Which rollout?": "Canary"}, annotations={"Which rollout?": {"notes": "n"}},
                             result_text=f'The user answered: "Which rollout?"="Canary"{ANSWER_TEXT}')])
    coordinator, _ = await build(tmp_path, recs)
    d = await detail(coordinator, 1, "q1")
    page = await coordinator.get_session_turns(SID, limit=1)
    assert d["answered_question"] == page["turns"][0]["answered_questions"][0]
    assert d["answered_question"]["outcome"] == "answered"


@pytest.mark.asyncio
async def test_legacy_string_result_and_error_and_denied(tmp_path):
    c = Clock()
    calls = [
        lifecycle("legacy", "Bash", {"command": "x"}, c, res="plain string result"),
        lifecycle("err", "Bash", {"command": "false"}, c, end="failed", res="exit code 1"),
        [tool("den", "Bash", {"command": "rm"}, c, status="denied", permission_granted=False, requires_permission=True,
              permission={"message": "Allow rm?", "decision_reason": "risky", "blocked_path": "/x"})],
    ]
    coordinator, _ = await build(tmp_path, turn_with(c, calls))
    assert (await detail(coordinator, 1, "legacy"))["result"]["blocks"][0]["text"] == "plain string result"
    err = await detail(coordinator, 1, "err")
    assert err["is_error"] is True and err["status"] == "failed" and err["error"] == "exit code 1"
    den = await detail(coordinator, 1, "den")
    assert den["status"] == "denied" and den["permission_granted"] is False and den["requires_permission"] is True
    assert den["permission"] == {"message": "Allow rm?", "decision_reason": "risky", "blocked_path": "/x"}
    assert den["result_available"] is False and den["result"] is None


@pytest.mark.asyncio
async def test_states_without_result(tmp_path):
    c = Clock()
    calls = [lifecycle("run", "Bash", {"command": "sleep"}, c, end=None),
             [tool("aw", "Bash", {"command": "ls"}, c, status="awaiting_permission", requires_permission=True,
                   request_id="r1", permission={"message": "Allow?"})],
             lifecycle("int", "Bash", {"command": "x"}, c, end="interrupted", res=None)]
    coordinator, _ = await build(tmp_path, turn_with(c, calls, final=False))
    for tid, status in (("run", "running"), ("aw", "awaiting_permission"), ("int", "interrupted")):
        d = await detail(coordinator, 1, tid)
        assert d["status"] == status and d["result"] is None and d["result_available"] is False
    assert (await detail(coordinator, 1, "aw"))["permission"]["message"] == "Allow?"


# ------------------------------------------------------------------ caps

def test_input_caps():
    big = "a" * (INPUT_LEAF_CHARS + 10)
    capped, hit = cap_input({"command": big, "n": 1, "nested": {"list": [big, "x"]}})
    assert len(capped["command"]) == INPUT_LEAF_CHARS and len(capped["nested"]["list"][0]) == INPUT_LEAF_CHARS
    assert capped["n"] == 1 and sorted(hit) == ["command", "nested.list[0]"]
    many = {f"k{i}": "b" * (INPUT_LEAF_CHARS - 1) for i in range(8)}  # 1 MiB of leaves under the leaf cap
    capped, hit = cap_input(many)
    assert len(json.dumps(capped)) <= INPUT_MAX_BYTES and 0 < len(hit) < 8 + 1
    assert sum(1 for v in capped.values() if v == "") == len(hit)
    assert cap_input({"a": 1}) == ({"a": 1}, [])
    assert cap_input({"l": list(range(300_000))})[1] == ["$"]


def test_result_normalisation():
    assert normalize_result(None) is None
    r = normalize_result("x" * (BIG))
    assert r["truncated"] is True and len(r["blocks"][0]["text"]) == 256 * 1024 and r["total_chars"] == BIG
    small = base64.b64encode(b"\x89PNG" + b"0" * 100).decode()
    huge = "A" * (IMAGE_INLINE_MAX + 4)
    r = normalize_result([
        {"type": "text", "text": "hello"},
        {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": small}},
        {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": huge}},
        {"type": "weird", "x": 1}, "bare",
    ])
    kinds = [b["type"] for b in r["blocks"]]
    assert kinds == ["text", "image", "image", "json", "text"]
    assert r["blocks"][1]["data"] == small and r["blocks"][1]["media_type"] == "image/png"
    assert r["blocks"][2]["data"] is None and r["blocks"][2]["bytes"] == len(huge) * 3 // 4
    assert json.loads(r["blocks"][3]["text"]) == {"type": "weird", "x": 1}
    assert normalize_result({"content": "inner"})["blocks"][0]["text"] == "inner"
    assert normalize_result({"a": 1})["blocks"][0]["type"] == "json"


@pytest.mark.asyncio
async def test_oversize_result_and_input_through_the_route(tmp_path):
    c = Clock()
    calls = [lifecycle("big", "Bash", {"command": "y" * (200 * 1024)}, c, res="z" * BIG)]
    coordinator, _ = await build(tmp_path, turn_with(c, calls))
    d = await detail(coordinator, 1, "big")
    assert d["result"]["truncated"] is True and len(d["result"]["blocks"][0]["text"]) == 256 * 1024
    assert d["result"]["total_chars"] == BIG
    assert d["input_truncated"] == ["command"] and len(d["input"]["command"]) == INPUT_LEAF_CHARS


# ------------------------------------------------------------------ reading strategy

@pytest.mark.asyncio
async def test_unknown_turn_call_and_calls_of_other_turns(tmp_path):
    c = Clock()
    recs = turn_with(c, [lifecycle("a", "Bash", {"command": "1"}, c)], n=1) + turn_with(c, [lifecycle("b", "Bash", {"command": "2"}, c)], n=2)
    coordinator, _ = await build(tmp_path, recs)
    assert (await detail(coordinator, 2, "b"))["turn"] == 2
    for n, tid, code in ((1, "b", "tool_call_not_found"), (2, "a", "tool_call_not_found"), (1, "nope", "tool_call_not_found"),
                         (3, "a", "turn_not_found"), (0, "a", "turn_not_found")):
        with pytest.raises(ToolCallNotFoundError) as e:
            await detail(coordinator, n, tid)
        assert e.value.code == code
    assert await coordinator.get_tool_call_detail("no-such-session", 1, "a") is None


@pytest.mark.asyncio
async def test_a_call_continuing_into_the_next_turn_is_followed(tmp_path):
    """D7: the call started in turn 1, a new display-user message opened turn 2, the result arrives later."""
    c = Clock()
    recs = [user(1, c), assistant("1a", c, "x", has_tool_uses=True), *lifecycle("long", "Bash", {"command": "sleep"}, c, end=None),
            user(2, c, "queued"), tool("long", "Bash", {"command": "sleep"}, c, status="completed", result="finally"),
            assistant("2a", c, "ok"), result(2, c)]
    coordinator, _ = await build(tmp_path, recs)
    page = await coordinator.get_session_turns(SID, limit=10)
    assert [t["status"] for t in page["turns"]] == ["done", "continued"]
    d = await detail(coordinator, 1, "long")
    assert d["status"] == "completed" and d["result"]["blocks"][0]["text"] == "finally"
    # a call that began in turn 2 is not reachable through turn 1
    recs2 = recs + [user(3, c), *lifecycle("late", "Bash", {"command": "x"}, c), assistant("3a", c, "k"), result(3, c)]
    coordinator, _ = await build(tmp_path / "two", recs2)
    with pytest.raises(ToolCallNotFoundError):
        await detail(coordinator, 2, "late")
    assert (await detail(coordinator, 3, "late"))["status"] == "completed"


def test_scan_bound_equals_the_turn_scan_bound():
    assert DETAIL_SCAN_MAX_BYTES == TURN_SCAN_MAX_BYTES


@pytest.mark.asyncio
async def test_cost_is_bounded_by_the_turn_range_not_the_file(tmp_path, monkeypatch):
    c = Clock()
    old = []
    for i in range(40):
        old += simple_turn(i, c, "x" * 20_000)
    target = turn_with(c, [lifecycle("t", "Bash", {"command": "ls"}, c)], n=99)
    coordinator, _ = await build(tmp_path, old + target)
    state, _ = await coordinator._session_query.get_history_index_state(SID)  # warm the index first
    from backend.message_history_reader import FileMessageHistoryReader

    seen = []
    real = FileMessageHistoryReader.iter_records_with_offsets

    def spy(self, *a, **kw):
        seen.append((kw.get("start"), kw.get("end")))
        return real(self, *a, **kw)

    monkeypatch.setattr(FileMessageHistoryReader, "iter_records_with_offsets", spy)
    d = await detail(coordinator, 41, "t")
    assert d["status"] == "completed"
    (start, end), = seen
    assert start == state.turn_offset(40) and end <= state.end and (end - start) < 8 * 1024 * 1024
    assert start > 0.9 * state.end  # nothing before the turn is read


@pytest.mark.asyncio
async def test_duplicate_records_missing_ids_and_user_record_copies(tmp_path):
    c = Clock()
    carrier_copy = carrier(1, c)
    carrier_copy["metadata"] = {"has_tool_results": True, "tool_results": [{"tool_use_id": "dup", "content": "COPY"}]}
    calls = [lifecycle("dup", "Bash", {"command": "a"}, c, res="real"), [carrier_copy],
             [{"type": "tool_call", "timestamp": c.tick(), "session_id": SID, "name": "Bash", "status": "completed"}]]
    coordinator, _ = await build(tmp_path, turn_with(c, calls))
    d = await detail(coordinator, 1, "dup")
    assert d["result"]["blocks"][0]["text"] == "real"


def test_fold_is_shared_with_the_question_view():
    """``fold_call`` is the one fold: the detail fold and the turns fold produce the same question view."""
    c = Clock()
    recs = ask("q", c, QS1, answers={"Which rollout?": "Canary"})
    a, b = new_fold(), new_fold()
    for r in recs:
        fold_call(a, r)
    for r in recs:
        fold_call(b, r)
    assert question_view("q", a) == question_view("q", b)
    assert a["parent_tool_use_id"] is None and a["permission"] is not None


# ------------------------------------------------------------------ routes

URL = f"/api/sessions/{SID}/turns/1/tool-calls/bash"


def live_app(coordinator):
    from backend.application_service import ApplicationService

    service = ApplicationService(coordinator)
    service.get_session_exists = AsyncMock(return_value=True)
    return _app(service), service


@pytest.mark.asyncio
async def test_live_route_ok_headers_and_errors(tmp_path):
    c = Clock()
    coordinator, _ = await build(tmp_path, turn_with(c, [lifecycle("bash", "Bash", {"command": "ls"}, c)]))
    app, service = live_app(coordinator)
    r = await _get(app, URL)
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    assert r.json()["input"] == {"command": "ls"} and r.json()["schema_version"] == 1
    assert (await _get(app, f"/api/sessions/{SID}/turns/1/tool-calls/missing")).json()["detail"] == {"code": "tool_call_not_found"}
    r = await _get(app, f"/api/sessions/{SID}/turns/9/tool-calls/bash")
    assert r.status_code == 404 and r.json()["detail"] == {"code": "turn_not_found"}
    assert (await _get(app, f"/api/sessions/{SID}/turns/abc/tool-calls/bash")).status_code == 422
    r = await _get(app, f"/api/sessions/{SID}/turns/1/tool-calls/bad%20id%5C")
    assert r.status_code == 422 and r.json()["detail"] == {"code": "invalid_tool_use_id"}
    service.get_session_exists = AsyncMock(return_value=False)
    assert (await _get(app, URL)).status_code == 404
    service.get_session_exists = AsyncMock(return_value=True)
    from backend.models.messages import LegacyMessageFormatError
    for exc, status, detail in ((HistoryIndexBuildingError(SID), 503, "index_building"), (TurnsBusyError(SID), 503, "turns_busy"),
                                (LegacyMessageFormatError(SID, "x"), 422, {"code": "legacy_format"})):
        service.get_tool_call_detail = AsyncMock(side_effect=exc)
        r = await _get(app, URL)
        assert (r.status_code, r.json()["detail"]) == (status, detail)
        assert status != 503 or "retry-after" in r.headers
    service.get_tool_call_detail = AsyncMock(return_value=None)
    assert (await _get(app, URL)).status_code == 404


@pytest.mark.asyncio
async def test_busy_semaphore_answers_turns_busy(tmp_path, monkeypatch):
    import asyncio

    import backend.session_query as sq

    c = Clock()
    coordinator, _ = await build(tmp_path, turn_with(c, [lifecycle("bash", "Bash", {"command": "ls"}, c)]))
    monkeypatch.setattr(sq, "TURNS_BUSY_WAIT_S", 0.05)
    coordinator._session_query._turn_sems[SID] = asyncio.Semaphore(0)
    with pytest.raises(TurnsBusyError):
        await detail(coordinator, 1, "bash")


@pytest.mark.asyncio
async def test_archive_twin_parity_errors_and_file_untouched(tmp_path):
    c = Clock()
    recs = turn_with(c, [lifecycle("bash", "Bash", {"command": "ls"}, c, res="out"),
                         ask("q1", c, QS1, answers={"Which rollout?": "Canary"})])
    coordinator, _ = await build(tmp_path / "live", recs)
    live = await detail(coordinator, 1, "bash")
    f = write_archive(tmp_path, recs)
    before = (f.read_bytes(), f.stat().st_mtime_ns)
    attach(coordinator, tmp_path)
    arch = await coordinator.get_archive_tool_call_detail(SID, ARCHIVE, 1, "bash")
    assert arch.pop("archived") is True and arch.pop("archive_id") == ARCHIVE
    assert arch == live
    app, webui = app_for(coordinator)
    base = f"/api/projects/p1/archives/{SID}/{ARCHIVE}/turns/1/tool-calls"
    ok = await _get(app, f"{base}/q1")
    assert ok.status_code == 200 and ok.headers["cache-control"] == "no-store"
    assert ok.json()["answered_question"]["answers"] == {"Which rollout?": "Canary"}
    assert (await _get(app, f"{base}/nope")).json()["detail"] == {"code": "tool_call_not_found"}
    assert (await _get(app, f"/api/projects/p1/archives/{SID}/{ARCHIVE}/turns/7/tool-calls/q1")).json()["detail"] == {"code": "turn_not_found"}
    assert (await _get(app, f"/api/projects/p1/archives/{SID}/nope/turns/1/tool-calls/q1")).status_code == 404
    assert (await _get(app, f"/api/projects/p1/archives/{SID}/..%2Fx/turns/1/tool-calls/q1")).status_code == 404
    assert (await _get(app, f"{base}/bad%22id")).status_code == 422
    webui.service.validate_project_exists = AsyncMock(return_value=False)
    assert (await _get(app, f"{base}/q1")).status_code == 404
    assert (f.read_bytes(), f.stat().st_mtime_ns) == before


@pytest.mark.asyncio
async def test_live_file_is_never_modified_and_content_never_logged(tmp_path, caplog):
    caplog.set_level(logging.DEBUG)
    c = Clock()
    calls = [lifecycle("s", "Bash", {"command": SECRET}, c, res=SECRET)]
    coordinator, storage = await build(tmp_path, turn_with(c, calls))
    before = (storage.messages_file.read_bytes(), storage.messages_file.stat().st_mtime_ns)
    d = await detail(coordinator, 1, "s")
    assert d["input"]["command"] == SECRET
    assert (storage.messages_file.read_bytes(), storage.messages_file.stat().st_mtime_ns) == before
    text = "\n".join(r.getMessage() for r in caplog.records)
    assert SECRET not in text
    assert any(r.getMessage().startswith("tool call detail: key=") for r in caplog.records)


@pytest.mark.asyncio
async def test_nothing_is_cached_between_calls(tmp_path):
    c = Clock()
    coordinator, storage = await build(tmp_path, [user(1, c), assistant("1a", c, "x", has_tool_uses=True),
                                                  *lifecycle("t", "Bash", {"command": "x"}, c, end=None)])
    assert (await detail(coordinator, 1, "t"))["status"] == "running"
    await storage.append_message(dict(tool("t", "Bash", {"command": "x"}, c, status="completed", result="now")))
    d = await detail(coordinator, 1, "t")
    assert d["status"] == "completed" and d["result"]["blocks"][0]["text"] == "now"
