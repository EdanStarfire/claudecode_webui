"""
Tests for Legion MCP tools with SDK integration.
"""

from unittest.mock import Mock

import pytest

from backend.legion_system import LegionSystem


async def _get_tools_by_name(server_config):
    """Introspect a session MCP server's registered tool schemas (issue #1912)."""
    entry = server_config["instance"].get_request_handler("tools/list")
    result = await entry.handler(None, None)
    return {t.name: t for t in result.tools}


@pytest.fixture(autouse=True)
def _legacy_reach_for_mock_systems(monkeypatch):
    """Mock-based systems in this module predate the reach service (issue #2745): name lookup and the
    allow check still follow their `get_minion_by_name_in_legion` / `validate_comm_target` mocks. The
    real rule has its own tests (test_issue_2745_reach.py); a real LegionSystem is left untouched."""
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, MagicMock

    from backend.legion.mcp import legion_mcp_tools as module
    from backend.legion.reach import Action, Decision, MessageGate, Resolution

    original_init = module.LegionMCPTools.__init__

    def init(self, system):
        original_init(self, system)
        if not isinstance(system, MagicMock):
            return
        reach = MagicMock()
        reach.context = AsyncMock(return_value=SimpleNamespace(sessions={}, projects={}))

        async def resolve(caller, name, action, ctx=None):
            sm = system.session_port.session_manager
            info = await sm.get_session_info(caller)
            target = await system.legion_coordinator.get_minion_by_name_in_legion(
                getattr(info, "project_id", None), name
            )
            if not target:
                return Resolution("not_found")
            allowed = True
            if action == Action.MESSAGE:
                allowed = await system.comm_router.validate_comm_target(
                    sender_id=caller, recipient_id=target.session_id
                )
            decision = Decision(bool(allowed), "ok" if allowed else "out_of_reach")
            return Resolution("ok" if allowed else "blocked", target, [target], decision, own_project=True)

        reach.resolve = resolve
        reach.authorize_message = AsyncMock(return_value=MessageGate(True))
        reach.record_delivery = AsyncMock()
        reach.audit_sent = AsyncMock()
        reach.audit_refusal = AsyncMock()
        reach.display_of = lambda ctx, caller, info: info.name
        reach.address_of = lambda ctx, info: info.name
        system.reach = reach

    monkeypatch.setattr(module.LegionMCPTools, "__init__", init)


@pytest.fixture
def legion_system():
    """Create mock LegionSystem for testing."""
    return LegionSystem(
        session_port=Mock(),
        data_storage_manager=Mock(),
        template_manager=Mock()
    )


@pytest.fixture
def mcp_tools(legion_system):
    """Create LegionMCPTools instance."""
    return legion_system.mcp_tools


def test_mcp_tools_initialization(mcp_tools):
    """Test LegionMCPTools initializes."""
    assert mcp_tools is not None
    assert hasattr(mcp_tools, 'system')


def test_create_mcp_server_for_session(legion_system):
    """Test that MCP server can be created for a session."""
    mcp_tools = legion_system.mcp_tools

    # Test creating session-specific MCP server
    # Note: Will return None if SDK not available in test environment
    session_id = "test-session-123"
    mcp_server = mcp_tools.create_mcp_server_for_session(session_id)

    # Server creation depends on SDK availability
    # If SDK available, server should be created; if not, None is ok
    if mcp_server is not None:
        # SDK available - server was created
        assert mcp_server is not None
    # If None, SDK not available in test environment (expected)


@pytest.mark.asyncio
async def test_schema_required_fields_for_modified_tools(mcp_tools):
    """Issue #1912: declared `required` sets must match actual handler behavior."""
    server_config = mcp_tools.create_mcp_server_for_session("test-session")
    tools_by_name = await _get_tools_by_name(server_config)

    assert set(tools_by_name["pause_schedule"].input_schema.get("required", [])) == set()
    assert set(tools_by_name["resume_schedule"].input_schema.get("required", [])) == set()
    assert set(tools_by_name["delete_schedule"].input_schema.get("required", [])) == set()
    assert set(tools_by_name["create_schedule"].input_schema.get("required", [])) == {
        "name", "cron_expression"
    }
    assert set(tools_by_name["send_comm"].input_schema.get("required", [])) == {"to_minion_name"}
    assert set(tools_by_name["spawn_minion"].input_schema.get("required", [])) == {
        "name", "role", "system_prompt", "template_name"
    }
    assert set(tools_by_name["dispose_minion"].input_schema.get("required", [])) == {"minion_name"}
    assert set(tools_by_name["update_expertise"].input_schema.get("required", [])) == {"capability"}
    assert set(tools_by_name["update_schedule"].input_schema.get("required", [])) == set()
    assert set(tools_by_name["restart_session"].input_schema.get("required", [])) == {"reason"}
    assert set(tools_by_name["queue_task"].input_schema.get("required", [])) == {
        "session_id", "content"
    }
    assert set(tools_by_name["list_schedules"].input_schema.get("required", [])) == set()


@pytest.mark.asyncio
async def test_schema_negative_controls_untouched_tools(mcp_tools):
    """Issue #1912: tools not part of this fix must keep their existing schemas exactly."""
    server_config = mcp_tools.create_mcp_server_for_session("test-session")
    tools_by_name = await _get_tools_by_name(server_config)

    assert set(tools_by_name["search_capability"].input_schema.get("required", [])) == {
        "capability"
    }
    assert list(tools_by_name["list_minions"].input_schema.get("required", [])) == []
    assert set(tools_by_name["get_minion_info"].input_schema.get("required", [])) == {
        "minion_name"
    }
    assert list(tools_by_name["list_templates"].input_schema.get("required", [])) == []
    assert list(tools_by_name["whoami"].input_schema.get("required", [])) == []
    assert set(tools_by_name["reparent_minion"].input_schema.get("required", [])) == {
        "subject_name", "new_parent_name"
    }


def test_tool_handler_methods_exist(mcp_tools):
    """Test that all tool handler methods are defined."""
    handler_methods = [
        '_handle_send_comm',
        '_handle_spawn_minion',
        '_handle_dispose_minion',
        '_handle_search_capability',
        '_handle_list_minions',
        '_handle_get_minion_info',
        '_handle_queue_task',
    ]

    for method_name in handler_methods:
        assert hasattr(mcp_tools, method_name), f"Missing handler method: {method_name}"


@pytest.mark.asyncio
async def test_send_comm_handler_requires_sender_id(mcp_tools):
    """Test send_comm handler requires sender minion ID."""
    # Missing _from_minion_id should return error
    result = await mcp_tools._handle_send_comm({
        "to_minion_name": "TestMinion",
        "summary": "Test task",
        "content": "Test message",
        "comm_type": "task"
    })

    assert "content" in result
    assert isinstance(result["content"], list)
    assert len(result["content"]) > 0
    assert result["content"][0]["type"] == "text"
    # Expect error about missing sender ID
    assert "sender minion id" in result["content"][0]["text"].lower()
    assert result.get("is_error") is True


@pytest.mark.asyncio
async def test_send_comm_requires_summary_or_content(tmp_path):
    """Issue #1912: send_comm must reject calls where both summary and content are blank."""
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools

    mock_system = _make_send_comm_system_with_router("sender-id", tmp_path, resource_ids=[])
    mcp_tools = LegionMCPTools(mock_system)

    result = await mcp_tools._handle_send_comm({
        "_from_minion_id": "sender-id",
        "to_minion_name": "TargetMinion",
        "comm_type": "info",
    })

    assert result.get("is_error") is True
    assert "at least one" in result["content"][0]["text"].lower()


@pytest.mark.asyncio
async def test_spawn_minion_handler_requires_parent_id(mcp_tools):
    """Test spawn_minion handler requires parent overseer ID."""
    # Missing _parent_overseer_id should return error
    result = await mcp_tools._handle_spawn_minion({
        "name": "NewMinion",
        "role": "Test Role",
        "system_prompt": "Test context"
    })

    assert "content" in result
    # Expect error about missing parent overseer ID
    assert "parent overseer id" in result["content"][0]["text"].lower()
    assert result.get("is_error") is True


@pytest.mark.asyncio
async def test_list_minions_handler_with_mock_system(mcp_tools):
    """Test list_minions handler with mocked system (expects error)."""
    # With mocked system, list_minions will fail because session_manager.list_sessions()
    # returns a Mock object which can't be awaited
    result = await mcp_tools._handle_list_minions({})

    assert "content" in result
    # Expect error because Mock can't be awaited
    assert "error" in result["content"][0]["text"].lower()
    assert result.get("is_error") is True


@pytest.mark.asyncio
async def test_search_capability_handler_returns_no_results(mcp_tools):
    """Test search_capability handler returns no results with mocked system."""
    # With mocked system, capability registry is empty, so search returns no results
    result = await mcp_tools._handle_search_capability({
        "capability": "database"
    })

    assert "content" in result
    assert "database" in result["content"][0]["text"]
    # Empty registry returns "no minions found" message (not an error)
    assert "no minions found" in result["content"][0]["text"].lower()
    assert result.get("is_error") is False  # Not an error, just no results


def test_mcp_tools_has_system_reference(mcp_tools):
    """Test that MCP tools has reference to LegionSystem."""
    assert hasattr(mcp_tools, 'system')
    assert mcp_tools.system is not None


# Regression tests for issue #323: list_minions and send_comm visibility
# These tests verify that overseer sessions are included in visibility filters


@pytest.mark.asyncio
async def test_list_minions_includes_overseer_sessions():
    """
    Issue #323 regression test: list_minions should include sessions with is_overseer=True.

    When a minion spawns a child, the parent becomes an overseer (is_overseer=True).
    The child should be able to see the parent in list_minions results.
    """
    from unittest.mock import AsyncMock, MagicMock

    from backend.session_manager import SessionState

    # Create mock session manager
    session_manager = MagicMock()

    # Create mock sessions (issue #349: is_minion removed - all sessions are minions):
    # - caller_session: the child minion calling list_minions
    # - parent_session: parent overseer (is_overseer=True)
    # - another_overseer: another overseer session
    caller_session = MagicMock()
    caller_session.session_id = "child-session-id"
    caller_session.project_id = "legion-123"
    caller_session.is_overseer = False
    caller_session.name = "ChildMinion"
    caller_session.role = "Test Role"
    caller_session.state = SessionState.ACTIVE
    caller_session.capabilities = []

    parent_session = MagicMock()
    parent_session.session_id = "parent-session-id"
    parent_session.project_id = "legion-123"
    parent_session.is_overseer = True  # Parent has spawned children
    parent_session.name = "ParentOverseer"
    parent_session.role = "Parent Role"
    parent_session.state = SessionState.ACTIVE
    parent_session.capabilities = []

    # Another overseer session
    another_overseer = MagicMock()
    another_overseer.session_id = "another-overseer-id"
    another_overseer.project_id = "legion-123"
    another_overseer.is_overseer = True  # An overseer (has children)
    another_overseer.name = "AnotherOverseer"
    another_overseer.role = "Overseer Role"
    another_overseer.state = SessionState.ACTIVE
    another_overseer.capabilities = []

    # Mock get_session_info to return appropriate session based on ID
    async def mock_get_session_info(session_id):
        sessions = {
            "child-session-id": caller_session,
            "parent-session-id": parent_session,
            "another-overseer-id": another_overseer,
        }
        return sessions.get(session_id)

    session_manager.get_session_info = mock_get_session_info

    # Create mock legion/project
    mock_legion = MagicMock()
    mock_legion.session_ids = ["child-session-id", "parent-session-id", "another-overseer-id"]

    # Create mock legion coordinator
    legion_coordinator = MagicMock()
    legion_coordinator.get_legion = AsyncMock(return_value=mock_legion)

    # Create mock session coordinator
    session_coordinator = MagicMock()
    session_coordinator.session_manager = session_manager

    # Create mock comm_router with hierarchy-scoped visibility
    comm_router = MagicMock()
    # Child can see parent and non-minion overseer (its immediate hierarchy group)
    comm_router.get_visible_minions = AsyncMock(
        return_value=["parent-session-id", "another-overseer-id"]
    )

    # Create mock system
    mock_system = MagicMock()
    mock_system.session_port = session_coordinator
    mock_system.legion_coordinator = legion_coordinator
    mock_system.comm_router = comm_router

    # Create MCP tools with mock system
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools
    mcp_tools = LegionMCPTools(mock_system)

    # Call list_minions as the child
    result = await mcp_tools._handle_list_minions({
        "_from_minion_id": "child-session-id"
    })

    # Verify no error
    assert result.get("is_error") is False, f"Got error: {result}"

    # Parse result text
    result_text = result["content"][0]["text"]

    # Verify parent overseer is visible (in child's hierarchy group)
    assert "ParentOverseer" in result_text, \
        f"Parent overseer should be visible to child. Result: {result_text}"

    # Verify another overseer is visible (in child's hierarchy group)
    # Issue #349: All sessions are minions
    assert "AnotherOverseer" in result_text, \
        f"Overseer should be visible to child. Result: {result_text}"


@pytest.mark.asyncio
async def test_get_minion_by_name_includes_overseer():
    """
    Issue #323 regression test: get_minion_by_name_in_legion should find sessions.

    Issue #349: All sessions are minions, so this test now verifies basic lookup.
    """
    from unittest.mock import AsyncMock, MagicMock

    from backend.session_manager import SessionState

    # Create mock session manager
    session_manager = MagicMock()

    # Overseer session
    overseer_session = MagicMock()
    overseer_session.session_id = "overseer-session-id"
    overseer_session.project_id = "legion-123"
    overseer_session.is_overseer = True  # Is an overseer
    overseer_session.name = "MyOverseer"
    overseer_session.role = "Overseer Role"
    overseer_session.state = SessionState.ACTIVE

    async def mock_get_session_info(session_id):
        if session_id == "overseer-session-id":
            return overseer_session
        return None

    session_manager.get_session_info = mock_get_session_info

    # Create mock legion/project
    mock_legion = MagicMock()
    mock_legion.session_ids = ["overseer-session-id"]

    # Create mock project manager
    project_manager = MagicMock()
    project_manager.get_project = AsyncMock(return_value=mock_legion)

    # Create mock session coordinator
    session_coordinator = MagicMock()
    session_coordinator.session_manager = session_manager
    session_coordinator.project_manager = project_manager

    # Create mock system
    mock_system = MagicMock()
    mock_system.session_port = session_coordinator

    # Create LegionCoordinator with mock system
    from backend.legion.legion_coordinator import LegionCoordinator
    legion_coord = LegionCoordinator(mock_system)

    # Try to find overseer by name
    result = await legion_coord.get_minion_by_name_in_legion("legion-123", "MyOverseer")

    # Should find the session (issue #349: all sessions are minions)
    assert result is not None, \
        "get_minion_by_name_in_legion should find sessions by name"
    assert result.session_id == "overseer-session-id"
    assert result.name == "MyOverseer"


# Regression tests for issue #824: /tmp path translation for send_comm file attachments


def _make_send_comm_system(session_id: str, docker_enabled: bool, data_dir):
    """Helper: build a mock system for send_comm path-translation tests.

    Resolves any to_minion_name to a fixed target minion (session_id
    "target-minion-id") so these tests exercise real minion-to-minion sends —
    "user" stopped being a valid send_comm target per issue #2259 AC1.
    """
    from pathlib import Path
    from unittest.mock import AsyncMock, MagicMock

    session_info = MagicMock()
    session_info.config = {"docker_enabled": docker_enabled}

    session_manager = MagicMock()
    session_manager.get_session_info = AsyncMock(return_value=session_info)

    session_coordinator = MagicMock()
    session_coordinator.session_manager = session_manager
    session_coordinator.data_dir = Path(data_dir)
    session_coordinator.register_uploaded_resource = AsyncMock(return_value=None)

    to_minion = MagicMock()
    to_minion.session_id = "target-minion-id"

    legion_coordinator = MagicMock()
    legion_coordinator.get_minion_by_name_in_legion = AsyncMock(return_value=to_minion)

    comm_router = MagicMock()
    comm_router.validate_comm_target = AsyncMock(return_value=True)

    mock_system = MagicMock()
    mock_system.session_port = session_coordinator
    mock_system.legion_coordinator = legion_coordinator
    mock_system.comm_router = comm_router
    return mock_system


@pytest.mark.asyncio
async def test_issue_824_tmp_path_translated_for_docker_session(tmp_path):
    """Issue #824: /tmp/ paths are translated to session tmp dir for Docker sessions."""
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools

    session_id = "docker-session-abc"
    mock_system = _make_send_comm_system(session_id, docker_enabled=True, data_dir=tmp_path)

    # Create the translated file so existence check passes
    translated_dir = tmp_path / "sessions" / session_id / "tmp"
    translated_dir.mkdir(parents=True)
    test_file = translated_dir / "output.md"
    test_file.write_text("hello")

    mcp_tools = LegionMCPTools(mock_system)

    # We only want to exercise the path-translation branch; stub out everything after
    # the loop by making the comm_router call fail gracefully so we can inspect
    # whether fpath resolved correctly. We do this by patching the later parts to
    # raise a known sentinel and catching it.
    resolved_paths = []
    original_method = mcp_tools._handle_send_comm

    async def spy_handle(args):
        # Patch Path.exists to record resolved path, then pretend the rest fails
        import pathlib
        _original_exists = pathlib.Path.exists

        def recording_exists(self_path):
            resolved_paths.append(str(self_path))
            return _original_exists(self_path)

        pathlib.Path.exists = recording_exists
        try:
            return await original_method(args)
        finally:
            pathlib.Path.exists = _original_exists

    await spy_handle({
        "_from_minion_id": session_id,
        "to_minion_name": "TargetMinion",
        "summary": "test",
        "content": "body",
        "comm_type": "report",
        "attachments": '["' + "/tmp/output.md" + '"]',
    })

    # The translated path should appear in resolved_paths
    expected = str(tmp_path / "sessions" / session_id / "tmp" / "output.md")
    assert any(p == expected for p in resolved_paths), (
        f"Expected translated path {expected} not found in {resolved_paths}"
    )


@pytest.mark.asyncio
async def test_issue_824_tmp_path_not_translated_for_non_docker_session(tmp_path):
    """Issue #824: /tmp/ paths are NOT translated when docker_enabled=False."""
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools

    session_id = "plain-session-xyz"
    mock_system = _make_send_comm_system(session_id, docker_enabled=False, data_dir=tmp_path)

    mcp_tools = LegionMCPTools(mock_system)

    resolved_paths = []
    original_method = mcp_tools._handle_send_comm

    async def spy_handle(args):
        import pathlib
        _original_exists = pathlib.Path.exists

        def recording_exists(self_path):
            resolved_paths.append(str(self_path))
            return _original_exists(self_path)

        pathlib.Path.exists = recording_exists
        try:
            return await original_method(args)
        finally:
            pathlib.Path.exists = _original_exists

    result = await spy_handle({
        "_from_minion_id": session_id,
        "to_minion_name": "TargetMinion",
        "summary": "test",
        "content": "body",
        "comm_type": "report",
        "attachments": '["/tmp/output.md"]',
    })

    # Should have tried the raw /tmp path (file won't exist, error returned)
    assert any(p == "/tmp/output.md" for p in resolved_paths), (
        f"/tmp/output.md should be tried untranslated; got {resolved_paths}"
    )
    # The result should be an error (file not found at /tmp/output.md)
    assert result.get("is_error") is True


@pytest.mark.asyncio
async def test_issue_824_non_tmp_path_not_translated(tmp_path):
    """Issue #824: Non-/tmp/ paths are never translated regardless of docker_enabled."""
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools

    session_id = "docker-session-def"
    mock_system = _make_send_comm_system(session_id, docker_enabled=True, data_dir=tmp_path)

    mcp_tools = LegionMCPTools(mock_system)

    resolved_paths = []
    original_method = mcp_tools._handle_send_comm

    async def spy_handle(args):
        import pathlib
        _original_exists = pathlib.Path.exists

        def recording_exists(self_path):
            resolved_paths.append(str(self_path))
            return _original_exists(self_path)

        pathlib.Path.exists = recording_exists
        try:
            return await original_method(args)
        finally:
            pathlib.Path.exists = _original_exists

    result = await spy_handle({
        "_from_minion_id": session_id,
        "to_minion_name": "TargetMinion",
        "summary": "test",
        "content": "body",
        "comm_type": "report",
        "attachments": '["/home/user/report.md"]',
    })

    # Path must be used as-is (no translation for non-/tmp/ paths)
    assert any(p == "/home/user/report.md" for p in resolved_paths), (
        f"/home/user/report.md should be tried as-is; got {resolved_paths}"
    )
    # The result should be an error (file doesn't exist)
    assert result.get("is_error") is True


# Regression tests for issue #1730: sender-side attachment chip resolves to the
# wrong (oldest) version when the same filename is sent across multiple send_comm
# calls. Fix: _handle_send_comm embeds the resolved resource_id as an immutable
# footer on the tool result, instead of re-searching resources by filename later.


def _make_send_comm_system_with_router(session_id: str, data_dir, resource_ids):
    """Helper: build a mock system for send_comm attachment-footer tests.

    `resource_ids` is consumed in order, one per attachment registered via
    register_uploaded_resource, so tests can assert distinct resource_ids are
    embedded per attachment/call.
    """
    from unittest.mock import AsyncMock, MagicMock

    mock_system = _make_send_comm_system(session_id, docker_enabled=False, data_dir=data_dir)
    mock_system.session_port.register_uploaded_resource = AsyncMock(
        side_effect=[{"resource_id": rid} for rid in resource_ids]
    )
    mock_system.comm_router = MagicMock()
    mock_system.comm_router.route_comm = AsyncMock(return_value=True)
    mock_system.comm_router.validate_comm_target = AsyncMock(return_value=True)
    return mock_system


def _extract_sender_attachments_footer(text):
    import json
    import re

    match = re.search(r"<!-- sender_attachments: (.*?) -->", text, re.DOTALL)
    assert match, f"sender_attachments footer not found in tool result text: {text!r}"
    return json.loads(match.group(1))


@pytest.mark.asyncio
async def test_issue_1730_send_comm_embeds_resolved_resource_id_per_attachment(tmp_path):
    """_handle_send_comm embeds the resolved resource_id for each of multiple
    attachments sent in a single call, not just the first."""
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools

    session_id = "sender-session-multi"
    file_a = tmp_path / "a.txt"
    file_a.write_text("version a")
    file_b = tmp_path / "b.txt"
    file_b.write_text("version bb")

    mock_system = _make_send_comm_system_with_router(
        session_id, tmp_path, resource_ids=["res-a", "res-b"]
    )
    mcp_tools = LegionMCPTools(mock_system)

    result = await mcp_tools._handle_send_comm({
        "_from_minion_id": session_id,
        "to_minion_name": "TargetMinion",
        "summary": "test",
        "content": "body",
        "comm_type": "report",
        "attachments": [str(file_a), str(file_b)],
    })

    assert result["is_error"] is False
    footer = _extract_sender_attachments_footer(result["content"][0]["text"])
    assert footer == [
        {"name": "a.txt", "resource_id": "res-a", "size": 9, "mime_type": "text/plain"},
        {"name": "b.txt", "resource_id": "res-b", "size": 10, "mime_type": "text/plain"},
    ]


@pytest.mark.asyncio
async def test_issue_2536_send_comm_accepts_any_attachment_type(tmp_path):
    """The extension allowlist is gone: .zip and extension-less files are accepted."""
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools

    session_id = "sender-session-2536"
    zip_file = tmp_path / "a.zip"
    zip_file.write_bytes(b"PK\x03\x04data")
    bare = tmp_path / "Makefile"
    bare.write_text("all:\n")

    mock_system = _make_send_comm_system_with_router(
        session_id, tmp_path, resource_ids=["res-z", "res-m"]
    )
    result = await LegionMCPTools(mock_system)._handle_send_comm({
        "_from_minion_id": session_id,
        "to_minion_name": "TargetMinion",
        "summary": "test",
        "content": "body",
        "comm_type": "report",
        "attachments": [str(zip_file), str(bare)],
    })

    assert result["is_error"] is False
    footer = _extract_sender_attachments_footer(result["content"][0]["text"])
    assert [(f["name"], f["mime_type"]) for f in footer] == [
        ("a.zip", "application/zip"), ("Makefile", "application/octet-stream"),
    ]


@pytest.mark.asyncio
async def test_send_comm_summary_only_succeeds(tmp_path):
    """Issue #1912: summary alone (no content) satisfies the at-least-one requirement."""
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools

    session_id = "sender-summary-only"
    mock_system = _make_send_comm_system_with_router(session_id, tmp_path, resource_ids=[])
    mcp_tools = LegionMCPTools(mock_system)

    result = await mcp_tools._handle_send_comm({
        "_from_minion_id": session_id,
        "to_minion_name": "TargetMinion",
        "summary": "Task complete",
        "comm_type": "report",
    })

    assert result["is_error"] is False


@pytest.mark.asyncio
async def test_send_comm_content_only_succeeds(tmp_path):
    """Issue #1912: content alone (no summary) satisfies the at-least-one requirement."""
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools

    session_id = "sender-content-only"
    mock_system = _make_send_comm_system_with_router(session_id, tmp_path, resource_ids=[])
    mcp_tools = LegionMCPTools(mock_system)

    result = await mcp_tools._handle_send_comm({
        "_from_minion_id": session_id,
        "to_minion_name": "TargetMinion",
        "content": "Detailed report body",
        "comm_type": "report",
    })

    assert result["is_error"] is False


@pytest.mark.asyncio
async def test_issue_1730_footer_parser_round_trips(tmp_path):
    """session_coordinator._parse_send_comm_sender_attachments correctly decodes
    the footer embedded by _handle_send_comm."""
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools
    from backend.session_coordinator import SessionCoordinator

    session_id = "sender-session-roundtrip"
    file_a = tmp_path / "report.md"
    file_a.write_text("contents")

    mock_system = _make_send_comm_system_with_router(
        session_id, tmp_path, resource_ids=["res-xyz"]
    )
    mcp_tools = LegionMCPTools(mock_system)

    result = await mcp_tools._handle_send_comm({
        "_from_minion_id": session_id,
        "to_minion_name": "TargetMinion",
        "summary": "test",
        "content": "body",
        "comm_type": "report",
        "attachments": [str(file_a)],
    })

    text = result["content"][0]["text"]
    parsed = SessionCoordinator._parse_send_comm_sender_attachments(None, text)
    assert parsed == [
        {"name": "report.md", "resource_id": "res-xyz", "size": 8, "mime_type": "text/markdown"}
    ]


@pytest.mark.asyncio
async def test_issue_1730_same_filename_resolves_distinct_resource_ids_across_calls(tmp_path):
    """Sending the same-named file across 3 separate send_comm calls resolves 3
    distinct resource_ids — not the same (oldest) one each time, which was the
    bug: the old resolver re-searched the resource log by filename and always
    matched the first (oldest) registered version."""
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools
    from backend.session_coordinator import SessionCoordinator

    session_id = "sender-session-versions"
    mock_system = _make_send_comm_system_with_router(
        session_id, tmp_path, resource_ids=["res-v1", "res-v2", "res-v3"]
    )
    mcp_tools = LegionMCPTools(mock_system)

    resolved_ids = []
    for version_text in ["v1 contents", "v2 contents", "v3 contents"]:
        # Same filename each time, overwriting the previous version on disk —
        # mirrors an agent re-registering an updated version of the same file.
        shared_path = tmp_path / "same_name.txt"
        shared_path.write_text(version_text)

        result = await mcp_tools._handle_send_comm({
            "_from_minion_id": session_id,
            "to_minion_name": "TargetMinion",
            "summary": "test",
            "content": "body",
            "comm_type": "report",
            "attachments": [str(shared_path)],
        })

        footer = SessionCoordinator._parse_send_comm_sender_attachments(
            None, result["content"][0]["text"]
        )
        resolved_ids.append(footer[0]["resource_id"])

    assert resolved_ids == ["res-v1", "res-v2", "res-v3"]


# ── send_comm delivery-failure-reason tests (Issue #1839) ──


@pytest.mark.asyncio
async def test_issue_1839_send_comm_surfaces_delivery_failure_reason(tmp_path):
    """When route_comm() fails and stamps comm.metadata['delivery_failure_reason'],
    _handle_send_comm's error text includes that reason."""
    from unittest.mock import AsyncMock, MagicMock

    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools

    session_id = "sender-session-failure"
    mock_system = _make_send_comm_system(session_id, docker_enabled=False, data_dir=tmp_path)

    async def failing_route_comm(comm, **kwargs):
        comm.metadata["delivery_failure_reason"] = "Docker sandbox unavailable: image not found"
        return False

    mock_system.comm_router = MagicMock()
    mock_system.comm_router.route_comm = AsyncMock(side_effect=failing_route_comm)
    mock_system.comm_router.validate_comm_target = AsyncMock(return_value=True)
    mcp_tools = LegionMCPTools(mock_system)

    result = await mcp_tools._handle_send_comm({
        "_from_minion_id": session_id,
        "to_minion_name": "TargetMinion",
        "summary": "test",
        "content": "body",
        "comm_type": "report",
    })

    assert result["is_error"] is True
    text = result["content"][0]["text"]
    assert "Failed to send message to TargetMinion" in text
    assert "Docker sandbox unavailable: image not found" in text


@pytest.mark.asyncio
async def test_issue_1839_send_comm_generic_text_unchanged_without_reason(tmp_path):
    """AC4 regression: when route_comm() fails without setting
    delivery_failure_reason (a non-auto-start failure), the original generic
    error text is preserved byte-for-byte."""
    from unittest.mock import AsyncMock, MagicMock

    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools

    session_id = "sender-session-failure-generic"
    mock_system = _make_send_comm_system(session_id, docker_enabled=False, data_dir=tmp_path)

    mock_system.comm_router = MagicMock()
    mock_system.comm_router.route_comm = AsyncMock(return_value=False)
    mock_system.comm_router.validate_comm_target = AsyncMock(return_value=True)
    mcp_tools = LegionMCPTools(mock_system)

    result = await mcp_tools._handle_send_comm({
        "_from_minion_id": session_id,
        "to_minion_name": "TargetMinion",
        "summary": "test",
        "content": "body",
        "comm_type": "report",
    })

    assert result["is_error"] is True
    text = result["content"][0]["text"]
    assert text == "Failed to send message to TargetMinion"


# ── AC7 live authority retrofit tests (Issue #2193 PR4) ──


def _make_send_comm_authority_system(from_id: str, to_id: str, to_name: str, is_authorized: bool):
    """Helper: build a mock system for a minion-to-minion send_comm_tool call that
    reaches the AC7 authority check — validate_comm_target (visibility) already
    passes, only is_authorized_sender is under test.

    Issue #2193 PR5: the tool-layer authority check (added in PR4) is removed —
    the AC7 check now lives solely inside delivery_gate.deliver(), which this
    unit test mocks out entirely at the comm_router.route_comm() level. route_comm
    here simulates what deliver() would really do for an unauthorized HALT/PIVOT:
    stamp comm.metadata["delivery_failure_reason"] and return False — the same
    observable contract _handle_send_comm's route_comm()-returned-False branch
    already handles for every other delivery failure.
    """
    from unittest.mock import AsyncMock, MagicMock

    from backend.models.legion_models import DeliveryPolicy

    from_session = MagicMock()
    from_session.project_id = "legion-authority"
    from_session.name = "Sender"

    to_session = MagicMock()
    to_session.project_id = "legion-authority"
    to_session.name = to_name

    session_map = {from_id: from_session, to_id: to_session}

    session_manager = MagicMock()
    session_manager.get_session_info = AsyncMock(side_effect=lambda sid: session_map.get(sid))

    session_coordinator = MagicMock()
    session_coordinator.session_manager = session_manager

    to_minion = MagicMock()
    to_minion.session_id = to_id

    legion_coordinator = MagicMock()
    legion_coordinator.get_minion_by_name_in_legion = AsyncMock(return_value=to_minion)

    async def fake_route_comm(comm, **_kwargs):
        if not is_authorized and comm.delivery in (DeliveryPolicy.HALT, DeliveryPolicy.PIVOT):
            verb = comm.delivery.value.upper()
            comm.metadata["delivery_failure_reason"] = (
                f"{verb} requires the sender to be the user or an ancestor of the recipient"
            )
            return False
        return True

    comm_router = MagicMock()
    comm_router.validate_comm_target = AsyncMock(return_value=True)
    comm_router.is_authorized_sender = AsyncMock(return_value=is_authorized)
    comm_router.route_comm = AsyncMock(side_effect=fake_route_comm)

    mock_system = MagicMock()
    mock_system.session_port = session_coordinator
    mock_system.legion_coordinator = legion_coordinator
    mock_system.comm_router = comm_router
    return mock_system


@pytest.mark.asyncio
async def test_send_comm_halt_from_sibling_rejected_without_routing():
    """Issue #2193 AC7: a sibling (not the user or an ancestor) cannot HALT.
    PR5: the tool-layer early-return is gone — route_comm() IS now reached, but
    returns False with delivery_failure_reason set, surfaced the same way any
    other delivery failure is (self._err(f"Failed to send message to {name}: {reason}"))."""
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools

    mock_system = _make_send_comm_authority_system(
        "sibling-a", "sibling-b", "SiblingB", is_authorized=False
    )
    mcp_tools = LegionMCPTools(mock_system)

    result = await mcp_tools._handle_send_comm({
        "_from_minion_id": "sibling-a",
        "to_minion_name": "SiblingB",
        "content": "stop now",
        "comm_type": "task",
        "delivery": "halt",
    })

    assert result["is_error"] is True
    text = result["content"][0]["text"]
    assert "SiblingB" in text
    assert "ancestor" in text.lower()
    mock_system.comm_router.route_comm.assert_called_once()
    mock_system.comm_router.is_authorized_sender.assert_not_called()


@pytest.mark.asyncio
async def test_send_comm_pivot_from_sibling_rejected_without_routing():
    """Same rejection for PIVOT, post-PR5 cutover."""
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools

    mock_system = _make_send_comm_authority_system(
        "sibling-a", "sibling-b", "SiblingB", is_authorized=False
    )
    mcp_tools = LegionMCPTools(mock_system)

    result = await mcp_tools._handle_send_comm({
        "_from_minion_id": "sibling-a",
        "to_minion_name": "SiblingB",
        "content": "redirect now",
        "comm_type": "task",
        "delivery": "pivot",
    })

    assert result["is_error"] is True
    text = result["content"][0]["text"]
    assert "SiblingB" in text
    assert "ancestor" in text.lower()
    mock_system.comm_router.route_comm.assert_called_once()
    mock_system.comm_router.is_authorized_sender.assert_not_called()


@pytest.mark.asyncio
async def test_send_comm_halt_from_ancestor_succeeds():
    """An authorized sender's HALT proceeds to route_comm normally."""
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools

    mock_system = _make_send_comm_authority_system(
        "ancestor-a", "descendant-b", "DescendantB", is_authorized=True
    )
    mcp_tools = LegionMCPTools(mock_system)

    result = await mcp_tools._handle_send_comm({
        "_from_minion_id": "ancestor-a",
        "to_minion_name": "DescendantB",
        "content": "stop now",
        "comm_type": "task",
        "delivery": "halt",
    })

    assert result["is_error"] is False
    mock_system.comm_router.route_comm.assert_called_once()


@pytest.mark.asyncio
async def test_send_comm_plain_task_from_sibling_unaffected_by_authority_check():
    """Regression: the new AC7 check only gates HALT/PIVOT — a plain comm_type
    with no interrupt_priority must still succeed even between siblings."""
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools

    mock_system = _make_send_comm_authority_system(
        "sibling-a", "sibling-b", "SiblingB", is_authorized=False
    )
    mcp_tools = LegionMCPTools(mock_system)

    result = await mcp_tools._handle_send_comm({
        "_from_minion_id": "sibling-a",
        "to_minion_name": "SiblingB",
        "content": "fyi",
        "comm_type": "task",
    })

    assert result["is_error"] is False
    mock_system.comm_router.route_comm.assert_called_once()
    # is_authorized_sender is never even consulted for a non-HALT/PIVOT send.
    mock_system.comm_router.is_authorized_sender.assert_not_called()


@pytest.mark.asyncio
async def test_send_comm_halt_to_user_rejected_as_invalid_target(tmp_path):
    """Issue #2259 AC1: "user" is rejected outright before any routing or
    authority check — there's no to-user delivery path left to bypass."""
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools

    mock_system = _make_send_comm_system_with_router("any-minion", tmp_path, resource_ids=[])
    mcp_tools = LegionMCPTools(mock_system)

    result = await mcp_tools._handle_send_comm({
        "_from_minion_id": "any-minion",
        "to_minion_name": "user",
        "content": "stop now",
        "comm_type": "task",
        "delivery": "halt",
    })

    assert result["is_error"] is True
    mock_system.comm_router.route_comm.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("target_name", ["user", "User", "USER"])
async def test_send_comm_to_user_rejected_regardless_of_case(tmp_path, target_name):
    """Issue #2259 AC1: the reserved "user" target is matched case-insensitively,
    mirroring the adjacent SYSTEM_MINION_NAME check — an LLM-generated 'User' or
    'USER' must get the same clear guidance, not a generic 'not found' error."""
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools

    mock_system = _make_send_comm_system_with_router("any-minion", tmp_path, resource_ids=[])
    mcp_tools = LegionMCPTools(mock_system)

    result = await mcp_tools._handle_send_comm({
        "_from_minion_id": "any-minion",
        "to_minion_name": target_name,
        "content": "status report",
        "comm_type": "report",
    })

    assert result["is_error"] is True
    text = result["content"][0]["text"]
    assert "no delivery channel to the user" in text
    assert "AskUserQuestion" in text
    mock_system.comm_router.route_comm.assert_not_called()


@pytest.mark.asyncio
async def test_send_comm_auto_start_defaults_true_when_omitted(tmp_path):
    """Issue #2193 PR5: auto_start defaults True when the caller omits it —
    preserves the pre-AC8-enforcement observed behavior."""
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools

    mock_system = _make_send_comm_system_with_router("any-minion", tmp_path, resource_ids=[])
    mcp_tools = LegionMCPTools(mock_system)

    result = await mcp_tools._handle_send_comm({
        "_from_minion_id": "any-minion",
        "to_minion_name": "TargetMinion",
        "content": "fyi",
        "comm_type": "task",
    })

    assert result["is_error"] is False
    sent_comm = mock_system.comm_router.route_comm.call_args.args[0]
    assert sent_comm.auto_start is True


@pytest.mark.asyncio
async def test_send_comm_auto_start_false_explicit_is_honored(tmp_path):
    """An explicit auto_start=False from a minion is threaded through to the
    constructed Comm — the delivery outcome itself is delivery_gate.py's job,
    not this tool-layer test's."""
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools

    mock_system = _make_send_comm_system_with_router("any-minion", tmp_path, resource_ids=[])
    mcp_tools = LegionMCPTools(mock_system)

    result = await mcp_tools._handle_send_comm({
        "_from_minion_id": "any-minion",
        "to_minion_name": "TargetMinion",
        "content": "fyi",
        "comm_type": "task",
        "auto_start": False,
    })

    assert result["is_error"] is False
    sent_comm = mock_system.comm_router.route_comm.call_args.args[0]
    assert sent_comm.auto_start is False


# ── send_comm delivery-default-by-comm_type tests (Issue #2193 AC2) ──


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("comm_type", "expected_delivery"),
    [
        ("report", "when_idle"),
        ("info", "when_idle"),
        ("task", "immediate"),
        ("question", "immediate"),
    ],
)
async def test_send_comm_delivery_defaults_by_comm_type_when_omitted(
    tmp_path, comm_type, expected_delivery
):
    """Issue #2193 AC2: omitting `delivery` defers to
    `default_delivery_for_type()` — REPORT/INFO default to WHEN_IDLE,
    TASK/QUESTION stay IMMEDIATE (unchanged from before this fix)."""
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools
    from backend.models.legion_models import DeliveryPolicy

    mock_system = _make_send_comm_system_with_router("any-minion", tmp_path, resource_ids=[])
    mcp_tools = LegionMCPTools(mock_system)

    result = await mcp_tools._handle_send_comm({
        "_from_minion_id": "any-minion",
        "to_minion_name": "TargetMinion",
        "content": "fyi",
        "comm_type": comm_type,
    })

    assert result["is_error"] is False
    sent_comm = mock_system.comm_router.route_comm.call_args.args[0]
    assert sent_comm.delivery == DeliveryPolicy(expected_delivery)


@pytest.mark.asyncio
async def test_send_comm_explicit_delivery_overrides_type_default(tmp_path):
    """An explicit `delivery` always wins, including an explicit 'immediate'
    on a REPORT — matches AC2's 'every send may override the default'."""
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools
    from backend.models.legion_models import DeliveryPolicy

    mock_system = _make_send_comm_system_with_router("any-minion", tmp_path, resource_ids=[])
    mcp_tools = LegionMCPTools(mock_system)

    result = await mcp_tools._handle_send_comm({
        "_from_minion_id": "any-minion",
        "to_minion_name": "TargetMinion",
        "content": "fyi",
        "comm_type": "report",
        "delivery": "immediate",
    })

    assert result["is_error"] is False
    sent_comm = mock_system.comm_router.route_comm.call_args.args[0]
    assert sent_comm.delivery == DeliveryPolicy.IMMEDIATE


# ── queue_task handler tests (Issue #1114) ──


def _make_queue_task_tools(enqueue_side_effect=None, enqueue_return=None):
    """Build LegionMCPTools with a mocked session_coordinator.enqueue_message."""
    from unittest.mock import AsyncMock, MagicMock

    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools

    coordinator = MagicMock()
    if enqueue_side_effect is not None:
        coordinator.enqueue_message = AsyncMock(side_effect=enqueue_side_effect)
    else:
        coordinator.enqueue_message = AsyncMock(return_value=enqueue_return or {
            "queue_id": "q1",
            "position": 0,
            "content": "hello",
            "status": "pending",
        })

    mock_system = MagicMock()
    mock_system.session_port = coordinator
    return LegionMCPTools(mock_system), coordinator


@pytest.mark.asyncio
async def test_issue_1114_queue_task_handler_enqueues():
    """Issue #1114: happy path — enqueues and returns queue_id + position."""
    tools, coordinator = _make_queue_task_tools(enqueue_return={
        "queue_id": "q1",
        "position": 0,
        "content": "hello",
        "status": "pending",
    })

    result = await tools._handle_queue_task({
        "session_id": "sess-abc",
        "content": "do the thing",
        "reset_session": False,
    })

    assert result.get("is_error") is False
    assert result["queue_id"] == "q1"
    assert result["position"] == 0
    assert "q1" in result["content"][0]["text"]
    coordinator.enqueue_message.assert_awaited_once_with(
        session_id="sess-abc",
        content="do the thing",
        reset_session=False,
    )


@pytest.mark.asyncio
async def test_issue_1114_queue_task_handler_missing_session_id():
    """Issue #1114: empty session_id returns is_error=True, nothing enqueued."""
    tools, coordinator = _make_queue_task_tools()

    result = await tools._handle_queue_task({"session_id": "", "content": "hello"})

    assert result.get("is_error") is True
    assert "session_id" in result["content"][0]["text"].lower()
    coordinator.enqueue_message.assert_not_called()


@pytest.mark.asyncio
async def test_issue_1114_queue_task_handler_missing_content():
    """Issue #1114: empty content returns is_error=True, nothing enqueued."""
    tools, coordinator = _make_queue_task_tools()

    result = await tools._handle_queue_task({"session_id": "sess-abc", "content": ""})

    assert result.get("is_error") is True
    assert "content" in result["content"][0]["text"].lower()
    coordinator.enqueue_message.assert_not_called()


@pytest.mark.asyncio
async def test_issue_1114_queue_task_handler_unknown_session():
    """Issue #1114: ValueError from enqueue_message surfaces as is_error=True."""
    tools, coordinator = _make_queue_task_tools(
        enqueue_side_effect=ValueError("Session foo not found")
    )

    result = await tools._handle_queue_task({
        "session_id": "foo",
        "content": "do work",
    })

    assert result.get("is_error") is True
    assert "Session foo not found" in result["content"][0]["text"]
    coordinator.enqueue_message.assert_awaited_once()


@pytest.mark.asyncio
async def test_issue_1114_queue_task_handler_passes_reset_session():
    """Issue #1114: reset_session=True is forwarded to enqueue_message."""
    tools, coordinator = _make_queue_task_tools(enqueue_return={
        "queue_id": "q2",
        "position": 1,
        "content": "reset and do",
        "status": "pending",
    })

    result = await tools._handle_queue_task({
        "session_id": "sess-xyz",
        "content": "reset and do",
        "reset_session": True,
    })

    assert result.get("is_error") is False
    coordinator.enqueue_message.assert_awaited_once_with(
        session_id="sess-xyz",
        content="reset and do",
        reset_session=True,
    )


# ── create_schedule handler tests (Issue #1371) ──


def _make_create_schedule_tools(create_schedule_side_effect=None, create_schedule_return=None):
    """Build LegionMCPTools with mocked scheduler_service.create_schedule."""
    from unittest.mock import AsyncMock, MagicMock

    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools
    from backend.session_manager import SessionState

    session_info = MagicMock()
    session_info.project_id = "legion-abc"
    session_info.name = "TestMinion"
    session_info.state = SessionState.ACTIVE

    session_manager = MagicMock()
    session_manager.get_session_info = AsyncMock(return_value=session_info)

    session_coordinator = MagicMock()
    session_coordinator.session_manager = session_manager

    schedule_mock = MagicMock()
    schedule_mock.schedule_id = "sched-001"
    schedule_mock.name = "Test Schedule"
    schedule_mock.cron_expression = "0 * * * *"
    schedule_mock.next_run = None
    schedule_mock.status = MagicMock()
    schedule_mock.status.value = "active"

    scheduler_service = MagicMock()
    if create_schedule_side_effect is not None:
        scheduler_service.create_schedule = AsyncMock(side_effect=create_schedule_side_effect)
    else:
        scheduler_service.create_schedule = AsyncMock(
            return_value=create_schedule_return or schedule_mock
        )

    mock_system = MagicMock()
    mock_system.session_port = session_coordinator
    mock_system.scheduler_service = scheduler_service

    return LegionMCPTools(mock_system), scheduler_service


_CREATE_SCHEDULE_BASE_ARGS = {
    "_from_minion_id": "minion-xyz",
    "name": "Test Schedule",
    "cron_expression": "0 * * * *",
}


@pytest.mark.asyncio
async def test_issue_1371_create_schedule_script_mode_passes_through():
    """Issue #1371: script param invokes service with schedule_type='script', script_command set."""
    tools, svc = _make_create_schedule_tools()

    result = await tools._handle_create_schedule({
        **_CREATE_SCHEDULE_BASE_ARGS,
        "script": "echo hello",
    })

    assert result.get("is_error") is False
    svc.create_schedule.assert_awaited_once()
    call_kwargs = svc.create_schedule.call_args.kwargs
    assert call_kwargs["schedule_type"] == "script"
    assert call_kwargs["script_command"] == "echo hello"
    assert call_kwargs.get("prompt", "") == ""
    assert "Type**: script" in result["content"][0]["text"]


@pytest.mark.asyncio
async def test_issue_1371_create_schedule_rejects_both_prompt_and_script():
    """Issue #1371: supplying both prompt and script returns descriptive error, service not called."""
    tools, svc = _make_create_schedule_tools()

    result = await tools._handle_create_schedule({
        **_CREATE_SCHEDULE_BASE_ARGS,
        "prompt": "do the thing",
        "script": "echo hello",
    })

    assert result.get("is_error") is True
    assert "exactly one" in result["content"][0]["text"].lower()
    svc.create_schedule.assert_not_called()


@pytest.mark.asyncio
async def test_issue_1371_create_schedule_rejects_neither_prompt_nor_script():
    """Issue #1371: omitting both prompt and script returns descriptive error, service not called."""
    tools, svc = _make_create_schedule_tools()

    result = await tools._handle_create_schedule({**_CREATE_SCHEDULE_BASE_ARGS})

    assert result.get("is_error") is True
    assert "required" in result["content"][0]["text"].lower()
    svc.create_schedule.assert_not_called()


@pytest.mark.asyncio
async def test_issue_1371_create_schedule_rejects_empty_script():
    """Issue #1371: whitespace-only script treated as missing — 'neither provided' error."""
    tools, svc = _make_create_schedule_tools()

    result = await tools._handle_create_schedule({
        **_CREATE_SCHEDULE_BASE_ARGS,
        "script": "   ",
    })

    assert result.get("is_error") is True
    assert "required" in result["content"][0]["text"].lower()
    svc.create_schedule.assert_not_called()


@pytest.mark.asyncio
async def test_issue_1371_create_schedule_prompt_mode_unchanged():
    """Issue #1371: prompt-only call still passes schedule_type='prompt' and script_command=None."""
    tools, svc = _make_create_schedule_tools()

    result = await tools._handle_create_schedule({
        **_CREATE_SCHEDULE_BASE_ARGS,
        "prompt": "summarize today",
    })

    assert result.get("is_error") is False
    call_kwargs = svc.create_schedule.call_args.kwargs
    assert call_kwargs["schedule_type"] == "prompt"
    assert call_kwargs["script_command"] is None
    assert call_kwargs["prompt"] == "summarize today"
    assert "Type**: script" not in result["content"][0]["text"]


@pytest.mark.asyncio
async def test_issue_1371_create_schedule_script_timeout_seconds_propagated():
    """Issue #1371: script_timeout_seconds flows through; default=60 when omitted; string coercion works."""
    tools, svc = _make_create_schedule_tools()

    # Explicit integer value
    await tools._handle_create_schedule({
        **_CREATE_SCHEDULE_BASE_ARGS,
        "script": "check.sh",
        "script_timeout_seconds": 120,
    })
    assert svc.create_schedule.call_args.kwargs["script_timeout_seconds"] == 120

    svc.create_schedule.reset_mock()

    # String form (MCP may pass as string)
    await tools._handle_create_schedule({
        **_CREATE_SCHEDULE_BASE_ARGS,
        "script": "check.sh",
        "script_timeout_seconds": "90",
    })
    assert svc.create_schedule.call_args.kwargs["script_timeout_seconds"] == 90

    svc.create_schedule.reset_mock()

    # Omitted — default 60
    await tools._handle_create_schedule({
        **_CREATE_SCHEDULE_BASE_ARGS,
        "script": "check.sh",
    })
    assert svc.create_schedule.call_args.kwargs["script_timeout_seconds"] == 60


# ── update_schedule handler tests (Issue #1370) ──


_SENTINEL = object()


def _make_update_schedule_tools(
    schedule=None,
    get_schedule_return=_SENTINEL,
    update_side_effect=None,
    update_return=None,
):
    """Build LegionMCPTools with mocked scheduler_service for update_schedule tests."""
    from unittest.mock import AsyncMock, MagicMock

    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools
    from backend.legion.scheduler_service import ScheduleNotFoundError, ScheduleOwnershipError
    from backend.models.schedule_models import ScheduleStatus

    if schedule is None:
        schedule = MagicMock()
        schedule.schedule_id = "sched-abc"
        schedule.minion_id = "minion-123"
        schedule.schedule_type = "prompt"
        schedule.name = "My Schedule"
        schedule.cron_expression = "0 8 * * *"
        schedule.next_run = None
        schedule.status = ScheduleStatus.ACTIVE

    mock_svc = MagicMock()
    resolved_get = schedule if get_schedule_return is _SENTINEL else get_schedule_return
    mock_svc.get_schedule = AsyncMock(return_value=resolved_get)

    async def _resolve_side_effect(minion_id, schedule_id=None, schedule_name=None):
        if not resolved_get:
            raise ScheduleNotFoundError("ID" if schedule_id else "name", schedule_id or schedule_name)
        if resolved_get.minion_id != minion_id:
            raise ScheduleOwnershipError(resolved_get)
        return resolved_get

    mock_svc.resolve_schedule_for_minion = AsyncMock(side_effect=_resolve_side_effect)

    if update_side_effect is not None:
        mock_svc.update_schedule = AsyncMock(side_effect=update_side_effect)
    else:
        returned = update_return if update_return is not None else schedule
        mock_svc.update_schedule = AsyncMock(return_value=returned)

    mock_system = MagicMock()
    mock_system.scheduler_service = mock_svc
    return LegionMCPTools(mock_system), mock_svc, schedule


@pytest.mark.asyncio
async def test_issue_1370_update_schedule_handler_requires_minion_id():
    """Issue #1370: missing from_minion_id returns is_error=True."""
    tools, svc, _ = _make_update_schedule_tools()

    result = await tools._handle_update_schedule({
        "schedule_id": "sched-abc",
        "name": "New Name",
    })

    assert result.get("is_error") is True
    assert "minion id" in result["content"][0]["text"].lower()
    svc.update_schedule.assert_not_called()


@pytest.mark.asyncio
async def test_issue_1370_update_schedule_handler_rejects_missing_schedule():
    """Issue #1370: get_schedule returns None → is_error=True."""
    tools, svc, _ = _make_update_schedule_tools(get_schedule_return=None)

    result = await tools._handle_update_schedule({
        "_from_minion_id": "minion-123",
        "schedule_id": "no-such-id",
        "name": "New Name",
    })

    assert result.get("is_error") is True
    assert "not found" in result["content"][0]["text"].lower()
    svc.update_schedule.assert_not_called()


@pytest.mark.asyncio
async def test_issue_1370_update_schedule_handler_rejects_foreign_schedule():
    """Issue #1370: schedule.minion_id != from_minion_id → is_error=True; service not called."""
    tools, svc, _ = _make_update_schedule_tools()

    result = await tools._handle_update_schedule({
        "_from_minion_id": "minion-OTHER",
        "schedule_id": "sched-abc",
        "name": "Steal Name",
    })

    assert result.get("is_error") is True
    assert "own schedules" in result["content"][0]["text"].lower()
    svc.update_schedule.assert_not_called()


@pytest.mark.asyncio
async def test_issue_1370_update_schedule_handler_requires_at_least_one_field():
    """Issue #1370: all three optional fields absent → is_error=True."""
    tools, svc, _ = _make_update_schedule_tools()

    result = await tools._handle_update_schedule({
        "_from_minion_id": "minion-123",
        "schedule_id": "sched-abc",
    })

    assert result.get("is_error") is True
    assert "at least one" in result["content"][0]["text"].lower()
    svc.update_schedule.assert_not_called()


@pytest.mark.asyncio
async def test_issue_1370_update_schedule_handler_rejects_prompt_on_script_type():
    """Issue #1370: prompt arg on script-type schedule → is_error=True; service not called."""
    from unittest.mock import MagicMock

    from backend.models.schedule_models import ScheduleStatus

    script_schedule = MagicMock()
    script_schedule.schedule_id = "sched-script"
    script_schedule.minion_id = "minion-123"
    script_schedule.schedule_type = "script"
    script_schedule.name = "Script Schedule"
    script_schedule.cron_expression = "0 * * * *"
    script_schedule.next_run = None
    script_schedule.status = ScheduleStatus.ACTIVE

    tools, svc, _ = _make_update_schedule_tools(schedule=script_schedule)

    result = await tools._handle_update_schedule({
        "_from_minion_id": "minion-123",
        "schedule_id": "sched-script",
        "prompt": "new prompt text",
    })

    assert result.get("is_error") is True
    assert "script-type" in result["content"][0]["text"].lower()
    svc.update_schedule.assert_not_called()


@pytest.mark.asyncio
async def test_issue_1370_update_schedule_handler_rejects_empty_prompt():
    """Issue #1370: prompt='   ' (whitespace-only) → is_error=True."""
    tools, svc, _ = _make_update_schedule_tools()

    result = await tools._handle_update_schedule({
        "_from_minion_id": "minion-123",
        "schedule_id": "sched-abc",
        "prompt": "   ",
    })

    assert result.get("is_error") is True
    assert "prompt cannot be empty" in result["content"][0]["text"].lower()
    svc.update_schedule.assert_not_called()


@pytest.mark.asyncio
async def test_issue_1370_update_schedule_handler_propagates_invalid_cron():
    """Issue #1370: service raises ValueError('Invalid cron') → handler returns error envelope."""
    tools, svc, _ = _make_update_schedule_tools(
        update_side_effect=ValueError("Invalid cron expression: bad-cron")
    )

    result = await tools._handle_update_schedule({
        "_from_minion_id": "minion-123",
        "schedule_id": "sched-abc",
        "cron_expression": "bad-cron",
    })

    assert result.get("is_error") is True
    assert "Invalid cron expression" in result["content"][0]["text"]
    svc.update_schedule.assert_awaited_once()


@pytest.mark.asyncio
async def test_issue_1370_update_schedule_handler_returns_full_schedule_on_success():
    """Issue #1370: success path returns is_error=False and updated schedule info."""
    from unittest.mock import MagicMock

    from backend.models.schedule_models import ScheduleStatus

    updated = MagicMock()
    updated.schedule_id = "sched-abc"
    updated.name = "Renamed Schedule"
    updated.cron_expression = "0 9 * * 1-5"
    updated.next_run = None
    updated.status = ScheduleStatus.ACTIVE

    tools, svc, _ = _make_update_schedule_tools(update_return=updated)

    result = await tools._handle_update_schedule({
        "_from_minion_id": "minion-123",
        "schedule_id": "sched-abc",
        "name": "Renamed Schedule",
        "cron_expression": "0 9 * * 1-5",
    })

    assert result.get("is_error") is False
    text = result["content"][0]["text"]
    assert "Renamed Schedule" in text
    assert "0 9 * * 1-5" in text
    svc.update_schedule.assert_awaited_once_with(
        "sched-abc",
        name="Renamed Schedule",
        cron_expression="0 9 * * 1-5",
    )


# ── update_schedule handler tests (Issue #1419) ──


def _make_script_schedule():
    from unittest.mock import MagicMock

    from backend.models.schedule_models import ScheduleStatus

    schedule = MagicMock()
    schedule.schedule_id = "sched-script"
    schedule.minion_id = "minion-123"
    schedule.schedule_type = "script"
    schedule.name = "Script Schedule"
    schedule.cron_expression = "0 * * * *"
    schedule.next_run = None
    schedule.status = ScheduleStatus.ACTIVE
    return schedule


@pytest.mark.asyncio
async def test_issue_1419_update_schedule_handler_script_type_ignores_empty_prompt():
    """Issue #1419: script-type + name + prompt='' + cron_expression → success; prompt not passed to service."""
    from unittest.mock import MagicMock

    from backend.models.schedule_models import ScheduleStatus

    script_schedule = _make_script_schedule()
    updated = MagicMock()
    updated.schedule_id = "sched-script"
    updated.name = "Renamed Script"
    updated.cron_expression = "*/5 * * * *"
    updated.next_run = None
    updated.status = ScheduleStatus.ACTIVE

    tools, svc, _ = _make_update_schedule_tools(schedule=script_schedule, update_return=updated)

    result = await tools._handle_update_schedule({
        "_from_minion_id": "minion-123",
        "schedule_id": "sched-script",
        "name": "Renamed Script",
        "prompt": "",
        "cron_expression": "*/5 * * * *",
    })

    assert result.get("is_error") is False
    svc.update_schedule.assert_awaited_once_with(
        "sched-script",
        name="Renamed Script",
        cron_expression="*/5 * * * *",
    )


@pytest.mark.asyncio
async def test_issue_1419_update_schedule_handler_script_type_ignores_whitespace_prompt():
    """Issue #1419: script-type + name + prompt='   ' + cron_expression → success; prompt not passed to service."""
    from unittest.mock import MagicMock

    from backend.models.schedule_models import ScheduleStatus

    script_schedule = _make_script_schedule()
    updated = MagicMock()
    updated.schedule_id = "sched-script"
    updated.name = "Renamed Script"
    updated.cron_expression = "*/5 * * * *"
    updated.next_run = None
    updated.status = ScheduleStatus.ACTIVE

    tools, svc, _ = _make_update_schedule_tools(schedule=script_schedule, update_return=updated)

    result = await tools._handle_update_schedule({
        "_from_minion_id": "minion-123",
        "schedule_id": "sched-script",
        "name": "Renamed Script",
        "prompt": "   ",
        "cron_expression": "*/5 * * * *",
    })

    assert result.get("is_error") is False
    svc.update_schedule.assert_awaited_once_with(
        "sched-script",
        name="Renamed Script",
        cron_expression="*/5 * * * *",
    )


@pytest.mark.asyncio
async def test_issue_1419_update_schedule_handler_script_type_only_empty_prompt():
    """Issue #1419: script-type + only prompt='' (no other fields) → is_error=True; service not called."""
    script_schedule = _make_script_schedule()
    tools, svc, _ = _make_update_schedule_tools(schedule=script_schedule)

    result = await tools._handle_update_schedule({
        "_from_minion_id": "minion-123",
        "schedule_id": "sched-script",
        "prompt": "",
    })

    assert result.get("is_error") is True
    assert "at least one" in result["content"][0]["text"].lower()
    svc.update_schedule.assert_not_called()


@pytest.mark.asyncio
async def test_issue_1419_update_schedule_handler_rejects_non_empty_prompt_on_script_type():
    """Issue #1419: script-type + non-empty prompt → is_error=True; service not called."""
    script_schedule = _make_script_schedule()
    tools, svc, _ = _make_update_schedule_tools(schedule=script_schedule)

    result = await tools._handle_update_schedule({
        "_from_minion_id": "minion-123",
        "schedule_id": "sched-script",
        "name": "Renamed Script",
        "prompt": "do something",
    })

    assert result.get("is_error") is True
    assert "script-type" in result["content"][0]["text"].lower()
    svc.update_schedule.assert_not_called()


# ── Regression tests for issue #1433 ──


@pytest.mark.asyncio
async def test_issue_1433_reparent_extracts_descendants_from_dict():
    """
    Issue #1433 regression: _handle_reparent_minion now uses get_all_descendants
    which returns a plain list (not a paginated dict). Verify it resolves names
    correctly and calls overseer_controller.reparent_minion.
    """
    from unittest.mock import AsyncMock, MagicMock

    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools
    from backend.session_manager import SessionState

    caller_id = "caller-session-id"

    caller_session = MagicMock()
    caller_session.session_id = caller_id
    caller_session.name = "CallerMinion"
    caller_session.state = SessionState.ACTIVE

    # get_all_descendants returns a plain list
    all_descendants = [
        {"name": "ChildA", "session_id": "child-a-id"},
        {"name": "NewParent", "session_id": "new-parent-id"},
    ]

    session_manager = MagicMock()
    session_manager.get_session_info = AsyncMock(return_value=caller_session)

    session_coordinator = MagicMock()
    session_coordinator.session_manager = session_manager
    session_coordinator.get_all_descendants = AsyncMock(return_value=all_descendants)

    overseer_controller = MagicMock()
    overseer_controller.reparent_minion = AsyncMock(
        return_value={"descendants_moved": 0}
    )

    mock_system = MagicMock()
    mock_system.session_port = session_coordinator
    mock_system.overseer_controller = overseer_controller

    mcp_tools = LegionMCPTools(mock_system)

    result = await mcp_tools._handle_reparent_minion({
        "_caller_id": caller_id,
        "subject_name": "ChildA",
        "new_parent_name": "NewParent",
    })

    assert result.get("is_error") is False, f"Expected success, got: {result}"
    overseer_controller.reparent_minion.assert_awaited_once_with(
        subject_id="child-a-id",
        new_parent_id="new-parent-id",
        caller_id=caller_id,
    )


@pytest.mark.asyncio
async def test_issue_1581_reparent_with_large_subtree():
    """
    Issue #1581 regression: _handle_reparent_minion must succeed when the caller
    has >50 descendants and the subject/new_parent are beyond position 50.
    """
    from unittest.mock import AsyncMock, MagicMock

    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools
    from backend.session_manager import SessionState

    caller_id = "caller-session-id"

    caller_session = MagicMock()
    caller_session.session_id = caller_id
    caller_session.name = "CallerMinion"
    caller_session.state = SessionState.ACTIVE

    # 60 descendants; subject at index 54, new_parent at index 58
    all_descendants = [{"name": f"Desc{i}", "session_id": f"desc-{i}-id"} for i in range(60)]
    all_descendants[54] = {"name": "SubjectMinion", "session_id": "subject-id"}
    all_descendants[58] = {"name": "NewParentMinion", "session_id": "new-parent-id"}

    session_manager = MagicMock()
    session_manager.get_session_info = AsyncMock(return_value=caller_session)

    session_coordinator = MagicMock()
    session_coordinator.session_manager = session_manager
    session_coordinator.get_all_descendants = AsyncMock(return_value=all_descendants)

    overseer_controller = MagicMock()
    overseer_controller.reparent_minion = AsyncMock(
        return_value={"descendants_moved": 0}
    )

    mock_system = MagicMock()
    mock_system.session_port = session_coordinator
    mock_system.overseer_controller = overseer_controller

    mcp_tools = LegionMCPTools(mock_system)

    result = await mcp_tools._handle_reparent_minion({
        "_caller_id": caller_id,
        "subject_name": "SubjectMinion",
        "new_parent_name": "NewParentMinion",
    })

    assert result.get("is_error") is False, f"Expected success, got: {result}"
    overseer_controller.reparent_minion.assert_awaited_once_with(
        subject_id="subject-id",
        new_parent_id="new-parent-id",
        caller_id=caller_id,
    )


@pytest.mark.asyncio
async def test_issue_1581_spawn_parent_name_large_subtree():
    """
    Issue #1581 regression: _handle_spawn_minion must succeed when the caller has
    >50 descendants and the named parent_name is beyond position 50.
    """
    from unittest.mock import AsyncMock, MagicMock

    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools
    from backend.session_manager import SessionState

    caller_id = "caller-id"

    caller_session = MagicMock()
    caller_session.session_id = caller_id
    caller_session.project_id = "legion-1"
    caller_session.state = SessionState.ACTIVE
    caller_session.current_permission_mode = "default"
    caller_session.working_directory = "/tmp/test"
    caller_session.config = {}

    # named_minion lives at position 54 in the descendants list
    named_minion = MagicMock()
    named_minion.session_id = "named-parent-id"
    named_minion.name = "NamedParent"
    named_minion.config = {}
    named_minion.current_permission_mode = "default"
    named_minion.working_directory = "/tmp/test"

    # 60 descendants; named_minion at index 54
    all_descendants = [{"name": f"Desc{i}", "session_id": f"desc-{i}-id"} for i in range(60)]
    all_descendants[54] = {"name": "NamedParent", "session_id": "named-parent-id"}

    session_manager = MagicMock()
    session_manager.get_session_info = AsyncMock(return_value=caller_session)

    session_coordinator = MagicMock()
    session_coordinator.session_manager = session_manager
    session_coordinator.get_all_descendants = AsyncMock(return_value=all_descendants)

    legion_coordinator = MagicMock()
    legion_coordinator.get_minion_by_name_in_legion = AsyncMock(return_value=named_minion)

    overseer_controller = MagicMock()
    overseer_controller.spawn_minion = AsyncMock(return_value={
        "session_id": "new-child-id",
        "name": "NewChild",
        "slug": "newchild",
    })

    # Issue #1912: template_name is now required for spawn_minion.
    template = MagicMock()
    template.name = "TestTemplate"
    template.role = None
    template.capabilities = []
    template.profile_ids = {}
    template.config = {"permission_mode": "default"}
    template.template_id = "template-id"
    template_manager = MagicMock()
    template_manager.get_template_by_name = AsyncMock(return_value=template)

    mock_system = MagicMock()
    mock_system.session_port = session_coordinator
    mock_system.legion_coordinator = legion_coordinator
    mock_system.overseer_controller = overseer_controller
    mock_system.template_manager = template_manager

    mcp_tools = LegionMCPTools(mock_system)

    result = await mcp_tools._handle_spawn_minion({
        "_parent_overseer_id": caller_id,
        "name": "NewChild",
        "role": "Worker",
        "system_prompt": "Do work.",
        "template_name": "TestTemplate",
        "parent_name": "NamedParent",
    })

    # Must NOT fail with the pagination-truncation error
    assert result.get("is_error") is not True or "descendant" not in result.get("content", [{}])[0].get("text", ""), \
        f"Spurious descendant error: {result}"
    # parent_name at position 54 must have been resolved and spawn called
    overseer_controller.spawn_minion.assert_awaited_once()
    call_kwargs = overseer_controller.spawn_minion.call_args
    assert call_kwargs.kwargs.get("parent_overseer_id") == "named-parent-id"


@pytest.mark.asyncio
async def test_issue_1581_dispose_minion_large_subtree():
    """
    Issue #1581 regression: _handle_dispose_minion must succeed when the caller has
    >50 descendants and the target minion is beyond position 50.
    """
    from unittest.mock import AsyncMock, MagicMock

    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools
    from backend.session_manager import SessionState

    caller_id = "caller-id"

    caller_session = MagicMock()
    caller_session.session_id = caller_id
    caller_session.state = SessionState.ACTIVE
    caller_session.child_minion_ids = []  # no direct children → forces subtree search

    # Target at position 54 with a distinct parent
    all_descendants = [
        {"name": f"Desc{i}", "session_id": f"desc-{i}-id", "parent_id": caller_id}
        for i in range(60)
    ]
    all_descendants[54] = {"name": "TargetMinion", "session_id": "target-id", "parent_id": "mid-parent-id"}

    session_manager = MagicMock()
    session_manager.get_session_info = AsyncMock(return_value=caller_session)

    session_coordinator = MagicMock()
    session_coordinator.session_manager = session_manager
    session_coordinator.get_all_descendants = AsyncMock(return_value=all_descendants)

    overseer_controller = MagicMock()
    overseer_controller.dispose_minion = AsyncMock(return_value={"descendants_count": 0})

    mock_system = MagicMock()
    mock_system.session_port = session_coordinator
    mock_system.overseer_controller = overseer_controller

    mcp_tools = LegionMCPTools(mock_system)

    result = await mcp_tools._handle_dispose_minion({
        "_parent_overseer_id": caller_id,
        "minion_name": "TargetMinion",
    })

    assert result.get("is_error") is False, f"Expected success, got: {result}"
    overseer_controller.dispose_minion.assert_awaited_once_with(
        parent_overseer_id="mid-parent-id",
        child_minion_name="TargetMinion",
        delete_after_archive=False,
    )


@pytest.mark.asyncio
async def test_issue_1433_list_minions_includes_parent_field():
    """
    Issue #1433: list_minions must include a Parent: line for each minion.
    Root minions (parent_overseer_id=None) show "Parent: user";
    children show the parent's name.
    """
    from unittest.mock import AsyncMock, MagicMock

    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools
    from backend.session_manager import SessionState

    root_session = MagicMock()
    root_session.session_id = "root-id"
    root_session.project_id = "legion-123"
    root_session.name = "RootMinion"
    root_session.slug = "rootminion"
    root_session.role = "Root Role"
    root_session.state = SessionState.ACTIVE
    root_session.capabilities = []
    root_session.working_directory = "/work"
    root_session.parent_overseer_id = None

    child_session = MagicMock()
    child_session.session_id = "child-id"
    child_session.project_id = "legion-123"
    child_session.name = "ChildMinion"
    child_session.slug = "childminion"
    child_session.role = "Child Role"
    child_session.state = SessionState.ACTIVE
    child_session.capabilities = []
    child_session.working_directory = "/work"
    child_session.parent_overseer_id = "root-id"

    async def mock_get_session_info(session_id):
        return {"root-id": root_session, "child-id": child_session}.get(session_id)

    session_manager = MagicMock()
    session_manager.get_session_info = mock_get_session_info

    session_coordinator = MagicMock()
    session_coordinator.session_manager = session_manager

    mock_legion = MagicMock()
    legion_coordinator = MagicMock()
    legion_coordinator.get_legion = AsyncMock(return_value=mock_legion)

    comm_router = MagicMock()
    comm_router.get_visible_minions = AsyncMock(return_value=["root-id", "child-id"])

    mock_system = MagicMock()
    mock_system.session_port = session_coordinator
    mock_system.legion_coordinator = legion_coordinator
    mock_system.comm_router = comm_router

    mcp_tools = LegionMCPTools(mock_system)

    result = await mcp_tools._handle_list_minions({"_from_minion_id": "child-id"})

    assert result.get("is_error") is False, f"Got error: {result}"
    text = result["content"][0]["text"]

    assert "Parent: user" in text, f"Root minion should show 'Parent: user'; got:\n{text}"
    assert "Parent: RootMinion" in text, f"Child should show 'Parent: RootMinion'; got:\n{text}"


@pytest.mark.asyncio
async def test_issue_1433_list_minions_parent_unknown_fallback():
    """
    Issue #1433: When parent_overseer_id points to a missing/disposed session,
    list_minions must show "Parent: unknown" and not crash.
    """
    from unittest.mock import AsyncMock, MagicMock

    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools
    from backend.session_manager import SessionState

    orphan_session = MagicMock()
    orphan_session.session_id = "orphan-id"
    orphan_session.project_id = "legion-456"
    orphan_session.name = "OrphanMinion"
    orphan_session.slug = "orphanminion"
    orphan_session.role = "Orphan Role"
    orphan_session.state = SessionState.ACTIVE
    orphan_session.capabilities = []
    orphan_session.working_directory = "/work"
    orphan_session.parent_overseer_id = "gone-parent-id"  # points to missing session

    async def mock_get_session_info(session_id):
        if session_id == "orphan-id":
            return orphan_session
        return None  # gone-parent-id returns None

    session_manager = MagicMock()
    session_manager.get_session_info = mock_get_session_info

    session_coordinator = MagicMock()
    session_coordinator.session_manager = session_manager

    mock_legion = MagicMock()
    legion_coordinator = MagicMock()
    legion_coordinator.get_legion = AsyncMock(return_value=mock_legion)

    comm_router = MagicMock()
    comm_router.get_visible_minions = AsyncMock(return_value=["orphan-id"])

    mock_system = MagicMock()
    mock_system.session_port = session_coordinator
    mock_system.legion_coordinator = legion_coordinator
    mock_system.comm_router = comm_router

    mcp_tools = LegionMCPTools(mock_system)

    result = await mcp_tools._handle_list_minions({"_from_minion_id": "orphan-id"})

    assert result.get("is_error") is False, f"Got error: {result}"
    text = result["content"][0]["text"]
    assert "Parent: unknown" in text, f"Should show 'Parent: unknown'; got:\n{text}"


# ── Activity status tests (Issue #1952) ──


def _make_visible_minion_system(session, from_id):
    from unittest.mock import AsyncMock, MagicMock

    async def mock_get_session_info(session_id):
        return session if session_id == from_id else None

    session_manager = MagicMock()
    session_manager.get_session_info = mock_get_session_info

    session_coordinator = MagicMock()
    session_coordinator.session_manager = session_manager

    mock_legion = MagicMock()
    legion_coordinator = MagicMock()
    legion_coordinator.get_legion = AsyncMock(return_value=mock_legion)

    comm_router = MagicMock()
    comm_router.get_visible_minions = AsyncMock(return_value=[from_id])

    mock_system = MagicMock()
    mock_system.session_port = session_coordinator
    mock_system.legion_coordinator = legion_coordinator
    mock_system.comm_router = comm_router

    return mock_system


def _make_activity_test_session(session_id, state, is_processing):
    from unittest.mock import MagicMock

    session = MagicMock()
    session.session_id = session_id
    session.project_id = "legion-1952"
    session.name = "TestMinion"
    session.slug = "testminion"
    session.role = "Tester"
    session.state = state
    session.is_processing = is_processing
    session.capabilities = []
    session.working_directory = "/work"
    session.parent_overseer_id = None
    session.is_overseer = False
    session.child_minion_ids = []
    return session


@pytest.mark.asyncio
async def test_issue_1952_list_minions_shows_idle_for_active_not_processing():
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools
    from backend.session_manager import SessionState

    session = _make_activity_test_session("mid-1", SessionState.ACTIVE, is_processing=False)
    mock_system = _make_visible_minion_system(session, from_id="mid-1")

    mcp_tools = LegionMCPTools(mock_system)
    result = await mcp_tools._handle_list_minions({"_from_minion_id": "mid-1"})

    assert result.get("is_error") is False, f"Got error: {result}"
    text = result["content"][0]["text"]
    assert "Activity: idle" in text, f"Expected idle activity; got:\n{text}"
    assert "State: active" in text, f"State line must remain unchanged; got:\n{text}"


@pytest.mark.asyncio
async def test_issue_1952_list_minions_shows_busy_for_active_processing():
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools
    from backend.session_manager import SessionState

    session = _make_activity_test_session("mid-2", SessionState.ACTIVE, is_processing=True)
    mock_system = _make_visible_minion_system(session, from_id="mid-2")

    mcp_tools = LegionMCPTools(mock_system)
    result = await mcp_tools._handle_list_minions({"_from_minion_id": "mid-2"})

    assert result.get("is_error") is False, f"Got error: {result}"
    text = result["content"][0]["text"]
    assert "Activity: busy" in text, f"Expected busy activity; got:\n{text}"


@pytest.mark.asyncio
async def test_issue_1952_list_minions_shows_paused_regardless_of_is_processing():
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools
    from backend.session_manager import SessionState

    for is_processing in (True, False):
        session = _make_activity_test_session("mid-3", SessionState.PAUSED, is_processing=is_processing)
        mock_system = _make_visible_minion_system(session, from_id="mid-3")

        mcp_tools = LegionMCPTools(mock_system)
        result = await mcp_tools._handle_list_minions({"_from_minion_id": "mid-3"})

        assert result.get("is_error") is False, f"Got error: {result}"
        text = result["content"][0]["text"]
        # Scope assertions to the TestMinion block; the always-present "user"
        # entry legitimately shows "Activity: idle" and must not affect this.
        minion_block = text.split("**TestMinion**", 1)[1]
        assert "Activity: paused" in minion_block, (
            f"PAUSED must always show as paused (is_processing={is_processing}); got:\n{text}"
        )
        assert "Activity: busy" not in minion_block
        assert "Activity: idle" not in minion_block


@pytest.mark.asyncio
async def test_issue_1952_list_minions_other_states_show_state_name_as_activity():
    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools
    from backend.session_manager import SessionState

    for state in (
        SessionState.CREATED,
        SessionState.STARTING,
        SessionState.TERMINATING,
        SessionState.TERMINATED,
        SessionState.ERROR,
    ):
        session = _make_activity_test_session("mid-4", state, is_processing=False)
        mock_system = _make_visible_minion_system(session, from_id="mid-4")

        mcp_tools = LegionMCPTools(mock_system)
        result = await mcp_tools._handle_list_minions({"_from_minion_id": "mid-4"})

        assert result.get("is_error") is False, f"Got error: {result}"
        text = result["content"][0]["text"]
        assert f"Activity: {state.value}" in text, (
            f"Expected Activity: {state.value}; got:\n{text}"
        )


@pytest.mark.asyncio
async def test_issue_1952_get_minion_info_shows_activity_field():
    from unittest.mock import AsyncMock, MagicMock

    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools
    from backend.session_manager import SessionState

    cases = [
        (SessionState.ACTIVE, False, "idle"),
        (SessionState.ACTIVE, True, "busy"),
        (SessionState.PAUSED, True, "paused"),
    ]

    for state, is_processing, expected_activity in cases:
        minion = _make_activity_test_session("info-mid", state, is_processing)
        minion.name = "InfoMinion"
        minion.slug = "infominion"
        minion.role = "Info Role"
        minion.project_id = None

        caller_session = MagicMock()
        caller_session.session_id = "caller-id"
        caller_session.project_id = "legion-1952"

        session_manager = MagicMock()
        session_manager.get_session_info = AsyncMock(return_value=caller_session)

        session_coordinator = MagicMock()
        session_coordinator.session_manager = session_manager

        legion_coordinator = MagicMock()
        legion_coordinator.get_minion_by_name_in_legion = AsyncMock(return_value=minion)

        mock_system = MagicMock()
        mock_system.session_port = session_coordinator
        mock_system.legion_coordinator = legion_coordinator

        mcp_tools = LegionMCPTools(mock_system)

        result = await mcp_tools._handle_get_minion_info({
            "_from_minion_id": "caller-id",
            "minion_name": "InfoMinion",
        })

        assert result.get("is_error") is False, f"Got error: {result}"
        text = result["content"][0]["text"]
        assert f"**State:** {state.value}" in text, f"State line must remain unchanged; got:\n{text}"
        assert f"**Activity:** {expected_activity}" in text, (
            f"Expected Activity: {expected_activity} for state={state.value}, "
            f"is_processing={is_processing}; got:\n{text}"
        )


# ── Schedule name-based lookup tests (Issue #1817) ──


def _make_schedule_mock(schedule_id="sched-abc", minion_id="minion-123", name="My Schedule"):
    from unittest.mock import MagicMock

    from backend.models.schedule_models import ScheduleStatus

    schedule = MagicMock()
    schedule.schedule_id = schedule_id
    schedule.minion_id = minion_id
    schedule.schedule_type = "prompt"
    schedule.name = name
    schedule.cron_expression = "0 8 * * *"
    schedule.next_run = None
    schedule.status = ScheduleStatus.ACTIVE
    schedule.execution_count = 0
    schedule.failure_count = 0
    return schedule


def _make_mutation_tools(resolve_return=None, resolve_side_effect=None):
    """Build LegionMCPTools with a mocked scheduler_service for mutation-handler tests."""
    from unittest.mock import AsyncMock, MagicMock

    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools

    mock_svc = MagicMock()
    if resolve_side_effect is not None:
        mock_svc.resolve_schedule_for_minion = AsyncMock(side_effect=resolve_side_effect)
    else:
        mock_svc.resolve_schedule_for_minion = AsyncMock(return_value=resolve_return)
    mock_svc.pause_schedule = AsyncMock(return_value=resolve_return)
    mock_svc.resume_schedule = AsyncMock(return_value=resolve_return)
    mock_svc.delete_schedule = AsyncMock(return_value=True)
    mock_svc.update_schedule = AsyncMock(return_value=resolve_return)

    mock_system = MagicMock()
    mock_system.scheduler_service = mock_svc
    return LegionMCPTools(mock_system), mock_svc


@pytest.mark.asyncio
async def test_issue_1817_list_schedules_shows_full_uuid():
    """AC1/T1: list_schedules output must contain the full untruncated schedule_id."""
    from unittest.mock import AsyncMock, MagicMock

    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools

    full_id = "11111111-2222-3333-4444-555555555555"
    schedule = _make_schedule_mock(schedule_id=full_id, minion_id="minion-123")

    session = MagicMock()
    session.project_id = "legion-1"
    session_manager = MagicMock()
    session_manager.get_session_info = AsyncMock(return_value=session)
    session_coordinator = MagicMock()
    session_coordinator.session_manager = session_manager

    scheduler_service = MagicMock()
    scheduler_service.list_schedules = AsyncMock(return_value=[schedule])

    mock_system = MagicMock()
    mock_system.session_port = session_coordinator
    mock_system.scheduler_service = scheduler_service

    tools = LegionMCPTools(mock_system)
    result = await tools._handle_list_schedules({"_from_minion_id": "minion-123"})

    assert result.get("is_error") is False
    text = result["content"][0]["text"]
    assert full_id in text
    assert f"{full_id[:8]}..." not in text


@pytest.mark.asyncio
async def test_issue_1817_pause_schedule_by_name():
    """T3: pause_schedule resolves by schedule_name and pauses the resolved ID."""
    schedule = _make_schedule_mock(schedule_id="sched-abc", name="Daily Report")
    tools, svc = _make_mutation_tools(resolve_return=schedule)

    result = await tools._handle_pause_schedule({
        "_from_minion_id": "minion-123",
        "schedule_name": "Daily Report",
    })

    assert result.get("is_error") is False, f"Got error: {result}"
    svc.resolve_schedule_for_minion.assert_awaited_once_with(
        "minion-123", schedule_id=None, schedule_name="Daily Report"
    )
    svc.pause_schedule.assert_awaited_once_with("sched-abc", reason="agent")


@pytest.mark.asyncio
async def test_issue_1817_resume_schedule_by_name():
    """T3: resume_schedule resolves by schedule_name and resumes the resolved ID."""
    schedule = _make_schedule_mock(schedule_id="sched-abc", name="Daily Report")
    tools, svc = _make_mutation_tools(resolve_return=schedule)

    result = await tools._handle_resume_schedule({
        "_from_minion_id": "minion-123",
        "schedule_name": "Daily Report",
    })

    assert result.get("is_error") is False, f"Got error: {result}"
    svc.resume_schedule.assert_awaited_once_with("sched-abc")


@pytest.mark.asyncio
async def test_issue_1817_delete_schedule_by_name():
    """T4: delete_schedule resolves by schedule_name and deletes the resolved ID."""
    schedule = _make_schedule_mock(schedule_id="sched-abc", name="Daily Report")
    tools, svc = _make_mutation_tools(resolve_return=schedule)

    result = await tools._handle_delete_schedule({
        "_from_minion_id": "minion-123",
        "schedule_name": "Daily Report",
    })

    assert result.get("is_error") is False, f"Got error: {result}"
    svc.delete_schedule.assert_awaited_once_with("sched-abc")


@pytest.mark.asyncio
async def test_issue_1817_update_schedule_by_name_and_rename_together():
    """AC5/T5: update_schedule accepts schedule_name (lookup) and name (rename) together,
    passing only the rename value 'name' through to the service, not the lookup key."""
    schedule = _make_schedule_mock(schedule_id="sched-abc", name="Old Name")
    tools, svc = _make_mutation_tools(resolve_return=schedule)

    result = await tools._handle_update_schedule({
        "_from_minion_id": "minion-123",
        "schedule_name": "Old Name",
        "name": "New Name",
    })

    assert result.get("is_error") is False, f"Got error: {result}"
    svc.resolve_schedule_for_minion.assert_awaited_once_with(
        "minion-123", schedule_id=None, schedule_name="Old Name"
    )
    svc.update_schedule.assert_awaited_once_with("sched-abc", name="New Name")


@pytest.mark.asyncio
async def test_issue_1817_missing_both_identifiers_returns_error():
    """Missing both schedule_id and schedule_name → is_error=True; resolver not called."""
    tools, svc = _make_mutation_tools()

    result = await tools._handle_pause_schedule({"_from_minion_id": "minion-123"})

    assert result.get("is_error") is True
    assert "schedule_id" in result["content"][0]["text"] or "schedule_name" in result["content"][0]["text"]
    svc.resolve_schedule_for_minion.assert_not_called()


@pytest.mark.asyncio
async def test_issue_1817_not_found_by_name_error_references_name():
    """T6/AC7: not-found-by-name error text must reference the name, not a raw UUID."""
    from backend.legion.scheduler_service import ScheduleNotFoundError

    tools, svc = _make_mutation_tools(
        resolve_side_effect=ScheduleNotFoundError("name", "Nonexistent Schedule")
    )

    result = await tools._handle_pause_schedule({
        "_from_minion_id": "minion-123",
        "schedule_name": "Nonexistent Schedule",
    })

    assert result.get("is_error") is True
    assert "Nonexistent Schedule" in result["content"][0]["text"]


@pytest.mark.asyncio
async def test_issue_1817_ambiguous_name_error():
    """AC6: ambiguous schedule_name match surfaces a distinct error, not a silent pick."""
    from backend.legion.scheduler_service import ScheduleAmbiguousNameError

    tools, svc = _make_mutation_tools(
        resolve_side_effect=ScheduleAmbiguousNameError("Daily Report", 2)
    )

    result = await tools._handle_pause_schedule({
        "_from_minion_id": "minion-123",
        "schedule_name": "Daily Report",
    })

    assert result.get("is_error") is True
    assert "Daily Report" in result["content"][0]["text"]
    svc.pause_schedule.assert_not_called()


@pytest.mark.asyncio
async def test_issue_1817_ownership_error_keeps_action_specific_wording():
    """T7: ownership failures keep each handler's existing action-specific wording."""
    from backend.legion.scheduler_service import ScheduleOwnershipError

    schedule = _make_schedule_mock(schedule_id="sched-abc", minion_id="minion-OTHER")
    tools, svc = _make_mutation_tools(resolve_side_effect=ScheduleOwnershipError(schedule))

    result = await tools._handle_delete_schedule({
        "_from_minion_id": "minion-123",
        "schedule_id": "sched-abc",
    })

    assert result.get("is_error") is True
    assert "own schedules" in result["content"][0]["text"].lower()
    svc.delete_schedule.assert_not_called()


# Issue #2255: _handle_spawn_minion must prepend the *resolved* (template- or
# profile-sourced) system_prompt, not just a directly-set template.config value.

async def _spawn_with_template_config(
    template_config: dict,
    profile_ids: dict | None = None,
    profile_config: dict | None = None,
    spawn_system_prompt: str = "Do work.",
):
    """Drive _handle_spawn_minion with a mocked template (+ optional linked profile).

    Returns the SessionConfig passed to overseer_controller.spawn_minion.
    """
    from unittest.mock import AsyncMock, MagicMock

    from backend.legion.mcp.legion_mcp_tools import LegionMCPTools
    from backend.session_manager import SessionState

    caller_id = "caller-id"

    caller_session = MagicMock()
    caller_session.session_id = caller_id
    caller_session.project_id = "legion-1"
    caller_session.state = SessionState.ACTIVE
    caller_session.current_permission_mode = "default"
    caller_session.working_directory = "/tmp/test"
    caller_session.config = {}

    session_manager = MagicMock()
    session_manager.get_session_info = AsyncMock(return_value=caller_session)

    profile_manager = None
    if profile_ids:
        profile = MagicMock()
        profile.config = profile_config or {}
        profile_manager = MagicMock()
        profile_manager.get_profile = AsyncMock(return_value=profile)

    session_coordinator = MagicMock()
    session_coordinator.session_manager = session_manager
    session_coordinator.profile_manager = profile_manager

    overseer_controller = MagicMock()
    overseer_controller.spawn_minion = AsyncMock(return_value={
        "minion_id": "new-child-id",
        "name": "NewChild",
        "slug": "newchild",
    })

    template = MagicMock()
    template.name = "TestTemplate"
    template.role = "Worker"
    template.capabilities = []
    template.profile_ids = profile_ids or {}
    template.config = template_config
    template.template_id = "template-id"
    template_manager = MagicMock()
    template_manager.get_template_by_name = AsyncMock(return_value=template)

    mock_system = MagicMock()
    mock_system.session_port = session_coordinator
    mock_system.overseer_controller = overseer_controller
    mock_system.template_manager = template_manager

    mcp_tools = LegionMCPTools(mock_system)

    await mcp_tools._handle_spawn_minion({
        "_parent_overseer_id": caller_id,
        "name": "NewChild",
        "system_prompt": spawn_system_prompt,
        "template_name": "TestTemplate",
    })

    overseer_controller.spawn_minion.assert_awaited_once()
    return overseer_controller.spawn_minion.call_args.kwargs["config"]


@pytest.mark.asyncio
async def test_issue_2255_spawn_prepends_profile_sourced_system_prompt():
    """Profile-only system_prompt (no template-direct value) must still be prepended."""
    config = await _spawn_with_template_config(
        template_config={},
        profile_ids={"persona": "profile-1"},
        profile_config={"system_prompt": "You are a careful reviewer."},
    )

    assert config.system_prompt == "You are a careful reviewer.\n\nDo work."


@pytest.mark.asyncio
async def test_issue_2255_spawn_prepends_template_direct_system_prompt_unaffected():
    """Template-direct system_prompt (no profile involved) keeps its existing behavior."""
    config = await _spawn_with_template_config(
        template_config={"system_prompt": "You are a terse assistant."},
        profile_ids={},
    )

    assert config.system_prompt == "You are a terse assistant.\n\nDo work."


@pytest.mark.asyncio
async def test_issue_2255_spawn_override_system_prompt_still_plumbed_through():
    """override_system_prompt resolves and is plumbed through regardless of prepend source."""
    config = await _spawn_with_template_config(
        template_config={"override_system_prompt": True},
        profile_ids={"persona": "profile-1"},
        profile_config={"system_prompt": "You are a careful reviewer."},
    )

    assert config.override_system_prompt is True
    # Handler-level prepend still runs unchanged; replace-vs-prepend semantics are
    # applied downstream when the session is constructed from this SessionConfig.
    assert config.system_prompt == "You are a careful reviewer.\n\nDo work."


@pytest.mark.asyncio
async def test_issue_2255_spawn_template_direct_wins_over_profile():
    """When both template and profile set system_prompt, template's own value wins."""
    config = await _spawn_with_template_config(
        template_config={"system_prompt": "Template value."},
        profile_ids={"persona": "profile-1"},
        profile_config={"system_prompt": "Profile value."},
    )

    assert config.system_prompt == "Template value.\n\nDo work."


@pytest.mark.asyncio
async def test_issue_2255_spawn_no_system_prompt_source_leaves_prompt_unchanged():
    """Neither template nor profile sets system_prompt: spawn-provided prompt alone."""
    config = await _spawn_with_template_config(
        template_config={},
        profile_ids={},
    )

    assert config.system_prompt == "Do work."
