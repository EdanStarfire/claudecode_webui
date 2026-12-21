"""Tests for src/web_server.py's dynamic OAuth callback path mirroring (issue #498).

Backend is typically 127.0.0.1-only and not independently reachable by an
external OAuth provider — only Frontend has a public bind address in the
common case, so a custom (non-default) OAuth callback path can only ever
complete by being relayed through Frontend. This covers the mirroring logic
(resync_oauth_callback_paths) that makes that work without Frontend needing
advance knowledge of Backend's dynamically-registered paths.
"""

import asyncio
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from httpx import ASGITransport, AsyncClient

from src.web_server import ClaudeWebUI


@pytest.fixture(autouse=True)
def _debug_flags_off():
    """to_http_exception() appends the exception text when debug_error_handler is on; another test
    that configures logging globally must not change these exact-detail assertions (issue #2445,
    found by a random-order run)."""
    from shared import logging_config

    with patch.object(logging_config, "_log_config", {}):
        yield


def _make_webui(reserved_paths=frozenset(), auth_middleware=None):
    from src.backend_binding import BackendBinding

    webui = ClaudeWebUI.__new__(ClaudeWebUI)  # bypass __init__ (needs frontend/dist)
    from fastapi import FastAPI
    webui.app = FastAPI()
    webui._reserved_route_paths = frozenset(reserved_paths)
    # Issue #2268 AC5: backend_client/backend_supervisor/_oauth_callback_paths are
    # read-only properties forwarding to backend_binding now — __new__ bypasses
    # __init__, so this is never set unless done here explicitly.
    webui.backend_binding = BackendBinding(client=MagicMock(), token="test-token", supervisor=None)
    # Issue #2268 AC2: exempt_paths mutation goes through the live AuthMiddleware
    # instance now, not the class — tests that don't care about exemptions get None.
    webui.auth_middleware = auth_middleware
    return webui


def test_add_and_remove_oauth_callback_relay_route():
    webui = _make_webui()

    webui._add_oauth_callback_relay_route("/custom/callback")
    assert "/custom/callback" in webui._oauth_callback_paths
    paths = [getattr(r, "path", None) for r in webui.app.router.routes]
    assert "/custom/callback" in paths

    webui._remove_oauth_callback_relay_route("/custom/callback")
    assert "/custom/callback" not in webui._oauth_callback_paths
    paths = [getattr(r, "path", None) for r in webui.app.router.routes]
    assert "/custom/callback" not in paths


def test_add_oauth_callback_route_exempts_from_auth_middleware():
    from src.web_server import AuthMiddleware
    auth_middleware = AuthMiddleware(app=MagicMock(), auth_token="test-token")
    webui = _make_webui(auth_middleware=auth_middleware)

    webui._add_oauth_callback_relay_route("/another/callback")
    try:
        assert "/another/callback" in webui.auth_middleware.exempt_paths
    finally:
        webui._remove_oauth_callback_relay_route("/another/callback")
        assert "/another/callback" not in webui.auth_middleware.exempt_paths


def test_exempt_paths_are_instance_scoped_not_shared_across_middleware_instances():
    """Issue #2268 AC2: exempt_paths must be a per-instance set, not a shared class
    attribute — mutating one AuthMiddleware instance's exemptions must not leak into
    another instance (e.g. two separate ClaudeWebUI/test apps)."""
    from src.web_server import DEFAULT_EXEMPT_PATHS, AuthMiddleware

    first = AuthMiddleware(app=MagicMock(), auth_token="token-a")
    second = AuthMiddleware(app=MagicMock(), auth_token="token-b")

    first.exempt_paths.add("/only-on-first")

    assert "/only-on-first" in first.exempt_paths
    assert "/only-on-first" not in second.exempt_paths
    assert second.exempt_paths == set(DEFAULT_EXEMPT_PATHS)


@pytest.mark.asyncio
async def test_resync_adds_new_paths_from_backend_registry():
    webui = _make_webui()
    webui.backend_client.get_json = AsyncMock(
        return_value={"paths": ["/oauth/callback", "/custom/callback-a", "/custom/callback-b"]}
    )

    await webui.resync_oauth_callback_paths()

    # /oauth/callback is excluded — it's statically handled by relay.py already.
    assert webui._oauth_callback_paths == {"/custom/callback-a", "/custom/callback-b"}


@pytest.mark.asyncio
async def test_resync_removes_stale_paths_no_longer_on_backend():
    webui = _make_webui()
    webui.backend_client.get_json = AsyncMock(return_value={"paths": ["/custom/callback-a"]})
    await webui.resync_oauth_callback_paths()
    assert webui._oauth_callback_paths == {"/custom/callback-a"}

    webui.backend_client.get_json = AsyncMock(return_value={"paths": []})
    await webui.resync_oauth_callback_paths()
    assert webui._oauth_callback_paths == set()
    paths = [getattr(r, "path", None) for r in webui.app.router.routes]
    assert "/custom/callback-a" not in paths


@pytest.mark.asyncio
async def test_resync_is_a_noop_on_backend_error():
    import httpx

    webui = _make_webui()
    webui.backend_binding.oauth_callback_paths = {"/custom/existing"}
    webui.backend_client.get_json = AsyncMock(side_effect=httpx.ConnectError("refused"))

    await webui.resync_oauth_callback_paths()

    assert webui._oauth_callback_paths == {"/custom/existing"}  # untouched, no crash


@pytest.mark.asyncio
async def test_retry_wrapper_recovers_once_backend_becomes_reachable():
    """WebUI-Agent's review finding: a transient resync failure right at startup
    must not leave dynamic OAuth routes unmirrored until an unrelated MCP-config
    mutation happens to trigger a resync. The retry wrapper must actually pick up
    the paths once Backend becomes reachable within the retry window."""
    webui = _make_webui()
    call_count = 0

    async def flaky_get_json(path):
        nonlocal call_count
        call_count += 1
        if call_count < 3:
            import httpx
            raise httpx.ConnectError("refused")
        return {"paths": ["/custom/callback-a"]}

    webui.backend_client.get_json = flaky_get_json
    webui.backend_client.health = AsyncMock(side_effect=[False, False, True])

    await webui._resync_oauth_callback_paths_with_retry(attempts=5, delay=0.01)

    assert webui._oauth_callback_paths == {"/custom/callback-a"}


@pytest.mark.asyncio
async def test_periodic_resync_loop_self_heals_after_all_retries_exhausted():
    """If Backend is unreachable for the entire startup retry window, the
    background periodic task must still eventually pick up the paths — this is
    what actually closes the "stuck forever" gap, independent of how well the
    startup retry heuristic guesses transient-vs-persistent failures."""
    webui = _make_webui()
    calls = 0

    async def get_json_after_first_call(path):
        nonlocal calls
        calls += 1
        if calls == 1:
            import httpx
            raise httpx.ConnectError("refused")
        return {"paths": ["/custom/callback-a"]}

    webui.backend_client.get_json = get_json_after_first_call

    from src import web_server as web_server_module
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(web_server_module, "_OAUTH_RESYNC_INTERVAL_SECONDS", 0.02)
        task = asyncio.create_task(webui._periodic_oauth_resync_loop())
        for _ in range(200):
            if webui._oauth_callback_paths:
                break
            await asyncio.sleep(0.01)
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass

    assert webui._oauth_callback_paths == {"/custom/callback-a"}


@pytest.mark.asyncio
async def test_dynamic_callback_route_actually_relays():
    webui = _make_webui()
    webui.backend_client.relay = AsyncMock()
    from fastapi.responses import JSONResponse
    webui.backend_client.relay.return_value = JSONResponse({"ok": True})

    webui._add_oauth_callback_relay_route("/custom/callback")

    async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
        resp = await client.get("/custom/callback?code=abc123")

    assert resp.status_code == 200
    assert resp.json() == {"ok": True}
    webui.backend_client.relay.assert_awaited_once()
    call_args = webui.backend_client.relay.call_args
    assert call_args[0][1] == "/custom/callback"


@pytest.mark.asyncio
async def test_issue_1989_dynamic_callback_route_backend_unreachable_returns_502():
    """This handler is a raw Starlette Route, not a FastAPI route — it isn't
    wrapped by @handle_exceptions, so it must pre-empt a Backend-unreachable
    failure itself (like the default /oauth/callback path in
    src/routers/relay.py) or an httpx.RequestError falls straight through to
    Starlette's default unhandled-exception traceback logging on every hit
    (builder-review finding for issue #1844). Issue #1989: the response is now
    502 instead of a flat 500 — this bare test app doesn't register the
    BackendUnreachableError exception handler (that's src/web_server.py's real
    __init__, bypassed here), so FastAPI's default HTTPException handling
    applies: {"detail": ...} only, no error_code key."""
    import httpx

    webui = _make_webui()
    webui.backend_client.relay = AsyncMock(side_effect=httpx.ConnectError("refused"))

    webui._add_oauth_callback_relay_route("/custom/callback")

    async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
        resp = await client.get("/custom/callback?code=abc123")

    assert resp.status_code == 502
    assert resp.json() == {"detail": "Backend is unreachable"}


@pytest.mark.asyncio
async def test_issue_1989_dynamic_callback_route_backend_degraded_returns_503():
    """Regression guard (builder-review finding): this handler's to_http_exception()
    call originally had no degraded= kwarg at all, so it could never report 503
    even when webui.backend_supervisor.degraded is True — the docstring above
    claims parity with relay.py's default /oauth/callback path, which does
    thread degraded through."""
    import httpx

    webui = _make_webui()
    webui.backend_client.relay = AsyncMock(side_effect=httpx.ConnectError("refused"))
    webui.backend_binding.supervisor = MagicMock(degraded=True)

    webui._add_oauth_callback_relay_route("/custom/callback")

    async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
        resp = await client.get("/custom/callback?code=abc123")

    assert resp.status_code == 503
    assert resp.json() == {"detail": "Backend is degraded and unavailable"}


class TestReservedPathCollision:
    """Regression tests for issue #498 review finding: Backend's own OAuth
    callback path collision guard (oauth_callback_path_conflicts_with_app_route,
    backend/web_server.py) only ever validated against Backend's own route
    table — correct pre-split, wrong now that the path is actually registered
    on Frontend. Frontend must refuse to mirror a path that collides with one
    of its own reserved routes instead of silently shadowing it."""

    def test_refuses_to_register_a_path_colliding_with_a_reserved_route(self):
        webui = _make_webui(reserved_paths={"/health", "/ready", "/"})

        registered = webui._add_oauth_callback_relay_route("/health")

        assert registered is False
        assert "/health" not in webui._oauth_callback_paths
        paths = [getattr(r, "path", None) for r in webui.app.router.routes]
        assert "/health" not in paths

    def test_registers_a_non_colliding_custom_path_normally(self):
        webui = _make_webui(reserved_paths={"/health", "/ready", "/"})

        registered = webui._add_oauth_callback_relay_route("/my-custom-oauth-callback")

        assert registered is True
        assert "/my-custom-oauth-callback" in webui._oauth_callback_paths

    @pytest.mark.asyncio
    async def test_resync_skips_a_colliding_path_but_registers_others(self):
        webui = _make_webui(reserved_paths={"/ready"})
        webui.backend_client.get_json = AsyncMock(
            return_value={"paths": ["/oauth/callback", "/ready", "/custom/ok"]}
        )

        await webui.resync_oauth_callback_paths()

        # "/oauth/callback" is always excluded (statically handled elsewhere);
        # "/ready" collides and must be refused; "/custom/ok" has no conflict.
        assert webui._oauth_callback_paths == {"/custom/ok"}
