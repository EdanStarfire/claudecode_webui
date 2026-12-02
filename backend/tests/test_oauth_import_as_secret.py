"""Unit tests for ApplicationService.import_oauth_as_secret (issue #1381).

Tests the import of stored OAuth 2.1 tokens as proxy-injectable vault secrets.
Uses mocked FernetTokenStore + in-memory vault (via tmp_path + mocked keyring).
"""

from __future__ import annotations

import json
import time
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from mcp.shared.auth import OAuthClientInformationFull, OAuthToken

from backend.application_service import ApplicationService
from backend.credential_vault import SecretsVault
from backend.mcp_config_manager import McpServerConfig, McpServerType
from backend.models.secret_record import SecretRecord, SecretType
from backend.oauth_manager import FernetTokenStore, OAuthFlowManager
from backend.oauth_secret_bundle_manager import OAuthSecretBundleManager
from backend.secrets_service import SecretsService

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

_CONFIG_ID = "cfg-abc123"
_MCP_URL = "https://mcp.atlassian.com/v1/mcp"
_TOKEN_URL = "https://auth.atlassian.com/oauth/token"


def _make_token(
    access_token: str = "access_tok",
    refresh_token: str | None = "refresh_tok",
    expires_in: int | None = 3600,
) -> OAuthToken:
    return OAuthToken(
        access_token=access_token,
        token_type="Bearer",
        refresh_token=refresh_token,
        expires_in=expires_in,
    )


def _make_client_info(
    client_id: str = "my_client_id",
    client_secret: str | None = "my_client_secret",
) -> OAuthClientInformationFull:
    return OAuthClientInformationFull(
        client_id=client_id,
        client_secret=client_secret,
        redirect_uris=["http://localhost/oauth/callback"],  # type: ignore[arg-type]
        token_endpoint_auth_method="none",
    )


def _make_mcp_config(
    config_id: str = _CONFIG_ID,
    url: str | None = _MCP_URL,
    headers: dict | None = None,
    oauth_client_id: str | None = None,
    oauth_client_secret: str | None = None,
) -> McpServerConfig:
    cfg = McpServerConfig.__new__(McpServerConfig)
    cfg.id = config_id
    cfg.name = "Atlassian"
    cfg.slug = "atlassian"
    cfg.type = McpServerType.HTTP if url else McpServerType.STDIO
    cfg.url = url
    cfg.command = None
    cfg.args = []
    cfg.env = {}
    cfg.headers = headers or {}
    cfg.enabled = True
    cfg.oauth_enabled = True
    cfg.oauth_client_id = oauth_client_id
    cfg.oauth_client_secret = oauth_client_secret
    cfg.oauth_callback_port = None
    cfg.oauth_scope = None
    return cfg


def _make_service(tmp_path: Path, mock_config: McpServerConfig | None, store: FernetTokenStore):
    """Build an ApplicationService with mocked coordinator internals."""
    coordinator = MagicMock()

    # mcp_config_manager
    async def _get_config(config_id):
        return mock_config

    async def _update_config(config_id, **kwargs):
        if mock_config:
            if "headers" in kwargs:
                mock_config.headers = kwargs["headers"]
        return mock_config

    coordinator.mcp_config_manager.get_config = _get_config
    coordinator.mcp_config_manager.update_config = _update_config

    # oauth_manager
    coordinator.oauth_manager.get_token_store.return_value = store
    coordinator.oauth_manager.get_or_derive_resource = AsyncMock(return_value=None)

    # credential_vault — use real SecretsVault with mocked keyring
    with (
        patch("backend.credential_vault.set_secret_value"),
        patch("backend.credential_vault.get_secret_value", return_value="value"),
        patch("backend.credential_vault.delete_secret_value"),
    ):
        vault = SecretsVault(tmp_path)

    coordinator.credential_vault = vault
    coordinator.oauth_secret_bundle_manager = OAuthSecretBundleManager(
        credential_vault=vault,
        oauth_manager=coordinator.oauth_manager,
        mcp_config_manager=coordinator.mcp_config_manager,
        vault_refresh_manager=coordinator.vault_refresh_manager,
    )
    return ApplicationService(coordinator)


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def tmp_store(tmp_path: Path) -> FernetTokenStore:
    return FernetTokenStore(tmp_path, _CONFIG_ID)


@pytest.fixture
def keyring_patch():
    with (
        patch("backend.credential_vault.set_secret_value"),
        patch("backend.credential_vault.get_secret_value", return_value="value"),
        patch("backend.credential_vault.delete_secret_value"),
    ):
        yield


# ---------------------------------------------------------------------------
# Success paths
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_issue_1381_import_creates_all_three_secrets_when_dcr(
    tmp_path: Path, tmp_store: FernetTokenStore, keyring_patch
):
    """Full DCR case: refresh_token + client_secret → 3 secrets created."""
    token = _make_token()
    await tmp_store.set_tokens(token)
    expiry = time.time() + 3600
    expiry_file = tmp_path / "oauth_expiry" / f"{_CONFIG_ID}.expiry"
    expiry_file.write_text(str(expiry))
    tmp_store.set_token_endpoint(_TOKEN_URL)
    client_info = _make_client_info()
    await tmp_store.set_client_info(client_info, origin="dcr")

    service = _make_service(tmp_path, _make_mcp_config(), tmp_store)
    with (
        patch("backend.credential_vault.set_secret_value"),
        patch("backend.credential_vault.get_secret_value", return_value="value"),
        patch("backend.credential_vault.delete_secret_value"),
    ):
        result = await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth")

    assert set(result["secrets_created"]) == {"jira_oauth", "jira_oauth_refresh", "jira_oauth_client_secret"}
    assert result["auto_refresh_enabled"] is True
    assert result["header_injected"] == "Authorization: ${secret:jira_oauth}"
    assert result["expires_at"] is not None


@pytest.mark.asyncio
async def test_issue_1381_import_creates_two_secrets_when_no_client_secret(
    tmp_path: Path, tmp_store: FernetTokenStore, keyring_patch
):
    """Pre-registered app without client_secret → 2 secrets (primary + refresh)."""
    token = _make_token()
    await tmp_store.set_tokens(token)
    tmp_store.set_token_endpoint(_TOKEN_URL)
    # client_info without client_secret
    info = _make_client_info(client_secret=None)
    await tmp_store.set_client_info(info, origin="dcr")

    service = _make_service(tmp_path, _make_mcp_config(), tmp_store)
    with (
        patch("backend.credential_vault.set_secret_value"),
        patch("backend.credential_vault.get_secret_value", return_value="value"),
        patch("backend.credential_vault.delete_secret_value"),
    ):
        result = await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth")

    assert set(result["secrets_created"]) == {"jira_oauth", "jira_oauth_refresh"}
    assert "jira_oauth_client_secret" not in result["secrets_created"]
    assert result["auto_refresh_enabled"] is True


@pytest.mark.asyncio
async def test_issue_1381_import_skips_refresh_when_no_refresh_token(
    tmp_path: Path, tmp_store: FernetTokenStore, keyring_patch
):
    """Token without refresh_token → 1 secret only, auto_refresh_enabled=false."""
    token = _make_token(refresh_token=None)
    await tmp_store.set_tokens(token)
    tmp_store.set_token_endpoint(_TOKEN_URL)

    service = _make_service(tmp_path, _make_mcp_config(), tmp_store)
    with (
        patch("backend.credential_vault.set_secret_value"),
        patch("backend.credential_vault.get_secret_value", return_value="value"),
        patch("backend.credential_vault.delete_secret_value"),
    ):
        result = await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth")

    assert result["secrets_created"] == ["jira_oauth"]
    assert result["auto_refresh_enabled"] is False


# ---------------------------------------------------------------------------
# Error paths — 400
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_issue_1381_import_400_on_invalid_base_name(tmp_path: Path, tmp_store: FernetTokenStore):
    """base_name = 'Invalid-Name!' should raise ValueError (→ 400)."""
    service = _make_service(tmp_path, _make_mcp_config(), tmp_store)
    with pytest.raises(ValueError, match="base_name must match"):
        await service.import_oauth_as_secret(_CONFIG_ID, "Invalid-Name!")


@pytest.mark.asyncio
async def test_issue_1381_import_400_when_stdio_config(tmp_path: Path, tmp_store: FernetTokenStore):
    """STDIO MCP config (no url) should raise ValueError (→ 400)."""
    stdio_cfg = _make_mcp_config(url=None)
    service = _make_service(tmp_path, stdio_cfg, tmp_store)
    with pytest.raises(ValueError, match="STDIO"):
        await service.import_oauth_as_secret(_CONFIG_ID, "valid_name")


# ---------------------------------------------------------------------------
# Error paths — 404
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_issue_1381_import_404_when_config_missing(tmp_path: Path, tmp_store: FernetTokenStore):
    """No MCP config found → LookupError (→ 404)."""
    service = _make_service(tmp_path, None, tmp_store)
    with pytest.raises(LookupError, match="404"):
        await service.import_oauth_as_secret(_CONFIG_ID, "valid_name")


@pytest.mark.asyncio
async def test_issue_1381_import_404_when_no_stored_tokens(tmp_path: Path, tmp_store: FernetTokenStore):
    """No stored OAuth tokens → LookupError (→ 404)."""
    # tmp_store has no tokens set
    service = _make_service(tmp_path, _make_mcp_config(), tmp_store)
    with pytest.raises(LookupError, match="404"):
        await service.import_oauth_as_secret(_CONFIG_ID, "valid_name")


# ---------------------------------------------------------------------------
# Error paths — 409
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_issue_1381_import_409_on_primary_name_collision(
    tmp_path: Path, tmp_store: FernetTokenStore
):
    """Pre-existing secret with same base_name → KeyError (→ 409), no partial writes."""
    token = _make_token()
    await tmp_store.set_tokens(token)
    tmp_store.set_token_endpoint(_TOKEN_URL)

    # Pre-create the primary secret metadata file
    creds_dir = tmp_path / "credentials"
    creds_dir.mkdir(parents=True, exist_ok=True)
    import json
    from datetime import UTC, datetime
    now = datetime.now(UTC).isoformat()
    (creds_dir / "jira_oauth.json").write_text(json.dumps({
        "name": "jira_oauth", "type": "generic", "target_hosts": ["example.com"],
        "created_at": now, "updated_at": now,
    }))

    service = _make_service(tmp_path, _make_mcp_config(), tmp_store)
    with (
        patch("backend.credential_vault.set_secret_value"),
        patch("backend.credential_vault.get_secret_value", return_value="value"),
        patch("backend.credential_vault.delete_secret_value"),
    ):
        with pytest.raises(KeyError, match="409"):
            await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth")

    # Primary should not have been created (no new files)
    assert (creds_dir / "jira_oauth.json").exists()
    assert not (creds_dir / "jira_oauth_refresh.json").exists()


@pytest.mark.asyncio
async def test_issue_1381_import_409_on_sibling_collision(
    tmp_path: Path, tmp_store: FernetTokenStore
):
    """Pre-existing _refresh secret → KeyError (→ 409), primary not created."""
    token = _make_token()
    await tmp_store.set_tokens(token)
    tmp_store.set_token_endpoint(_TOKEN_URL)

    creds_dir = tmp_path / "credentials"
    creds_dir.mkdir(parents=True, exist_ok=True)
    import json
    from datetime import UTC, datetime
    now = datetime.now(UTC).isoformat()
    (creds_dir / "jira_oauth_refresh.json").write_text(json.dumps({
        "name": "jira_oauth_refresh", "type": "generic", "target_hosts": ["example.com"],
        "created_at": now, "updated_at": now,
    }))

    service = _make_service(tmp_path, _make_mcp_config(), tmp_store)
    with (
        patch("backend.credential_vault.set_secret_value"),
        patch("backend.credential_vault.get_secret_value", return_value="value"),
        patch("backend.credential_vault.delete_secret_value"),
    ):
        with pytest.raises(KeyError, match="409"):
            await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth")

    assert not (creds_dir / "jira_oauth.json").exists()


# ---------------------------------------------------------------------------
# Rollback tests
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_issue_1381_import_rolls_back_on_primary_failure(
    tmp_path: Path, tmp_store: FernetTokenStore
):
    """If primary create fails, sibling secrets are deleted (rollback)."""
    token = _make_token()
    await tmp_store.set_tokens(token)
    tmp_store.set_token_endpoint(_TOKEN_URL)
    await tmp_store.set_client_info(_make_client_info(), origin="dcr")

    service = _make_service(tmp_path, _make_mcp_config(), tmp_store)

    create_call_count = 0

    original_create = service.coordinator.credential_vault.create_secret

    async def _failing_create(record, value):
        nonlocal create_call_count
        create_call_count += 1
        if record.name == "jira_oauth":
            raise RuntimeError("forced primary failure")
        return await original_create(record, value)

    service.coordinator.credential_vault.create_secret = _failing_create

    original_delete = service.coordinator.credential_vault.delete_secret
    deleted_names = []

    async def _tracking_delete(name):
        deleted_names.append(name)
        return await original_delete(name)

    service.coordinator.credential_vault.delete_secret = _tracking_delete

    with (
        patch("backend.credential_vault.set_secret_value"),
        patch("backend.credential_vault.get_secret_value", return_value="value"),
        patch("backend.credential_vault.delete_secret_value"),
    ):
        with pytest.raises(RuntimeError, match="forced primary failure"):
            await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth")

    # Siblings that were created before failure should have been rolled back
    assert "jira_oauth_refresh" in deleted_names or "jira_oauth_client_secret" in deleted_names


@pytest.mark.asyncio
async def test_issue_1381_import_rolls_back_on_headers_update_failure(
    tmp_path: Path, tmp_store: FernetTokenStore
):
    """If headers update fails, all created secrets are deleted."""
    token = _make_token()
    await tmp_store.set_tokens(token)
    tmp_store.set_token_endpoint(_TOKEN_URL)

    cfg = _make_mcp_config()
    service = _make_service(tmp_path, cfg, tmp_store)

    async def _failing_update(config_id, **kwargs):
        raise RuntimeError("forced headers update failure")

    service.coordinator.mcp_config_manager.update_config = _failing_update

    deleted_names = []
    original_delete = service.coordinator.credential_vault.delete_secret

    async def _tracking_delete(name):
        deleted_names.append(name)
        return await original_delete(name)

    service.coordinator.credential_vault.delete_secret = _tracking_delete

    with (
        patch("backend.credential_vault.set_secret_value"),
        patch("backend.credential_vault.get_secret_value", return_value="value"),
        patch("backend.credential_vault.delete_secret_value"),
    ):
        with pytest.raises(RuntimeError, match="forced headers update failure"):
            await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth")

    # All created secrets must be deleted
    assert "jira_oauth" in deleted_names
    assert "jira_oauth_refresh" in deleted_names


# ---------------------------------------------------------------------------
# Field verification tests
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_issue_1381_import_sets_correct_refresh_spec_fields(
    tmp_path: Path, tmp_store: FernetTokenStore, keyring_patch
):
    """RefreshSpec has correct token_url, client_id, names, expires_at, buffer_seconds=300."""
    token = _make_token()
    await tmp_store.set_tokens(token)
    expiry = time.time() + 3600
    (tmp_path / "oauth_expiry").mkdir(parents=True, exist_ok=True)
    (tmp_path / "oauth_expiry" / f"{_CONFIG_ID}.expiry").write_text(str(expiry))
    tmp_store.set_token_endpoint(_TOKEN_URL)
    await tmp_store.set_client_info(_make_client_info(client_id="the_client_id"), origin="dcr")

    captured_records = []
    service = _make_service(tmp_path, _make_mcp_config(), tmp_store)
    original_create = service.coordinator.credential_vault.create_secret

    async def _capture_create(record, value):
        captured_records.append(record)
        return await original_create(record, value)

    service.coordinator.credential_vault.create_secret = _capture_create

    with (
        patch("backend.credential_vault.set_secret_value"),
        patch("backend.credential_vault.get_secret_value", return_value="value"),
        patch("backend.credential_vault.delete_secret_value"),
    ):
        await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth")

    primary = next(r for r in captured_records if r.name == "jira_oauth")
    assert primary.refresh is not None
    assert primary.refresh.token_url == _TOKEN_URL
    assert primary.refresh.client_id == "the_client_id"
    assert primary.refresh.refresh_token_secret_name == "jira_oauth_refresh"
    assert primary.refresh.buffer_seconds == 300
    assert primary.refresh.expires_at is not None


@pytest.mark.asyncio
async def test_issue_1381_import_sets_correct_scrub_spec_url_path(
    tmp_path: Path, tmp_store: FernetTokenStore, keyring_patch
):
    """scrub.url_path is the path component of the token_url."""
    token = _make_token(refresh_token=None)
    await tmp_store.set_tokens(token)
    tmp_store.set_token_endpoint("https://auth.example.com/oauth/token")

    captured_records = []
    service = _make_service(tmp_path, _make_mcp_config(), tmp_store)
    original_create = service.coordinator.credential_vault.create_secret

    async def _capture_create(record, value):
        captured_records.append(record)
        return await original_create(record, value)

    service.coordinator.credential_vault.create_secret = _capture_create

    with (
        patch("backend.credential_vault.set_secret_value"),
        patch("backend.credential_vault.get_secret_value", return_value="value"),
        patch("backend.credential_vault.delete_secret_value"),
    ):
        await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth")

    primary = next(r for r in captured_records if r.name == "jira_oauth")
    assert primary.scrub is not None
    assert primary.scrub.url_path == "/oauth/token"


@pytest.mark.asyncio
async def test_issue_1381_import_overwrites_existing_authorization_header(
    tmp_path: Path, tmp_store: FernetTokenStore, keyring_patch
):
    """Existing Authorization header is silently replaced; other headers preserved."""
    token = _make_token(refresh_token=None)
    await tmp_store.set_tokens(token)
    tmp_store.set_token_endpoint(_TOKEN_URL)

    existing_headers = {"Authorization": "Bearer manual", "X-Foo": "bar"}
    cfg = _make_mcp_config(headers=dict(existing_headers))

    updated_headers = {}

    async def _capture_update(config_id, **kwargs):
        if "headers" in kwargs:
            updated_headers.update(kwargs["headers"])
        return cfg

    service = _make_service(tmp_path, cfg, tmp_store)
    service.coordinator.mcp_config_manager.update_config = _capture_update

    with (
        patch("backend.credential_vault.set_secret_value"),
        patch("backend.credential_vault.get_secret_value", return_value="value"),
        patch("backend.credential_vault.delete_secret_value"),
    ):
        await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth")

    assert updated_headers["Authorization"] == "${secret:jira_oauth}"
    assert updated_headers["X-Foo"] == "bar"


@pytest.mark.asyncio
async def test_issue_1381_import_target_hosts_uses_mcp_url_host(
    tmp_path: Path, tmp_store: FernetTokenStore, keyring_patch
):
    """target_hosts on created secrets equals the MCP server URL host."""
    token = _make_token(refresh_token=None)
    await tmp_store.set_tokens(token)
    tmp_store.set_token_endpoint(_TOKEN_URL)

    cfg = _make_mcp_config(url="https://mcp.atlassian.com/v1/mcp")
    captured_records = []
    service = _make_service(tmp_path, cfg, tmp_store)
    original_create = service.coordinator.credential_vault.create_secret

    async def _capture_create(record, value):
        captured_records.append(record)
        return await original_create(record, value)

    service.coordinator.credential_vault.create_secret = _capture_create

    with (
        patch("backend.credential_vault.set_secret_value"),
        patch("backend.credential_vault.get_secret_value", return_value="value"),
        patch("backend.credential_vault.delete_secret_value"),
    ):
        await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth")

    primary = next(r for r in captured_records if r.name == "jira_oauth")
    assert primary.target_hosts == ["mcp.atlassian.com"]


@pytest.mark.asyncio
async def test_issue_1381_import_preserves_oauth_refresh_manager_state(
    tmp_path: Path, tmp_store: FernetTokenStore, keyring_patch
):
    """Import does not call oauth_manager methods that would disturb refresh state."""
    token = _make_token(refresh_token=None)
    await tmp_store.set_tokens(token)
    tmp_store.set_token_endpoint(_TOKEN_URL)

    service = _make_service(tmp_path, _make_mcp_config(), tmp_store)
    service.coordinator.oauth_manager.disconnect = AsyncMock()
    service.coordinator.oauth_manager.refresh_token = AsyncMock()

    with (
        patch("backend.credential_vault.set_secret_value"),
        patch("backend.credential_vault.get_secret_value", return_value="value"),
        patch("backend.credential_vault.delete_secret_value"),
    ):
        await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth")

    service.coordinator.oauth_manager.disconnect.assert_not_called()
    service.coordinator.oauth_manager.refresh_token.assert_not_called()


@pytest.mark.asyncio
async def test_issue_1381_import_idempotent_after_disconnect_and_reauth(
    tmp_path: Path, tmp_store: FernetTokenStore, keyring_patch
):
    """Two separate imports with different base_names coexist in vault."""
    token = _make_token(refresh_token=None)
    await tmp_store.set_tokens(token)
    tmp_store.set_token_endpoint(_TOKEN_URL)

    service = _make_service(tmp_path, _make_mcp_config(), tmp_store)

    with (
        patch("backend.credential_vault.set_secret_value"),
        patch("backend.credential_vault.get_secret_value", return_value="value"),
        patch("backend.credential_vault.delete_secret_value"),
    ):
        r1 = await service.import_oauth_as_secret(_CONFIG_ID, "first_oauth")
        r2 = await service.import_oauth_as_secret(_CONFIG_ID, "second_oauth")

    assert "first_oauth" in r1["secrets_created"]
    assert "second_oauth" in r2["secrets_created"]
    # Both should exist as JSON files
    creds_dir = tmp_path / "credentials"
    assert (creds_dir / "first_oauth.json").exists()
    assert (creds_dir / "second_oauth.json").exists()


# ---------------------------------------------------------------------------
# Issue #1867 stage 3: full-chain import-as-secret integration test
#
# Stage 1's live manual testing against a real Google OAuth confidential client
# already exercised "Import as Proxy Secret" successfully (see PR #1870). This
# test is the automated, repeatable equivalent of that one-time manual pass —
# same shape (confidential client, real refresh token), mocked HTTP instead of
# a real provider — not a re-run of the manual verification itself.
# ---------------------------------------------------------------------------


class _FakeKeyring:
    """In-memory stand-in for the OS keyring shared across every call site.

    `credential_vault.py` and `secrets_service._refresh_secret_impl` each
    import `get_secret_value`/`set_secret_value` independently (the latter via a
    function-local import), so both must be patched onto the same backing dict
    for a value written during import to be readable during refresh.
    """

    def __init__(self) -> None:
        self._store: dict[str, str] = {}

    def set_value(self, name: str, value: str) -> None:
        self._store[name] = value

    def get_value(self, name: str) -> str | None:
        return self._store.get(name)

    def delete_value(self, name: str) -> None:
        self._store.pop(name, None)


@contextmanager
def _patched_keyring(fake: _FakeKeyring):
    with (
        patch("backend.credential_vault.set_secret_value", side_effect=fake.set_value),
        patch("backend.credential_vault.get_secret_value", side_effect=fake.get_value),
        patch("backend.credential_vault.delete_secret_value", side_effect=fake.delete_value),
        patch("backend.secrets_keyring.set_secret_value", side_effect=fake.set_value),
        patch("backend.secrets_keyring.get_secret_value", side_effect=fake.get_value),
        patch("backend.secrets_keyring.delete_secret_value", side_effect=fake.delete_value),
    ):
        yield


def _http_response(body: bytes, status_code: int = 200) -> MagicMock:
    resp = MagicMock()
    resp.status_code = status_code

    async def _aread():
        return body

    resp.aread = _aread
    return resp


@pytest.mark.asyncio
async def test_issue_1867_import_as_secret_full_chain_confidential_client(tmp_path: Path):
    """Full chain without mocking client_info.client_secret at the field level:

    real vault secret (oauth_client_secret) -> oauth_initiate_flow() (asserts
    access_type=offline/prompt=consent per Stage 1's fix) -> (mocked HTTP)
    oauth_complete_flow() -> import_oauth_as_secret() creates all 3 secrets,
    correctly wired -> refresh_secret() against a mocked token endpoint includes
    client_secret sourced from the imported sibling.
    """
    fake_keyring = _FakeKeyring()
    config_id = "cfg-google-1867"
    mcp_url = "https://mcp.example.com/v1/mcp"

    coordinator = MagicMock()
    oauth_manager = OAuthFlowManager(tmp_path)
    coordinator.oauth_manager = oauth_manager

    with _patched_keyring(fake_keyring):
        vault = SecretsVault(tmp_path)
        coordinator.credential_vault = vault
        coordinator.secrets_service = SecretsService(
            credential_vault=vault,
            vault_refresh_manager=None,
            session_manager=MagicMock(),
            template_manager=MagicMock(),
            profile_manager=MagicMock(),
            mcp_config_manager=coordinator.mcp_config_manager,
        )
        coordinator.oauth_secret_bundle_manager = OAuthSecretBundleManager(
            credential_vault=vault,
            oauth_manager=oauth_manager,
            mcp_config_manager=coordinator.mcp_config_manager,
            vault_refresh_manager=coordinator.vault_refresh_manager,
        )

        # Real vault secret backing oauth_client_secret="${secret:test-google-secret}"
        now = datetime.now(UTC)
        client_secret_plain = "google-confidential-secret-value"
        await vault.create_secret(
            SecretRecord(
                name="test-google-secret",
                type=SecretType.GENERIC,
                target_hosts=["accounts.google.com"],
                created_at=now,
                updated_at=now,
            ),
            client_secret_plain,
        )

        cfg = _make_mcp_config(
            config_id=config_id,
            url=mcp_url,
            oauth_client_id="google-client-id",
            oauth_client_secret="${secret:test-google-secret}",
        )

        async def _get_config(cid):
            return cfg

        async def _update_config(cid, **kwargs):
            if "headers" in kwargs:
                cfg.headers = kwargs["headers"]
            return cfg

        coordinator.mcp_config_manager.get_config = _get_config
        coordinator.mcp_config_manager.update_config = _update_config

        service = ApplicationService(coordinator)

        # --- oauth_initiate_flow(): resolves the vault secret, drives start_flow() ---
        with patch("backend.oauth_manager.httpx2.AsyncClient") as mock_client:
            client_instance = AsyncMock()
            client_instance.__aenter__ = AsyncMock(return_value=client_instance)
            client_instance.__aexit__ = AsyncMock(return_value=False)
            # PRM (path + root) + AS metadata discovery all 404 -> path-derived endpoints
            client_instance.send = AsyncMock(
                side_effect=[
                    MagicMock(status_code=404),
                    MagicMock(status_code=404),
                    MagicMock(status_code=404),
                ]
            )
            mock_client.return_value = client_instance

            auth_url = await service.oauth_initiate_flow(
                config_id=config_id,
                server_url=mcp_url,
                redirect_uri="http://localhost/oauth/callback",
                client_name="Test Client",
            )

        assert auth_url is not None
        assert "access_type=offline" in auth_url
        assert "prompt=consent" in auth_url

        # start_flow() persisted client_info with the real resolved secret value.
        store = oauth_manager.get_token_store(config_id)
        persisted_client_info = await store.get_client_info()
        assert persisted_client_info.client_secret == client_secret_plain

        state = next(iter(oauth_manager._pending))

        # --- (mocked HTTP) complete_flow(): token exchange includes client_secret ---
        token_response_body = json.dumps(
            {
                "access_token": "google_access_token",
                "token_type": "Bearer",
                "refresh_token": "google_refresh_token",
                "expires_in": 3600,
            }
        ).encode()

        with patch("backend.oauth_manager.httpx.AsyncClient") as mock_client:
            client_instance = AsyncMock()
            client_instance.__aenter__ = AsyncMock(return_value=client_instance)
            client_instance.__aexit__ = AsyncMock(return_value=False)
            client_instance.post = AsyncMock(return_value=_http_response(token_response_body))
            mock_client.return_value = client_instance

            returned_config_id = await service.oauth_complete_flow(state, code="auth_code_123")
            exchange_body = client_instance.post.call_args[1]["data"]

        assert returned_config_id == config_id
        assert exchange_body["client_secret"] == client_secret_plain

        client_info_after_exchange = await store.get_client_info()
        assert client_info_after_exchange.client_secret == client_secret_plain

        # --- import_oauth_as_secret(): config.oauth_client_secret is a
        # ${secret:test-google-secret} reference, so per issue #2005 the existing
        # "test-google-secret" vault entry is reused instead of minting a duplicate
        # "google_oauth_client_secret" — only 2 secrets are newly created.
        result = await service.import_oauth_as_secret(config_id, "google_oauth")

        assert set(result["secrets_created"]) == {
            "google_oauth",
            "google_oauth_refresh",
        }
        assert result["auto_refresh_enabled"] is True

        primary_meta = await vault.get_secret("google_oauth")
        assert primary_meta["refresh"]["client_secret_secret_name"] == "test-google-secret"
        assert primary_meta["refresh"]["refresh_token_secret_name"] == "google_oauth_refresh"

        assert fake_keyring.get_value("test-google-secret") == client_secret_plain
        assert fake_keyring.get_value("google_oauth_refresh") == "google_refresh_token"
        assert fake_keyring.get_value("google_oauth") == "google_access_token"

        # --- refresh_secret(): refresh POST body includes client_secret from the sibling ---
        refresh_response_json = {
            "access_token": "google_access_token_2",
            "token_type": "Bearer",
            "expires_in": 3600,
        }

        with patch("httpx.AsyncClient") as mock_client:
            client_instance = AsyncMock()
            client_instance.__aenter__ = AsyncMock(return_value=client_instance)
            client_instance.__aexit__ = AsyncMock(return_value=False)
            resp = MagicMock()
            resp.status_code = 200
            resp.raise_for_status = MagicMock()
            resp.json = MagicMock(return_value=refresh_response_json)
            client_instance.post = AsyncMock(return_value=resp)
            mock_client.return_value = client_instance

            refresh_result = await service.refresh_secret("google_oauth")
            refresh_body = client_instance.post.call_args[1]["data"]

        assert refresh_result is not None
        assert refresh_body["client_secret"] == client_secret_plain
        assert refresh_body["grant_type"] == "refresh_token"
        assert fake_keyring.get_value("google_oauth") == "google_access_token_2"


# ---------------------------------------------------------------------------
# Issue #1871: replace=True (Reconnect) — regression test for a pre-existing bug
#
# _replace_oauth_secret_bundle() never accepted SecretRecord/SecretType kwargs, but
# import_oauth_as_secret()'s replace=True branch passed them anyway — every Reconnect
# call for an MCP OAuth-imported secret raised TypeError before this issue's refactor
# extracted a correctly-called shared helper. No prior test exercised replace=True,
# so this went unnoticed.
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_issue_1871_replace_true_updates_bundle_in_place(
    tmp_path: Path, tmp_store: FernetTokenStore, keyring_patch
):
    """Reconnect (replace=True) updates the existing bundle instead of raising
    TypeError on an unexpected keyword argument."""
    token = _make_token(access_token="access_v1", refresh_token="refresh_v1")
    await tmp_store.set_tokens(token)
    tmp_store.set_token_endpoint(_TOKEN_URL)
    await tmp_store.set_client_info(_make_client_info(), origin="dcr")

    service = _make_service(tmp_path, _make_mcp_config(), tmp_store)
    with (
        patch("backend.credential_vault.set_secret_value"),
        patch("backend.credential_vault.get_secret_value", return_value="value"),
        patch("backend.credential_vault.delete_secret_value"),
    ):
        first = await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth")
    assert set(first["secrets_created"]) == {
        "jira_oauth", "jira_oauth_refresh", "jira_oauth_client_secret",
    }

    # Simulate re-authorizing: fresh tokens under the same config_id/base_name.
    token2 = _make_token(access_token="access_v2", refresh_token="refresh_v2")
    await tmp_store.set_tokens(token2)

    with (
        patch("backend.credential_vault.set_secret_value"),
        patch("backend.credential_vault.get_secret_value", return_value="value"),
        patch("backend.credential_vault.delete_secret_value"),
    ):
        result = await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth", replace=True)

    assert set(result["secrets_updated"]) == {
        "jira_oauth", "jira_oauth_refresh", "jira_oauth_client_secret",
    }
    assert result["auto_refresh_enabled"] is True


# ---------------------------------------------------------------------------
# Issue #2005: reuse an existing ${secret:NAME} client-secret reference instead
# of minting a duplicate `{base_name}_client_secret`.
# ---------------------------------------------------------------------------


def _make_service_with_fake_keyring(
    tmp_path: Path,
    mock_config: McpServerConfig | None,
    store: FernetTokenStore,
    fake: _FakeKeyring,
) -> ApplicationService:
    """Like `_make_service()`, but backed by a `_FakeKeyring` so pre-seeded and
    freshly-written secret values can be distinguished and compared (needed to
    exercise drift-detection, which `_make_service()`'s constant-value keyring
    stub can't)."""
    coordinator = MagicMock()

    async def _get_config(config_id):
        return mock_config

    async def _update_config(config_id, **kwargs):
        if mock_config:
            if "headers" in kwargs:
                mock_config.headers = kwargs["headers"]
        return mock_config

    coordinator.mcp_config_manager.get_config = _get_config
    coordinator.mcp_config_manager.update_config = _update_config
    coordinator.oauth_manager.get_token_store.return_value = store
    coordinator.oauth_manager.get_or_derive_resource = AsyncMock(return_value=None)

    with _patched_keyring(fake):
        vault = SecretsVault(tmp_path)
    coordinator.credential_vault = vault
    coordinator.oauth_secret_bundle_manager = OAuthSecretBundleManager(
        credential_vault=vault,
        oauth_manager=coordinator.oauth_manager,
        mcp_config_manager=coordinator.mcp_config_manager,
        vault_refresh_manager=coordinator.vault_refresh_manager,
    )
    return ApplicationService(coordinator)


@pytest.mark.asyncio
async def test_issue_2005_reuse_existing_reference_no_drift(
    tmp_path: Path, tmp_store: FernetTokenStore
):
    """oauth_client_secret is a ${secret:NAME} reference already holding the same
    value as the freshly observed client_info.client_secret -> reused, not re-minted,
    and left untouched (no spurious update)."""
    token = _make_token()
    await tmp_store.set_tokens(token)
    tmp_store.set_token_endpoint(_TOKEN_URL)
    await tmp_store.set_client_info(_make_client_info(client_secret="my_client_secret"), origin="dcr")

    fake = _FakeKeyring()
    cfg = _make_mcp_config(oauth_client_secret="${secret:existing-cs}")

    with _patched_keyring(fake):
        service = _make_service_with_fake_keyring(tmp_path, cfg, tmp_store, fake)
        vault = service.coordinator.credential_vault
        now = datetime.now(UTC)
        await vault.create_secret(
            SecretRecord(
                name="existing-cs",
                type=SecretType.GENERIC,
                target_hosts=["example.com"],
                created_at=now,
                updated_at=now,
            ),
            "my_client_secret",
        )

        original_update = vault.update_secret
        update_calls = []

        async def _tracking_update(name, record, value=None):
            update_calls.append(name)
            return await original_update(name, record, value)

        vault.update_secret = _tracking_update

        result = await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth")

    assert set(result["secrets_created"]) == {"jira_oauth", "jira_oauth_refresh"}
    assert "existing-cs" not in result["secrets_created"]
    assert "jira_oauth_client_secret" not in result["secrets_created"]
    assert "existing-cs" not in update_calls
    assert fake.get_value("existing-cs") == "my_client_secret"


@pytest.mark.asyncio
async def test_issue_2005_reuse_existing_reference_with_drift_overwrites(
    tmp_path: Path, tmp_store: FernetTokenStore
):
    """Existing referenced secret's stored value differs from the freshly observed
    client_info.client_secret -> overwritten in place (Decision 2)."""
    token = _make_token()
    await tmp_store.set_tokens(token)
    tmp_store.set_token_endpoint(_TOKEN_URL)
    await tmp_store.set_client_info(_make_client_info(client_secret="fresh-value"), origin="dcr")

    fake = _FakeKeyring()
    cfg = _make_mcp_config(oauth_client_secret="${secret:existing-cs}")

    with _patched_keyring(fake):
        service = _make_service_with_fake_keyring(tmp_path, cfg, tmp_store, fake)
        vault = service.coordinator.credential_vault
        now = datetime.now(UTC)
        await vault.create_secret(
            SecretRecord(
                name="existing-cs",
                type=SecretType.GENERIC,
                target_hosts=["example.com"],
                created_at=now,
                updated_at=now,
            ),
            "stale-value",
        )

        result = await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth")

    assert set(result["secrets_created"]) == {"jira_oauth", "jira_oauth_refresh"}
    assert fake.get_value("existing-cs") == "fresh-value"


@pytest.mark.asyncio
async def test_issue_2005_reuse_deleted_reference_raises_404(
    tmp_path: Path, tmp_store: FernetTokenStore, keyring_patch
):
    """oauth_client_secret references a vault secret that no longer exists ->
    fail closed with LookupError (Decision 1), no partial bundle created."""
    token = _make_token()
    await tmp_store.set_tokens(token)
    tmp_store.set_token_endpoint(_TOKEN_URL)
    await tmp_store.set_client_info(_make_client_info(), origin="dcr")

    cfg = _make_mcp_config(oauth_client_secret="${secret:missing-cs}")
    service = _make_service(tmp_path, cfg, tmp_store)

    with (
        patch("backend.credential_vault.set_secret_value"),
        patch("backend.credential_vault.get_secret_value", return_value="value"),
        patch("backend.credential_vault.delete_secret_value"),
    ):
        with pytest.raises(LookupError, match="404"):
            await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth")

    creds_dir = tmp_path / "credentials"
    assert not creds_dir.exists() or list(creds_dir.iterdir()) == []


@pytest.mark.asyncio
async def test_issue_2005_raw_literal_oauth_client_secret_unchanged(
    tmp_path: Path, tmp_store: FernetTokenStore, keyring_patch
):
    """Regression: a raw literal (non-reference) oauth_client_secret still mints a
    new {base_name}_client_secret exactly as before this issue's fix."""
    token = _make_token()
    await tmp_store.set_tokens(token)
    tmp_store.set_token_endpoint(_TOKEN_URL)
    await tmp_store.set_client_info(_make_client_info(), origin="dcr")

    cfg = _make_mcp_config(oauth_client_secret="raw-literal-secret")
    service = _make_service(tmp_path, cfg, tmp_store)

    with (
        patch("backend.credential_vault.set_secret_value"),
        patch("backend.credential_vault.get_secret_value", return_value="value"),
        patch("backend.credential_vault.delete_secret_value"),
    ):
        result = await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth")

    assert set(result["secrets_created"]) == {
        "jira_oauth", "jira_oauth_refresh", "jira_oauth_client_secret",
    }


@pytest.mark.asyncio
async def test_issue_2005_no_dcr_client_secret_with_existing_reference_configured(
    tmp_path: Path, tmp_store: FernetTokenStore
):
    """client_info.client_secret is None (pre-registered app, no DCR secret) even
    though oauth_client_secret references an existing vault secret -> nothing
    freshly observed to reconcile, so the reference is left untouched and the
    bundle stays primary+refresh only, same as today's no_client_secret case."""
    token = _make_token()
    await tmp_store.set_tokens(token)
    tmp_store.set_token_endpoint(_TOKEN_URL)
    await tmp_store.set_client_info(_make_client_info(client_secret=None), origin="dcr")

    fake = _FakeKeyring()
    cfg = _make_mcp_config(oauth_client_secret="${secret:existing-cs}")

    with _patched_keyring(fake):
        service = _make_service_with_fake_keyring(tmp_path, cfg, tmp_store, fake)
        vault = service.coordinator.credential_vault
        now = datetime.now(UTC)
        await vault.create_secret(
            SecretRecord(
                name="existing-cs",
                type=SecretType.GENERIC,
                target_hosts=["example.com"],
                created_at=now,
                updated_at=now,
            ),
            "untouched-value",
        )

        result = await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth")

    assert set(result["secrets_created"]) == {"jira_oauth", "jira_oauth_refresh"}
    assert fake.get_value("existing-cs") == "untouched-value"


@pytest.mark.asyncio
async def test_issue_2005_reconnect_after_reused_reference_import(
    tmp_path: Path, tmp_store: FernetTokenStore
):
    """Reconnect (replace=True) following an initial reused-reference import: the
    sibling ownership guard resolves the same reused name and doesn't reject, and
    the reused secret's value is updated in place."""
    token = _make_token(access_token="access_v1", refresh_token="refresh_v1")
    await tmp_store.set_tokens(token)
    tmp_store.set_token_endpoint(_TOKEN_URL)
    await tmp_store.set_client_info(_make_client_info(client_secret="my_client_secret"), origin="dcr")

    fake = _FakeKeyring()
    cfg = _make_mcp_config(oauth_client_secret="${secret:existing-cs}")

    with _patched_keyring(fake):
        service = _make_service_with_fake_keyring(tmp_path, cfg, tmp_store, fake)
        vault = service.coordinator.credential_vault
        now = datetime.now(UTC)
        await vault.create_secret(
            SecretRecord(
                name="existing-cs",
                type=SecretType.GENERIC,
                target_hosts=["example.com"],
                created_at=now,
                updated_at=now,
            ),
            "my_client_secret",
        )

        first = await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth")
        assert set(first["secrets_created"]) == {"jira_oauth", "jira_oauth_refresh"}

        # Re-authorize with a rotated client secret + fresh tokens under the same base_name.
        token2 = _make_token(access_token="access_v2", refresh_token="refresh_v2")
        await tmp_store.set_tokens(token2)
        await tmp_store.set_client_info(_make_client_info(client_secret="rotated-secret"), origin="dcr")

        result = await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth", replace=True)

    assert set(result["secrets_updated"]) == {"jira_oauth", "jira_oauth_refresh", "existing-cs"}
    assert fake.get_value("existing-cs") == "rotated-secret"
    assert fake.get_value("jira_oauth") == "access_v2"


@pytest.mark.asyncio
async def test_issue_2005_reused_reference_not_deleted_on_rollback(
    tmp_path: Path, tmp_store: FernetTokenStore
):
    """If a later step (MCP config header update) fails, only secrets newly created
    by this call are rolled back — a reused pre-existing reference must never be
    deleted, even though its value may have just been overwritten."""
    token = _make_token()
    await tmp_store.set_tokens(token)
    tmp_store.set_token_endpoint(_TOKEN_URL)
    await tmp_store.set_client_info(_make_client_info(client_secret="fresh-value"), origin="dcr")

    fake = _FakeKeyring()
    cfg = _make_mcp_config(oauth_client_secret="${secret:existing-cs}")

    with _patched_keyring(fake):
        service = _make_service_with_fake_keyring(tmp_path, cfg, tmp_store, fake)
        vault = service.coordinator.credential_vault
        now = datetime.now(UTC)
        await vault.create_secret(
            SecretRecord(
                name="existing-cs",
                type=SecretType.GENERIC,
                target_hosts=["example.com"],
                created_at=now,
                updated_at=now,
            ),
            "stale-value",
        )

        async def _failing_update(config_id, **kwargs):
            raise RuntimeError("forced headers update failure")

        service.coordinator.mcp_config_manager.update_config = _failing_update

        deleted_names = []
        original_delete = vault.delete_secret

        async def _tracking_delete(name):
            deleted_names.append(name)
            return await original_delete(name)

        vault.delete_secret = _tracking_delete

        with pytest.raises(RuntimeError, match="forced headers update failure"):
            await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth")

    assert "jira_oauth" in deleted_names
    assert "jira_oauth_refresh" in deleted_names
    assert "existing-cs" not in deleted_names
    # The drift overwrite that happened before the failure is not reverted (intentional).
    assert fake.get_value("existing-cs") == "fresh-value"


@pytest.mark.asyncio
async def test_issue_2005_reused_reference_deleted_between_check_and_write_raises_404(
    tmp_path: Path, tmp_store: FernetTokenStore
):
    """Race condition: the referenced secret is deleted concurrently after the
    upfront existence check but before _create_oauth_secret_bundle() reads it
    again to compare/overwrite the value. Must fail closed with LookupError
    (Decision 1), not crash on SecretRecord.from_dict(None)."""
    token = _make_token()
    await tmp_store.set_tokens(token)
    tmp_store.set_token_endpoint(_TOKEN_URL)
    await tmp_store.set_client_info(_make_client_info(client_secret="fresh-value"), origin="dcr")

    fake = _FakeKeyring()
    cfg = _make_mcp_config(oauth_client_secret="${secret:existing-cs}")

    with _patched_keyring(fake):
        service = _make_service_with_fake_keyring(tmp_path, cfg, tmp_store, fake)
        vault = service.coordinator.credential_vault
        now = datetime.now(UTC)
        await vault.create_secret(
            SecretRecord(
                name="existing-cs",
                type=SecretType.GENERIC,
                target_hosts=["example.com"],
                created_at=now,
                updated_at=now,
            ),
            "stale-value",
        )

        # Simulate the secret vanishing between import_oauth_as_secret()'s upfront
        # existence check and _create_oauth_secret_bundle()'s later read.
        original_get_secret = vault.get_secret
        call_count = 0

        async def _get_secret_then_delete(name):
            nonlocal call_count
            call_count += 1
            if name == "existing-cs" and call_count > 1:
                return None
            return await original_get_secret(name)

        vault.get_secret = _get_secret_then_delete

        with pytest.raises(LookupError, match="404"):
            await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth")


@pytest.mark.asyncio
async def test_issue_2388_import_carries_resource_and_reconnect_preserves_it(
    tmp_path: Path, tmp_store: FernetTokenStore, keyring_patch
):
    """The authorization-time RFC 8707 resource lands in RefreshSpec.resource; a Reconnect
    that supplies none keeps the existing value."""
    await tmp_store.set_tokens(_make_token())
    tmp_store.set_token_endpoint(_TOKEN_URL)
    await tmp_store.set_client_info(_make_client_info(), origin="dcr")

    service = _make_service(tmp_path, _make_mcp_config(), tmp_store)
    manager = service.coordinator.oauth_manager
    manager.get_or_derive_resource = AsyncMock(return_value="https://r.example/")
    vault = service.coordinator.credential_vault
    with (
        patch("backend.credential_vault.set_secret_value"),
        patch("backend.credential_vault.get_secret_value", return_value="value"),
        patch("backend.credential_vault.delete_secret_value"),
    ):
        await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth")
        assert (await vault.get_secret("jira_oauth"))["refresh"]["resource"] == "https://r.example/"

        manager.get_or_derive_resource = AsyncMock(return_value=None)
        await service.import_oauth_as_secret(_CONFIG_ID, "jira_oauth", replace=True)
        assert (await vault.get_secret("jira_oauth"))["refresh"]["resource"] == "https://r.example/"
