"""
SessionConfig - Bundled configuration for session/minion/template creation.

Groups configuration toggle parameters that were previously threaded
individually through create_session/create_template/create_minion call chains.
Identity and lifecycle params (session_id, name, role, etc.) remain as
direct function parameters.

Issue #713: Reduce parameter sprawl across session creation APIs.
"""

from pathlib import Path

from pydantic import BaseModel, Field, field_validator

from .output_schema import validate_output_schema
from .reach_config import validate_reach_config
from .relay.validation import validate_assigned_secrets, validate_relay_config


def validate_and_normalize_working_directory(
    path: str | None,
    default_path: str
) -> Path:
    """
    Validate and normalize working directory path.

    Args:
        path: User-provided path (may be None, relative, or absolute)
        default_path: Default path if none provided

    Returns:
        Absolute Path object

    Raises:
        ValueError: If path doesn't exist or is network path
    """
    if not path:
        return Path(default_path).resolve()

    path_obj = Path(path)

    # Convert relative to absolute
    if not path_obj.is_absolute():
        path_obj = path_obj.resolve()

    # Check if it exists
    if not path_obj.exists():
        raise ValueError(f"Working directory does not exist: {path_obj}")

    # Check if it's a directory (not file)
    if not path_obj.is_dir():
        raise ValueError(f"Working directory path is not a directory: {path_obj}")

    # Reject network paths (Windows UNC or mapped drives that don't exist)
    path_str = str(path_obj)
    if path_str.startswith('//') or path_str.startswith('\\\\'):
        raise ValueError(f"Network paths are not supported: {path_obj}")

    return path_obj


class SessionConfig(BaseModel):
    """Bundled configuration for session/minion/template creation.

    Groups configuration toggle parameters that were previously threaded
    individually through create_session/create_template/create_minion call chains.
    Identity and lifecycle params (session_id, name, role, etc.) remain as
    direct function parameters.
    """

    # Permission
    permission_mode: str = "acceptEdits"
    deny_unattended_permission_prompts: bool = False

    # Auto Mode classifier config (issue #1884)
    auto_mode_environment: list[str] | None = None
    auto_mode_allow: list[str] | None = None
    auto_mode_soft_deny: list[str] | None = None
    auto_mode_hard_deny: list[str] | None = None
    # Deliberately bool | None (not bool = False): AC4 requires distinguishing
    # "nobody configured this" from "explicitly set to False" across S->T->P.
    auto_mode_classify_all_shell: bool | None = None
    # Issue #2285: model for the client-side Auto Mode classifier
    # (CLAUDE_CODE_AUTO_MODE_MODEL). Plain model ID, or a LiteLLM catalog alias
    # "{catalog}--{model}". None = unset (var not emitted).
    auto_mode_classifier_model: str | None = None

    # Prompt
    system_prompt: str | None = None
    override_system_prompt: bool = False

    # Tools
    allowed_tools: list[str] | None = None
    disallowed_tools: list[str] | None = None
    # Issue #1905: CLI --restricted — strips Bash/code-exec tools + WebFetch,
    # ignores project/user settings files, confines file tools to the working
    # directory. Rejected outright by the CLI when combined with bypassPermissions.
    restricted_mode: bool = False
    # Issue #2722: True removes every built-in tool (SDK tools=[]); independent of
    # allowed_tools, which only pre-approves. None/False = today's behavior.
    disable_builtin_tools: bool | None = None
    # Issue #2722: JSON Schema (root object) sent as output_format; the result is stored
    # as structured_output on the result record. None = no structured output.
    output_schema: dict | None = None

    # Model
    model: str | None = None
    thinking_mode: str | None = None
    thinking_budget_tokens: int | None = None
    effort: str | None = None

    # Environment
    working_directory: str | None = None
    additional_directories: list[str] | None = None
    cli_path: str | None = None
    process_wrapper: str | None = None
    # None = default (user, project, local); [] = none (issue #2722).
    setting_sources: list[str] | None = None

    # Sandbox
    sandbox_enabled: bool = False
    sandbox_config: dict | None = None

    # Docker
    docker_enabled: bool = False
    docker_image: str | None = None
    docker_extra_mounts: list[str] | None = None
    docker_home_directory: str | None = None
    # Issue #1050: Proxy lifecycle management
    docker_proxy_enabled: bool = False        # Intent toggle: enable proxy sidecar
    docker_proxy_image: str | None = None     # Image override (None = use app config default)
    # Issue #827: Assigned secrets from vault + extra allowed domains
    assigned_secrets: list[str] | None = None  # Secret names from vault to inject at session start
    docker_proxy_allowlist_domains: list[str] | None = None  # Extra domains to allow through proxy

    # Features
    history_distillation_enabled: bool = True
    # Issue #2512: archive the session on clear, reset and delete (False = no archive kept)
    archive_on_reset_delete: bool = True
    auto_memory_mode: str = "claude"  # "claude" | "session" | "disabled"
    auto_memory_directory: str | None = None  # Custom directory for auto-memory when mode is "claude" (issue #906)
    # Issue #2010: controls CLAUDE_CODE_ENABLE_TASKS + CLAUDE_CODE_ENABLE_TODO_TOOLS together
    task_tools_mode: str = "default"  # "default" | "on" | "off"
    skill_creating_enabled: bool = False
    enable_streaming_text: bool = False  # Issue #1486 — opt-in streaming text rendering
    # Issue #1779: opt-in automatic timestamp injection into user messages
    inject_timestamps_enabled: bool = False
    timestamp_injection_frequency: str = "every_message"  # "every_message" | "once_per_day"
    timestamp_injection_timezone: str = "UTC"  # IANA tz name

    # Relay attachment (issue #2103). relay_handle is session-tier only; the policy dict is
    # merged per channel across tiers at call time (backend/relay/service.py), not replaced.
    relay_id: str | None = None
    relay_footer_enabled: bool | None = None
    relay_footer_template: str | None = None
    relay_channel_policies: dict[str, dict[str, str]] | None = None
    relay_handle: str | None = None

    # Agent reach (issue #2745): whom this agent can see and message, and who can see and message
    # it. None = the default (Project tree, siblings on / Anyone allowed); read live on every call.
    reach: str | None = None
    reach_include_siblings: bool | None = None
    reach_selected: dict[str, list[str]] | None = None
    reachable_by: str | None = None
    reachable_by_include_siblings: bool | None = None

    # Hooks (issue #1629)
    hook_ids: list[str] | None = None  # Global hook config IDs to attach, in order

    # MCP servers (issue #676)
    mcp_server_ids: list[str] | None = None  # Global MCP config IDs to attach
    enable_claudeai_mcp_servers: bool = True  # Toggle ENABLE_CLAUDEAI_MCP_SERVERS env var
    strict_mcp_config: bool = False  # Pass --strict-mcp-config to disable local .mcp.json
    bare_mode: bool = False  # Pass --bare to skip hooks, LSP, plugin sync, skill walks
    env_scrub_enabled: bool = False  # Issue #957: Strip credentials from subprocess envs
    # Issue #1998: dev-only raw SDK traffic capture for fixture building. Structurally
    # unavailable unless the Backend was started with --enable-session-recording — see
    # SessionCoordinator.start_session() and routers/sessions.py's config-save rejection.
    recording_enabled: bool = False
    # Issue #1669: CC 2.1.220 raised the CLI default from 1 to 3; WebUI restores 1
    # to avoid silently changing Legion hierarchy tracking behavior underneath it.
    max_subagent_spawn_depth: int = Field(default=1, ge=1, le=3)
    # Issue #2287 (stage A): opt-in CLI behavior options. None/False = nothing emitted.
    disable_web_fetch: bool | None = None  # CLAUDE_CODE_DISABLE_WEB_FETCH=1 when True
    disable_file_mentions: bool | None = None  # CLAUDE_CODE_DISABLE_FILE_MENTIONS=1 when True
    # Issue #2724: True keeps this session's turn text away from the summarizer (resolved live)
    summarizer_opt_out: bool | None = None
    # settings.json idleCompaction=false when True (kill switch only; never enables)
    disable_idle_compaction: bool | None = None
    # CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS (CLI clamps to >= 100000)
    idle_compact_min_tokens: int | None = Field(default=None, ge=1)
    # Issue #2287 (stage B): unattended-run retry options. Bounds mirror the CLI's accepted
    # ranges (CLI 2.1.309). None/False = nothing emitted.
    retry_watchdog: bool | None = None  # CLAUDE_CODE_RETRY_WATCHDOG=1 (master switch)
    retry_watchdog_max_wait_ms: int | None = Field(default=None, ge=1)
    retry_watchdog_max_usage_limit_wait_ms: int | None = Field(default=None, ge=1)
    retry_watchdog_usage_limit_recheck_ms: int | None = Field(
        default=None, ge=60000, le=10800000
    )
    overloaded_retry_base_delay_ms: int | None = Field(default=None, ge=500, le=32000)
    overloaded_retry_max_delay_ms: int | None = Field(default=None, ge=32000, le=64000)

    # Non-secret direct env passthrough (issue #1396)
    # Plain key=value pairs emitted as -e flags by claude-docker BEFORE delivery_envs,
    # so vault secrets win on key conflicts. No proxy substitution — keep secrets
    # in assigned_secrets / vault instead.
    extra_env: dict[str, str] | None = None

    # Template linkage (issue #1059)
    template_id: str | None = None

    # Provider catalog routing (issue #1427)
    provider_catalog_id: str | None = None
    provider_model_id: str | None = None

    # Per-tier model routing (issue #1469) — all 6 id fields + default required together
    provider_haiku_catalog_id: str | None = None
    provider_haiku_model_id: str | None = None
    provider_sonnet_catalog_id: str | None = None
    provider_sonnet_model_id: str | None = None
    provider_opus_catalog_id: str | None = None
    provider_opus_model_id: str | None = None
    provider_default_tier: str | None = None  # "haiku" | "sonnet" | "opus"

    @field_validator("assigned_secrets")
    @classmethod
    def _reject_relay_secrets(cls, v):
        validate_assigned_secrets(v)  # issue #2103: relay-* vault secrets are never assignable
        return v

    @field_validator("relay_footer_template", "relay_channel_policies", "relay_handle")
    @classmethod
    def _validate_relay_field(cls, v, info):
        # Issue #2103: bad values are rejected where entered (422 on create requests);
        # tier rules (relay_handle session-only) are enforced by the profile/template managers.
        validate_relay_config({info.field_name: v}, "session")
        return v

    @field_validator(
        "reach", "reach_include_siblings", "reach_selected",
        "reachable_by", "reachable_by_include_siblings",
    )
    @classmethod
    def _validate_reach_field(cls, v, info):
        validate_reach_config({info.field_name: v})
        return v

    @field_validator("output_schema")
    @classmethod
    def _validate_output_schema(cls, v):
        validate_output_schema(v)
        return v

    @field_validator("model", "auto_mode_classifier_model")
    @classmethod
    def _normalize_model(cls, v):
        if v is None:
            return None
        v = v.strip()
        return v or None


# Fields that exist on both MinionTemplate and SessionConfig (the mergeable set).
# Excludes identity fields (template_id, name, role, description, capabilities,
# profile_ids), lifecycle fields (created_at, updated_at),
# and session-only fields (working_directory).
CONFIG_FIELDS: set[str] = {
    "permission_mode", "deny_unattended_permission_prompts",
    "auto_mode_environment", "auto_mode_allow", "auto_mode_soft_deny",
    "auto_mode_hard_deny", "auto_mode_classify_all_shell",
    "auto_mode_classifier_model",
    "system_prompt", "override_system_prompt",
    "allowed_tools", "disallowed_tools", "restricted_mode",
    "disable_builtin_tools", "output_schema", "model",
    "thinking_mode", "thinking_budget_tokens", "effort",
    "additional_directories", "cli_path", "process_wrapper", "setting_sources",
    "sandbox_enabled", "sandbox_config",
    "docker_enabled", "docker_image", "docker_extra_mounts",
    "docker_home_directory", "docker_proxy_enabled", "docker_proxy_image",
    "assigned_secrets", "docker_proxy_allowlist_domains",
    "history_distillation_enabled", "archive_on_reset_delete",
    "auto_memory_mode", "auto_memory_directory",
    "task_tools_mode",
    "skill_creating_enabled", "enable_streaming_text",
    "inject_timestamps_enabled", "timestamp_injection_frequency", "timestamp_injection_timezone",
    "hook_ids",
    "mcp_server_ids", "enable_claudeai_mcp_servers", "strict_mcp_config",
    "bare_mode", "env_scrub_enabled", "recording_enabled", "max_subagent_spawn_depth", "extra_env",
    "disable_web_fetch", "disable_file_mentions", "disable_idle_compaction",
    "idle_compact_min_tokens", "summarizer_opt_out",
    "retry_watchdog", "retry_watchdog_max_wait_ms", "retry_watchdog_max_usage_limit_wait_ms",
    "retry_watchdog_usage_limit_recheck_ms", "overloaded_retry_base_delay_ms",
    "overloaded_retry_max_delay_ms",
    "provider_catalog_id", "provider_model_id",
    "provider_haiku_catalog_id", "provider_haiku_model_id",
    "provider_sonnet_catalog_id", "provider_sonnet_model_id",
    "provider_opus_catalog_id", "provider_opus_model_id",
    "provider_default_tier",
    "relay_id", "relay_footer_enabled", "relay_footer_template",
    "relay_channel_policies", "relay_handle",
    "reach", "reach_include_siblings", "reach_selected",
    "reachable_by", "reachable_by_include_siblings",
}

# Default values for all CONFIG_FIELDS — derived from a fresh SessionConfig instance.
# Used by migration helpers (Phase 3) and resolution chain (Phase 2).
DEFAULTS: dict = {k: v for k, v in SessionConfig().model_dump().items() if k in CONFIG_FIELDS}
