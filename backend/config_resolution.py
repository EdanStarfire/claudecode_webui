"""
Config Resolution

Resolves effective SessionConfig by merging profile defaults, template config,
and session config. Called at session start/restart so config changes take
effect on the next restart (not live to running sessions).

3-tier resolution chain (high to low priority):
  session.config > template.config > profile.config > field defaults
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING

from .reach_config import REACH_KEYS, validate_reach_config
from .session_config import CONFIG_FIELDS, SessionConfig
from .summarizer import is_system, lockdown_config
from .template_manager import TemplateManager

if TYPE_CHECKING:
    from .profile_manager import ProfileManager
    from .session_manager import SessionInfo

logger = logging.getLogger(__name__)

# 9 config areas — every field in CONFIG_FIELDS belongs to exactly one area.
PROFILE_AREAS: dict[str, set[str]] = {
    "model": {
        "model", "thinking_mode", "thinking_budget_tokens", "effort",
        "provider_catalog_id", "provider_model_id",
        "provider_haiku_catalog_id", "provider_haiku_model_id",
        "provider_sonnet_catalog_id", "provider_sonnet_model_id",
        "provider_opus_catalog_id", "provider_opus_model_id",
        "provider_default_tier",
    },
    "permissions": {
        "permission_mode", "deny_unattended_permission_prompts",
        "allowed_tools", "disallowed_tools",
        "additional_directories", "setting_sources", "disable_builtin_tools",
        "auto_mode_environment", "auto_mode_allow", "auto_mode_soft_deny",
        "auto_mode_hard_deny", "auto_mode_classify_all_shell",
        "auto_mode_classifier_model",
    },
    "system_prompt": {
        "system_prompt", "override_system_prompt",
    },
    "mcp": {
        "mcp_server_ids", "enable_claudeai_mcp_servers", "strict_mcp_config",
    },
    "hooks": {
        "hook_ids",
    },
    "isolation": {
        "cli_path", "process_wrapper", "sandbox_enabled", "sandbox_config",
        "docker_enabled", "docker_image", "docker_extra_mounts",
        "docker_home_directory", "docker_proxy_enabled", "docker_proxy_image",
        "docker_proxy_allowlist_domains",
        "bare_mode", "env_scrub_enabled", "restricted_mode",
        "assigned_secrets", "recording_enabled",
    },
    "features": {
        "history_distillation_enabled", "archive_on_reset_delete",
        "auto_memory_mode", "auto_memory_directory",
        "task_tools_mode", "output_schema",
        "skill_creating_enabled", "enable_streaming_text",
        "max_subagent_spawn_depth", "extra_env",
        "disable_web_fetch", "disable_file_mentions", "disable_idle_compaction",
        "idle_compact_min_tokens", "summarizer_opt_out",
        "retry_watchdog", "retry_watchdog_max_wait_ms", "retry_watchdog_max_usage_limit_wait_ms",
        "retry_watchdog_usage_limit_recheck_ms", "overloaded_retry_base_delay_ms",
        "overloaded_retry_max_delay_ms",
        "inject_timestamps_enabled", "timestamp_injection_frequency",
        "timestamp_injection_timezone",
    },
    # Issue #2103: relay attachment. relay_handle is session-tier only (rejected on profiles).
    "relay": {
        "relay_id", "relay_footer_enabled", "relay_footer_template",
        "relay_channel_policies", "relay_handle",
    },
    # Issue #2745: agent reach, read live on every call (never from the start-time snapshot).
    "reach": {
        "reach", "reach_include_siblings", "reach_selected",
        "reachable_by", "reachable_by_include_siblings",
    },
}

# The valid profile area keys, for validation without exposing field details.
PROFILE_AREA_KEYS = frozenset(PROFILE_AREAS.keys())

# Reverse lookup: field -> area name
FIELD_TO_AREA: dict[str, str] = {
    field: area
    for area, fields in PROFILE_AREAS.items()
    for field in fields
}

# Structural integrity check: union of all areas must exactly equal CONFIG_FIELDS.
assert set(FIELD_TO_AREA.keys()) == CONFIG_FIELDS, (
    f"PROFILE_AREAS union does not match CONFIG_FIELDS. "
    f"Missing from areas: {CONFIG_FIELDS - set(FIELD_TO_AREA.keys())}. "
    f"Extra in areas: {set(FIELD_TO_AREA.keys()) - CONFIG_FIELDS}"
)

# Fields that SessionConfig expects as list[str] but profiles may store as
# comma-separated strings (because TagInputWidget emits comma-separated values).
_LIST_FIELDS: frozenset[str] = frozenset({
    "allowed_tools", "disallowed_tools", "additional_directories",
    "setting_sources", "mcp_server_ids", "hook_ids", "docker_extra_mounts",
    "assigned_secrets", "docker_proxy_allowlist_domains",
    "auto_mode_environment", "auto_mode_allow", "auto_mode_soft_deny",
    "auto_mode_hard_deny",
})


def _coerce_list(value: object) -> object:
    """Convert a comma-separated string to a list for fields that require list[str]."""
    if isinstance(value, str):
        items = [s.strip() for s in value.split(",") if s.strip()]
        return items if items else None
    return value


async def _load_profile_cached(
    profile_id: str,
    profile_manager: ProfileManager | None,
    cache: dict[str, object],
) -> object:
    """Fetch a profile, using *cache* to avoid repeated lookups within one resolution."""
    if profile_id not in cache:
        if profile_manager:
            cache[profile_id] = await profile_manager.get_profile(profile_id)
        else:
            cache[profile_id] = None
    return cache[profile_id]


async def layered_config(
    session_info: SessionInfo,
    template_manager: TemplateManager,
    profile_manager: ProfileManager | None = None,
) -> dict:
    """The cascade as a plain dict: profile values, then template.config, then session.config.

    Only CONFIG_FIELDS keys, no defaults, no validation (issue #2745 reads single fields live).
    """
    config_data: dict = {}

    # Layer 1: profile values + template.config (if template linked)
    if session_info.template_id:
        template = await template_manager.get_template(session_info.template_id)
        if template:
            profile_cache: dict = {}
            for _area, profile_id in (template.profile_ids or {}).items():
                profile = await _load_profile_cached(profile_id, profile_manager, profile_cache)
                if profile:
                    for k, v in (profile.config or {}).items():
                        if k in CONFIG_FIELDS:
                            config_data[k] = _coerce_list(v) if k in _LIST_FIELDS else v
            for k, v in (template.config or {}).items():
                if k in CONFIG_FIELDS:
                    config_data[k] = v

    # Layer 2: session.config (highest priority)
    for k, v in (session_info.config or {}).items():
        if k in CONFIG_FIELDS:
            config_data[k] = v
    return config_data


async def resolve_effective_config(
    session_info: SessionInfo,
    template_manager: TemplateManager,
    profile_manager: ProfileManager | None = None,
) -> SessionConfig:
    """Build effective SessionConfig from the 3-tier resolution chain.

    Priority (high to low):
      session.config > template.config > profile.config > field defaults

    Called in start_session() — config takes effect at the next session start/restart.
    Template updates between restarts are invisible to running sessions.

    Args:
        session_info: Session state (template_id, config dict).
        template_manager: Used to fetch the linked template.
        profile_manager: Optional; enables profile resolution from template.profile_ids.
    """
    config_data = await layered_config(session_info, template_manager, profile_manager)

    # Relay policies are read live per call by RelayService (never from this start-time snapshot),
    # which also tolerates legacy flat dicts and dangling relay ids. Keep them out of the snapshot so
    # SessionConfig's write-path validation cannot fail a session start on stored data.
    config_data.pop("relay_channel_policies", None)
    # Issue #2745: an unreadable stored reach value must not fail a session start; the reach
    # service reads these fields live and treats them as unresolvable (strict defaults).
    try:
        validate_reach_config(config_data)
    except ValueError:
        for key in REACH_KEYS:
            config_data.pop(key, None)

    # Filter orphaned keys (fields removed from CONFIG_FIELDS in a future release)
    known = {k: v for k, v in config_data.items() if k in CONFIG_FIELDS}
    known["template_id"] = session_info.template_id
    effective = SessionConfig(**known)
    if is_system(session_info):
        # Issue #2723: every consumer (launch, archive, distillation, the settings view) sees the
        # lockdown, applied after the cascade so no tier can lift it.
        effective = lockdown_config(effective)
    return effective


async def archive_on_reset_delete_enabled(
    session_info: SessionInfo,
    template_manager: TemplateManager,
    profile_manager: ProfileManager | None = None,
) -> bool:
    """Live effective value of ``archive_on_reset_delete`` (issue #2512).

    Evaluated at the moment of a clear / reset / delete, never from a start-time
    snapshot. Fails open: if resolution raises, the session is archived (today's behavior).
    """
    try:
        return (
            await resolve_effective_config(session_info, template_manager, profile_manager)
        ).archive_on_reset_delete is not False
    except Exception:
        logger.warning(
            "archive_on_reset_delete resolution failed for session %s; archiving",
            getattr(session_info, "session_id", "?"), exc_info=True,
        )
        return True


async def resolve_template_config(
    template,
    profile_manager: ProfileManager | None = None,
) -> dict:
    """Resolve template + profile values without session overrides.

    Returns a dict of config field -> value for use in the minion spawn path.
    Shared helper between session-start and minion-spawn code paths.

    Priority (high to low): template.config > profile.config > field defaults
    """
    profile_cache: dict = {}
    config_data: dict = {}
    template_profile_ids = template.profile_ids or {}

    for _area, profile_id in template_profile_ids.items():
        profile = await _load_profile_cached(profile_id, profile_manager, profile_cache)
        if profile:
            for k, v in (profile.config or {}).items():
                if k in CONFIG_FIELDS:
                    config_data[k] = _coerce_list(v) if k in _LIST_FIELDS else v

    for k, v in (template.config or {}).items():
        if k in CONFIG_FIELDS:
            config_data[k] = v

    return config_data


# Issue #1660: MCP config fields that the spawn path snapshots into session.config.
# These are the only fields subject to stale-snapshot pruning.
_MCP_INHERITABLE_FIELDS = ("mcp_server_ids", "enable_claudeai_mcp_servers", "strict_mcp_config")


def _mcp_field_equal(field: str, a, b) -> bool:
    """Compare an MCP config field value, treating mcp_server_ids order-insensitively.

    None and [] are treated as distinct: None means "inherit from chain", [] means
    "explicitly no servers". Only a list-vs-list comparison uses set equality.
    """
    if field == "mcp_server_ids":
        if (a is None) != (b is None):
            return False
        return set(a or []) == set(b or [])
    return a == b
