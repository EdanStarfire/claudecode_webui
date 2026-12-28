"""
Pydantic request models for all API endpoints.

Moved from src/web_server.py to centralize model definitions.
"""

from typing import Literal

from pydantic import BaseModel, Field, field_validator

from ..global_group_manager import validate_group_name
from ..mcp_config_manager import McpServerType
from ..relay.validation import validate_assigned_secrets
from ..session_config import SessionConfig


class ProjectCreateRequest(BaseModel):
    name: str
    working_directory: str
    max_concurrent_minions: int | None = None  # Max concurrent minions per project (None = use global default)

    class Config:
        # Silently ignore unknown fields like is_multi_agent for backward compatibility
        extra = "ignore"


class PermissionPreviewRequest(BaseModel):
    """Request to preview effective permissions (issue #36)"""
    working_directory: str
    setting_sources: list[str] | None = None  # Default: ["user", "project", "local"]
    session_allowed_tools: list[str] | None = None  # Session-level allowed tools


class ProjectUpdateRequest(BaseModel):
    name: str | None = None
    is_expanded: bool | None = None
    max_concurrent_minions: int | None = Field(None, ge=1)


class ProjectReorderRequest(BaseModel):
    project_ids: list[str]


class SessionCreateRequest(SessionConfig):
    project_id: str
    name: str | None = None
    role: str | None = None
    capabilities: list[str] | None = None


class MessageRequest(BaseModel):
    message: str
    metadata: dict | None = None


class SessionNameUpdateRequest(BaseModel):
    name: str


class SessionUpdateRequest(BaseModel):
    """Generic session update request - all fields optional"""
    name: str | None = None
    # Issue #1230: full config dict replacement (preferred over flat fields below)
    config: dict | None = None
    model: str | None = None  # CLI alias or arbitrary model name/version
    allowed_tools: list[str] | None = None  # List of tool names to allow
    disallowed_tools: list[str] | None = None  # Issue #461: tools to deny
    role: str | None = None
    template_id: str | None = None  # Issue #1842: assign/switch/clear a session's template
    system_prompt: str | None = None
    override_system_prompt: bool | None = None
    capabilities: list[str] | None = None
    sandbox_enabled: bool | None = None
    sandbox_config: dict | None = None  # Issue #458: sandbox configuration settings
    setting_sources: list[str] | None = None  # Issue #36: which settings files to load
    cli_path: str | None = None  # Issue #489: custom CLI executable path
    process_wrapper: str | None = None  # Issue #1672: launcher wrapper for CC self-spawns
    additional_directories: list[str] | None = None  # Issue #630: extra dirs for agent access
    # Docker sub-field updates (issue #787): docker_enabled is immutable; image/mounts/home are editable
    docker_image: str | None = None
    docker_extra_mounts: list[str] | None = None
    docker_home_directory: str | None = None
    # Thinking and effort configuration (issue #540)
    thinking_mode: str | None = None  # "adaptive", "enabled", "disabled"
    thinking_budget_tokens: int | None = None  # Token budget (min 1024)
    effort: str | None = None  # "low", "medium", "high", "xhigh" (Opus 4.7)
    # History distillation toggle (issue #710, renamed #736)
    history_distillation_enabled: bool | None = None
    # Archive on clear/reset/delete (issue #2512)
    archive_on_reset_delete: bool | None = None
    # Auto-memory mode (issue #709)
    auto_memory_mode: str | None = None  # "claude" | "session" | "disabled"
    # Custom directory for auto-memory when mode is "claude" (issue #906)
    auto_memory_directory: str | None = None
    # Task tracking tools gate (issue #2010)
    task_tools_mode: str | None = None  # "default" | "on" | "off"
    # Skill creating toggle (issue #749)
    skill_creating_enabled: bool | None = None
    # MCP server configuration (issue #676)
    mcp_server_ids: list[str] | None = None
    enable_claudeai_mcp_servers: bool | None = None
    strict_mcp_config: bool | None = None
    # Hook configuration (issue #1629)
    hook_ids: list[str] | None = None
    bare_mode: bool | None = None
    deny_unattended_permission_prompts: bool | None = None
    enable_streaming_text: bool | None = None  # Issue #1486 — opt-in streaming text rendering
    working_directory: str | None = None
    # Issue #1230: reject legacy field that was removed
    session_overrides: dict | None = None

    @field_validator("session_overrides", mode="before")
    @classmethod
    def _reject_session_overrides(cls, v):
        if v is not None:
            raise ValueError(
                "'session_overrides' is no longer accepted (issue #1230); "
                "set config fields directly in the request body"
            )
        return v


class FixtureExportRequest(BaseModel):
    """Request to export a recording session as a named test fixture (issue #1998)."""
    name: str | None = None


class SessionReorderRequest(BaseModel):
    session_ids: list[str]


def _validate_kanban_group_name(name: str) -> str:
    name = name.strip()
    if not name:
        raise ValueError("Group name cannot be empty")
    return name


class KanbanGroupCreateRequest(BaseModel):
    """Request to create a kanban priority group (issue #1722)."""
    name: str

    @field_validator("name")
    @classmethod
    def _validate_name(cls, v):
        return _validate_kanban_group_name(v)


class KanbanGroupUpdateRequest(BaseModel):
    """Request to rename a kanban priority group (issue #1722)."""
    name: str

    @field_validator("name")
    @classmethod
    def _validate_name(cls, v):
        return _validate_kanban_group_name(v)


class KanbanGroupReorderRequest(BaseModel):
    """Request to reorder kanban priority groups (issue #1722)."""
    group_ids: list[str]


class SessionKanbanGroupAssignRequest(BaseModel):
    """Request to move a session into a kanban group, or None/'unassigned' to clear (issue #1722)."""
    group_id: str | None = None


class PermissionModeRequest(BaseModel):
    mode: str


class ProviderModelRequest(BaseModel):
    """Issue #2333: live Provider Model switch (catalog entry + model within it)."""
    provider_catalog_id: str
    provider_model_id: str


class ModelRequest(BaseModel):
    model: str

    @field_validator("model")
    @classmethod
    def _validate_model(cls, v):
        v = v.strip()
        if not v:
            raise ValueError("Model cannot be empty")
        return v


class McpToggleRequest(BaseModel):
    name: str
    enabled: bool


class AddDirectoryRequest(BaseModel):
    """Request to register a new working directory on a live session (issue #1675)."""
    directory: str


class McpReconnectRequest(BaseModel):
    name: str


class CommSendRequest(BaseModel):
    to_minion_id: str | None = None
    content: str
    comm_type: str = "task"


class ReparentRequest(BaseModel):
    """Request body for reparenting a minion to a new parent."""
    new_parent_id: str | None = None


class MinionCreateRequest(SessionConfig):
    name: str
    role: str | None = ""
    system_prompt: str | None = ""
    capabilities: list[str] | None = None
    working_directory: str | None = None  # Optional custom working directory for this minion
    permission_mode: str = "manual"  # Override default from SessionConfig


class ScheduleCreateRequest(BaseModel):
    """Request to create a cron schedule (issue #495, #578, #1356, #1538)."""
    minion_id: str | None = None  # Optional for ephemeral schedules (issue #578)
    name: str
    cron_expression: str
    prompt: str = ""
    reset_session: bool = False
    max_retries: int = 3
    timeout_seconds: int = 3600
    session_config: dict | None = None  # Ephemeral session configuration (issue #578)
    # Script schedule fields (issue #1356)
    schedule_type: str = "prompt"            # "prompt" | "script"
    script_command: str | None = None
    script_timeout_seconds: int = 60
    # Disposable schedule fields (issue #1538): default 1 = one-shot
    repeat_count: int | None = 1
    mark_unread: bool = False  # issue #2616

    @field_validator("repeat_count", mode="before")
    @classmethod
    def _validate_repeat_count(cls, v):
        if v is None:
            return None
        if not isinstance(v, int) or isinstance(v, bool):
            raise ValueError("repeat_count must be a positive integer or null")
        if v < 1:
            raise ValueError("repeat_count must be >= 1 (use null for unlimited)")
        return v


class ScheduleUpdateRequest(BaseModel):
    """Request to update a schedule (issue #495, #578, #1356, #1538)."""
    name: str | None = None
    cron_expression: str | None = None
    prompt: str | None = None
    max_retries: int | None = None
    timeout_seconds: int | None = None
    session_config: dict | None = None  # Ephemeral session configuration (issue #578)
    sandbox_enabled: bool = False  # Enable OS-level sandboxing (issue #319)
    sandbox_config: dict | None = None  # Issue #458: sandbox configuration settings
    setting_sources: list[str] | None = None  # Issue #36: which settings files to load
    # Script schedule fields (issue #1356) — schedule_type is intentionally absent (immutable post-create)
    script_command: str | None = None
    script_timeout_seconds: int | None = None
    # Disposable schedule fields (issue #1538): None means "not set" unless repeat_count_set is True
    repeat_count: int | None = None
    repeat_count_set: bool = False  # True when caller explicitly wants to set/clear repeat_count
    mark_unread: bool | None = None  # issue #2616

    @field_validator("repeat_count", mode="before")
    @classmethod
    def _validate_repeat_count(cls, v):
        if v is None:
            return None
        if not isinstance(v, int) or isinstance(v, bool):
            raise ValueError("repeat_count must be a positive integer or null")
        if v < 1:
            raise ValueError("repeat_count must be >= 1 (use null for unlimited)")
        return v


class TemplateCreateRequest(SessionConfig):
    name: str
    role: str | None = None
    system_prompt: str | None = None
    description: str | None = None
    capabilities: list[str] | None = None
    # Composable profiles (issue #1062)
    profile_ids: dict[str, str] | None = None
    # Issue #1230: full config dict (preferred over flat SessionConfig fields)
    config: dict | None = None
    template_overrides: dict | None = None
    session_overrides: dict | None = None

    @field_validator("template_overrides", "session_overrides", mode="before")
    @classmethod
    def _reject_legacy_overrides(cls, v, info):
        if v is not None:
            raise ValueError(
                f"'{info.field_name}' is no longer accepted (issue #1230); "
                "set config fields directly in the request body"
            )
        return v


class TemplateUpdateRequest(BaseModel):
    name: str | None = None
    permission_mode: str | None = None
    allowed_tools: list[str] | None = None
    disallowed_tools: list[str] | None = None  # Issue #461: tools to deny
    # Auto Mode classifier config (issue #1884)
    auto_mode_environment: list[str] | None = None
    auto_mode_allow: list[str] | None = None
    auto_mode_soft_deny: list[str] | None = None
    auto_mode_hard_deny: list[str] | None = None
    auto_mode_classify_all_shell: bool | None = None
    auto_mode_classifier_model: str | None = None
    role: str | None = None
    system_prompt: str | None = None
    description: str | None = None
    model: str | None = None
    capabilities: list[str] | None = None
    override_system_prompt: bool | None = None
    sandbox_enabled: bool | None = None
    sandbox_config: dict | None = None  # Issue #458: sandbox configuration settings
    cli_path: str | None = None  # Issue #489: custom CLI path
    process_wrapper: str | None = None  # Issue #1672: launcher wrapper for CC self-spawns
    additional_directories: list[str] | None = None  # Issue #630
    # Docker session isolation (issue #496)
    docker_enabled: bool | None = None
    docker_image: str | None = None
    docker_extra_mounts: list[str] | None = None
    # Docker proxy configuration (issue #1116)
    docker_home_directory: str | None = None
    docker_proxy_enabled: bool | None = None
    docker_proxy_image: str | None = None
    assigned_secrets: list[str] | None = None
    docker_proxy_allowlist_domains: list[str] | None = None
    # Thinking and effort configuration (issue #580)
    thinking_mode: str | None = None
    thinking_budget_tokens: int | None = None
    effort: str | None = None  # "low", "medium", "high", "xhigh" (Opus 4.7)
    # History distillation toggle (issue #710, renamed #736)
    history_distillation_enabled: bool | None = None
    # Archive on clear/reset/delete (issue #2512)
    archive_on_reset_delete: bool | None = None
    # Auto-memory mode (issue #709)
    auto_memory_mode: str | None = None  # "claude" | "session" | "disabled"
    # Custom directory for auto-memory when mode is "claude" (issue #906)
    auto_memory_directory: str | None = None
    # Task tracking tools gate (issue #2010)
    task_tools_mode: str | None = None  # "default" | "on" | "off"
    # Skill creating toggle (issue #749)
    skill_creating_enabled: bool | None = None
    # MCP server configuration (issue #676)
    mcp_server_ids: list[str] | None = None
    # MCP toggle configuration (issue #786)
    enable_claudeai_mcp_servers: bool | None = None
    strict_mcp_config: bool | None = None
    # Hook configuration (issue #1629)
    hook_ids: list[str] | None = None
    # Runtime feature flags (issue #1116)
    setting_sources: list[str] | None = None
    bare_mode: bool | None = None
    deny_unattended_permission_prompts: bool | None = None
    env_scrub_enabled: bool | None = None
    # Issue #1905: CLI --restricted (strips Bash/code-exec tools + WebFetch,
    # ignores project/user settings files, confines file tools to the working directory)
    restricted_mode: bool | None = None
    # Issue #1998: dev-only raw SDK traffic capture for fixture building
    recording_enabled: bool | None = None
    # Issue #1669: max depth for nested subagent spawning (WebUI default: 1)
    max_subagent_spawn_depth: int | None = Field(None, ge=1, le=3)
    # Issue #2287: opt-in CLI behavior options
    disable_web_fetch: bool | None = None
    disable_file_mentions: bool | None = None
    disable_idle_compaction: bool | None = None
    idle_compact_min_tokens: int | None = Field(None, ge=1)
    # Issue #2287 (stage B): unattended-run retry options (bounds mirror the CLI)
    retry_watchdog: bool | None = None
    retry_watchdog_max_wait_ms: int | None = Field(None, ge=1)
    retry_watchdog_max_usage_limit_wait_ms: int | None = Field(None, ge=1)
    retry_watchdog_usage_limit_recheck_ms: int | None = Field(None, ge=60000, le=10800000)
    overloaded_retry_base_delay_ms: int | None = Field(None, ge=500, le=32000)
    overloaded_retry_max_delay_ms: int | None = Field(None, ge=32000, le=64000)
    enable_streaming_text: bool | None = None  # Issue #1486 — opt-in streaming text rendering
    # Non-secret direct env passthrough (issue #1396)
    extra_env: dict[str, str] | None = None
    # Automatic timestamp injection into user messages (issue #1779)
    inject_timestamps_enabled: bool | None = None
    timestamp_injection_frequency: str | None = None  # "every_message" | "once_per_day"
    timestamp_injection_timezone: str | None = None  # IANA tz name
    # Relay attachment (issue #2103); relay_handle is session-only and rejected on templates
    relay_id: str | None = None
    relay_footer_enabled: bool | None = None
    relay_footer_template: str | None = None
    relay_channel_policies: dict[str, dict[str, str]] | None = None
    provider_catalog_id: str | None = None
    provider_model_id: str | None = None
    # Per-tier model routing (issue #1469)
    provider_haiku_catalog_id: str | None = None
    provider_haiku_model_id: str | None = None
    provider_sonnet_catalog_id: str | None = None
    provider_sonnet_model_id: str | None = None
    provider_opus_catalog_id: str | None = None
    provider_opus_model_id: str | None = None
    provider_default_tier: str | None = None
    # Composable profiles (issue #1062)
    profile_ids: dict[str, str] | None = None
    # Issue #1230: full config dict (preferred over flat fields above)
    config: dict | None = None
    template_overrides: dict | None = None
    session_overrides: dict | None = None

    @field_validator("assigned_secrets")
    @classmethod
    def _reject_relay_secrets(cls, v):
        validate_assigned_secrets(v)  # issue #2103
        return v

    @field_validator("template_overrides", "session_overrides", mode="before")
    @classmethod
    def _reject_legacy_overrides(cls, v, info):
        if v is not None:
            raise ValueError(
                f"'{info.field_name}' is no longer accepted (issue #1230); "
                "set config fields directly in the request body"
            )
        return v


# Profile request models (issue #1062)
class ProfileCreateRequest(BaseModel):
    name: str
    area: str
    config: dict


class ProfileUpdateRequest(BaseModel):
    name: str | None = None
    config: dict | None = None


# MCP config request models (issue #676)
class McpConfigCreateRequest(BaseModel):
    name: str
    type: McpServerType
    command: str | None = None
    args: list[str] | None = None
    env: dict[str, str] | None = None
    url: str | None = None
    headers: dict[str, str] | None = None
    enabled: bool = True
    oauth_enabled: bool = False
    oauth_client_id: str | None = None
    oauth_client_secret: str | None = None
    oauth_resource: str | None = None
    oauth_callback_port: int | None = None
    shared_connection: bool = False
    oauth_custom_callback_path: str | None = None
    oauth_custom_callback_port: int | None = None
    oauth_additional_redirect_uris: list[str] | None = None
    user_agent: str | None = None


class McpConfigUpdateRequest(BaseModel):
    name: str | None = None
    type: str | None = None
    command: str | None = None
    args: list[str] | None = None
    env: dict[str, str] | None = None
    url: str | None = None
    headers: dict[str, str] | None = None
    enabled: bool | None = None
    oauth_enabled: bool | None = None
    oauth_client_id: str | None = None
    oauth_client_secret: str | None = None
    oauth_resource: str | None = None
    oauth_callback_port: int | None = None
    shared_connection: bool | None = None
    oauth_custom_callback_path: str | None = None
    oauth_custom_callback_port: int | None = None
    oauth_additional_redirect_uris: list[str] | None = None
    user_agent: str | None = None


class McpOAuthInitiateRequest(BaseModel):
    redirect_uri: str
    client_metadata_url: str | None = None


class McpOAuthImportAsSecretRequest(BaseModel):
    base_name: str
    replace: bool = False  # Issue #1387: in-place replacement for Reconnect flow


class McpConfigExportRequest(BaseModel):
    ids: list[str] | None = None  # If None, export all


class McpConfigImportRequest(BaseModel):
    servers: dict[str, dict]  # Named dict: {serverName: {type, command, ...}}
    dry_run: bool = True


# Hook config request models (issue #1629)


class HookEntryModel(BaseModel):
    id: str | None = None
    events: list[str] = []
    matcher: str | None = None
    enabled: bool = True
    type: Literal["command", "http"] = "command"
    command: str | None = None
    timeout: float | None = None
    url: str | None = None
    headers: dict[str, str] | None = None
    allowed_env_vars: list[str] | None = None
    on_failure: Literal["block"] | None = None


class HookConfigCreateRequest(BaseModel):
    name: str
    enabled: bool = True
    hooks: list[HookEntryModel] = []


class HookConfigUpdateRequest(BaseModel):
    name: str | None = None
    enabled: bool | None = None
    hooks: list[HookEntryModel] | None = None


class ClientDebugBufferRequest(BaseModel):
    """Frontend debug ring-buffer submission (issue #1931)."""
    session_id: str | None = None
    browser: dict = {}
    submitted_at: str
    reason: str
    events: list[dict] = []


# Proxy credential request models (issue #1053) — kept for backward compat during transition
class CredentialCreateRequest(BaseModel):
    name: str
    host_pattern: str
    header_name: str = "Authorization"
    value_format: str = "Bearer {value}"
    real_value: str
    delivery: dict


# Secrets request models (issue #827, extended by #1134)
class SecretCreateRequest(BaseModel):
    """Request to create a new secret (full schema + value)."""
    name: str
    type: str = "generic"
    target_hosts: list[str]
    value: str  # Write-only: stored in keyring, never returned
    inject_env: str | None = None
    inject_file: dict | None = None  # InjectFileSpec shape
    scrub: dict | None = None  # ScrubSpec shape
    # Issue #1134: typed-secret fields
    username: str | None = None      # basic_auth only: plaintext username metadata
    injection: dict | None = None    # api_key only: InjectionSpec shape
    refresh: dict | None = None      # oauth2 only: RefreshSpec shape


class SecretUpdateRequest(BaseModel):
    """Request to update secret metadata and/or value (all fields optional)."""
    type: str | None = None
    target_hosts: list[str] | None = None
    value: str | None = None  # Write-only: if provided, replaces existing value
    inject_env: str | None = None
    inject_file: dict | None = None
    scrub: dict | None = None
    # Issue #1134: typed-secret fields
    username: str | None = None
    injection: dict | None = None
    refresh: dict | None = None


# Standalone OAuth2 vault secret guided-authorization requests (issue #1871)
class SecretOAuthInitiateRequest(BaseModel):
    """Start the guided flow for a brand-new standalone oauth2 secret."""
    base_name: str
    authorization_endpoint: str
    token_endpoint: str
    client_id: str
    redirect_uri: str
    client_secret_secret_name: str | None = None
    scopes: list[str] | None = None
    custom_callback_path: str | None = None
    custom_callback_port: int | None = None
    resource: str | None = None  # RFC 8707 resource indicator (issue #2388)


class SecretOAuthReconnectInitiateRequest(BaseModel):
    """Start Reconnect for an existing guided-flow oauth2 secret."""
    authorization_endpoint: str
    token_endpoint: str
    client_id: str
    redirect_uri: str
    client_secret_secret_name: str | None = None
    scopes: list[str] | None = None
    custom_callback_path: str | None = None
    custom_callback_port: int | None = None
    resource: str | None = None  # RFC 8707 resource indicator (issue #2388)


class RelayMonitorPatchRequest(BaseModel):
    """Owner pause / resume of a relay monitor (issue #2103 3b-ii)."""

    paused: bool


class RelayChoice(BaseModel):
    """Answer to a relay permission prompt (issue #2103)."""

    policy: str | None = None  # blocked | read_only | ask | auto
    promote: bool = False  # ask_send: also set the channel to auto


class PermissionResponseRequest(BaseModel):
    decision: str
    apply_suggestions: bool = False
    clarification_message: str | None = None
    selected_suggestions: list | None = None
    updated_input: dict | None = None
    relay_choice: RelayChoice | None = None  # issue #2103


class ProviderModelEntryRequest(BaseModel):
    id: str
    litellm_model: str
    drop_params: bool = False
    context_window: int | None = None  # Issue #2288/#2417

    class Config:
        extra = "allow"


class ProviderCatalogEntryRequest(BaseModel):
    id: str
    provider_type: str
    litellm_params_template: dict[str, str] = Field(default_factory=dict)
    models: list[ProviderModelEntryRequest] = Field(default_factory=list)

    class Config:
        extra = "allow"  # forward-compat for new provider-specific fields


class ProviderFavoritesRequest(BaseModel):
    """Issue #2403: display-only favorites (stars) for the provider catalog."""
    providers: list[str] = Field(default_factory=list)
    models: dict[str, list[str]] = Field(default_factory=dict)


class FleetSnapshotRecordRequest(BaseModel):
    """Issue #2159 (stage 6c): merge newly-halted session ids into a project's
    persisted fleet snapshot — used by Stop Selected, which halts sessions
    individually rather than through the halt-all endpoint."""
    session_ids: list[str]
    processing_session_ids: list[str] = Field(default_factory=list)


class FleetSnapshotClearRequest(BaseModel):
    """Issue #2159 (stage 6c): remove specific session ids from a project's
    persisted fleet snapshot — used once each has been successfully
    resumed/started outside the bulk resume-all endpoint."""
    session_ids: list[str]


def _validate_additional_directories(dirs: list[str] | None, working_directory: str | None) -> list[str] | None:
    """Validate additional directories: absolute paths, no duplicates, not same as working_dir.
    Returns None (not []) when there are no valid entries so callers can distinguish
    'not set' from 'explicitly cleared' — both mean fall-through to template in cascade."""
    import os
    if not dirs:
        return None
    validated = []
    seen = set()
    for d in dirs:
        d = d.strip()
        if not d:
            continue
        if not os.path.isabs(d):
            raise ValueError(f"Directory must be an absolute path: {d}")
        normalized = os.path.normpath(d)
        if normalized in seen:
            continue
        if working_directory and normalized == os.path.normpath(working_directory):
            continue
        seen.add(normalized)
        validated.append(normalized)
    return validated or None


def _validate_new_additional_directory(
    directory: str, working_directory: str | None, existing_directories: list[str] | None
) -> str:
    """Validate a single directory to add to a *live* session (issue #1675).

    Mirrors the CLI's own register_repo_root constraint: the new directory must be
    an absolute path that is a strict subdirectory of the session's cwd or of an
    already-registered directory. Raises ValueError with a clear message so the
    REST layer can return 400 instead of surfacing a raw CLI control-response error.
    """
    import os
    directory = (directory or "").strip()
    if not directory:
        raise ValueError("Directory is required")
    if not os.path.isabs(directory):
        raise ValueError(f"Directory must be an absolute path: {directory}")

    normalized = os.path.normpath(directory)
    normalized_cwd = os.path.normpath(working_directory) if working_directory else None
    normalized_existing = [os.path.normpath(d) for d in (existing_directories or [])]

    if normalized == normalized_cwd or normalized in normalized_existing:
        raise ValueError(f"Directory is already registered for this session: {directory}")

    def _is_subdir(child: str, parent: str) -> bool:
        return child.startswith(parent.rstrip(os.sep) + os.sep)

    allowed_roots = ([normalized_cwd] if normalized_cwd else []) + normalized_existing
    if not any(_is_subdir(normalized, root) for root in allowed_roots):
        raise ValueError(
            "Directory must be a subdirectory of the session's working directory "
            f"or an already-registered directory: {directory}"
        )

    return normalized


# Relay request models (issue #2103)
class RelayCreateRequest(BaseModel):
    name: str
    adapter_type: str = "slack"
    oauth_client_id: str | None = None
    oauth_client_secret: str | None = None


class RelayUpdateRequest(BaseModel):
    name: str | None = None
    oauth_client_id: str | None = None
    oauth_client_secret: str | None = None
    inbound_enabled: bool | None = None
    # Relay-wide footer default (issue #2377); an explicit null clears, an absent key leaves it.
    default_footer_enabled: bool | None = None
    default_footer_template: str | None = None


class RelaySecretsRequest(BaseModel):
    user_token_secret: str | None = None  # NAME of an existing vault secret
    app_token_secret: str | None = None


class RelayOAuthInitiateRequest(BaseModel):
    redirect_uri: str


class RelayHandleRequest(BaseModel):
    handle: str


class RelayPolicyRequest(BaseModel):
    policy: str


class GlobalGroupNameRequest(BaseModel):
    """Create/rename a global group (issue #2550): trimmed, 1-100 chars."""
    name: str

    @field_validator("name")
    @classmethod
    def _validate_name(cls, v):
        return validate_group_name(v)


class GlobalGroupReorderRequest(BaseModel):
    group_ids: list[str]


class GlobalGroupMembersRequest(BaseModel):
    """Batch assign sessions to a global group; ``group_id`` null removes (issue #2550)."""
    session_ids: list[str] = Field(max_length=200)
    group_id: str | None = None


class GlobalGroupPromoteRequest(BaseModel):
    """Promote a project group to a global group (issue #2554). ``name`` (create only)
    overrides the project group's name, e.g. ``X (Project)`` after a name collision."""
    project_id: str
    project_group_id: str
    mode: Literal["create", "merge"]
    name: str | None = None

    @field_validator("name")
    @classmethod
    def _validate_name(cls, v):
        return None if v is None else validate_group_name(v)
