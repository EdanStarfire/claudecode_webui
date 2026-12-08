"""Per-server MCP User-Agent (issue #2400).

Real local HTTP server records the `User-Agent` of every request; no real network.
"""

import json
import socket
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest
from mcp.shared._httpx_utils import create_mcp_http_client

from backend.mcp.oneshot_connection import McpOneshotConnector
from backend.mcp.shared_connection_manager import SharedMcpConnectionManager
from backend.mcp.user_agent import (
    MAX_USER_AGENT_LENGTH,
    apply_user_agent,
    resolve_claude_code_version,
    resolve_user_agent,
    resolve_webui_version,
    user_agent_for,
    validate_user_agent,
)
from backend.mcp_config_manager import McpConfigManager, McpServerConfig, McpServerType
from backend.oauth_manager import OAuthFlowManager

_REDIRECT = "http://127.0.0.1:9999/oauth/callback"


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture
def server():
    """Recording server: PRM, AS metadata, DCR, token/refresh and a probe endpoint."""
    seen: list[tuple[str, str, str | None]] = []
    port = _free_port()
    base = f"http://127.0.0.1:{port}"

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):  # noqa: A002
            pass

        def _json(self, status, body):
            raw = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _record(self):
            seen.append((self.command, self.path, self.headers.get("User-Agent")))

        def do_GET(self):
            self._record()
            if self.path.startswith("/.well-known/oauth-protected-resource"):
                return self._json(200, {"resource": f"{base}/mcp", "authorization_servers": [base]})
            if self.path.startswith("/.well-known/oauth-authorization-server"):
                return self._json(
                    200,
                    {
                        "issuer": base,
                        "authorization_endpoint": f"{base}/authorize",
                        "token_endpoint": f"{base}/token",
                        "registration_endpoint": f"{base}/register",
                        "response_types_supported": ["code"],
                        "grant_types_supported": ["authorization_code", "refresh_token"],
                        "code_challenge_methods_supported": ["S256"],
                    },
                )
            if self.path == "/probe":
                return self._json(200, {})
            self.send_response(404)
            self.end_headers()

        def do_POST(self):
            self._record()
            length = int(self.headers.get("Content-Length", 0))
            self.rfile.read(length)
            if self.path == "/register":
                return self._json(
                    201,
                    {"client_id": "cid", "redirect_uris": [_REDIRECT], "token_endpoint_auth_method": "none"},
                )
            if self.path == "/token":
                return self._json(
                    200, {"access_token": "at", "token_type": "Bearer", "refresh_token": "rt", "expires_in": 3600}
                )
            self.send_response(404)
            self.end_headers()

    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    try:
        yield base, seen
    finally:
        srv.shutdown()
        srv.server_close()
        thread.join(timeout=5)


def _cfg(url="https://example.com/mcp", type=McpServerType.HTTP, **kw):
    return McpServerConfig(id="cfg-1", name="S", slug="s", type=type, url=url, **kw)


def _uas(seen, method=None, prefix=""):
    return [ua for m, p, ua in seen if (method is None or m == method) and p.startswith(prefix)]


def _oauth(tmp_path, ua):
    async def resolver(server_id):
        return ua() if callable(ua) else ua

    return OAuthFlowManager(tmp_path, user_agent_resolver=resolver)


# --- validation / resolution (T3, T4) ---------------------------------------------------


@pytest.mark.parametrize("bad", ["a\nb", "a\rb", "a\tb", "a\x7fb", "x{foo}y", "${secret:X}",
                                 "a" * (MAX_USER_AGENT_LENGTH + 1), "café", "a{b", "a}b", "{}"])
def test_validate_rejects(bad):
    with pytest.raises(ValueError):
        validate_user_agent(bad)


@pytest.mark.parametrize("good", ["MyOrg/1.0", "claude-cli/{claude_code_version} (webui {webui_version})", "a" * 512])
def test_validate_accepts(good):
    assert validate_user_agent(f"  {good}  ") == good


def test_empty_is_none():
    assert validate_user_agent(None) is None
    assert validate_user_agent("   ") is None
    assert resolve_user_agent("") is None


def test_unknown_variable_message_lists_supported():
    with pytest.raises(ValueError, match=r"Unknown variable \{foo\}.*\{claude_code_version\}.*\{webui_version\}"):
        validate_user_agent("{foo}")


def test_claude_code_version_matches_bundled_binary():
    import claude_agent_sdk

    version = resolve_claude_code_version()
    assert resolve_user_agent("claude-code/{claude_code_version} (webui)") == f"claude-code/{version} (webui)"
    binary = Path(claude_agent_sdk.__file__).parent / "_bundled" / "claude"
    if binary.is_file():
        out = subprocess.run([str(binary), "--version"], capture_output=True, text=True, timeout=30).stdout
        assert out.startswith(version)


def test_webui_version_is_pyproject_version():
    text = (Path(__file__).resolve().parents[2] / "pyproject.toml").read_text()
    assert f'version = "{resolve_webui_version()}"' in text


def test_user_agent_for_stdio_and_unset():
    assert user_agent_for(_cfg(user_agent="X")) == "X"
    assert user_agent_for(_cfg()) is None
    stdio = McpServerConfig(id="c", name="S", slug="s", type=McpServerType.STDIO, command="x", user_agent="X")
    assert user_agent_for(stdio) is None
    assert user_agent_for(None) is None


# --- apply (T1, T5) ----------------------------------------------------------------------


def test_apply_none_is_identity():
    headers = {"user-agent": "X", "A": "b"}
    assert apply_user_agent(headers, None) is headers
    assert apply_user_agent(None, None) is None


def test_apply_overrides_case_insensitively():
    assert apply_user_agent({"user-agent": "X", "USER-AGENT": "Y", "A": "b"}, "Z") == {"A": "b", "User-Agent": "Z"}


async def test_headers_shared_and_oneshot(tmp_path):
    oauth = MagicMock()
    oauth.get_stored_token = AsyncMock(return_value=None)
    vault = MagicMock()
    shared = SharedMcpConnectionManager(oauth, MagicMock(), vault)
    oneshot = McpOneshotConnector(oauth, vault)
    for mgr in (shared, oneshot):
        # unset: header entry passes through untouched
        assert await mgr._build_headers(_cfg(headers={"user-agent": "X"})) == {"user-agent": "X"}
        assert await mgr._build_headers(_cfg()) is None
        # set: only the dedicated setting is sent
        got = await mgr._build_headers(_cfg(headers={"user-agent": "X", "A": "b"}, user_agent="Mine/{webui_version}"))
        assert got == {"A": "b", "User-Agent": f"Mine/{resolve_webui_version()}"}
        # stdio: nothing
        stdio = McpServerConfig(id="c", name="S", slug="s", type=McpServerType.STDIO, command="x", user_agent="X")
        assert await mgr._build_headers(stdio) is None


async def test_header_reaches_the_wire_via_mcp_client(server):
    base, seen = server
    mgr = McpOneshotConnector(MagicMock(get_stored_token=AsyncMock(return_value=None)), MagicMock())
    headers = await mgr._build_headers(_cfg(url=base, headers={"user-agent": "X"}, user_agent="MyOrg-WebUI/1.0"))
    async with create_mcp_http_client(headers=headers) as client:
        await client.get(f"{base}/probe")
    assert _uas(seen, "GET", "/probe") == ["MyOrg-WebUI/1.0"]


async def test_oneshot_open_applies_user_agent():
    """`_enter_transport` forwards `_build_headers`'s dict to both transports."""
    from contextlib import AsyncExitStack
    from unittest.mock import patch

    oauth = MagicMock(get_stored_token=AsyncMock(return_value=None))
    connector = McpOneshotConnector(oauth, MagicMock())
    cfg = _cfg(user_agent="UA/1")
    tool_ctx = MagicMock()
    tool_ctx.__aenter__ = AsyncMock(return_value=(MagicMock(), MagicMock()))
    tool_ctx.__aexit__ = AsyncMock(return_value=False)
    with patch("backend.mcp.oneshot_connection.create_mcp_http_client") as mk, \
         patch("backend.mcp.oneshot_connection.streamable_http_client", return_value=tool_ctx), \
         patch("backend.mcp.oneshot_connection.sse_client", return_value=tool_ctx) as sse:
        mk.return_value.__aenter__ = AsyncMock(return_value=MagicMock())
        mk.return_value.__aexit__ = AsyncMock(return_value=False)
        async with AsyncExitStack() as stack:
            await connector._enter_transport(cfg, stack)
        assert mk.call_args.kwargs["headers"] == {"User-Agent": "UA/1"}
        cfg.type = McpServerType.SSE
        async with AsyncExitStack() as stack:
            await connector._enter_transport(cfg, stack)
        assert sse.call_args.kwargs["headers"] == {"User-Agent": "UA/1"}


# --- OAuth (T1, T2) ----------------------------------------------------------------------


async def test_oauth_unset_sends_no_custom_agent(server, tmp_path):
    base, seen = server
    mgr = _oauth(tmp_path, None)
    await mgr.start_flow("s1", f"{base}/mcp", _REDIRECT)
    # httpx2.send(prebuilt) sends no User-Agent of its own: unchanged from before.
    assert all(ua is None or "MyOrg" not in ua for ua in _uas(seen))
    assert _uas(seen, "GET", "/.well-known") == [_uas(seen, "GET", "/.well-known")[0]] * len(
        _uas(seen, "GET", "/.well-known")
    )


async def test_oauth_literal_ua_on_every_request(server, tmp_path):
    base, seen = server
    mgr = _oauth(tmp_path, "MyOrg-WebUI/1.0")
    url = await mgr.start_flow("s1", f"{base}/mcp", _REDIRECT)
    assert _uas(seen, "GET", "/.well-known/oauth-protected-resource")
    assert _uas(seen, "GET", "/.well-known/oauth-authorization-server")
    assert _uas(seen, "POST", "/register") == ["MyOrg-WebUI/1.0"]
    assert set(_uas(seen)) == {"MyOrg-WebUI/1.0"}

    state = url.split("state=")[1].split("&")[0]
    seen.clear()
    await mgr.complete_flow(state, "code")
    assert _uas(seen, "POST", "/token") == ["MyOrg-WebUI/1.0"]

    seen.clear()
    assert await mgr.refresh_token("s1") is not None
    assert _uas(seen, "POST", "/token") == ["MyOrg-WebUI/1.0"]


async def test_oauth_prm_resource_discovery_for_legacy_refresh(server, tmp_path):
    base, seen = server
    mgr = _oauth(tmp_path, "MyOrg-WebUI/1.0")
    await mgr._discover_prm_resource(f"{base}/mcp", user_agent="MyOrg-WebUI/1.0")
    assert set(_uas(seen)) == {"MyOrg-WebUI/1.0"}


async def test_oauth_picks_up_edited_value_per_request(server, tmp_path):
    base, seen = server
    current = {"ua": "First/1"}
    mgr = _oauth(tmp_path, lambda: current["ua"])
    await mgr.start_flow("s1", f"{base}/mcp", _REDIRECT)
    assert set(_uas(seen)) == {"First/1"}
    seen.clear()
    current["ua"] = "Second/2"
    await mgr.start_flow("s1", f"{base}/mcp", _REDIRECT)
    assert set(_uas(seen)) == {"Second/2"}


async def test_standalone_flow_untouched(tmp_path):
    mgr = _oauth(tmp_path, "X")
    assert await mgr._user_agent(None) is None


async def test_resolver_failure_is_ignored(tmp_path):
    async def boom(_):
        raise RuntimeError("x")

    assert await OAuthFlowManager(tmp_path, user_agent_resolver=boom)._user_agent("s") is None


# --- config model / manager ---------------------------------------------------------------


async def test_config_create_update_sparse_export_roundtrip(tmp_path):
    mgr = McpConfigManager(tmp_path)
    cfg = await mgr.create_config(
        name="A", server_type="http", url="https://example.com/mcp", user_agent="  X/{webui_version} "
    )
    assert cfg.user_agent == "X/{webui_version}"
    assert cfg.to_dict()["user_agent"] == "X/{webui_version}"
    updated = await mgr.update_config(cfg.id, enabled=False)  # sparse: omitted keeps value
    assert updated.user_agent == "X/{webui_version}"
    updated = await mgr.update_config(cfg.id, user_agent="  ")
    assert updated.user_agent is None
    with pytest.raises(ValueError, match="Unknown variable"):
        await mgr.update_config(cfg.id, name="Renamed", user_agent="{nope}")
    assert mgr.configs[cfg.id].name == "A"  # rejected before any mutation
    with pytest.raises(ValueError):
        await mgr.create_config(name="B", server_type="http", url="https://example.com/x", user_agent="a\nb")
    # stdio: stored but ignored
    stdio = await mgr.create_config(name="C", server_type="stdio", command="x", user_agent="S")
    assert user_agent_for(stdio) is None

    result = await mgr.import_configs(
        {"D": {"type": "http", "url": "https://example.com/d", "user_agent": "Imp/1"}}, dry_run=False
    )
    assert result["imported"][0]["user_agent"] == "Imp/1"


def test_from_dict_old_file_and_sdk_config_untouched():
    old = McpServerConfig.from_dict(
        {"id": "i", "name": "n", "slug": "n", "type": "http", "url": "https://example.com/mcp",
         "headers": {"user-agent": "keep"}}
    )
    assert old.user_agent is None
    old.user_agent = "Ours/1"
    sdk = old.to_sdk_config()
    assert sdk["headers"] == {"user-agent": "keep"}
    assert "user_agent" not in sdk and "User-Agent" not in sdk.get("headers", {})


# --- REST ----------------------------------------------------------------------------------


def _api(cfg_mgr):
    from types import SimpleNamespace

    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from backend.routers.mcp import build_router

    async def create(**kw):
        return (await cfg_mgr.create_config(server_type=kw.pop("server_type"), **kw)).to_dict()

    async def update(config_id, **kw):
        return (await cfg_mgr.update_config(config_id, **kw)).to_dict()

    async def get(config_id):
        c = await cfg_mgr.get_config(config_id)
        return c.to_dict() if c else None

    async def noop(*a, **k):
        return None

    service = SimpleNamespace(
        create_mcp_config=create, update_mcp_config=update, get_mcp_config=get,
        get_mcp_config_object=noop, sync_oauth_callback_for_config=noop,
        oauth_callback_path_conflicts_with_app_route=lambda p: False,
    )
    app = FastAPI()
    app.include_router(build_router(SimpleNamespace(service=service)))
    return TestClient(app, raise_server_exceptions=False)


def test_rest_create_update_and_variables(tmp_path):
    client = _api(McpConfigManager(tmp_path))
    base = {"name": "s", "type": "http", "url": "https://example.com/mcp"}
    r = client.post("/api/mcp-configs", json={**base, "user_agent": "Org/{claude_code_version}"})
    assert r.status_code == 200 and r.json()["user_agent"] == "Org/{claude_code_version}"
    cid = r.json()["id"]
    assert client.get(f"/api/mcp-configs/{cid}").json()["user_agent"] == "Org/{claude_code_version}"
    assert client.put(f"/api/mcp-configs/{cid}", json={"enabled": False}).json()["user_agent"] == (
        "Org/{claude_code_version}"
    )
    r = client.put(f"/api/mcp-configs/{cid}", json={"user_agent": "{nope}"})
    assert r.status_code == 400 and "Unknown variable {nope}" in r.text
    assert client.put(f"/api/mcp-configs/{cid}", json={"user_agent": "x\ny"}).status_code == 400
    assert client.post("/api/mcp-configs", json={**base, "name": "t", "user_agent": "${secret:K}"}).status_code == 400
    assert client.put(f"/api/mcp-configs/{cid}", json={"user_agent": None}).json()["user_agent"] is None

    v = client.get("/api/mcp-configs/user-agent-variables")
    assert v.status_code == 200
    body = v.json()
    assert body["claude_code_version"] == resolve_claude_code_version()
    assert body["webui_version"] == resolve_webui_version()
    assert body["max_length"] == MAX_USER_AGENT_LENGTH
    assert body["variables"] == ["claude_code_version", "webui_version"]
