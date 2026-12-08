"""
MCP Server Configuration Manager for Claude Code WebUI

Manages global MCP server configurations that can be attached to sessions.
Configs are stored as JSON files in data/mcp_servers/ with slug-based filenames.

Issue #676: Global MCP server configuration with per-session injection.
"""

import json
import logging
import uuid
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from enum import Enum
from pathlib import Path
from typing import Any
from urllib.parse import urlparse, urlsplit

from shared.logging_config import get_logger

from .slug_utils import slugify as _slugify

# Sentinel for "caller did not pass this kwarg" — distinct from None which means "clear the field".
_UNSET: object = object()


def _normalize_oauth_resource(value: str | None) -> str | None:
    """Strip an `oauth_resource` override to None-or-valid (issue #2388); ValueError if invalid."""
    if value is None or not value.strip():
        return None
    from .oauth_manager import validate_resource_override  # lazy: oauth_manager imports this module

    validate_resource_override(value)
    return value.strip()


def _normalize_user_agent(value: str | None) -> str | None:
    """Strip/validate a `user_agent` template to None-or-valid (issue #2400); ValueError if invalid."""
    from .mcp.user_agent import validate_user_agent  # lazy: backend.mcp imports this module

    return validate_user_agent(value)


MAX_ADDITIONAL_REDIRECT_URIS = 10
MAX_REDIRECT_URI_LENGTH = 2048
_LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})


def canonicalize_redirect_uri(uri: str) -> str:
    """Canonical form of a redirect URI for comparison (issue #2399): lowercase
    scheme/host, default port stripped, empty path -> "/", path/query kept."""
    parts = urlsplit(uri.strip())
    scheme = parts.scheme.lower()
    host = (parts.hostname or "").lower()
    if ":" in host:
        host = f"[{host}]"
    try:
        port = parts.port
    except ValueError:
        port = None
    if port is not None and not (
        (scheme == "https" and port == 443) or (scheme == "http" and port == 80)
    ):
        host = f"{host}:{port}"
    query = f"?{parts.query}" if parts.query else ""
    return f"{scheme}://{host}{parts.path or '/'}{query}"


def normalize_additional_redirect_uris(values: list[str] | None) -> list[str]:
    """Validate the additional OAuth redirect URIs (issue #2399); ValueError naming the
    offending entry. Returns the stripped originals, order preserved."""
    if values is None:
        return []
    if not isinstance(values, list):
        raise ValueError("oauth_additional_redirect_uris must be a list of strings")
    if len(values) > MAX_ADDITIONAL_REDIRECT_URIS:
        raise ValueError(
            f"At most {MAX_ADDITIONAL_REDIRECT_URIS} additional redirect URIs are allowed"
        )
    result: list[str] = []
    seen: set[str] = set()
    for raw in values:
        if not isinstance(raw, str) or not raw.strip():
            raise ValueError("Additional redirect URIs must not be blank")
        uri = raw.strip()
        if len(uri) > MAX_REDIRECT_URI_LENGTH:
            raise ValueError(
                f"Redirect URI is longer than {MAX_REDIRECT_URI_LENGTH} characters: {uri[:60]}..."
            )
        if any(c.isspace() or ord(c) < 32 for c in uri):
            raise ValueError(f"Redirect URI must not contain whitespace or control characters: {uri[:60]!r}")
        try:
            parts = urlsplit(uri)
            host = parts.hostname
            port = parts.port  # raises ValueError on an invalid port
        except ValueError:
            raise ValueError(f"Invalid redirect URI: {uri}") from None
        if port == 0:
            raise ValueError(f"Invalid redirect URI port: {uri}")
        if not parts.scheme or not host:
            raise ValueError(f"Redirect URI must be an absolute URL with a host: {uri}")
        if parts.username is not None or parts.password is not None:
            raise ValueError(f"Redirect URI must not contain credentials: {uri}")
        if parts.fragment or "#" in uri:
            raise ValueError(f"Redirect URI must not contain a fragment: {uri}")
        scheme = parts.scheme.lower()
        if scheme == "http":
            if host.lower() not in _LOOPBACK_HOSTS:
                raise ValueError(
                    f"http redirect URIs are only allowed for localhost/127.0.0.1/[::1]: {uri}"
                )
        elif scheme != "https":
            raise ValueError(f"Redirect URI must use https (or http on loopback): {uri}")
        canonical = canonicalize_redirect_uri(uri)
        if canonical in seen:
            raise ValueError(f"Duplicate redirect URI: {uri}")
        seen.add(canonical)
        result.append(uri)
    return result


mcp_logger = get_logger('mcp_config', category='MCP_CONFIG')
logger = logging.getLogger(__name__)


def validate_mcp_server_url(url: str) -> str:
    """Strip and validate an HTTP/SSE MCP server URL.

    Returns the trimmed URL, or raises ValueError with a user-facing message.
    """
    stripped = url.strip()
    parsed = urlparse(stripped)
    if parsed.scheme not in ("http", "https"):
        raise ValueError("URL must be an absolute http:// or https:// URL")
    if not parsed.netloc:
        raise ValueError("URL is missing a hostname")
    return stripped


class McpServerType(str, Enum):
    STDIO = "stdio"
    SSE = "sse"
    HTTP = "http"


@dataclass
class McpServerConfig:
    """Global MCP server configuration."""
    id: str
    name: str
    slug: str
    type: McpServerType
    # stdio fields
    command: str | None = None
    args: list[str] = field(default_factory=list)
    env: dict[str, str] = field(default_factory=dict)
    # sse/http fields
    url: str | None = None
    headers: dict[str, str] = field(default_factory=dict)
    # metadata
    enabled: bool = True
    # OAuth 2.1 support (issue #813)
    oauth_enabled: bool = False
    # CLI-managed OAuth (issue #1109)
    oauth_client_id: str | None = None
    # Confidential-client secret (issue #1867) — a ${secret:NAME} vault reference,
    # resolved via secret_resolver.resolve_secret_refs_in_str(), never stored plaintext here.
    oauth_client_secret: str | None = None
    # Issue #2388: explicit RFC 8707 resource indicator override; bypasses the check that a
    # server-published resource must cover the server URL.
    oauth_resource: str | None = None
    oauth_callback_port: int | None = None
    # Issue #1484: route through a single shared upstream connection (opt-in)
    shared_connection: bool = False
    # Issue #1789: per-server custom OAuth callback path/port for Shared MCP servers.
    # Distinct from oauth_callback_port above (issue #1109), which is dead for the web
    # OAuth flow — these are read by OAuthCallbackListenerManager / the dynamic main-app
    # route helpers, and only take effect when shared_connection=True.
    oauth_custom_callback_path: str | None = None
    oauth_custom_callback_port: int | None = None
    # Issue #2399: extra redirect URIs registered with the DCR client (login still uses the flow URI).
    oauth_additional_redirect_uris: list[str] = field(default_factory=list)
    # Issue #2400: User-Agent template for the Backend's own MCP HTTP traffic (sse/http only).
    user_agent: str | None = None
    created_at: datetime = field(default_factory=lambda: datetime.now(UTC))
    updated_at: datetime = field(default_factory=lambda: datetime.now(UTC))

    def to_dict(self) -> dict[str, Any]:
        """Convert to JSON-serializable dict."""
        data = asdict(self)
        data['created_at'] = self.created_at.isoformat()
        data['updated_at'] = self.updated_at.isoformat()
        return data

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> 'McpServerConfig':
        """Create from dict loaded from JSON."""
        data.setdefault('args', [])
        data.setdefault('env', {})
        data.setdefault('headers', {})
        data.setdefault('enabled', True)
        data.setdefault('oauth_enabled', False)
        data.setdefault('oauth_client_id', None)
        data.setdefault('oauth_client_secret', None)
        data.setdefault('oauth_resource', None)
        data.setdefault('oauth_callback_port', None)
        data.setdefault('shared_connection', False)
        data.setdefault('oauth_custom_callback_path', None)
        data.setdefault('oauth_custom_callback_port', None)
        data.setdefault('oauth_additional_redirect_uris', [])
        data.setdefault('user_agent', None)
        if 'type' in data and isinstance(data['type'], str):
            data['type'] = McpServerType(data['type'])
        if isinstance(data.get('created_at'), str):
            data['created_at'] = datetime.fromisoformat(data['created_at'])
        if isinstance(data.get('updated_at'), str):
            data['updated_at'] = datetime.fromisoformat(data['updated_at'])
        return cls(**data)

    def to_sdk_config(self) -> dict[str, Any]:
        """Convert to SDK-compatible TypedDict for ClaudeAgentOptions.mcp_servers.

        Returns the appropriate config dict based on server type:
        - stdio: McpStdioServerConfig
        - sse: McpSSEServerConfig
        - http: McpHttpServerConfig
        """
        if self.type == McpServerType.STDIO:
            config: dict[str, Any] = {
                "type": self.type.value,
                "command": self.command,
                "args": self.args,
            }
            if self.env:
                config["env"] = self.env
            return config
        elif self.type == McpServerType.SSE:
            config = {
                "type": self.type.value,
                "url": self.url,
            }
            if self.headers:
                config["headers"] = self.headers
            if self.oauth_client_id or self.oauth_callback_port:
                oauth: dict[str, Any] = {}
                if self.oauth_client_id:
                    oauth["clientId"] = self.oauth_client_id
                if self.oauth_callback_port:
                    oauth["callbackPort"] = self.oauth_callback_port
                config["oauth"] = oauth
            return config
        elif self.type == McpServerType.HTTP:
            config = {
                "type": self.type.value,
                "url": self.url,
            }
            if self.headers:
                config["headers"] = self.headers
            if self.oauth_client_id or self.oauth_callback_port:
                oauth = {}
                if self.oauth_client_id:
                    oauth["clientId"] = self.oauth_client_id
                if self.oauth_callback_port:
                    oauth["callbackPort"] = self.oauth_callback_port
                config["oauth"] = oauth
            return config
        else:
            raise ValueError(f"Unknown MCP server type: {self.type}")


class McpConfigManager:
    """Manages global MCP server configurations.

    Configs are stored as JSON files in data/mcp_servers/ with slug-based filenames.
    """

    def __init__(self, data_dir: Path):
        self.configs_dir = data_dir / "mcp_servers"
        self.configs_dir.mkdir(parents=True, exist_ok=True)
        self.configs: dict[str, McpServerConfig] = {}
        mcp_logger.debug(f"McpConfigManager initialized with data_dir: {data_dir}")

    async def load_configs(self):
        """Load all configs from disk on startup."""
        self.configs.clear()
        loaded_count = 0

        for config_file in self.configs_dir.glob("*.json"):
            try:
                with open(config_file) as f:
                    data = json.load(f)
                config = McpServerConfig.from_dict(data)
                self.configs[config.id] = config
                loaded_count += 1
                mcp_logger.debug(f"Loaded MCP config: {config.name} ({config.id})")
            except Exception as e:
                logger.error(f"Error loading MCP config {config_file}: {e}")

        mcp_logger.info(f"Loaded {loaded_count} MCP configs from disk")

    async def create_config(
        self,
        name: str,
        server_type: str | McpServerType,
        command: str | None = None,
        args: list[str] | None = None,
        env: dict[str, str] | None = None,
        url: str | None = None,
        headers: dict[str, str] | None = None,
        enabled: bool = True,
        oauth_enabled: bool = False,
        oauth_client_id: str | None = None,
        oauth_client_secret: str | None = None,
        oauth_callback_port: int | None = None,
        shared_connection: bool = False,
        oauth_custom_callback_path: str | None = None,
        oauth_custom_callback_port: int | None = None,
        oauth_resource: str | None = None,
        oauth_additional_redirect_uris: list[str] | None = None,
        user_agent: str | None = None,
        main_app_port: int | None = None,
        litellm_port: int | None = None,
    ) -> McpServerConfig:
        """Create a new MCP server configuration."""
        if not name or not name.strip():
            raise ValueError("MCP server name cannot be empty")

        try:
            server_type_enum = McpServerType(server_type)
        except ValueError:
            raise ValueError(f"Invalid server type: {server_type}. Must be stdio, sse, or http") from None

        if server_type_enum == McpServerType.STDIO and not command:
            raise ValueError("Command is required for stdio MCP servers")

        if server_type_enum in (McpServerType.SSE, McpServerType.HTTP):
            if not url:
                raise ValueError(f"URL is required for {server_type_enum.value} MCP servers")
            url = validate_mcp_server_url(url)

        oauth_resource = _normalize_oauth_resource(oauth_resource)
        additional_redirect_uris = normalize_additional_redirect_uris(oauth_additional_redirect_uris)
        user_agent = _normalize_user_agent(user_agent)

        slug = _slugify(name)
        # Check slug uniqueness
        if any(c.slug == slug for c in self.configs.values()):
            raise ValueError(f"MCP server with name '{name}' (slug: {slug}) already exists")

        self._validate_custom_callback(
            path=oauth_custom_callback_path,
            port=oauth_custom_callback_port,
            shared_connection=shared_connection,
            main_app_port=main_app_port,
            litellm_port=litellm_port,
            exclude_config_id=None,
        )

        config = McpServerConfig(
            id=str(uuid.uuid4()),
            name=name.strip(),
            slug=slug,
            type=server_type_enum,
            command=command,
            args=args or [],
            env=env or {},
            url=url,
            headers=headers or {},
            enabled=enabled,
            oauth_enabled=oauth_enabled,
            oauth_client_id=oauth_client_id,
            oauth_client_secret=oauth_client_secret,
            oauth_resource=oauth_resource,
            oauth_callback_port=oauth_callback_port,
            shared_connection=shared_connection,
            oauth_custom_callback_path=oauth_custom_callback_path,
            oauth_custom_callback_port=oauth_custom_callback_port,
            oauth_additional_redirect_uris=additional_redirect_uris,
            user_agent=user_agent,
        )

        await self._save_config(config)
        self.configs[config.id] = config
        mcp_logger.info(f"Created MCP config: {config.name} ({config.id})")
        return config

    def _validate_custom_callback(
        self,
        *,
        path: str | None,
        port: int | None,
        shared_connection: bool,
        main_app_port: int | None,
        litellm_port: int | None,
        exclude_config_id: str | None,
    ) -> None:
        """Validate a custom OAuth callback path/port combo (issue #1789, AC2/AC7).

        Called with the *effective* final state (existing config values merged with
        any values being changed by this call) so toggling shared_connection off while
        leaving custom fields untouched is still caught.
        """
        if path is None and port is None:
            return  # uses the default shared /oauth/callback route — nothing to validate

        if not shared_connection:
            raise ValueError(
                "oauth_custom_callback_path/oauth_custom_callback_port require "
                "shared_connection=True"
            )

        if path == "/oauth/callback":
            raise ValueError(
                "oauth_custom_callback_path cannot be the default '/oauth/callback' path"
            )

        if port is not None:
            if main_app_port is not None and port == main_app_port:
                raise ValueError(
                    f"Custom callback port {port} conflicts with the main application's own port"
                )
            if litellm_port is not None and port == litellm_port:
                raise ValueError(
                    f"Custom callback port {port} conflicts with the LiteLLM proxy port"
                )

        effective_path = path or "/oauth/callback"
        for other in self.configs.values():
            if other.id == exclude_config_id or not other.enabled:
                continue
            if other.oauth_custom_callback_path is None and other.oauth_custom_callback_port is None:
                continue  # other config uses the default route — no collision possible
            other_path = other.oauth_custom_callback_path or "/oauth/callback"
            if port == other.oauth_custom_callback_port and effective_path == other_path:
                raise ValueError(
                    f"Custom callback (port={port}, path={effective_path}) is already used "
                    f"by MCP server '{other.name}'"
                )

    async def get_config(self, config_id: str) -> McpServerConfig | None:
        """Get config by ID."""
        return self.configs.get(config_id)

    async def list_configs(self) -> list[McpServerConfig]:
        """List all configs."""
        return list(self.configs.values())

    async def export_configs(self, ids: list[str] | None = None) -> list:
        configs = await self.list_configs()
        if ids is not None:
            id_set = set(ids)
            configs = [c for c in configs if c.id in id_set]
        return configs

    async def import_configs(self, servers: dict, dry_run: bool, *, oauth_manager=None) -> dict:
        existing_configs = await self.list_configs()  # FIX: was manager.configs.values()
        existing_by_name = {c.name: c for c in existing_configs}

        preview = []
        imported = []

        for name, server_data in servers.items():
            name = name.strip()
            if not name:
                preview.append({"name": "", "action": "skip", "reason": "Missing name"})
                continue

            server_type_raw = server_data.get("type", "stdio")
            try:
                server_type = McpServerType(server_type_raw)
            except ValueError:
                preview.append(
                    {"name": name, "action": "skip", "reason": f"Invalid type: {server_type_raw}"}
                )
                continue

            if server_type == McpServerType.STDIO and not server_data.get("command"):
                preview.append(
                    {"name": name, "action": "skip", "reason": "Missing command for stdio server"}
                )
                continue

            if server_type in (McpServerType.SSE, McpServerType.HTTP) and not server_data.get("url"):
                preview.append(
                    {
                        "name": name,
                        "action": "skip",
                        "reason": f"Missing url for {server_type} server",
                    }
                )
                continue

            existing = existing_by_name.get(name)
            action = "update" if existing else "create"
            entry: dict = {
                "name": name,
                "action": action,
                "config": dict(server_data),
            }
            if existing:
                entry["existing_id"] = existing.id

            if not dry_run:
                try:
                    oauth_data = server_data.get("oauth") or {}
                    oauth_client_id = oauth_data.get("clientId")
                    oauth_callback_port = oauth_data.get("callbackPort")
                    if action == "create":
                        config = await self.create_config(
                            name=name,
                            server_type=server_type,
                            command=server_data.get("command"),
                            args=server_data.get("args") or [],
                            env=server_data.get("env") or {},
                            url=server_data.get("url"),
                            headers=server_data.get("headers") or {},
                            enabled=server_data.get("enabled", True),
                            oauth_client_id=oauth_client_id,
                            oauth_callback_port=oauth_callback_port,
                            user_agent=server_data.get("user_agent"),
                        )
                    else:
                        config = await self.update_config(
                            config_id=existing.id,
                            name=name,
                            server_type=server_type,
                            oauth_manager=oauth_manager,
                            command=server_data.get("command"),
                            args=server_data.get("args") or [],
                            env=server_data.get("env") or {},
                            url=server_data.get("url"),
                            headers=server_data.get("headers") or {},
                            enabled=server_data.get("enabled", True),
                            oauth_client_id=oauth_client_id,
                            oauth_callback_port=oauth_callback_port,
                            user_agent=server_data.get("user_agent", _UNSET),
                        )
                    entry["result"] = config.to_dict()
                    imported.append(config.to_dict())
                except Exception as e:
                    entry["action"] = "skip"
                    entry["reason"] = str(e)

            preview.append(entry)

        create_count = sum(1 for p in preview if p["action"] == "create")
        update_count = sum(1 for p in preview if p["action"] == "update")
        skip_count = sum(1 for p in preview if p["action"] == "skip")

        return {
            "dry_run": dry_run,
            "preview": preview,
            "summary": {"create": create_count, "update": update_count, "skip": skip_count},
            "imported": imported,
        }

    async def update_config(
        self,
        config_id: str,
        name: str | None = None,
        server_type: str | None = None,
        command: str | None = None,
        args: list[str] | None = None,
        env: dict[str, str] | None = None,
        url: str | None = None,
        headers: dict[str, str] | None = None,
        enabled: bool | None = None,
        oauth_enabled: bool | None = None,
        oauth_client_id=_UNSET,
        oauth_client_secret=_UNSET,
        oauth_resource=_UNSET,
        oauth_callback_port=_UNSET,
        shared_connection: bool | None = None,
        oauth_custom_callback_path=_UNSET,
        oauth_custom_callback_port=_UNSET,
        oauth_additional_redirect_uris=_UNSET,
        user_agent=_UNSET,
        main_app_port: int | None = None,
        litellm_port: int | None = None,
        shared_mcp_manager=None,
        oauth_manager=None,
    ) -> McpServerConfig:
        """Update existing MCP server configuration."""
        config = self.configs.get(config_id)
        if not config:
            raise ValueError(f"MCP config {config_id} not found")

        old_slug = config.slug
        # Validate before any mutation so a bad value leaves the config untouched.
        new_user_agent = _normalize_user_agent(user_agent) if user_agent is not _UNSET else _UNSET

        effective_path = (
            config.oauth_custom_callback_path
            if oauth_custom_callback_path is _UNSET
            else oauth_custom_callback_path
        )
        effective_port = (
            config.oauth_custom_callback_port
            if oauth_custom_callback_port is _UNSET
            else oauth_custom_callback_port
        )
        effective_shared_connection = (
            config.shared_connection if shared_connection is None else shared_connection
        )
        self._validate_custom_callback(
            path=effective_path,
            port=effective_port,
            shared_connection=effective_shared_connection,
            main_app_port=main_app_port,
            litellm_port=litellm_port,
            exclude_config_id=config_id,
        )

        if name is not None and name.strip() != config.name:
            new_slug = _slugify(name)
            if any(c.slug == new_slug and c.id != config_id for c in self.configs.values()):
                raise ValueError(f"MCP server with name '{name}' (slug: {new_slug}) already exists")
            config.name = name.strip()
            config.slug = new_slug

        if server_type is not None:
            try:
                config.type = McpServerType(server_type)
            except ValueError:
                raise ValueError(f"Invalid server type: {server_type}") from None

        if command is not None:
            config.command = command
        if args is not None:
            config.args = args
        if env is not None:
            config.env = env
        if url is not None:
            if config.type in (McpServerType.SSE, McpServerType.HTTP):
                if not url:
                    raise ValueError(f"URL is required for {config.type.value} MCP servers")
                url = validate_mcp_server_url(url)
            config.url = url
        if headers is not None:
            config.headers = headers
        if enabled is not None:
            # Issue #1484: drain shared connection when disabling a config
            if enabled is False and config.enabled is True and shared_mcp_manager is not None:
                await shared_mcp_manager.mark_draining(config_id)
            # Issue #1805: undo a pending-drain marker left by a disable while
            # the config had never been opened, so re-enabling isn't rejected.
            if enabled is True and config.enabled is False and shared_mcp_manager is not None:
                shared_mcp_manager.clear_pending_drain(config_id)
            config.enabled = enabled
        if oauth_enabled is not None:
            config.oauth_enabled = oauth_enabled
        # Issue #2243 (AC1): track whether oauth_client_id/oauth_client_secret were
        # present-in-this-update AND actually changed value (including clearing to
        # None), so stored OAuth client info registered under the old value can be
        # invalidated. Sparse updates (field omitted entirely) and no-op saves (same
        # value re-submitted) must NOT trigger invalidation.
        oauth_client_identity_changed = False
        if oauth_client_id is not _UNSET:
            new_oauth_client_id = (
                (oauth_client_id.strip() or None) if isinstance(oauth_client_id, str) else oauth_client_id
            )
            if new_oauth_client_id != config.oauth_client_id:
                oauth_client_identity_changed = True
            config.oauth_client_id = new_oauth_client_id
        if oauth_client_secret is not _UNSET:
            new_oauth_client_secret = (
                (oauth_client_secret.strip() or None)
                if isinstance(oauth_client_secret, str)
                else oauth_client_secret
            )
            if new_oauth_client_secret != config.oauth_client_secret:
                oauth_client_identity_changed = True
            config.oauth_client_secret = new_oauth_client_secret
        if oauth_resource is not _UNSET:
            # Does not invalidate client info or tokens: it only affects the next Connect.
            config.oauth_resource = _normalize_oauth_resource(oauth_resource)
        if oauth_client_identity_changed and oauth_manager is not None:
            oauth_manager.invalidate_stored_client_info(config_id)
        if oauth_callback_port is not _UNSET:
            config.oauth_callback_port = oauth_callback_port
        if shared_connection is not None:
            config.shared_connection = shared_connection
        if oauth_custom_callback_path is not _UNSET:
            config.oauth_custom_callback_path = oauth_custom_callback_path
        if oauth_custom_callback_port is not _UNSET:
            config.oauth_custom_callback_port = oauth_custom_callback_port
        if oauth_additional_redirect_uris is not _UNSET:
            # Does not invalidate client info or tokens: staleness is checked at flow time.
            config.oauth_additional_redirect_uris = normalize_additional_redirect_uris(
                oauth_additional_redirect_uris
            )
        if user_agent is not _UNSET:
            # Applies to new connections / requests only (issue #2400).
            config.user_agent = new_user_agent

        config.updated_at = datetime.now(UTC)

        # Remove old file if slug changed
        if config.slug != old_slug:
            self._remove_file_by_slug(old_slug)

        await self._save_config(config)
        mcp_logger.info(f"Updated MCP config: {config.name} ({config.id})")
        return config

    async def delete_config(self, config_id: str, *, shared_mcp_manager=None) -> bool:
        """Delete MCP server configuration."""
        if config_id not in self.configs:
            return False

        config = self.configs[config_id]
        # Issue #1484: start draining before deleting so sessions keep their connection
        # until they release their refcount.
        if shared_mcp_manager is not None:
            await shared_mcp_manager.mark_draining(config_id)
        self._remove_file_by_slug(config.slug)
        del self.configs[config_id]
        mcp_logger.info(f"Deleted MCP config: {config.name} ({config_id})")
        return True

    def get_configs_by_ids(self, config_ids: list[str]) -> list[McpServerConfig]:
        """Get multiple configs by IDs, skipping missing/disabled ones."""
        configs = []
        for config_id in config_ids:
            config = self.configs.get(config_id)
            if config and config.enabled:
                configs.append(config)
            elif not config:
                mcp_logger.warning(f"MCP config {config_id} not found (may have been deleted)")
        return configs

    def _remove_file_by_slug(self, slug: str):
        """Remove JSON file for a given slug."""
        f = self.configs_dir / f"{slug}.json"
        if f.exists():
            f.unlink()

    async def _save_config(self, config: McpServerConfig):
        """Save config to disk as JSON file."""
        config_file = self.configs_dir / f"{config.slug}.json"
        with open(config_file, 'w') as f:
            json.dump(config.to_dict(), f, indent=2)
        mcp_logger.debug(f"Saved MCP config to disk: {config_file}")
