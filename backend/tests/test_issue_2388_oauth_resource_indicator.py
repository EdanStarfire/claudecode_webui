"""Issue #2388: RFC 8707 `resource` indicator on OAuth authorize / token / refresh.

No real network: an in-process fake authorization server (strict: rejects authorize,
token and refresh requests lacking `resource`; lenient: ignores it) behind patched
`httpx2.AsyncClient` (discovery / DCR) and `httpx.AsyncClient` (token calls).
"""

import json
import logging
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import httpx
import httpx2
import pytest
from mcp.shared.auth import OAuthToken

from backend.mcp_config_manager import McpConfigManager
from backend.models.secret_record import RefreshSpec
from backend.oauth_manager import (
    FernetTokenStore,
    OAuthFlowManager,
    ResourceIndicatorMismatchError,
    resolve_resource_indicator,
    validate_resource_override,
)
from backend.secret_types.oauth2 import OAuth2Handler

SERVER_URL = "https://mcp.example.com/v1/mcp"
REDIRECT = "http://localhost/oauth/callback"
AS_BASE = "https://auth.example.com"
TOKEN_ENDPOINT = f"{AS_BASE}/token"


class FakeAS:
    """In-process authorization server + PRM host."""

    def __init__(self, *, strict: bool, prm="none", prm_root_only: bool = False):
        self.strict = strict
        # prm: "none" (404) | "raise" | dict body
        self.prm = prm
        self.prm_root_only = prm_root_only
        self.token_requests: list[dict] = []
        self.registrations = 0
        self.prm_requests = 0

    # -- httpx2 (discovery + DCR) --
    async def send(self, req):
        url = str(req.url)
        path = urlparse(url).path
        if path.startswith("/.well-known/oauth-protected-resource"):
            self.prm_requests += 1
            if self.prm == "raise":
                raise httpx2.ConnectError("boom")
            if self.prm == "none" or (self.prm_root_only and path != "/.well-known/oauth-protected-resource"):
                return httpx2.Response(404)
            return httpx2.Response(200, json=self.prm)
        if path.startswith("/.well-known/oauth-authorization-server") or path.startswith(
            "/.well-known/openid-configuration"
        ):
            return httpx2.Response(
                200,
                json={
                    "issuer": AS_BASE,
                    "authorization_endpoint": f"{AS_BASE}/authorize",
                    "token_endpoint": TOKEN_ENDPOINT,
                    "registration_endpoint": f"{AS_BASE}/register",
                    "response_types_supported": ["code"],
                },
            )
        if path == "/register":
            self.registrations += 1
            return httpx2.Response(
                201,
                json={
                    "client_id": "dcr-client",
                    "redirect_uris": [REDIRECT],
                    "token_endpoint_auth_method": "none",
                },
            )
        return httpx2.Response(404)

    # -- authorize (browser) --
    def authorize(self, auth_url: str) -> str:
        """Returns the `state`; raises if a strict AS would reject the request."""
        q = parse_qs(urlparse(auth_url).query)
        if self.strict and "resource" not in q:
            raise AssertionError("invalid_target: Missing required parameter: resource")
        return q["state"][0]

    # -- httpx (token endpoint) --
    async def post(self, url, data=None, headers=None, **_):
        body = dict(data)
        self.token_requests.append(body)
        if self.strict and "resource" not in body:
            return httpx.Response(
                400, json={"error": "invalid_target", "error_description": "Missing required parameter: resource"}
            )
        return httpx.Response(
            200,
            json={
                "access_token": f"at-{len(self.token_requests)}",
                "token_type": "Bearer",
                "refresh_token": f"rt-{len(self.token_requests)}",
                "expires_in": 3600,
            },
        )


class _Client:
    def __init__(self, fake):
        self._fake = fake

    async def __aenter__(self):
        return self._fake

    async def __aexit__(self, *exc):
        return False


@pytest.fixture
def patch_http(monkeypatch):
    def _install(fake: FakeAS):
        monkeypatch.setattr("backend.oauth_manager.httpx2.AsyncClient", lambda *a, **k: _Client(fake))
        monkeypatch.setattr("backend.oauth_manager.httpx.AsyncClient", lambda *a, **k: _Client(fake))
        return fake

    return _install


def _manager(tmp_path: Path, resolver=None) -> OAuthFlowManager:
    return OAuthFlowManager(tmp_path, server_config_resolver=resolver)


async def _connect(mgr, fake, *, server_url=SERVER_URL, override=None, server_id="srv"):
    url = await mgr.start_flow(
        server_id, server_url, REDIRECT, oauth_resource=override,
    )
    state = fake.authorize(url)
    await mgr.complete_flow(state, "code-1")
    return url


def _resource_of(auth_url: str) -> str:
    return parse_qs(urlparse(auth_url).query)["resource"][0]


# ---------------------------------------------------------------------------
# resolve_resource_indicator (pure)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("server", "published", "expected"),
    [
        ("https://h.example/mcp", "https://h.example/mcp", "https://h.example/mcp"),
        ("https://h.example/mcp", "https://h.example/", "https://h.example/"),
        ("https://h.example/api/mcp", "https://h.example/api", "https://h.example/api"),
        ("https://h.example/mcp/", "https://h.example/mcp", "https://h.example/mcp"),
        ("https://h.example/mcp", "https://h.example/mcp/", "https://h.example/mcp/"),
        ("https://h.example/mcp", "HTTPS://H.example/mcp#x", "https://h.example/mcp"),
        ("https://h.example/mcp?a=1", "https://h.example/mcp", "https://h.example/mcp"),
    ],
)
def test_published_resource_covering_server_is_used(server, published, expected):
    assert resolve_resource_indicator(server, published) == expected


@pytest.mark.parametrize(
    ("server", "published"),
    [
        ("https://h.example/mcp2", "https://h.example/mcp"),
        ("https://h.example/mcp", "https://h.example/mcp/sub"),
        ("https://h.example/mcp", "https://other.example/mcp"),
        ("https://h.example/mcp", "http://h.example/mcp"),
        ("https://h.example:8443/mcp", "https://h.example/mcp"),
    ],
)
def test_published_resource_not_covering_server_raises(server, published, caplog):
    with caplog.at_level(logging.WARNING, logger="backend.oauth_manager"):
        with pytest.raises(ResourceIndicatorMismatchError) as exc:
            resolve_resource_indicator(server, published, server_id="s1")
    msg = str(exc.value)
    assert published.rstrip("/").split("#")[0].lower() in msg.lower()
    assert "oauth_resource" in msg
    assert any("does not cover" in r.message for r in caplog.records)


def test_nothing_published_uses_canonical_server_url():
    assert (
        resolve_resource_indicator("HTTPS://Host.Example/mcp?x=1#frag", None)
        == "https://host.example/mcp?x=1"
    )


def test_override_bypasses_parent_check_and_logs(caplog):
    with caplog.at_level(logging.WARNING, logger="backend.oauth_manager"):
        assert (
            resolve_resource_indicator(
                "https://h.example/mcp", "https://other.example/x", "HTTPS://Gateway.example/api"
            )
            == "https://gateway.example/api"
        )
        assert resolve_resource_indicator("https://h.example/mcp", None, "https://g.example/") == "https://g.example/"
    assert any("override in effect" in r.message for r in caplog.records)


@pytest.mark.parametrize("bad", ["relative/path", "ftp://h.example/x", "https://h.example/x#frag", "https://h /x"])
def test_invalid_override_rejected(bad):
    with pytest.raises(ValueError, match="Invalid"):
        resolve_resource_indicator("https://h.example/mcp", None, bad)
    with pytest.raises(ValueError):
        validate_resource_override(bad)


# ---------------------------------------------------------------------------
# start_flow / complete_flow / refresh
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("root_only", [False, True])
@pytest.mark.parametrize("published", ["https://mcp.example.com/v1/mcp", "https://mcp.example.com/"])
async def test_t1_published_resource_on_authorize(tmp_path, patch_http, published, root_only):
    fake = patch_http(
        FakeAS(strict=True, prm={"resource": published, "authorization_servers": [AS_BASE]}, prm_root_only=root_only)
    )
    mgr = _manager(tmp_path)
    url = await mgr.start_flow("srv", SERVER_URL, REDIRECT)
    assert _resource_of(url) == published
    assert mgr.get_discovery_summary("srv")["resource_source"] == "prm"
    assert fake.registrations == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("prm", ["none", "raise", {"authorization_servers": [AS_BASE]}])
async def test_t2_fallback_to_canonical_server_url(tmp_path, patch_http, prm):
    patch_http(FakeAS(strict=True, prm=prm))
    mgr = _manager(tmp_path)
    url = await mgr.start_flow("srv", "HTTPS://MCP.Example.com/v1/mcp?q=1#frag", REDIRECT)
    assert _resource_of(url) == "https://mcp.example.com/v1/mcp?q=1"
    assert mgr.get_discovery_summary("srv")["resource_source"] == "server_url"


@pytest.mark.asyncio
async def test_t3_token_and_refresh_carry_same_resource(tmp_path, patch_http):
    published = "https://mcp.example.com/"
    fake = patch_http(FakeAS(strict=False, prm={"resource": published, "authorization_servers": [AS_BASE]}))
    mgr = _manager(tmp_path)
    url = await mgr.start_flow("srv", SERVER_URL, REDIRECT)
    state = fake.authorize(url)
    assert mgr._pending[state]["resource"] == published
    await mgr.complete_flow(state, "code")
    exchange = fake.token_requests[0]
    assert exchange["resource"] == published
    assert exchange["grant_type"] == "authorization_code"
    assert exchange["client_id"] == "dcr-client"
    assert mgr.get_token_store("srv").get_resource() == published

    new = await mgr.refresh_token("srv")
    assert new is not None
    refresh = fake.token_requests[1]
    assert refresh["resource"] == published
    assert refresh["grant_type"] == "refresh_token"
    assert refresh["refresh_token"] == "rt-1"


@pytest.mark.asyncio
@pytest.mark.parametrize("prm", ["none", {"resource": SERVER_URL, "authorization_servers": [AS_BASE]}])
async def test_t4_strict_as_end_to_end(tmp_path, patch_http, prm):
    fake = patch_http(FakeAS(strict=True, prm=prm))
    mgr = _manager(tmp_path)
    await _connect(mgr, fake)
    assert await mgr.refresh_token("srv") is not None
    assert all(r["resource"] == SERVER_URL for r in fake.token_requests)


@pytest.mark.asyncio
async def test_t4_fixture_is_strict_without_resource(tmp_path, patch_http):
    """Regression guard: the strict fake really rejects requests lacking `resource`."""
    fake = patch_http(FakeAS(strict=True))
    with pytest.raises(AssertionError, match="Missing required parameter: resource"):
        fake.authorize("https://auth.example.com/authorize?state=x&client_id=c")
    resp = await fake.post(TOKEN_ENDPOINT, data={"grant_type": "authorization_code"})
    assert resp.status_code == 400


@pytest.mark.asyncio
async def test_t4_retry_rederives_same_value_and_unknown_state_raises(tmp_path, patch_http):
    fake = patch_http(FakeAS(strict=True, prm={"resource": "https://mcp.example.com/", "authorization_servers": [AS_BASE]}))
    mgr = _manager(tmp_path)
    first = await mgr.start_flow("srv", SERVER_URL, REDIRECT)
    second = await mgr.start_flow("srv", SERVER_URL, REDIRECT)
    assert _resource_of(first) == _resource_of(second)
    assert fake.authorize(first) != fake.authorize(second)
    with pytest.raises(ValueError, match="No pending OAuth flow"):
        await mgr.complete_flow("unknown-state", "code")


@pytest.mark.asyncio
@pytest.mark.parametrize("prm", ["none", {"resource": SERVER_URL, "authorization_servers": [AS_BASE]}])
async def test_t5_lenient_as(tmp_path, patch_http, prm):
    fake = patch_http(FakeAS(strict=False, prm=prm))
    mgr = _manager(tmp_path)
    await _connect(mgr, fake)
    assert await mgr.refresh_token("srv") is not None


@pytest.mark.asyncio
async def test_refresh_rotation_still_preserved(tmp_path, patch_http):
    fake = patch_http(FakeAS(strict=False))
    mgr = _manager(tmp_path)
    await _connect(mgr, fake)
    new = await mgr.refresh_token("srv")
    assert new.refresh_token == "rt-2"
    assert (await mgr.get_token_store("srv").get_tokens()).refresh_token == "rt-2"


# ---------------------------------------------------------------------------
# Mismatch + override end to end
# ---------------------------------------------------------------------------

MISMATCH_PRM = {"resource": "https://gateway.example.org/api", "authorization_servers": [AS_BASE]}


@pytest.mark.asyncio
async def test_mismatch_fails_before_any_persistence(tmp_path, patch_http, caplog):
    fake = patch_http(FakeAS(strict=True, prm=MISMATCH_PRM))
    mgr = _manager(tmp_path)
    with caplog.at_level(logging.WARNING, logger="backend.oauth_manager"):
        with pytest.raises(ResourceIndicatorMismatchError, match="gateway.example.org/api"):
            await mgr.start_flow("srv", SERVER_URL, REDIRECT)
    assert fake.registrations == 0
    assert mgr._pending == {}
    assert mgr.get_discovery_summary("srv") is None
    assert await mgr.get_token_store("srv").get_client_info() is None
    assert any("does not cover" in r.message for r in caplog.records)


@pytest.mark.asyncio
async def test_override_succeeds_and_is_sent_everywhere(tmp_path, patch_http):
    fake = patch_http(FakeAS(strict=True, prm=MISMATCH_PRM))
    mgr = _manager(tmp_path)
    override = "https://gateway.example.org/audience"
    url = await _connect(mgr, fake, override=override)
    assert _resource_of(url) == override
    assert mgr.get_discovery_summary("srv")["resource_source"] == "override"
    assert await mgr.refresh_token("srv") is not None
    assert [r["resource"] for r in fake.token_requests] == [override, override]


def _route_client(tmp_path, cfg_mgr):
    from types import SimpleNamespace

    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from backend.oauth_secret_bundle_manager import OAuthSecretBundleManager
    from backend.routers.mcp import build_router

    bundle = OAuthSecretBundleManager.__new__(OAuthSecretBundleManager)
    bundle.oauth_manager = _manager(tmp_path)
    bundle.mcp_config_manager = cfg_mgr
    bundle.credential_vault = None

    async def get_mcp_config(config_id):
        cfg = await cfg_mgr.get_config(config_id)
        return cfg.to_dict() if cfg else None

    async def initiate(config_id, server_url, redirect_uri, client_name, client_metadata_url=None):
        return await bundle.oauth_initiate_flow(
            config_id, server_url, redirect_uri, client_name, client_metadata_url=client_metadata_url
        )

    service = SimpleNamespace(
        get_mcp_config=get_mcp_config,
        oauth_initiate_flow=initiate,
        get_oauth_discovery_summary=bundle.oauth_manager.get_discovery_summary,
    )
    app = FastAPI()
    app.include_router(build_router(SimpleNamespace(service=service)))
    return TestClient(app, raise_server_exceptions=False)


@pytest.mark.asyncio
async def test_initiate_route_returns_mismatch_text_in_detail_and_override_clears_it(tmp_path, patch_http):
    patch_http(FakeAS(strict=True, prm=MISMATCH_PRM))
    cfg_mgr = McpConfigManager(tmp_path)
    cfg = await cfg_mgr.create_config(name="gw", server_type="http", url=SERVER_URL, oauth_enabled=True)
    client = _route_client(tmp_path, cfg_mgr)
    url = f"/api/mcp-configs/{cfg.id}/oauth/initiate"

    resp = client.post(url, json={"redirect_uri": REDIRECT})
    assert resp.status_code == 500
    assert "gateway.example.org/api" in resp.json()["detail"]
    assert "oauth_resource" in resp.json()["detail"]

    await cfg_mgr.update_config(cfg.id, oauth_resource="https://gateway.example.org/api")
    resp = client.post(url, json={"redirect_uri": REDIRECT})
    assert resp.status_code == 200
    assert _resource_of(resp.json()["auth_url"]) == "https://gateway.example.org/api"
    assert resp.json()["discovery"]["resource_source"] == "override"


# ---------------------------------------------------------------------------
# Legacy tokens (no sidecar)
# ---------------------------------------------------------------------------


async def _seed_legacy(tmp_path: Path, server_id: str = "srv"):
    from mcp.shared.auth import OAuthClientInformationFull

    store = FernetTokenStore(tmp_path, server_id)
    await store.set_tokens(OAuthToken(access_token="old", token_type="Bearer", refresh_token="rt-old", expires_in=10))
    await store.set_client_info(
        OAuthClientInformationFull(
            client_id="dcr-client", redirect_uris=[REDIRECT], token_endpoint_auth_method="none"
        ),
        origin="dcr",
    )
    store.set_token_endpoint(TOKEN_ENDPOINT)
    assert store.get_resource() is None
    return store


def _resolver(url=SERVER_URL, override=None):
    async def _r(_sid):
        return url, override

    return _r


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("prm", "expected"),
    [
        ({"resource": "https://mcp.example.com/", "authorization_servers": [AS_BASE]}, "https://mcp.example.com/"),
        ("none", SERVER_URL),
    ],
)
async def test_t6_legacy_refresh_derives_and_persists(tmp_path, patch_http, prm, expected):
    fake = patch_http(FakeAS(strict=True, prm=prm))
    store = await _seed_legacy(tmp_path)
    mgr = _manager(tmp_path, _resolver())
    assert await mgr.refresh_token("srv") is not None
    assert fake.token_requests[0]["resource"] == expected
    assert store.get_resource() == expected


@pytest.mark.asyncio
async def test_t6_legacy_prm_error_sends_url_but_does_not_persist(tmp_path, patch_http):
    fake = patch_http(FakeAS(strict=True, prm="raise"))
    store = await _seed_legacy(tmp_path)
    mgr = _manager(tmp_path, _resolver())
    assert await mgr.refresh_token("srv") is not None
    assert fake.token_requests[0]["resource"] == SERVER_URL
    assert store.get_resource() is None


@pytest.mark.asyncio
async def test_t6_legacy_without_resolver_sends_nothing(tmp_path, patch_http):
    fake = patch_http(FakeAS(strict=False))
    await _seed_legacy(tmp_path)
    mgr = _manager(tmp_path)
    assert await mgr.refresh_token("srv") is not None
    assert "resource" not in fake.token_requests[0]
    mgr2 = _manager(tmp_path, _resolver(url=None))
    assert await mgr2.refresh_token("srv") is not None
    assert "resource" not in fake.token_requests[1]


@pytest.mark.asyncio
async def test_t6_legacy_revoked_refresh_still_clears_tokens(tmp_path, patch_http):
    fake = patch_http(FakeAS(strict=True, prm="none"))

    async def revoked(url, data=None, headers=None, **_):
        return httpx.Response(400, json={"error": "invalid_grant"})

    fake.post = revoked
    store = await _seed_legacy(tmp_path)
    mgr = _manager(tmp_path, _resolver())
    assert await mgr.refresh_token("srv") is None
    assert await store.get_tokens() is None


@pytest.mark.asyncio
async def test_legacy_mismatch_warns_uses_url_no_persist_and_refresh_proceeds(tmp_path, patch_http, caplog):
    fake = patch_http(FakeAS(strict=True, prm=MISMATCH_PRM))
    store = await _seed_legacy(tmp_path)
    mgr = _manager(tmp_path, _resolver())
    with caplog.at_level(logging.WARNING, logger="backend.oauth_manager"):
        assert await mgr.refresh_token("srv") is not None
    assert fake.token_requests[0]["resource"] == SERVER_URL
    assert store.get_resource() is None
    assert any("does not cover" in r.message for r in caplog.records)


@pytest.mark.asyncio
async def test_legacy_mismatch_with_override_sends_and_persists_override(tmp_path, patch_http):
    fake = patch_http(FakeAS(strict=True, prm=MISMATCH_PRM))
    store = await _seed_legacy(tmp_path)
    override = "https://gateway.example.org/audience"
    mgr = _manager(tmp_path, _resolver(override=override))
    assert await mgr.refresh_token("srv") is not None
    assert fake.token_requests[0]["resource"] == override
    assert store.get_resource() == override


@pytest.mark.asyncio
async def test_sidecar_used_verbatim_without_rediscovery(tmp_path, patch_http):
    fake = patch_http(FakeAS(strict=True, prm=MISMATCH_PRM))
    store = await _seed_legacy(tmp_path)
    store.set_resource("https://persisted.example/")
    mgr = _manager(tmp_path, _resolver())
    assert await mgr.refresh_token("srv") is not None
    assert fake.token_requests[0]["resource"] == "https://persisted.example/"
    assert fake.prm_requests == 0


@pytest.mark.asyncio
async def test_disconnect_clears_resource_sidecar(tmp_path, patch_http):
    fake = patch_http(FakeAS(strict=False))
    mgr = _manager(tmp_path)
    await _connect(mgr, fake)
    assert mgr.get_token_store("srv").get_resource() == SERVER_URL
    await mgr.disconnect("srv")
    assert mgr.get_token_store("srv").get_resource() is None


# ---------------------------------------------------------------------------
# Config / API
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_config_oauth_resource_roundtrip_and_validation(tmp_path):
    mgr = McpConfigManager(tmp_path)
    cfg = await mgr.create_config(
        name="srv", server_type="http", url=SERVER_URL, oauth_resource="https://gw.example/aud"
    )
    assert cfg.to_dict()["oauth_resource"] == "https://gw.example/aud"

    reloaded = McpConfigManager(tmp_path)
    await reloaded.load_configs()
    assert (await reloaded.get_config(cfg.id)).oauth_resource == "https://gw.example/aud"

    # sparse update leaves it alone; empty string clears
    await mgr.update_config(cfg.id, enabled=False)
    assert (await mgr.get_config(cfg.id)).oauth_resource == "https://gw.example/aud"
    await mgr.update_config(cfg.id, oauth_resource="  ")
    assert (await mgr.get_config(cfg.id)).oauth_resource is None

    with pytest.raises(ValueError, match="Invalid"):
        await mgr.update_config(cfg.id, oauth_resource="not a url")
    with pytest.raises(ValueError, match="Invalid"):
        await mgr.create_config(name="other", server_type="http", url=SERVER_URL, oauth_resource="ftp://x/y")


@pytest.mark.asyncio
async def test_old_config_file_without_field_loads_as_none(tmp_path):
    mgr = McpConfigManager(tmp_path)
    cfg = await mgr.create_config(name="srv", server_type="http", url=SERVER_URL)
    path = next(p for p in (tmp_path / "mcp_servers").glob("*.json") if cfg.id in p.read_text())
    data = json.loads(path.read_text())
    data.pop("oauth_resource", None)
    path.write_text(json.dumps(data))
    reloaded = McpConfigManager(tmp_path)
    await reloaded.load_configs()
    assert (await reloaded.get_config(cfg.id)).oauth_resource is None


@pytest.mark.asyncio
async def test_changing_override_keeps_tokens_and_client_info(tmp_path, patch_http):
    fake = patch_http(FakeAS(strict=False))
    cfg_mgr = McpConfigManager(tmp_path)
    cfg = await cfg_mgr.create_config(name="srv", server_type="http", url=SERVER_URL)
    oauth = _manager(tmp_path)
    await _connect(oauth, fake, server_id=cfg.id)
    await cfg_mgr.update_config(cfg.id, oauth_resource="https://gw.example/aud", oauth_manager=oauth)
    store = oauth.get_token_store(cfg.id)
    assert await store.get_tokens() is not None
    assert await store.get_client_info() is not None
    assert store.get_resource() == SERVER_URL


# ---------------------------------------------------------------------------
# Standalone flow (AC8)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_standalone_resource_on_authorize_and_exchange(tmp_path, patch_http):
    fake = patch_http(FakeAS(strict=True))
    mgr = _manager(tmp_path)
    url, state = await mgr.start_flow_with_endpoints(
        authorization_endpoint=f"{AS_BASE}/authorize",
        token_endpoint=TOKEN_ENDPOINT,
        client_id="cid",
        redirect_uri=REDIRECT,
        resource="HTTPS://API.example.com/v2",
        context={"flow_type": "standalone_secret"},
    )
    assert _resource_of(url) == "https://api.example.com/v2"
    token, ctx = await mgr.complete_flow(state, "code", persist=False)
    assert fake.token_requests[0]["resource"] == "https://api.example.com/v2"
    assert ctx["resource"] == "https://api.example.com/v2"
    assert token.access_token


@pytest.mark.asyncio
async def test_standalone_without_resource_unchanged_and_invalid_rejected(tmp_path, patch_http):
    fake = patch_http(FakeAS(strict=False))
    mgr = _manager(tmp_path)
    url, state = await mgr.start_flow_with_endpoints(
        authorization_endpoint=f"{AS_BASE}/authorize",
        token_endpoint=TOKEN_ENDPOINT,
        client_id="cid",
        redirect_uri=REDIRECT,
    )
    assert "resource" not in parse_qs(urlparse(url).query)
    _, ctx = await mgr.complete_flow(state, "code", persist=False)
    assert "resource" not in fake.token_requests[0]
    assert ctx["resource"] is None
    with pytest.raises(ValueError):
        await mgr.start_flow_with_endpoints(
            authorization_endpoint=f"{AS_BASE}/authorize",
            token_endpoint=TOKEN_ENDPOINT,
            client_id="cid",
            redirect_uri=REDIRECT,
            resource="relative",
        )


def test_refresh_spec_resource_roundtrip():
    spec = RefreshSpec(token_url="https://a/t", client_id="c", refresh_token_secret_name="r", resource="https://r/")
    assert RefreshSpec.from_dict(spec.to_dict()).resource == "https://r/"
    legacy = spec.to_dict()
    legacy.pop("resource")
    assert RefreshSpec.from_dict(legacy).resource is None


@pytest.mark.asyncio
async def test_vault_refresh_sends_resource_only_when_set(monkeypatch):
    sent: list[dict] = []

    class _C:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            return False

        async def post(self, url, data=None, **_):
            sent.append(dict(data))
            return httpx.Response(200, json={"access_token": "a"}, request=httpx.Request("POST", url))

    monkeypatch.setattr("httpx.AsyncClient", lambda *a, **k: _C())

    async def get_secret(_n):
        return "rt"

    base = {"token_url": "https://a/t", "client_id": "c", "refresh_token_secret_name": "r"}
    await OAuth2Handler().refresh({"refresh": {**base, "resource": "https://r/"}}, get_secret)
    await OAuth2Handler().refresh({"refresh": dict(base)}, get_secret)
    assert sent[0]["resource"] == "https://r/"
    assert "resource" not in sent[1]
