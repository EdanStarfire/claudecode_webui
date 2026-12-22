"""Issue #2461 (P12): the exact bodies the Portfolio turn panel builds (frontend/src/utils/permissionAnswer.js,
portfolioAnswer.js) round-trip through the real router and the real PermissionService callback. No SDK, no Claude."""

from __future__ import annotations

from unittest.mock import AsyncMock, patch

import pytest

from backend.tests.test_permission_service_session_grouping import _make_coordinator
from backend.tests.test_permission_session_ownership_2461 import _build, _raise


@pytest.fixture
def patched():
    with (
        patch("backend.permission_service.PermissionRequestMessage"),
        patch("backend.permission_service.PermissionInfo"),
    ):
        yield


SUGGESTIONS = [
    {"type": "addRules", "behavior": "allow", "destination": "session",
     "rules": [{"toolName": "Bash", "ruleContent": "ls:*"}, {"toolName": "Read", "ruleContent": ""}]},
    {"type": "addDirectories", "directories": ["/srv/app"], "destination": "session"},
    {"type": "setMode", "mode": "acceptEdits", "destination": "session"},
]


async def _answer(body, *, tool="Bash", params=None, suggestions=None):
    coord = _make_coordinator()
    coord.session_manager.update_allowed_tools = AsyncMock()
    coord.session_manager.update_additional_directories = AsyncMock()
    svc, client = _build(coord)
    task, rid = await _raise(svc, coord, "s1", tool=tool, params=params, suggestions=suggestions)
    r = await client.post(f"/api/sessions/s1/permission/{rid}", json=body)
    assert r.status_code == 200, r.text
    resp = await task
    # one more answer is never accepted
    again = await client.post(f"/api/sessions/s1/permission/{rid}", json=body)
    assert again.status_code in (404, 409)
    return resp, coord


@pytest.mark.asyncio
async def test_allow_once(patched):
    resp, coord = await _answer({"decision": "allow", "apply_suggestions": False}, suggestions=SUGGESTIONS)
    assert resp["behavior"] == "allow"
    assert not resp.get("updated_permissions")
    coord.session_manager.update_allowed_tools.assert_not_called()


@pytest.mark.asyncio
async def test_allow_for_session_applies_exactly_the_selected_set_with_destination_session(patched):
    body = {"decision": "allow", "apply_suggestions": True, "selected_suggestions": SUGGESTIONS}
    resp, coord = await _answer(body, suggestions=SUGGESTIONS)
    assert resp["behavior"] == "allow"
    updates = resp["updated_permissions"]
    assert [u.type for u in updates] == ["addRules", "addDirectories", "setMode"]
    assert all(u.destination == "session" for u in updates)
    assert [(r.tool_name, r.rule_content) for r in updates[0].rules] == [("Bash", "ls:*"), ("Read", "")]
    assert updates[1].directories == ["/srv/app"]
    assert updates[2].mode == "acceptEdits"
    assert sorted(coord.session_manager.update_allowed_tools.await_args.args[1]) == ["Bash(ls:*)", "Read"]
    coord.session_manager.update_additional_directories.assert_awaited_once_with("s1", ["/srv/app"])


@pytest.mark.asyncio
async def test_a_foreign_destination_is_forced_to_session(patched):
    sg = [{**SUGGESTIONS[2], "destination": "userSettings"}]
    resp, _ = await _answer(
        {"decision": "allow", "apply_suggestions": True, "selected_suggestions": sg}, suggestions=sg
    )
    assert [u.destination for u in resp["updated_permissions"]] == ["session"]


@pytest.mark.asyncio
async def test_deny_with_and_without_note(patched):
    resp, _ = await _answer({"decision": "deny", "apply_suggestions": False, "clarification_message": "use rg"})
    assert resp["behavior"] == "deny" and resp["message"] == "use rg" and resp["interrupt"] is False
    resp, _ = await _answer({"decision": "deny", "apply_suggestions": False})
    assert resp["behavior"] == "deny" and resp["message"] == "User denied permission"


@pytest.mark.asyncio
async def test_question_answer_updated_input(patched):
    qs = [{"question": "Which?", "header": "H", "multiSelect": False, "options": [{"label": "A", "description": "a"}]}]
    body = {"decision": "allow", "updated_input": {"questions": qs, "answers": {"Which?": "A"}}}
    resp, _ = await _answer(body, tool="AskUserQuestion", params={"questions": qs})
    assert resp["behavior"] == "allow"
    assert resp["updated_input"] == {"questions": qs, "answers": {"Which?": "A"}}
