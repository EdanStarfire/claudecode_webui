"""Issue #2399: additional redirect URIs in MCP OAuth client registration (DCR).

In-process fake authorization server behind patched `httpx2.AsyncClient` (discovery /
DCR) and `httpx.AsyncClient` (token endpoint).
"""

import json
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs, urlparse

import httpx
import httpx2
import pytest

from backend.mcp_config_manager import (
    McpConfigManager,
    McpServerConfig,
    canonicalize_redirect_uri,
    normalize_additional_redirect_uris,
)
from backend.oauth_manager import OAuthFlowManager

SERVER_URL = "https://mcp.example.com/v1/mcp"
FLOW = "http://localhost:8000/oauth/callback"
LAN = "https://lan.example.org/oauth/callback"
OTHER = "https://other.example.org/oauth/callback"
AS_BASE = "https://auth.example.com"


class FakeAS:
    """`mode`: echo (returns requested set) | trim (only the first URI) | drop_flow
    (omits the first URI) | error (400 with a message)."""

    def __init__(self, mode: str = "echo"):
        self.mode = mode
        self.register_bodies: list[dict] = []
        self.token_requests: list[dict] = []

    async def send(self, req):
        path = urlparse(str(req.url)).path
        if path.startswith("/.well-known/oauth-protected-resource"):
            return httpx2.Response(404)
        if path.startswith("/.well-known/oauth-authorization-server") or path.startswith(
            "/.well-known/openid-configuration"
        ):
            return httpx2.Response(
                200,
                json={
                    "issuer": AS_BASE,
                    "authorization_endpoint": f"{AS_BASE}/authorize",
                    "token_endpoint": f"{AS_BASE}/token",
                    "registration_endpoint": f"{AS_BASE}/register",
                    "response_types_supported": ["code"],
                },
            )
        if path == "/register":
            body = json.loads(req.content)
            self.register_bodies.append(body)
            if self.mode == "error":
                return httpx2.Response(400, json={"error": "invalid_redirect_uri", "detail": "no http"})
            uris = body["redirect_uris"]
            if self.mode == "trim":
                uris = uris[:1]
            elif self.mode == "drop_flow":
                uris = uris[1:] or ["https://elsewhere.example.org/cb"]
            return httpx2.Response(
                201,
                json={
                    "client_id": f"dcr-{len(self.register_bodies)}",
                    "redirect_uris": uris,
                    "token_endpoint_auth_method": "none",
                },
            )
        return httpx2.Response(404)

    async def post(self, url, data=None, headers=None, **_):
        self.token_requests.append(dict(data))
        return httpx.Response(
            200,
            json={"access_token": "at", "token_type": "Bearer", "refresh_token": "rt", "expires_in": 3600},
        )


class _Client:
    def __init__(self, fake):
        self._fake = fake

    async def __aenter__(self):
        return self._fake

    async def __aexit__(self, *exc):
        return False


@pytest.fixture
def install(monkeypatch):
    def _install(fake: FakeAS):
        monkeypatch.setattr("backend.oauth_manager.httpx2.AsyncClient", lambda *a, **k: _Client(fake))
        monkeypatch.setattr("backend.oauth_manager.httpx.AsyncClient", lambda *a, **k: _Client(fake))
        return fake

    return _install


async def _flow(mgr, redirect=FLOW, additional=None, **kw):
    return await mgr.start_flow(
        "srv", SERVER_URL, redirect, additional_redirect_uris=additional, **kw
    )


def _q(url: str) -> dict:
    return {k: v[0] for k, v in parse_qs(urlparse(url).query).items()}


# -- T1 ----------------------------------------------------------------------


@pytest.mark.asyncio
async def test_t1_default_unchanged_and_cached(tmp_path, install):
    fake = install(FakeAS())
    mgr = OAuthFlowManager(tmp_path)
    await _flow(mgr)
    assert fake.register_bodies[0]["redirect_uris"] == [FLOW]
    await _flow(mgr)
    assert len(fake.register_bodies) == 1
    assert mgr.get_discovery_summary("srv")["mechanism"] == "cached"


def test_t1_config_without_field_loads_empty():
    data = McpServerConfig.from_dict(
        {"id": "1", "name": "n", "slug": "n", "type": "http", "url": SERVER_URL}
    )
    assert data.oauth_additional_redirect_uris == []


# -- T2 ----------------------------------------------------------------------


@pytest.mark.asyncio
async def test_t2_dcr_registers_all_deduped_and_authorize_uses_flow(tmp_path, install):
    fake = install(FakeAS())
    mgr = OAuthFlowManager(tmp_path)
    url = await _flow(mgr, additional=[LAN, "HTTP://LOCALHOST:8000/oauth/callback", OTHER])
    assert fake.register_bodies[0]["redirect_uris"] == [FLOW, LAN, OTHER]
    assert _q(url)["redirect_uri"] == FLOW


# -- T3 ----------------------------------------------------------------------


@pytest.mark.asyncio
async def test_t3_custom_callback_wins_via_bundle_manager(tmp_path, install):
    from backend.oauth_secret_bundle_manager import OAuthSecretBundleManager

    fake = install(FakeAS())
    cfg_mgr = McpConfigManager(tmp_path / "cfg")
    cfg = await cfg_mgr.create_config(
        name="s", server_type="http", url=SERVER_URL, oauth_enabled=True,
        shared_connection=True, oauth_custom_callback_path="/cb/s", oauth_custom_callback_port=9123,
        oauth_additional_redirect_uris=[LAN],
    )
    custom = "http://localhost:9123/cb/s"
    bundle = OAuthSecretBundleManager.__new__(OAuthSecretBundleManager)
    bundle.oauth_manager = OAuthFlowManager(tmp_path)
    bundle.mcp_config_manager = cfg_mgr
    bundle.credential_vault = None
    url = await bundle.oauth_initiate_flow(
        cfg.id, SERVER_URL, custom, "c", client_metadata_url="https://app.example.com/m.json"
    )
    assert fake.register_bodies[0]["redirect_uris"] == [custom, LAN]
    assert _q(url)["redirect_uri"] == custom
    await bundle.oauth_manager.complete_flow(_q(url)["state"], "code")
    assert fake.token_requests[0]["redirect_uri"] == custom


# -- T4 ----------------------------------------------------------------------


@pytest.mark.asyncio
async def test_t4a_edit_list_re_registers(tmp_path, install):
    fake = install(FakeAS())
    mgr = OAuthFlowManager(tmp_path)
    await _flow(mgr, additional=[LAN])
    await _flow(mgr, additional=[LAN])
    assert len(fake.register_bodies) == 1
    await _flow(mgr, additional=[OTHER])
    assert len(fake.register_bodies) == 2
    assert fake.register_bodies[1]["redirect_uris"] == [FLOW, OTHER]
    assert mgr.get_discovery_summary("srv")["mechanism"] == "dcr"


@pytest.mark.asyncio
async def test_t4b_new_host_not_registered_re_registers(tmp_path, install):
    fake = install(FakeAS())
    mgr = OAuthFlowManager(tmp_path)
    await _flow(mgr)
    await _flow(mgr, redirect=LAN)
    assert len(fake.register_bodies) == 2
    assert fake.register_bodies[1]["redirect_uris"] == [LAN]
    assert mgr.get_discovery_summary("srv")["mechanism"] == "dcr"


@pytest.mark.asyncio
async def test_t4b_new_host_covered_by_additional_is_reused(tmp_path, install):
    fake = install(FakeAS())
    mgr = OAuthFlowManager(tmp_path)
    await _flow(mgr, additional=[LAN])
    await _flow(mgr, redirect=LAN, additional=[FLOW])  # desired set is equal
    assert len(fake.register_bodies) == 1
    assert mgr.get_discovery_summary("srv")["mechanism"] == "cached"


@pytest.mark.asyncio
async def test_t4c_legacy_registration_without_sidecar_reused(tmp_path, install):
    from mcp.shared.auth import OAuthClientInformationFull

    fake = install(FakeAS())
    mgr = OAuthFlowManager(tmp_path)
    store = mgr.get_token_store("srv")
    await store.set_client_info(
        OAuthClientInformationFull(
            client_id="legacy", redirect_uris=[FLOW], token_endpoint_auth_method="none"
        ),
        origin="dcr",
    )
    await _flow(mgr)
    assert fake.register_bodies == []
    assert mgr.get_discovery_summary("srv")["mechanism"] == "cached"


@pytest.mark.asyncio
async def test_t4d_provider_trimmed_set_does_not_loop(tmp_path, install):
    fake = install(FakeAS("trim"))
    mgr = OAuthFlowManager(tmp_path)
    await _flow(mgr, additional=[LAN])
    await _flow(mgr, additional=[LAN])
    assert len(fake.register_bodies) == 1
    assert mgr.get_discovery_summary("srv")["mechanism"] == "cached"


@pytest.mark.asyncio
async def test_t4e_provider_lacks_flow_uri_fails_and_clears(tmp_path, install):
    install(FakeAS("drop_flow"))
    mgr = OAuthFlowManager(tmp_path)
    with pytest.raises(RuntimeError, match="oauth/callback") as ei:
        await _flow(mgr, additional=[LAN])
    assert FLOW in str(ei.value)
    store = mgr.get_token_store("srv")
    assert await store.get_client_info() is None
    assert store.get_client_requested_redirects() is None


@pytest.mark.asyncio
async def test_t4f_cimd_origin_ignores_additional(tmp_path, install):
    from unittest.mock import AsyncMock, MagicMock, patch

    from mcp.shared.auth import OAuthClientInformationFull

    install(FakeAS())
    mgr = OAuthFlowManager(tmp_path)
    store = mgr.get_token_store("srv")
    await store.set_client_info(
        OAuthClientInformationFull(
            client_id="https://app.example.com/m.json", redirect_uris=[FLOW],
            token_endpoint_auth_method="none",
        ),
        origin="cimd",
    )
    asm = MagicMock()
    asm.token_endpoint = f"{AS_BASE}/token"
    asm.authorization_endpoint = f"{AS_BASE}/authorize"
    asm.registration_endpoint = None
    asm.client_id_metadata_document_supported = True
    asm.scopes_supported = None
    with (
        patch("backend.oauth_manager.handle_protected_resource_response", AsyncMock(return_value=None)),
        patch.object(OAuthFlowManager, "_fetch_as_metadata", AsyncMock(return_value=(True, asm, False))),
    ):
        await _flow(mgr, additional=[LAN], client_metadata_url="https://app.example.com/m.json")
    assert mgr.get_discovery_summary("srv")["mechanism"] == "cached"


@pytest.mark.asyncio
async def test_t4g_editing_list_keeps_tokens_and_refresh(tmp_path, install):
    fake = install(FakeAS())
    cfg_mgr = McpConfigManager(tmp_path / "cfg")
    cfg = await cfg_mgr.create_config(name="s", server_type="http", url=SERVER_URL, oauth_enabled=True)
    mgr = OAuthFlowManager(tmp_path)
    url = await mgr.start_flow("srv", SERVER_URL, FLOW)
    await mgr.complete_flow(_q(url)["state"], "code")
    store = mgr.get_token_store("srv")
    await cfg_mgr.update_config(cfg.id, oauth_additional_redirect_uris=[LAN], oauth_manager=mgr)
    assert await store.get_client_info() is not None
    assert await store.get_tokens() is not None
    assert await mgr.refresh_token("srv") is not None
    assert fake.token_requests[-1]["client_id"] == "dcr-1"


@pytest.mark.asyncio
async def test_t4h_pending_flow_unaffected_by_later_flow(tmp_path, install):
    install(FakeAS())
    mgr = OAuthFlowManager(tmp_path)
    url = await _flow(mgr, additional=[LAN])
    state = _q(url)["state"]
    await _flow(mgr, additional=[OTHER])  # re-registers, new pending
    assert mgr._pending[state]["redirect_uri"] == FLOW
    assert mgr._pending[state]["client_id"] == "dcr-1"


# -- T5 ----------------------------------------------------------------------


@pytest.mark.parametrize(
    "bad",
    [
        "http://example.com/cb", "/relative", "https://h/cb#frag", "", "  ",
        "https://user:pw@h/cb", "ftp://h/cb", "https://h:99999/cb",
        "x" * 2049,
    ],
)
def test_t5_rejects(bad):
    with pytest.raises(ValueError):
        normalize_additional_redirect_uris([bad])


def test_t5_rejects_duplicates_and_too_many():
    with pytest.raises(ValueError, match="Duplicate"):
        normalize_additional_redirect_uris(["https://H.example.org:443/cb", "https://h.example.org/cb"])
    with pytest.raises(ValueError, match="At most"):
        normalize_additional_redirect_uris([f"https://h{i}.example.org/cb" for i in range(11)])
    assert len(normalize_additional_redirect_uris([f"https://h{i}.example.org/cb" for i in range(10)])) == 10


def test_t5_accepts():
    ok = ["http://localhost:9000/cb", "http://127.0.0.1/cb", "http://[::1]:9/cb", " https://host/cb "]
    assert normalize_additional_redirect_uris(ok) == [*ok[:3], "https://host/cb"]
    assert normalize_additional_redirect_uris(None) == []


def test_canonicalize():
    assert canonicalize_redirect_uri("HTTPS://Host:443") == "https://host/"
    assert canonicalize_redirect_uri("http://[::1]:9/cb?a=1") == "http://[::1]:9/cb?a=1"


def _api(cfg_mgr):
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


def test_t5_router(tmp_path):
    client = _api(McpConfigManager(tmp_path))
    base = {"name": "s", "type": "http", "url": SERVER_URL, "oauth_enabled": True}
    r = client.post("/api/mcp-configs", json={**base, "oauth_additional_redirect_uris": ["http://example.com/cb"]})
    assert r.status_code == 400 and "http://example.com/cb" in r.json()["detail"]
    r = client.post("/api/mcp-configs", json={**base, "oauth_additional_redirect_uris": [LAN]})
    assert r.status_code == 200 and r.json()["oauth_additional_redirect_uris"] == [LAN]
    cid = r.json()["id"]
    assert client.get(f"/api/mcp-configs/{cid}").json()["oauth_additional_redirect_uris"] == [LAN]
    # omitted keeps
    assert client.put(f"/api/mcp-configs/{cid}", json={"enabled": False}).json()["oauth_additional_redirect_uris"] == [LAN]
    r = client.put(f"/api/mcp-configs/{cid}", json={"oauth_additional_redirect_uris": ["bad"]})
    assert r.status_code == 400
    assert client.put(f"/api/mcp-configs/{cid}", json={"oauth_additional_redirect_uris": []}).json()["oauth_additional_redirect_uris"] == []
    client.put(f"/api/mcp-configs/{cid}", json={"oauth_additional_redirect_uris": [LAN]})
    assert client.put(f"/api/mcp-configs/{cid}", json={"oauth_additional_redirect_uris": None}).json()["oauth_additional_redirect_uris"] == []


# -- T6 / D6 -------------------------------------------------------------------


@pytest.mark.asyncio
async def test_t6_pre_registered_no_dcr_records_additional(tmp_path, install):
    fake = install(FakeAS())
    mgr = OAuthFlowManager(tmp_path)
    url = await _flow(mgr, additional=[LAN], pre_registered_client_id="pre-client")
    assert fake.register_bodies == []
    info = await mgr.get_token_store("srv").get_client_info()
    assert [str(u) for u in info.redirect_uris] == [FLOW, LAN]
    assert _q(url)["redirect_uri"] == FLOW
    summary = mgr.get_discovery_summary("srv")
    assert summary["mechanism"] == "pre_registered"
    assert summary["additional_redirect_uris"] == [LAN]


@pytest.mark.asyncio
async def test_d6_provider_error_surfaced(tmp_path, install):
    install(FakeAS("error"))
    mgr = OAuthFlowManager(tmp_path)
    with pytest.raises(RuntimeError, match="Dynamic Client Registration failed") as ei:
        await _flow(mgr, additional=[LAN])
    assert "Provider response:" in str(ei.value)
    assert "invalid_redirect_uri" in str(ei.value) or "400" in str(ei.value)


def test_requested_redirects_sidecar_cleared(tmp_path):
    from backend.oauth_manager import FernetTokenStore

    store = FernetTokenStore(Path(tmp_path), "x")
    assert store.get_client_requested_redirects() is None
    import asyncio

    from mcp.shared.auth import OAuthClientInformationFull

    ci = OAuthClientInformationFull(client_id="c", redirect_uris=[FLOW], token_endpoint_auth_method="none")
    asyncio.run(store.set_client_info(ci, "dcr", requested_redirect_uris=[FLOW, LAN]))
    assert store.get_client_requested_redirects() == [FLOW, LAN]
    asyncio.run(store.set_client_info(ci, "dcr"))
    assert store.get_client_requested_redirects() is None
    asyncio.run(store.set_client_info(ci, "dcr", requested_redirect_uris=[FLOW]))
    store.clear_client_info()
    assert store.get_client_requested_redirects() is None


# -- review fixes --------------------------------------------------------------


@pytest.mark.parametrize("bad", ["https://exa mple.com/cb", "https://a.com/\tx", "https://a.com:0/cb"])
def test_rejects_whitespace_control_and_port_zero(bad):
    with pytest.raises(ValueError):
        normalize_additional_redirect_uris([bad])


@pytest.mark.asyncio
async def test_provider_omitting_redirect_uris_does_not_loop(tmp_path, install):
    fake = install(FakeAS("echo"))
    orig = fake.send

    async def send(req):
        resp = await orig(req)
        if urlparse(str(req.url)).path == "/register":
            body = resp.json()
            body.pop("redirect_uris")
            return httpx2.Response(201, json=body)
        return resp

    fake.send = send
    mgr = OAuthFlowManager(tmp_path)
    await _flow(mgr, additional=[LAN])
    await _flow(mgr, additional=[LAN])
    assert len(fake.register_bodies) == 1
    assert mgr.get_discovery_summary("srv")["mechanism"] == "cached"


@pytest.mark.asyncio
async def test_concurrent_flows_register_once(tmp_path, install):
    import asyncio

    fake = install(FakeAS())
    mgr = OAuthFlowManager(tmp_path)
    await asyncio.gather(_flow(mgr, additional=[LAN]), _flow(mgr, additional=[LAN]))
    assert len(fake.register_bodies) == 1
