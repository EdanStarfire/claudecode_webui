"""Unit tests for ApplicationService.

Tests run without an HTTP server — service methods are called directly
with a mock coordinator.
"""
from unittest.mock import AsyncMock, MagicMock

import pytest

from backend.application_service import ApplicationService

# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def mock_coordinator():
    coordinator = MagicMock()
    coordinator.project_manager = MagicMock()
    coordinator.session_manager = MagicMock()
    coordinator.mcp_config_manager = MagicMock()
    coordinator.oauth_manager = MagicMock()
    coordinator.template_manager = MagicMock()
    coordinator.summarizer.hidden = MagicMock(return_value=False)  # issue #2723: nothing is a system item

    coordinator.project_manager.create_project = AsyncMock()
    coordinator.project_manager.list_projects = AsyncMock()
    coordinator.project_manager.get_project = AsyncMock()
    coordinator.project_manager.update_project = AsyncMock()
    coordinator.project_manager.delete_project = AsyncMock()
    coordinator.project_manager.toggle_expansion = AsyncMock()
    coordinator.project_manager.reorder_projects = AsyncMock()
    coordinator.project_manager.reorder_project_sessions = AsyncMock()

    coordinator.session_manager.get_session_info = AsyncMock()
    coordinator.session_manager.get_sessions_by_ids = AsyncMock()
    coordinator.session_manager.update_session = AsyncMock()
    coordinator.session_manager.reorder_sessions = AsyncMock()

    coordinator.mcp_config_manager.list_configs = AsyncMock()
    coordinator.mcp_config_manager.create_config = AsyncMock()
    coordinator.mcp_config_manager.get_config = AsyncMock()
    coordinator.mcp_config_manager.update_config = AsyncMock()
    coordinator.mcp_config_manager.delete_config = AsyncMock()

    coordinator.shared_mcp_manager = MagicMock()
    coordinator.shared_mcp_manager.list_tools = AsyncMock()

    coordinator.mcp_oneshot_connector = MagicMock()
    coordinator.mcp_oneshot_connector.test_connect = AsyncMock()

    coordinator.oauth_manager.complete_flow = AsyncMock()
    coordinator.oauth_manager.start_flow = AsyncMock()
    coordinator.oauth_manager.disconnect = AsyncMock()
    coordinator.oauth_manager.get_stored_token = AsyncMock()
    coordinator.oauth_manager.get_token_store = MagicMock()
    # Default: no expiry recorded, i.e. a non-expired token (issue #2247's
    # _resolve_oauth_needs_auth treats expiry=None as usable). Tests
    # exercising the expired-token path override this per-test.
    coordinator.oauth_manager.get_token_store.return_value.get_token_expiry = AsyncMock(
        return_value=None
    )
    coordinator.oauth_refresh_manager = MagicMock()
    coordinator.oauth_refresh_manager.refresh_token = AsyncMock()

    coordinator.template_manager.list_templates = AsyncMock()
    coordinator.template_manager.get_template = AsyncMock()
    coordinator.template_manager.create_template = AsyncMock()
    coordinator.template_manager.update_template = AsyncMock()
    coordinator.template_manager.delete_template = AsyncMock()
    coordinator.template_manager.import_template = AsyncMock()

    coordinator.start_session = AsyncMock()
    coordinator.terminate_session = AsyncMock()
    coordinator.restart_session = AsyncMock()
    coordinator.reset_session = AsyncMock()
    coordinator.disconnect_sdk = AsyncMock()
    coordinator.clear_message_callbacks = MagicMock()
    coordinator.find_project_for_session = AsyncMock()
    coordinator.delete_session = AsyncMock()
    coordinator.set_permission_mode = AsyncMock()
    return coordinator


@pytest.fixture
def service(mock_coordinator):
    return ApplicationService(mock_coordinator)


# ---------------------------------------------------------------------------
# current_principal (issue #2268 AC3)
# ---------------------------------------------------------------------------


def test_current_principal_returns_none_when_unset(service):
    """No AuthMiddleware has run in this test's context — nothing set the
    contextvar, so current_principal() must not invent a value."""
    from backend.principal import set_current_principal

    # Reset explicitly rather than assuming a pristine baseline — this
    # contextvar isn't task-scoped when set from plain (non-async) test code,
    # so it would otherwise leak across tests run in the same process/thread.
    set_current_principal(None)
    assert service.current_principal() is None


def test_current_principal_returns_the_set_value(service):
    from backend.principal import Principal, set_current_principal

    principal = Principal(id="local", backend_id="local")
    set_current_principal(principal)
    try:
        assert service.current_principal() is principal
    finally:
        set_current_principal(None)


def _make_project(project_id="p1", session_ids=None):
    p = MagicMock()
    p.project_id = project_id
    p.session_ids = session_ids or []
    p.is_expanded = True
    p.to_dict.return_value = {"project_id": project_id, "session_ids": session_ids or [], "is_expanded": True}
    return p


def _make_session(session_id="s1", name="test", state="active", working_directory="/tmp"):
    s = MagicMock()
    s.session_id = session_id
    s.name = name
    s.state = state
    s.working_directory = working_directory
    s.to_dict.return_value = {"session_id": session_id, "name": name, "state": state}
    return s


def _make_config(
    config_id="c1",
    name="myserver",
    shared_connection=False,
    enabled=True,
    oauth_enabled=False,
    config_type=None,
):
    from backend.mcp_config_manager import McpServerType

    c = MagicMock()
    c.id = config_id
    c.name = name
    c.shared_connection = shared_connection
    c.enabled = enabled
    c.oauth_enabled = oauth_enabled
    c.type = config_type or McpServerType.HTTP
    c.to_dict.return_value = {"id": config_id, "name": name}
    return c


def _make_template(template_id="t1", name="mytemplate"):
    t = MagicMock()
    t.template_id = template_id
    t.name = name
    t.to_dict.return_value = {"template_id": template_id, "name": name}
    return t


# ---------------------------------------------------------------------------
# Projects
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_create_project_calls_project_manager(service, mock_coordinator):
    project = _make_project()
    mock_coordinator.project_manager.create_project.return_value = project

    result = await service.create_project(name="test", working_directory="/tmp", max_concurrent_minions=3)

    mock_coordinator.project_manager.create_project.assert_called_once_with(
        name="test", working_directory="/tmp", max_concurrent_minions=3
    )
    assert result == project.to_dict()


@pytest.mark.asyncio
async def test_list_projects_returns_dicts(service, mock_coordinator):
    p1, p2 = _make_project("p1"), _make_project("p2")
    mock_coordinator.project_manager.list_projects.return_value = [p1, p2]

    result = await service.list_projects()

    assert result["total"] == 2
    assert result["projects"][0] == p1.to_dict()
    assert result["projects"][1] == p2.to_dict()


@pytest.mark.asyncio
async def test_get_project_returns_none_when_not_found(service, mock_coordinator):
    mock_coordinator.project_manager.get_project.return_value = None

    result = await service.get_project("nonexistent")

    assert result is None


@pytest.mark.asyncio
async def test_get_project_includes_sessions(service, mock_coordinator):
    project = _make_project("p1", session_ids=["s1", "s2"])
    mock_coordinator.project_manager.get_project.return_value = project
    s1, s2 = _make_session("s1"), _make_session("s2")
    mock_coordinator.session_manager.get_sessions_by_ids.return_value = [s1, s2]

    result = await service.get_project("p1")

    mock_coordinator.session_manager.get_sessions_by_ids.assert_called_once_with(["s1", "s2"])
    assert "sessions" in result
    assert len(result["sessions"]) == 2


@pytest.mark.asyncio
async def test_update_project_returns_none_when_not_found(service, mock_coordinator):
    mock_coordinator.project_manager.get_project.return_value = None

    result = await service.update_project("nonexistent", name="new")

    assert result is None
    mock_coordinator.project_manager.update_project.assert_not_called()


@pytest.mark.asyncio
async def test_delete_project_returns_false_when_not_found(service, mock_coordinator):
    mock_coordinator.project_manager.get_project.return_value = None

    result = await service.delete_project("nonexistent")

    assert result["success"] is False
    mock_coordinator.project_manager.delete_project.assert_not_called()


@pytest.mark.asyncio
async def test_toggle_project_expansion_calls_manager(service, mock_coordinator):
    project = _make_project()
    mock_coordinator.project_manager.toggle_expansion.return_value = True
    mock_coordinator.project_manager.get_project.return_value = project

    result = await service.toggle_project_expansion("p1")

    mock_coordinator.project_manager.toggle_expansion.assert_called_once_with("p1")
    assert result == project.to_dict()


@pytest.mark.asyncio
async def test_reorder_project_sessions_calls_reorder_sessions(service, mock_coordinator):
    project = _make_project()
    mock_coordinator.project_manager.reorder_project_sessions.return_value = True
    mock_coordinator.project_manager.get_project.return_value = project

    result = await service.reorder_project_sessions("p1", ["s2", "s1"])

    mock_coordinator.session_manager.reorder_sessions.assert_called_once_with(["s2", "s1"])
    assert result == project.to_dict()


# ---------------------------------------------------------------------------
# Sessions
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_start_session_clears_callbacks_first(service, mock_coordinator):
    mock_coordinator.start_session.return_value = True
    callback = MagicMock()

    await service.start_session("s1", callback)

    mock_coordinator.clear_message_callbacks.assert_called_once_with("s1")
    mock_coordinator.start_session.assert_called_once_with("s1", permission_callback=callback)


@pytest.mark.asyncio
async def test_restart_session_clears_callbacks_first(service, mock_coordinator):
    mock_coordinator.restart_session.return_value = True
    callback = MagicMock()

    await service.restart_session("s1", callback)

    mock_coordinator.clear_message_callbacks.assert_called_once_with("s1")
    mock_coordinator.restart_session.assert_called_once_with("s1", permission_callback=callback)


@pytest.mark.asyncio
async def test_disconnect_session_calls_disconnect_sdk(service, mock_coordinator):
    mock_coordinator.disconnect_sdk.return_value = True

    result = await service.disconnect_session("s1")

    mock_coordinator.disconnect_sdk.assert_called_once_with("s1")
    assert result == {"success": True}


@pytest.mark.asyncio
async def test_delete_session_returns_project_deleted_true_when_project_gone(service, mock_coordinator):
    project = _make_project("p1")
    mock_coordinator.find_project_for_session.return_value = project
    mock_coordinator.delete_session.return_value = {"success": True, "deleted_session_ids": ["s1"]}
    mock_coordinator.project_manager.get_project.return_value = None  # project was deleted

    result = await service.delete_session("s1")

    assert result["project_id"] == "p1"
    assert result["project_deleted"] is True
    assert result["updated_project"] is None


@pytest.mark.asyncio
async def test_delete_session_returns_project_deleted_false_when_project_remains(service, mock_coordinator):
    project = _make_project("p1")
    updated = _make_project("p1")
    mock_coordinator.find_project_for_session.return_value = project
    mock_coordinator.delete_session.return_value = {"success": True, "deleted_session_ids": ["s1"]}
    mock_coordinator.project_manager.get_project.return_value = updated

    result = await service.delete_session("s1")

    assert result["project_deleted"] is False
    assert result["updated_project"] == updated.to_dict()


@pytest.mark.asyncio
async def test_delete_session_no_project_field_when_session_has_no_project(service, mock_coordinator):
    mock_coordinator.find_project_for_session.return_value = None
    mock_coordinator.delete_session.return_value = {"success": True, "deleted_session_ids": ["s1"]}

    result = await service.delete_session("s1")

    assert "project_id" not in result
    assert "project_deleted" not in result


@pytest.mark.asyncio
async def test_update_session_delegates_to_session_manager(service, mock_coordinator):
    mock_coordinator.session_manager.update_session.return_value = True

    result = await service.update_session("s1", name="new name", model="sonnet")

    mock_coordinator.session_manager.update_session.assert_called_once_with(
        "s1",
        template_manager=mock_coordinator.template_manager,
        name="new name",
        model="sonnet",
    )
    assert result is True


@pytest.mark.asyncio
async def test_terminate_session_returns_false_when_not_found(service, mock_coordinator):
    mock_coordinator.session_manager.get_session_info.return_value = None

    result = await service.terminate_session("nonexistent")

    assert result is False
    mock_coordinator.terminate_session.assert_not_called()


@pytest.mark.asyncio
async def test_set_permission_mode_returns_false_when_session_not_found(service, mock_coordinator):
    mock_coordinator.session_manager.get_session_info.return_value = None

    result = await service.set_session_permission_mode("nonexistent", "default")

    assert result is False
    mock_coordinator.set_permission_mode.assert_not_called()


# ---------------------------------------------------------------------------
# MCP
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_list_mcp_configs_returns_dicts(service, mock_coordinator):
    c1, c2 = _make_config("c1"), _make_config("c2")
    mock_coordinator.mcp_config_manager.list_configs.return_value = [c1, c2]

    result = await service.list_mcp_configs()

    assert result["total"] == 2
    assert result["configs"][0] == c1.to_dict()


@pytest.mark.asyncio
async def test_create_mcp_config_returns_dict(service, mock_coordinator):
    config = _make_config()
    mock_coordinator.mcp_config_manager.create_config.return_value = config

    result = await service.create_mcp_config(name="srv", server_type="stdio")

    assert result == config.to_dict()


@pytest.mark.asyncio
async def test_get_mcp_config_returns_none_when_not_found(service, mock_coordinator):
    mock_coordinator.mcp_config_manager.get_config.return_value = None

    result = await service.get_mcp_config("nonexistent")

    assert result is None


@pytest.mark.asyncio
async def test_import_mcp_configs_delegates_to_mcp_config_manager(service, mock_coordinator):
    """Issue #2189 AC5: real import logic moved to McpConfigManager.import_configs;
    ApplicationService.import_mcp_configs is now a thin delegate."""
    mock_coordinator.mcp_config_manager.import_configs = AsyncMock(return_value={"dry_run": True})

    result = await service.import_mcp_configs(
        servers={"myserver": {"type": "stdio", "command": "npx"}},
        dry_run=True,
    )

    mock_coordinator.mcp_config_manager.import_configs.assert_called_once_with(
        {"myserver": {"type": "stdio", "command": "npx"}},
        True,
        oauth_manager=mock_coordinator.oauth_manager,
    )
    assert result == {"dry_run": True}


@pytest.mark.asyncio
async def test_export_mcp_configs_delegates_to_mcp_config_manager(service, mock_coordinator):
    mock_coordinator.mcp_config_manager.export_configs = AsyncMock(return_value=["cfg"])

    result = await service.export_mcp_configs(ids=["c1"])

    mock_coordinator.mcp_config_manager.export_configs.assert_called_once_with(["c1"])
    assert result == ["cfg"]


@pytest.mark.asyncio
async def test_delete_mcp_config_returns_bool(service, mock_coordinator):
    mock_coordinator.mcp_config_manager.delete_config.return_value = True

    result = await service.delete_mcp_config("c1")

    assert result is True


# ---------------------------------------------------------------------------
# get_mcp_config_tools (issue #1799)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_get_mcp_config_tools_returns_none_when_config_not_found(service, mock_coordinator):
    mock_coordinator.mcp_config_manager.get_config.return_value = None

    result = await service.get_mcp_config_tools("nonexistent")

    assert result is None


@pytest.mark.asyncio
async def test_get_mcp_config_tools_raises_value_error_when_not_shared(service, mock_coordinator):
    mock_coordinator.mcp_config_manager.get_config.return_value = _make_config(
        shared_connection=False
    )

    with pytest.raises(ValueError):
        await service.get_mcp_config_tools("c1")

    mock_coordinator.shared_mcp_manager.list_tools.assert_not_called()


@pytest.mark.asyncio
async def test_get_mcp_config_tools_disabled_skips_connection(service, mock_coordinator):
    mock_coordinator.mcp_config_manager.get_config.return_value = _make_config(
        shared_connection=True, enabled=False
    )

    result = await service.get_mcp_config_tools("c1")

    assert result == {"status": "disabled", "tools": [], "error": None}
    mock_coordinator.shared_mcp_manager.list_tools.assert_not_called()


@pytest.mark.asyncio
async def test_get_mcp_config_tools_needs_auth_when_oauth_enabled_no_token(service, mock_coordinator):
    from backend.mcp_config_manager import McpServerType

    mock_coordinator.mcp_config_manager.get_config.return_value = _make_config(
        shared_connection=True, oauth_enabled=True, config_type=McpServerType.HTTP
    )
    mock_coordinator.oauth_manager.get_token_store.return_value.get_tokens = AsyncMock(return_value=None)

    result = await service.get_mcp_config_tools("c1")

    assert result == {"status": "needs-auth", "tools": [], "error": None, "expires_at": None}
    mock_coordinator.shared_mcp_manager.list_tools.assert_not_called()


@pytest.mark.asyncio
async def test_get_mcp_config_tools_connected_with_tools(service, mock_coordinator):
    mock_coordinator.mcp_config_manager.get_config.return_value = _make_config(
        shared_connection=True
    )
    tool = MagicMock()
    tool.name = "ping"
    tool.description = "ping tool"
    mock_coordinator.shared_mcp_manager.list_tools.return_value = [tool]

    result = await service.get_mcp_config_tools("c1")

    assert result == {
        "status": "connected",
        "tools": [{"name": "ping", "description": "ping tool"}],
        "error": None,
    }


@pytest.mark.asyncio
async def test_get_mcp_config_tools_failed_on_connection_error(service, mock_coordinator):
    mock_coordinator.mcp_config_manager.get_config.return_value = _make_config(
        shared_connection=True
    )
    mock_coordinator.shared_mcp_manager.list_tools.side_effect = RuntimeError("connection refused")

    result = await service.get_mcp_config_tools("c1")

    assert result == {
        "status": "failed",
        "tools": [],
        "error": "RuntimeError: connection refused",
    }


@pytest.mark.asyncio
async def test_get_mcp_config_tools_connection_failure_unwraps_exception_group(
    service, mock_coordinator
):
    """AC3/AC4: a real connection failure never leaks "unhandled errors in a
    TaskGroup" — the leaf cause is unwrapped and formatted concisely."""
    import httpx

    response = MagicMock()
    response.status_code = 401
    response.reason_phrase = "Unauthorized"
    leaf = httpx.HTTPStatusError("401", request=MagicMock(), response=response)

    mock_coordinator.mcp_config_manager.get_config.return_value = _make_config(
        shared_connection=True
    )
    mock_coordinator.shared_mcp_manager.list_tools.side_effect = ExceptionGroup(
        "unhandled errors in a TaskGroup", [leaf]
    )

    result = await service.get_mcp_config_tools("c1")

    assert result == {"status": "failed", "tools": [], "error": "401 Unauthorized"}
    assert "TaskGroup" not in result["error"]


@pytest.mark.asyncio
async def test_get_mcp_config_tools_oauth_token_present_still_attempts_connection(
    service, mock_coordinator
):
    """A stored, non-expired (but potentially rejected) token isn't distinguished as
    needs-auth; the connection attempt is made and surfaces as failed/connected via
    list_tools() (per plan)."""
    from backend.mcp_config_manager import McpServerType

    mock_coordinator.mcp_config_manager.get_config.return_value = _make_config(
        shared_connection=True, oauth_enabled=True, config_type=McpServerType.HTTP
    )
    mock_coordinator.oauth_manager.get_token_store.return_value.get_tokens = AsyncMock(return_value=MagicMock())
    mock_coordinator.shared_mcp_manager.list_tools.side_effect = RuntimeError("401 unauthorized")

    result = await service.get_mcp_config_tools("c1")

    assert result == {"status": "failed", "tools": [], "error": "RuntimeError: 401 unauthorized"}
    mock_coordinator.oauth_refresh_manager.refresh_token.assert_not_called()


@pytest.mark.asyncio
async def test_get_mcp_config_tools_expired_token_refresh_succeeds_connects(
    service, mock_coordinator
):
    import time

    from backend.mcp_config_manager import McpServerType

    mock_coordinator.mcp_config_manager.get_config.return_value = _make_config(
        shared_connection=True, oauth_enabled=True, config_type=McpServerType.HTTP
    )
    mock_coordinator.oauth_manager.get_token_store.return_value.get_tokens = AsyncMock(return_value=MagicMock())
    mock_coordinator.oauth_manager.get_token_store.return_value.get_token_expiry = AsyncMock(
        return_value=time.time() - 10
    )
    mock_coordinator.oauth_refresh_manager.refresh_token.return_value = MagicMock()
    tool = MagicMock()
    tool.name = "ping"
    tool.description = "ping tool"
    mock_coordinator.shared_mcp_manager.list_tools.return_value = [tool]

    result = await service.get_mcp_config_tools("c1")

    mock_coordinator.oauth_refresh_manager.refresh_token.assert_called_once_with("c1")
    assert result == {
        "status": "connected",
        "tools": [{"name": "ping", "description": "ping tool"}],
        "error": None,
    }


@pytest.mark.asyncio
async def test_get_mcp_config_tools_expired_token_refresh_notifies_shared_connection(
    service, mock_coordinator
):
    """Issue #2252: the on-demand refresh triggered from get_mcp_config_tools() must
    reach SharedMcpConnectionManager's reconnect-on-refresh subscriber, not just update
    stored token state. Uses a real OAuthRefreshManager (instead of the fixture's bare
    mock) so refresh_token()'s subscriber-dispatch logic actually runs."""
    import time

    from backend.mcp_config_manager import McpServerType
    from backend.oauth_refresh_manager import OAuthRefreshManager

    inner_oauth_manager = MagicMock()
    inner_oauth_manager.refresh_token = AsyncMock(return_value=MagicMock(access_token="new-token"))
    real_refresh_manager = OAuthRefreshManager(inner_oauth_manager)
    on_token_refreshed = AsyncMock()
    real_refresh_manager.add_broadcast_subscriber(on_token_refreshed)
    mock_coordinator.oauth_refresh_manager = real_refresh_manager

    mock_coordinator.mcp_config_manager.get_config.return_value = _make_config(
        shared_connection=True, oauth_enabled=True, config_type=McpServerType.HTTP
    )
    mock_coordinator.oauth_manager.get_token_store.return_value.get_tokens = AsyncMock(return_value=MagicMock())
    mock_coordinator.oauth_manager.get_token_store.return_value.get_token_expiry = AsyncMock(
        return_value=time.time() - 10
    )
    tool = MagicMock()
    tool.name = "ping"
    tool.description = "ping tool"
    mock_coordinator.shared_mcp_manager.list_tools.return_value = [tool]

    result = await service.get_mcp_config_tools("c1")

    on_token_refreshed.assert_called_once_with("c1")
    assert result["status"] == "connected"


@pytest.mark.asyncio
async def test_get_mcp_config_tools_expired_token_refresh_fails_needs_auth(
    service, mock_coordinator
):
    import time

    from backend.mcp_config_manager import McpServerType

    expiry = time.time() - 10
    mock_coordinator.mcp_config_manager.get_config.return_value = _make_config(
        shared_connection=True, oauth_enabled=True, config_type=McpServerType.HTTP
    )
    mock_coordinator.oauth_manager.get_token_store.return_value.get_tokens = AsyncMock(return_value=MagicMock())
    mock_coordinator.oauth_manager.get_token_store.return_value.get_token_expiry = AsyncMock(
        return_value=expiry
    )
    mock_coordinator.oauth_refresh_manager.refresh_token.return_value = None

    result = await service.get_mcp_config_tools("c1")

    assert result == {"status": "needs-auth", "tools": [], "error": None, "expires_at": expiry}
    mock_coordinator.shared_mcp_manager.list_tools.assert_not_called()


# ---------------------------------------------------------------------------
# test_connect_mcp_config (issue #1800)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_test_connect_mcp_config_returns_none_when_config_not_found(service, mock_coordinator):
    mock_coordinator.mcp_config_manager.get_config.return_value = None

    result = await service.test_connect_mcp_config("nonexistent")

    assert result is None


@pytest.mark.asyncio
async def test_test_connect_mcp_config_raises_value_error_when_shared(service, mock_coordinator):
    mock_coordinator.mcp_config_manager.get_config.return_value = _make_config(
        shared_connection=True
    )

    with pytest.raises(ValueError):
        await service.test_connect_mcp_config("c1")

    mock_coordinator.mcp_oneshot_connector.test_connect.assert_not_called()


@pytest.mark.asyncio
async def test_test_connect_mcp_config_disabled_skips_connection(service, mock_coordinator):
    mock_coordinator.mcp_config_manager.get_config.return_value = _make_config(
        shared_connection=False, enabled=False
    )

    result = await service.test_connect_mcp_config("c1")

    assert result == {"status": "disabled", "stage": None, "tools": [], "error": None}
    mock_coordinator.mcp_oneshot_connector.test_connect.assert_not_called()


@pytest.mark.asyncio
async def test_test_connect_mcp_config_needs_auth_when_oauth_enabled_no_token(
    service, mock_coordinator
):
    from backend.mcp_config_manager import McpServerType

    mock_coordinator.mcp_config_manager.get_config.return_value = _make_config(
        shared_connection=False, oauth_enabled=True, config_type=McpServerType.HTTP
    )
    mock_coordinator.oauth_manager.get_token_store.return_value.get_tokens = AsyncMock(return_value=None)

    result = await service.test_connect_mcp_config("c1")

    assert result == {
        "status": "needs-auth",
        "stage": None,
        "tools": [],
        "error": None,
        "expires_at": None,
    }
    mock_coordinator.mcp_oneshot_connector.test_connect.assert_not_called()


@pytest.mark.asyncio
async def test_test_connect_mcp_config_expired_token_refresh_succeeds_connects(
    service, mock_coordinator
):
    import time

    from backend.mcp_config_manager import McpServerType

    mock_coordinator.mcp_config_manager.get_config.return_value = _make_config(
        shared_connection=False, oauth_enabled=True, config_type=McpServerType.HTTP
    )
    mock_coordinator.oauth_manager.get_token_store.return_value.get_tokens = AsyncMock(return_value=MagicMock())
    mock_coordinator.oauth_manager.get_token_store.return_value.get_token_expiry = AsyncMock(
        return_value=time.time() - 10
    )
    mock_coordinator.oauth_refresh_manager.refresh_token.return_value = MagicMock()
    tool = MagicMock()
    tool.name = "ping"
    tool.description = "ping tool"
    mock_coordinator.mcp_oneshot_connector.test_connect.return_value = {
        "status": "connected",
        "stage": None,
        "tools": [tool],
        "error": None,
    }

    result = await service.test_connect_mcp_config("c1")

    mock_coordinator.oauth_refresh_manager.refresh_token.assert_called_once_with("c1")
    assert result == {
        "status": "connected",
        "stage": None,
        "tools": [{"name": "ping", "description": "ping tool"}],
        "error": None,
    }


@pytest.mark.asyncio
async def test_test_connect_mcp_config_expired_token_refresh_fails_needs_auth(
    service, mock_coordinator
):
    import time

    from backend.mcp_config_manager import McpServerType

    expiry = time.time() - 10
    mock_coordinator.mcp_config_manager.get_config.return_value = _make_config(
        shared_connection=False, oauth_enabled=True, config_type=McpServerType.HTTP
    )
    mock_coordinator.oauth_manager.get_token_store.return_value.get_tokens = AsyncMock(return_value=MagicMock())
    mock_coordinator.oauth_manager.get_token_store.return_value.get_token_expiry = AsyncMock(
        return_value=expiry
    )
    mock_coordinator.oauth_refresh_manager.refresh_token.return_value = None

    result = await service.test_connect_mcp_config("c1")

    assert result == {
        "status": "needs-auth",
        "stage": None,
        "tools": [],
        "error": None,
        "expires_at": expiry,
    }
    mock_coordinator.mcp_oneshot_connector.test_connect.assert_not_called()


@pytest.mark.asyncio
async def test_test_connect_mcp_config_connected_with_tools(service, mock_coordinator):
    mock_coordinator.mcp_config_manager.get_config.return_value = _make_config(
        shared_connection=False
    )
    tool = MagicMock()
    tool.name = "ping"
    tool.description = "ping tool"
    mock_coordinator.mcp_oneshot_connector.test_connect.return_value = {
        "status": "connected",
        "stage": None,
        "tools": [tool],
        "error": None,
    }

    result = await service.test_connect_mcp_config("c1")

    assert result == {
        "status": "connected",
        "stage": None,
        "tools": [{"name": "ping", "description": "ping tool"}],
        "error": None,
    }


@pytest.mark.asyncio
async def test_test_connect_mcp_config_failed_propagates_stage(service, mock_coordinator):
    mock_coordinator.mcp_config_manager.get_config.return_value = _make_config(
        shared_connection=False
    )
    mock_coordinator.mcp_oneshot_connector.test_connect.return_value = {
        "status": "failed",
        "stage": "handshake",
        "tools": [],
        "error": "401 unauthorized",
    }

    result = await service.test_connect_mcp_config("c1")

    assert result == {
        "status": "failed",
        "stage": "handshake",
        "tools": [],
        "error": "401 unauthorized",
    }


# ---------------------------------------------------------------------------
# OAuth
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_oauth_complete_flow_delegates_to_oauth_secret_bundle_manager(service, mock_coordinator):
    mock_coordinator.oauth_secret_bundle_manager = MagicMock()
    mock_coordinator.oauth_secret_bundle_manager.oauth_complete_flow = AsyncMock(
        return_value="server-123"
    )

    result = await service.oauth_complete_flow("state-abc", "code-xyz")

    assert result == "server-123"
    mock_coordinator.oauth_secret_bundle_manager.oauth_complete_flow.assert_called_once_with(
        "state-abc", "code-xyz"
    )


@pytest.mark.asyncio
async def test_oauth_initiate_flow_delegates_to_oauth_secret_bundle_manager(service, mock_coordinator):
    mock_coordinator.oauth_secret_bundle_manager = MagicMock()
    mock_coordinator.oauth_secret_bundle_manager.oauth_initiate_flow = AsyncMock(return_value=None)

    result = await service.oauth_initiate_flow("nonexistent", "http://srv", "http://cb", "App")

    assert result is None
    mock_coordinator.oauth_secret_bundle_manager.oauth_initiate_flow.assert_called_once_with(
        "nonexistent", "http://srv", "http://cb", "App", client_metadata_url=None
    )


@pytest.mark.asyncio
async def test_oauth_disconnect_delegates_to_oauth_secret_bundle_manager(service, mock_coordinator):
    mock_coordinator.oauth_secret_bundle_manager = MagicMock()
    mock_coordinator.oauth_secret_bundle_manager.oauth_disconnect = AsyncMock(return_value=False)

    result = await service.oauth_disconnect("nonexistent")

    assert result is False
    mock_coordinator.oauth_secret_bundle_manager.oauth_disconnect.assert_called_once_with(
        "nonexistent"
    )


@pytest.mark.asyncio
async def test_oauth_get_status_delegates_to_oauth_secret_bundle_manager(service, mock_coordinator):
    mock_coordinator.oauth_secret_bundle_manager = MagicMock()
    mock_coordinator.oauth_secret_bundle_manager.oauth_get_status = AsyncMock(return_value=None)

    result = await service.oauth_get_status("nonexistent")

    assert result is None
    mock_coordinator.oauth_secret_bundle_manager.oauth_get_status.assert_called_once_with(
        "nonexistent"
    )


# ---------------------------------------------------------------------------
# Templates
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_list_templates_returns_dicts(service, mock_coordinator):
    t1, t2 = _make_template("t1"), _make_template("t2")
    mock_coordinator.template_manager.list_templates.return_value = [t1, t2]

    result = await service.list_templates()

    assert result["total"] == 2
    assert result["templates"][0] == t1.to_dict()


@pytest.mark.asyncio
async def test_get_template_returns_none_when_not_found(service, mock_coordinator):
    mock_coordinator.template_manager.get_template.return_value = None

    result = await service.get_template("nonexistent")

    assert result is None


@pytest.mark.asyncio
async def test_create_template_returns_dict(service, mock_coordinator):
    template = _make_template()
    mock_coordinator.template_manager.create_template.return_value = template

    result = await service.create_template(name="mytemplate")

    assert result == template.to_dict()


# ---------------------------------------------------------------------------
# Secrets Vault delegation (issue #2189 AC5: real logic moved to SecretsService;
# see test_secrets_service.py for behavior coverage with fake collaborators).
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_list_secrets_delegates_to_secrets_service(service, mock_coordinator):
    mock_coordinator.secrets_service = MagicMock()
    mock_coordinator.secrets_service.list_secrets = AsyncMock(return_value={"secrets": []})

    result = await service.list_secrets()

    mock_coordinator.secrets_service.list_secrets.assert_called_once_with()
    assert result == {"secrets": []}


@pytest.mark.asyncio
async def test_create_secret_delegates_to_secrets_service(service, mock_coordinator):
    mock_coordinator.secrets_service = MagicMock()
    mock_coordinator.secrets_service.create_secret = AsyncMock(return_value={"name": "s1"})

    result = await service.create_secret(
        name="s1", secret_type="generic", target_hosts=["h"], value="v"
    )

    mock_coordinator.secrets_service.create_secret.assert_called_once_with(
        name="s1",
        secret_type="generic",
        target_hosts=["h"],
        value="v",
        inject_env=None,
        inject_file=None,
        scrub=None,
        username=None,
        injection=None,
        refresh=None,
    )
    assert result == {"name": "s1"}


@pytest.mark.asyncio
async def test_update_secret_delegates_to_secrets_service(service, mock_coordinator):
    mock_coordinator.secrets_service = MagicMock()
    mock_coordinator.secrets_service.update_secret = AsyncMock(return_value={"name": "s1"})

    result = await service.update_secret(name="s1", value="new")

    mock_coordinator.secrets_service.update_secret.assert_called_once_with(
        name="s1",
        secret_type=None,
        target_hosts=None,
        value="new",
        inject_env=None,
        inject_file=None,
        scrub=None,
        username=None,
        injection=None,
        refresh=None,
    )
    assert result == {"name": "s1"}


@pytest.mark.asyncio
async def test_delete_secret_delegates_to_secrets_service(service, mock_coordinator):
    mock_coordinator.secrets_service = MagicMock()
    mock_coordinator.secrets_service.delete_secret = AsyncMock(return_value=True)

    result = await service.delete_secret("s1")

    mock_coordinator.secrets_service.delete_secret.assert_called_once_with("s1")
    assert result is True


@pytest.mark.asyncio
async def test_refresh_secret_delegates_to_secrets_service(service, mock_coordinator):
    mock_coordinator.secrets_service = MagicMock()
    mock_coordinator.secrets_service.refresh_secret = AsyncMock(return_value={"name": "s1"})

    result = await service.refresh_secret("s1")

    mock_coordinator.secrets_service.refresh_secret.assert_called_once_with("s1")
    assert result == {"name": "s1"}


@pytest.mark.asyncio
async def test_resolve_secrets_for_session_delegates_to_secrets_service(service, mock_coordinator):
    mock_coordinator.secrets_service = MagicMock()
    mock_coordinator.secrets_service.resolve_secrets_for_session = AsyncMock(
        return_value={"secrets": []}
    )

    result = await service.resolve_secrets_for_session("sess1")

    mock_coordinator.secrets_service.resolve_secrets_for_session.assert_called_once_with("sess1")
    assert result == {"secrets": []}


@pytest.mark.asyncio
async def test_update_secret_for_session_delegates_to_secrets_service(service, mock_coordinator):
    mock_coordinator.secrets_service = MagicMock()
    mock_coordinator.secrets_service.update_secret_for_session = AsyncMock(
        return_value={"name": "s1"}
    )

    result = await service.update_secret_for_session("sess1", "s1", value="v")

    mock_coordinator.secrets_service.update_secret_for_session.assert_called_once_with(
        "sess1", "s1", value="v"
    )
    assert result == {"name": "s1"}


def test_schedule_secret_refresh_delegates_to_secrets_service(service, mock_coordinator):
    mock_coordinator.secrets_service = MagicMock()

    service.schedule_secret_refresh("s1")

    mock_coordinator.secrets_service.schedule_secret_refresh.assert_called_once_with("s1")


def test_unschedule_secret_refresh_delegates_to_secrets_service(service, mock_coordinator):
    mock_coordinator.secrets_service = MagicMock()

    service.unschedule_secret_refresh("s1")

    mock_coordinator.secrets_service.unschedule_secret_refresh.assert_called_once_with("s1")
