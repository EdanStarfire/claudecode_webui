"""
Session Management for Claude Code WebUI

Handles session lifecycle, state persistence, and coordination between
SDK interactions and web interface.
"""

import asyncio
import gc
import json
import logging
import os
import shutil
import subprocess
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from shared.logging_config import get_logger

from .hierarchy_links import cross_project_children
from .models.messages import CURRENT_MESSAGE_SCHEMA_VERSION, LegacyMessageFormatError
from .models.permission_mode import PermissionMode
from .reach_config import validate_reach_config
from .relay.policy import diff_policies, normalize_policies
from .relay.validation import validate_relay_config
from .session_config import CONFIG_FIELDS, DEFAULTS, SessionConfig
from .session_lifecycle import (  # noqa: F401 — re-exported; see module docstring below
    AUTO_START_STATES,
    RUNNABLE_STATES,
    STARTABLE_STATES,
    STOPPED_STATES,
    LifecycleEvent,
    SessionState,
    is_errored,
    is_not_terminated,
    is_terminating,
    transition,
    transition_processing,
)
from .setting_sources_migration import migrate_empty_setting_sources
from .slug_utils import slugify_name
from .template_manager import TemplateManager

# Get specialized logger for session manager actions
session_logger = get_logger('session_manager', category='SESSION_MANAGER')
# Keep standard logger for errors
logger = logging.getLogger(__name__)



# Default model for new sessions
DEFAULT_MODEL = "sonnet"

# Issue #2159 (epic #1990 stage 6a): SessionState and its groupings now live in
# session_lifecycle.py — the one module owning lifecycle state. Re-exported here
# (imported above) so the ~30 existing `from .session_manager import SessionState`
# call sites across routers/legion/tests keep working unchanged; 6b migrates the
# callers that need the new predicates to import them from session_lifecycle
# directly, but nothing requires every importer to move for 6a/6b to be correct.


@dataclass
class SessionInfo:
    """Session metadata and state information (all sessions are minions - issue #349).

    Identity/lifecycle fields stay flat. All CONFIG_FIELDS live in the `config` dict,
    which is the session's layer in the 3-tier resolution chain:
      profile.config → template.config → session.config
    """
    session_id: str
    state: SessionState
    created_at: datetime
    updated_at: datetime
    # Issue #2259: set when the session transitions to TERMINATED, so the
    # hierarchy view can show "Disposed Xm ago" instead of "No activity yet".
    disposed_at: datetime | None = None
    # Issue #2584: when `state` last really changed (unrelated writes bump updated_at, so it
    # cannot tell how long a session has been TERMINATING). None in old files: use updated_at.
    state_changed_at: datetime | None = None
    working_directory: str | None = None
    # Live runtime permission mode (distinct from config["permission_mode"])
    current_permission_mode: str = "acceptEdits"
    initial_permission_mode: str | None = None
    # Live runtime model (distinct from config["model"]) - issue #1673
    current_model: str | None = None
    initial_model: str | None = None
    # Issue #2333: runtime-only reasons why a saved model-related change needs a restart.
    # Serialized in the session payload, but stripped from state.json and cleared on (re)start.
    restart_required: list[str] = field(default_factory=list)
    # Issue #2103 (ui 2b): runtime-only relay summary {relay_id, adapter_type, handle,
    # policy_count} or None; computed in memory by RelayService.refresh_summary, never persisted.
    relay_summary: dict | None = None
    error_message: str | None = None
    # Structured ResultError fields (issue #1902) — additive, mirror error_message
    error_subtype: str | None = None
    error_terminal_reason: str | None = None
    error_api_error_status: int | None = None
    error_list: list[str] | None = None
    claude_code_session_id: str | None = None
    is_processing: bool = False
    name: str | None = None
    sdk_generated_name: str | None = None  # AI-generated title from SDK (issue #904)
    slug: str | None = None  # Slugified name for MCP tool lookups (issue #546)
    order: int | None = None
    project_id: str | None = None

    # Multi-agent fields (universal Legion capabilities - issue #313)
    # Note: is_minion field removed in issue #349 - all sessions are minions
    role: str | None = None  # Minion role description
    is_overseer: bool = False  # True if has spawned children
    overseer_level: int = 0  # 0=user-created, 1=child, 2=grandchild
    parent_overseer_id: str | None = None  # None if user-created
    child_minion_ids: list[str] = None  # Child minion session IDs
    capabilities: list[str] = None  # Capability tags for discovery
    expertise_score: float = 0.5  # Expertise level (0.0-1.0, default 0.5 for MVP)
    can_spawn_minions: bool = True  # If False, Legion MCP tools not attached (leaf minion)

    # Latest message tracking (issue #291) - for hierarchy view visibility
    latest_message: str | None = None  # Last user/assistant/system message (truncated to 200 chars)
    latest_message_type: str | None = None  # "user", "assistant", "system"
    latest_message_time: datetime | None = None  # When the message was received

    # Ephemeral session support (issue #578)
    is_ephemeral: bool = False  # True for temporary sessions created by ephemeral schedules
    # Issue #2723: ``"summarizer"`` for a session of the hidden summarizer project. Its own marker
    # (the session is also ephemeral, which keeps it out of the fleet views); None otherwise.
    system_kind: str | None = None

    # Message queue configuration (issue #500)
    queue_config: dict | None = None  # {max_queue_size, min_wait_seconds, min_idle_seconds, default_reset_session}
    queue_paused: bool = False  # If True, queue processor skips delivery

    # Template linkage (issue #1059)
    template_id: str | None = None

    # Agent-registered persistent links (issue #1530)
    links: list[dict] = field(default_factory=list)

    # Unified config dict — replaces flat CONFIG_FIELDS + session_overrides (issue #1230).
    # All mergeable configuration (permission_mode, allowed_tools, model, docker_*, etc.)
    # lives here. Resolution chain: profile.config → template.config → session.config.
    config: dict[str, Any] = field(default_factory=dict)

    # Watchdog activity tracking (issue #1130) — in-memory only on hot path
    last_activity_at: datetime | None = None
    # Issue #2681: the running turn as the At a Glance status line shows it (runtime only, never persisted
    # or in the payload): when it started, what started it (kind + sender/schedule name) and the tool in use.
    processing_since: datetime | None = None
    turn_started_by: str | None = None
    turn_started_by_name: str | None = None
    turn_activity: str | None = None

    # Time of the last stored result message: the "last completion" fact (labels, analytics); never
    # decides unread.
    last_completion_at: datetime | None = None

    # Read state (issues #2488, #2489): finished_turn_count = ResultMessages stored;
    # read_up_to = highest finished turn the owner has seen (0 <= read_up_to <= count).
    # None = not initialised yet: the ABSENCE of the key in state.json is the marker.
    # read_through_at = when the owner last read up to the newest finished turn (None = never /
    # after Mark unread); informational, feeds the turn panel's "Since you last looked" boundary.
    finished_turn_count: int | None = None
    read_up_to: int | None = None
    read_through_at: datetime | None = None
    # Issue #2550: optional global group (definitions in data/global_groups.json). A dangling id
    # reads as ungrouped. Never feeds notification/unread logic.
    global_group_id: str | None = None
    # Run of the session: 1 + the number of owner resets (follow-up history records it next to the
    # turn, since turn numbers restart after a reset). None = a pre-existing session not yet
    # counted; the coordinator initialises it once from the audit reset rows.
    run_number: int | None = None
    last_counted_result_id: str | None = None  # record id of the last counted result (dedupe)
    # Issue #2630: when the session last entered ERROR (None = unknown, e.g. a pre-upgrade ERROR)
    # and the headline of its latest finished turn {text, rule, finished_at, turn, result_id}.
    # Persisted, but kept out of the public session payload (served by /api/attention).
    error_at: datetime | None = None
    finished_headline: dict[str, Any] | None = None

    # Issue #2745: limits a session inherits from the agents that created it, oldest first. Each is
    # the creator's Reach when it spawned: {anchor_id, project_id, reach, include_siblings, selected}.
    # Every call is checked against the session's own Reach AND each limit; only the owner clears them.
    reach_ceilings: list[dict[str, Any]] = field(default_factory=list)
    # Issue #2745: {sender_id: time of the sender's latest message}: who this session may answer even
    # when they are outside its Reach. Ends on reset, delete, 7 days, or when the sender loses Reach.
    reply_grants: dict[str, float] = field(default_factory=dict)

    # Per-session token for secrets resolve endpoint (issue #827)
    # Generated at start_session(), cleared at terminate_session()
    secret_fetch_token: str | None = None

    # Issue #1134: placeholder→secret_name map, populated at start_session().
    # Keys are placeholder strings (e.g. "CC_SECRET_github-token_a1b2c3d4"),
    # values are vault secret names.  None means not yet populated.
    secret_placeholders: dict[str, str] | None = None

    # Issue #1779: date (ISO, in the configured injection timezone) the timestamp
    # was last injected into a user message, for "once_per_day" frequency tracking.
    # Runtime state, not part of the resolved config (config dict).
    last_timestamp_injection_date: str | None = None

    # Issue #2084 (stage 3-B, §7): 0 = legacy/unknown shape (correct default for every
    # session that predates this field); >= CURRENT_MESSAGE_SCHEMA_VERSION means every
    # message this session's writers produce is already a canonical MessageRecord, so
    # readers can skip the legacy-shape conversion fast path entirely for it.
    message_schema_version: int = 0

    # Issue #2084 (stage 3-C, §4): background/on-demand migration bookkeeping, deliberately
    # separate from message_schema_version — "what shape is the data" vs "where is the
    # migration process" are different axes. None means never touched (every session that
    # was canonical from creation, or hasn't been picked up by migration yet). Shape when
    # present: {"state": "pending"|"in_progress"|"completed"|"quarantined",
    # "started_at": <iso>, "completed_at": <iso>|None, "error": <str>|None,
    # "materialized_tool_calls": <int>}.
    message_migration_status: dict[str, Any] | None = None

    def clear_turn_runtime(self) -> None:
        """Issue #2681: forget the running turn's start, trigger and activity label."""
        self.processing_since = None
        self.turn_started_by = None
        self.turn_started_by_name = None
        self.turn_activity = None

    def __post_init__(self):
        if self.secret_placeholders is None:
            self.secret_placeholders = {}
        if self.child_minion_ids is None:
            self.child_minion_ids = []
        if self.capabilities is None:
            self.capabilities = []
        if self.config is None:
            self.config = {}

    def to_dict(self) -> dict[str, Any]:
        """Public dict for API responses and UI events (never carries the fetch token)."""
        data = self.to_state_dict()
        data.pop("secret_fetch_token", None)
        data.pop("error_at", None)  # issue #2630: attention data only
        data.pop("finished_headline", None)
        data.pop("reach_ceilings", None)  # issue #2745: served by GET /api/sessions/{id}/reach
        data.pop("reply_grants", None)
        return data

    def to_state_dict(self) -> dict[str, Any]:
        """Full dict for ``state.json`` persistence, including the secrets fetch token."""
        return {
            "can_spawn_minions": self.can_spawn_minions,
            "capabilities": self.capabilities,
            "child_minion_ids": self.child_minion_ids,
            "claude_code_session_id": self.claude_code_session_id,
            "config": self.config,
            "created_at": self.created_at.isoformat(),
            "current_model": self.current_model,
            "current_permission_mode": self.current_permission_mode,
            "disposed_at": self.disposed_at.isoformat() if self.disposed_at else None,
            "error_at": self.error_at.isoformat() if self.error_at else None,
            "error_message": self.error_message,
            "error_subtype": self.error_subtype,
            "error_terminal_reason": self.error_terminal_reason,
            "error_api_error_status": self.error_api_error_status,
            "error_list": self.error_list,
            "expertise_score": self.expertise_score,
            "finished_headline": self.finished_headline,
            "finished_turn_count": self.finished_turn_count,
            "global_group_id": self.global_group_id,
            "initial_model": self.initial_model,
            "initial_permission_mode": self.initial_permission_mode,
            "is_ephemeral": self.is_ephemeral,
            "is_overseer": self.is_overseer,
            "is_processing": self.is_processing,
            "system_kind": self.system_kind,
            "last_activity_at": self.last_activity_at.isoformat() if self.last_activity_at else None,
            "last_counted_result_id": self.last_counted_result_id,
            "last_completion_at": self.last_completion_at.isoformat() if self.last_completion_at else None,
            "last_timestamp_injection_date": self.last_timestamp_injection_date,
            "latest_message": self.latest_message,
            "latest_message_time": self.latest_message_time.isoformat() if self.latest_message_time else None,
            "latest_message_type": self.latest_message_type,
            "links": self.links,
            "message_schema_version": self.message_schema_version,
            "message_migration_status": self.message_migration_status,
            "name": self.name,
            "order": self.order,
            "overseer_level": self.overseer_level,
            "parent_overseer_id": self.parent_overseer_id,
            "project_id": self.project_id,
            "queue_config": self.queue_config,
            "queue_paused": self.queue_paused,
            "reach_ceilings": self.reach_ceilings,
            "reply_grants": self.reply_grants,
            "read_through_at": self.read_through_at.isoformat() if self.read_through_at else None,
            "read_up_to": self.read_up_to,
            "relay_summary": self.relay_summary,
            "restart_required": list(self.restart_required),
            "role": self.role,
            "sdk_generated_name": self.sdk_generated_name,
            "secret_fetch_token": self.secret_fetch_token,
            "secret_placeholders": self.secret_placeholders,
            "session_id": self.session_id,
            "slug": self.slug,
            "run_number": self.run_number,
            "state": self.state.value,
            "state_changed_at": self.state_changed_at.isoformat() if self.state_changed_at else None,
            "template_id": self.template_id,
            "unread": is_unread(self.finished_turn_count, self.read_up_to),  # derived, never persisted
            "updated_at": self.updated_at.isoformat(),
            "working_directory": self.working_directory,
        }

    def init_read_state(self) -> None:
        """Initialise a session that has no counters (created before #2488, never loaded since).

        Counts one finished turn when a completion exists (history is not scanned) and marks it read.
        """
        count = 1 if self.last_completion_at else 0
        self.finished_turn_count = count
        self.read_up_to = count
        self.read_through_at = self.last_completion_at

    def clamp_read_state(self) -> bool:
        """Enforce 0 <= read_up_to <= finished_turn_count. Returns True when something changed."""
        if self.finished_turn_count is None:
            return False
        count = max(0, int(self.finished_turn_count))
        read = count if self.read_up_to is None else min(max(0, int(self.read_up_to)), count)
        changed = (count, read) != (self.finished_turn_count, self.read_up_to)
        self.finished_turn_count, self.read_up_to = count, read
        return changed

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "SessionInfo":
        """Create from dictionary loaded from JSON.

        Expects the post-#1230 shape with a top-level ``config`` dict.
        Legacy (flat-field) data must be migrated by ``_migrate_session_to_config_dict``
        in session_manager.py before this method is called.
        """
        data = dict(data)
        data["state"] = SessionState(data["state"])
        data["created_at"] = datetime.fromisoformat(data["created_at"])
        data["updated_at"] = datetime.fromisoformat(data["updated_at"])
        if data.get("disposed_at"):
            data["disposed_at"] = datetime.fromisoformat(data["disposed_at"])
        if data.get("state_changed_at"):
            data["state_changed_at"] = datetime.fromisoformat(data["state_changed_at"])
        if data.get("latest_message_time"):
            data["latest_message_time"] = datetime.fromisoformat(data["latest_message_time"])
        if data.get("last_activity_at"):
            data["last_activity_at"] = datetime.fromisoformat(data["last_activity_at"])
        if data.get("last_completion_at"):
            data["last_completion_at"] = datetime.fromisoformat(data["last_completion_at"])
        # Issue #2489: the legacy last_viewed_at seeds read_through_at once (same boundary), then is dropped.
        legacy_viewed = data.pop("last_viewed_at", None)
        if "read_through_at" not in data:
            data["read_through_at"] = legacy_viewed
        if data.get("read_through_at"):
            try:
                data["read_through_at"] = datetime.fromisoformat(data["read_through_at"])
            except (TypeError, ValueError):
                data["read_through_at"] = None
        if data.get("error_at"):
            try:
                data["error_at"] = datetime.fromisoformat(data["error_at"])
            except (TypeError, ValueError):
                data["error_at"] = None
        if not isinstance(data.get("finished_headline"), dict):
            data["finished_headline"] = None

        # Issue #349: Silently ignore deprecated is_minion field from old data
        data.pop("is_minion", None)
        # Issue #546: Derive slug from name if missing (backward compat)
        if not data.get("slug"):
            name = data.get("name")
            if name:
                data["slug"] = slugify_name(name)

        data.setdefault("disposed_at", None)
        data.setdefault("state_changed_at", None)
        data.setdefault("initial_permission_mode", data.get("current_permission_mode", "acceptEdits"))
        data.setdefault("current_model", data.get("config", {}).get("model"))
        data.setdefault("initial_model", data.get("current_model"))
        data.setdefault("sdk_generated_name", None)
        data.setdefault("overseer_level", 0)
        data.setdefault("expertise_score", 0.5)
        data.setdefault("can_spawn_minions", True)
        data.setdefault("latest_message", None)
        data.setdefault("latest_message_type", None)
        data.setdefault("latest_message_time", None)
        data.setdefault("is_ephemeral", False)
        data.setdefault("system_kind", None)
        data.setdefault("queue_config", None)
        data.setdefault("queue_paused", False)
        data.setdefault("template_id", None)
        data.setdefault("last_activity_at", None)
        data.setdefault("last_completion_at", None)
        data.setdefault("read_through_at", None)
        # Issue #2488: leave the counters None when absent; absence is the migration marker.
        for _k in ("finished_turn_count", "read_up_to"):
            if isinstance(data.get(_k), bool) or not isinstance(data.get(_k), int | type(None)):
                data[_k] = None
        data.setdefault("finished_turn_count", None)
        data.setdefault("read_up_to", None)
        _run = data.get("run_number")
        if isinstance(_run, bool) or not isinstance(_run, int) or _run < 1:
            data["run_number"] = None
        data.setdefault("last_counted_result_id", None)
        data.setdefault("global_group_id", None)
        data.setdefault("secret_fetch_token", None)
        data.setdefault("secret_placeholders", None)
        data.setdefault("config", {})
        data.setdefault("links", [])
        data.setdefault("last_timestamp_injection_date", None)
        data.setdefault("message_schema_version", 0)
        data.setdefault("message_migration_status", None)
        data.setdefault("error_subtype", None)
        data.setdefault("error_terminal_reason", None)
        data.setdefault("error_api_error_status", None)
        data.setdefault("error_list", None)
        data.setdefault("error_at", None)
        data.setdefault("finished_headline", None)

        # Drop any keys not in the post-#1230 schema (legacy flat CONFIG_FIELDS
        # and session_overrides are removed by migration before from_dict is called).
        known = {
            "session_id", "state", "created_at", "updated_at", "disposed_at", "state_changed_at", "working_directory",
            "current_permission_mode", "initial_permission_mode",
            "current_model", "initial_model", "error_message",
            "error_subtype", "error_terminal_reason", "error_api_error_status", "error_list",
            "claude_code_session_id", "is_processing", "name", "sdk_generated_name",
            "slug", "order", "project_id", "role", "is_overseer", "overseer_level",
            "parent_overseer_id", "child_minion_ids", "capabilities", "expertise_score",
            "can_spawn_minions", "latest_message", "latest_message_type",
            "latest_message_time", "is_ephemeral", "system_kind", "queue_config", "queue_paused",
            "template_id", "config", "last_activity_at", "last_completion_at",
            "read_through_at", "secret_fetch_token", "secret_placeholders",
            "links", "last_timestamp_injection_date", "message_schema_version",
            "message_migration_status", "finished_turn_count", "read_up_to",
            "last_counted_result_id", "global_group_id", "error_at", "finished_headline",
            "run_number",
        }
        for k in list(data.keys()):
            if k not in known:
                data.pop(k)

        return cls(**data)


def is_unread(finished_turn_count: int | None, read_up_to: int | None) -> bool:
    """Issue #2488: the single unread rule (counter vs read-up-to, no clocks)."""
    if finished_turn_count is None or read_up_to is None:
        return False
    return finished_turn_count > read_up_to


def _migrate_session_to_config_dict(raw: dict) -> tuple[dict, bool]:
    """Promote pre-1230 flat CONFIG_FIELDS + session_overrides into a ``config`` dict.

    For template-linked sessions: drop stale flat fields without promotion (they
    were stale-by-design under #1059). Promote ``session_overrides`` entries.

    For non-template-linked legacy sessions: promote non-default flat fields
    (this was the only place the user could express config). Equivalent to the
    legacy ``_config_from_session_info`` chain made explicit at storage time.

    Returns (migrated_raw, changed). Idempotent.
    """
    if "config" in raw:
        return raw, False

    from .session_config import CONFIG_FIELDS, DEFAULTS

    raw = dict(raw)
    config: dict = {}
    template_linked = bool(raw.get("template_id"))

    if template_linked:
        # Drop flat CONFIG_FIELDs without promotion; they were stale-by-design.
        for field_name in list(CONFIG_FIELDS):
            raw.pop(field_name, None)
        # Also drop legacy system_prompt flat field
        raw.pop("system_prompt", None)
        # Promote session_overrides entries.
        for k, v in (raw.pop("session_overrides", None) or {}).items():
            if k in CONFIG_FIELDS:
                config[k] = v
    else:
        # Legacy non-template session: flat fields ARE the user's config.
        for field_name in list(CONFIG_FIELDS):
            if field_name not in raw:
                continue
            value = raw.pop(field_name)
            if value is None:
                continue
            if value == DEFAULTS.get(field_name):
                continue
            config[field_name] = value
        # Handle legacy system_prompt flat field
        if "system_prompt" in raw:
            sp = raw.pop("system_prompt")
            if sp:
                config["system_prompt"] = sp
        # session_overrides on legacy sessions should be empty, but handle safely.
        for k, v in (raw.pop("session_overrides", None) or {}).items():
            if k in CONFIG_FIELDS:
                config[k] = v

    # Handle common legacy field migrations that may appear in raw data
    raw.pop("override_system_prompt", None)  # now in config if set

    # Adapt current_permission_mode to config["permission_mode"] for non-template sessions
    # (only when it hasn't already been promoted from flat CONFIG_FIELDS above)
    if not template_linked and "permission_mode" not in config:
        cpm = raw.get("current_permission_mode")
        if cpm and cpm != DEFAULTS.get("permission_mode"):
            config["permission_mode"] = cpm

    raw["config"] = config
    return raw, True


class SessionManager:
    """Manages Claude Code session lifecycle and persistence"""

    def __init__(self, data_dir: Path):
        self.data_dir = data_dir
        self.sessions_dir = self.data_dir / "sessions"
        self._active_sessions: dict[str, SessionInfo] = {}
        self._session_locks: dict[str, asyncio.Lock] = {}
        self._quiet_turn_sessions: set[str] = set()  # issue #2616, see note_turn_origin
        self._state_change_callbacks: list[Callable] = []
        # Issue #2159: metadata-only updates (name, model, permission_mode,
        # allowed_tools, order, unread tracking, the generic update_session(), etc.)
        # fire this SEPARATE callback list instead of _state_change_callbacks — the
        # SessionState itself never changes for these, so they no longer masquerade
        # as a "state_change" event (see shared/event_registry.py's
        # session_metadata_updated entry).
        self._metadata_change_callbacks: list[Callable] = []
        # Issue #2355: sync callbacks (session_id, changes, source, extra) for every audited
        # relay-policy write; they must only schedule work, never block or raise.
        self._policy_change_callbacks: list[Callable] = []
        self._policy_sole_relay_id: Callable[[], str | None] | None = None
        # sessions created from a template: their first config replacement is the create-time
        # override pass, audited as source=config with nothing before it
        self._awaiting_override_pass: set[str] = set()
        # Sessions whose terminate sequence is running in this process (the launcher's SDK
        # teardown included). A TERMINATING session not in this set is stale (interrupted).
        self._terminate_in_flight: set[str] = set()
        # Issue #2184 (epic #1990 stage 6 residuals): is_processing-only updates fire
        # this SEPARATE callback list instead of _state_change_callbacks — the
        # SessionState itself never changes for a turn start/end, so it no longer
        # masquerades as a "state_change" event (the AC1/AC5 double-emission bug this
        # stage fixes).
        self._processing_change_callbacks: list[Callable] = []
        # Issue #2184: fired once per logical lifecycle action (start/restart/reset/
        # pause/resume/terminate) alongside (not instead of) the state_change emission —
        # consumed by SessionCoordinator to drive SessionRecorder.record_lifecycle(),
        # replacing the manual call sites previously duplicated across this file's
        # callers (session_coordinator.py, permission_service.py).
        self._lifecycle_record_callbacks: list[Callable] = []
        # Issue #2639: (session_id, marked_unread, is_ephemeral) after each counted finished turn.
        self._completion_callbacks: list[Callable] = []
        # Issue #2111: session IDs that could plausibly have a dangling non-terminal
        # tool call left by a crash — sessions this boot's _load_existing_sessions()
        # reset from RUNNABLE_STATES/PAUSED (the post-reset state alone can't
        # distinguish "just reset this boot" from "already was CREATED/TERMINATED
        # before boot"), plus any session already sitting in ERROR (reachable only
        # while the process was live, and whose mark_session_tools_interrupted()
        # cleanup write is fire-and-forget — it may not have landed before a
        # subsequent crash). Exposed so SessionCoordinator can scan exactly these for
        # crash-orphaned tool calls.
        self._sessions_needing_tool_repair_scan: list[str] = []

    @staticmethod
    def _windows_rmtree_fallback(path: Path) -> subprocess.CompletedProcess:
        """Synchronous Windows rmdir fallback for a directory shutil.rmtree() failed on.

        Issue #1942: gc.collect() here is reactive (only reached after a real
        shutil.rmtree() failure), so it's kept — but run via asyncio.to_thread() by
        callers to avoid blocking the event loop.
        """
        gc.collect()
        time.sleep(0.5)
        return subprocess.run(
            ['rmdir', '/s', '/q', str(path)],
            shell=True,
            capture_output=True,
            text=True
        )

    async def initialize(self):
        """Initialize session manager and load existing sessions"""
        try:
            self.data_dir.mkdir(exist_ok=True)
            self.sessions_dir.mkdir(exist_ok=True)
            # Issue #2722: before anything loads, so [] ("no sources") only ever means a new choice
            await asyncio.to_thread(migrate_empty_setting_sources, self.data_dir)
            await self._load_existing_sessions()
            session_logger.info(f"SessionManager initialized with {len(self._active_sessions)} existing sessions")
        except Exception as e:
            logger.error(f"Failed to initialize SessionManager: {e}")
            raise

    def get_sessions_needing_tool_repair_scan(self) -> list[str]:
        """Issue #2111: session IDs that could plausibly have a dangling non-terminal
        tool call left by a crash — i.e. sessions that were live when whatever
        stopped the process happened. Used by SessionCoordinator to bound its
        crash-orphaned-tool-call repair scan to exactly these sessions."""
        return list(self._sessions_needing_tool_repair_scan)

    async def _load_existing_sessions(self):
        """Load existing session state from filesystem"""
        try:
            from .storage_utils import backup_legacy_sessions_once, write_alphabetized_json
            backup_legacy_sessions_once(self.sessions_dir)
            self._sessions_needing_tool_repair_scan = []

            for session_dir in self.sessions_dir.iterdir():
                if session_dir.is_dir():
                    state_file = session_dir / "state.json"
                    if state_file.exists():
                        try:
                            with open(state_file) as f:
                                data = json.load(f)

                            # Issue #1230: promote flat CONFIG_FIELDS → config dict
                            data, _changed = _migrate_session_to_config_dict(data)
                            if _changed:
                                write_alphabetized_json(state_file, data)

                            session_info = SessionInfo.from_dict(data)

                            # Reset active/starting sessions to created state on startup
                            # since there are no SDK instances running for them
                            original_state = session_info.state
                            original_processing = session_info.is_processing
                            state_changed = False

                            # Issue #2125 (AC6): promoted from a decoupled warn-only
                            # signal (issue #2109 AC10) to enforced — raising here is
                            # caught by this loop's own per-session except below, so
                            # only THIS session fails to load (skipped, not added to
                            # _active_sessions) rather than crashing the whole startup
                            # scan. Production data was confirmed 100% canonical by
                            # stage 3's migration gate, so this should never fire in
                            # practice; if it does, a session with legacy-shape
                            # messages.jsonl records needs explicit migration before
                            # it's safe to use, not silent best-effort reads.
                            if session_info.message_schema_version < CURRENT_MESSAGE_SCHEMA_VERSION:
                                raise LegacyMessageFormatError(
                                    session_info.session_id,
                                    f"message_schema_version={session_info.message_schema_version}",
                                )

                            # Issue #2489: a legacy last_viewed_at key is rewritten away once.
                            if "last_viewed_at" in data:
                                state_changed = True

                            # Only a session without counters (created before #2488, never loaded
                            # since) needs initialising; its completion time is derived from
                            # messages.jsonl when missing, then it starts all-read.
                            if session_info.finished_turn_count is None:
                                if session_info.last_completion_at is None:
                                    messages_file = session_dir / "messages.jsonl"
                                    if messages_file.exists():
                                        session_info.last_completion_at = (
                                            _derive_last_completion_from_jsonl(messages_file)
                                        )
                                session_info.init_read_state()
                                state_changed = True
                            elif session_info.clamp_read_state():
                                state_changed = True

                            _boot_state = transition(session_info.state, LifecycleEvent.BOOT_NORMALIZED)
                            if _boot_state != session_info.state:
                                session_info.state = _boot_state
                                session_info.updated_at = datetime.now(UTC)
                                session_info.state_changed_at = session_info.updated_at
                                state_changed = True
                                self._sessions_needing_tool_repair_scan.append(session_info.session_id)
                                session_logger.info(f"Reset session {session_info.session_id} from {original_state.value} to {session_info.state.value} on startup")

                            # Issue #2159 (epic #1990 stage 6a, UC3 fix): PAUSED now stays
                            # PAUSED on boot. It used to be force-rewritten to TERMINATED
                            # here — unconditionally, before scheduler_service's own
                            # "don't terminate a PAUSED agent, it's mid-permission-wait"
                            # recovery branch (#1918) ever got a chance to run, making that
                            # branch dead code. A PAUSED session's pending permission Future
                            # is gone regardless (no SDK is running to resolve it), but the
                            # state itself was never false — only the in-memory Future was.
                            # Still flagged for the tool-call-repair scan: that scan targets
                            # orphaned tool records, a separate concern from state
                            # truthfulness, and a PAUSED session can have one too.
                            if session_info.state == SessionState.PAUSED:
                                self._sessions_needing_tool_repair_scan.append(session_info.session_id)

                            # Issue #2111: ERROR is reachable only while the process was live
                            # (the critical-error callback path), and its own
                            # mark_session_tools_interrupted() cleanup write is fire-and-forget —
                            # it may not have landed before a subsequent crash. Unlike the two
                            # resets above, ERROR sessions aren't mutated here (they stay ERROR),
                            # just flagged for the same repair scan.
                            if original_state == SessionState.ERROR:
                                self._sessions_needing_tool_repair_scan.append(session_info.session_id)

                            # Reset processing state since no SDKs are running on startup
                            _boot_processing = transition_processing(
                                session_info.is_processing, LifecycleEvent.BOOT_NORMALIZED
                            )
                            if _boot_processing != session_info.is_processing:
                                session_info.is_processing = _boot_processing
                                session_info.updated_at = datetime.now(UTC)
                                state_changed = True
                                session_logger.info(f"Reset processing state for session {session_info.session_id} from {original_processing} to False on startup")

                            # Issue #2084 (stage 3-D-prep, §1): a crash/restart while
                            # message_migration_status was left at "in_progress" (this class's own
                            # now-deleted try_claim_message_migration()/complete_message_migration()/
                            # quarantine_message_migration() methods are what used to set this
                            # historically, called by the now-deleted MessageMigrationService) would
                            # otherwise leave it stuck there forever. Resetting to None (not
                            # "quarantined") is deliberate: nothing is actually running anymore, so a
                            # later on-demand open can simply re-pick it and try again clean.
                            if (
                                session_info.message_migration_status is not None
                                and session_info.message_migration_status.get("state") == "in_progress"
                            ):
                                session_info.message_migration_status = None
                                state_changed = True
                                session_logger.info(
                                    f"Reset stale in_progress message_migration_status for session "
                                    f"{session_info.session_id} on startup (crash/restart during migration)"
                                )

                            self._active_sessions[session_info.session_id] = session_info

                            # Save the updated state if it was modified
                            if state_changed:
                                await self._persist_session_state(session_info.session_id)
                            self._session_locks[session_info.session_id] = asyncio.Lock()
                            session_logger.debug(f"Loaded session {session_info.session_id} with state {session_info.state}")
                        except Exception as e:
                            logger.error(f"Failed to load session from {session_dir}: {e}")
        except Exception as e:
            logger.error(f"Error loading existing sessions: {e}")

    async def create_session(
        self,
        session_id: str,
        config: SessionConfig,
        name: str | None = None,
        order: int | None = None,
        project_id: str | None = None,
        # Multi-agent fields (universal Legion - issue #313, #349)
        role: str | None = None,
        capabilities: list[str] = None,
        parent_overseer_id: str | None = None,
        overseer_level: int = 0,
        can_spawn_minions: bool = True,  # If False, no MCP spawn tools attached
        system_kind: str | None = None,  # issue #2723: system sessions are born ephemeral
    ) -> None:
        """Create a new session (all sessions are minions - issue #349)

        Args:
            session_id: Unique session identifier
            config: Bundled configuration toggles (permission, tools, model, etc.)
            name: Display name (defaults to timestamp)
            order: Display order (defaults to 0)
            project_id: Parent project ID
            role: Minion role description
            capabilities: Capability tags for discovery
            parent_overseer_id: Parent minion session ID (None if user-created)
            overseer_level: Hierarchy depth (0=user-created)
            can_spawn_minions: If False, no MCP spawn tools attached
        """
        # Validate session_id is not reserved
        from backend.models.legion_models import RESERVED_MINION_IDS
        if session_id in RESERVED_MINION_IDS:
            raise ValueError(f"Cannot create session with reserved ID: {session_id}")

        now = datetime.now(UTC)

        # Generate default name if not provided
        if name is None:
            name = now.strftime("%Y-%m-%d %H:%M:%S")

        # Order is now managed by ProjectManager (sessions ordered within projects)
        if order is None:
            order = 0

        # Build config dict: only store CONFIG_FIELDS whose value differs from the
        # SessionConfig default.  Default values are resolved at runtime from the
        # template/profile cascade, so storing them here just pollutes session.config
        # with false S-markers and prevents the cascade from showing T/P sources.
        config_dict = {
            k: v for k, v in config.model_dump().items()
            if k in CONFIG_FIELDS and v != DEFAULTS.get(k)
        }

        validate_relay_config(config_dict, "session")
        validate_reach_config(config_dict)

        session_info = SessionInfo(
            session_id=session_id,
            state=SessionState.CREATED,
            created_at=now,
            updated_at=now,
            working_directory=config.working_directory,
            current_permission_mode=config.permission_mode,
            initial_permission_mode=config.permission_mode,
            current_model=config.model,
            initial_model=config.model,
            name=name,
            slug=slugify_name(name) if name else None,
            order=order,
            project_id=project_id,
            role=role,
            capabilities=capabilities if capabilities is not None else [],
            parent_overseer_id=parent_overseer_id,
            overseer_level=overseer_level,
            can_spawn_minions=can_spawn_minions,
            template_id=config.template_id,
            config=config_dict,
            system_kind=system_kind,
            is_ephemeral=system_kind is not None,
            # Issue #2084 (stage 3-B, §7): every session created from this stage
            # forward writes exclusively canonical MessageRecord shapes.
            message_schema_version=CURRENT_MESSAGE_SCHEMA_VERSION,
            finished_turn_count=0,  # issue #2488: new sessions start migrated at 0/0
            read_up_to=0,
            run_number=1,
        )

        try:
            # Create session directory structure
            session_dir = self.sessions_dir / session_id
            session_dir.mkdir(exist_ok=True)

            # Store session info
            self._active_sessions[session_id] = session_info
            self._session_locks[session_id] = asyncio.Lock()

            await self._persist_session_state(session_id)

            if config.template_id:  # the override pass audits (issue #2355)
                self._awaiting_override_pass.add(session_id)
            else:
                sole = self._policy_sole_relay_id() if self._policy_sole_relay_id else None
                self._notify_policy_change_callbacks(
                    session_id,
                    diff_policies({}, normalize_policies(
                        config_dict.get("relay_channel_policies"), sole
                    )),
                    "config",
                )

            session_logger.info(f"Created session {session_id}")

        except Exception as e:
            logger.error(f"Failed to create session {session_id}: {e}")
            # Cleanup on failure
            if session_id in self._active_sessions:
                del self._active_sessions[session_id]
            if session_id in self._session_locks:
                del self._session_locks[session_id]
            raise

    async def start_session(self, session_id: str, action: str = "start") -> bool:
        """Start a session (transition to ACTIVE state).

        Issue #2184: `action` is the raw-log lifecycle label fired on the
        lifecycle-record callback alongside the state_change emission below —
        restart_session()/reset_session() pass "restart"/"reset" rather than this
        method guessing which caller invoked it (same convention the recorder's
        own vocabulary has always used).
        """
        async with self._get_session_lock(session_id):
            try:
                session = self._active_sessions.get(session_id)
                if not session:
                    logger.error(f"Session {session_id} not found")
                    return False

                self._awaiting_override_pass.discard(session_id)  # past create: no override pass
                new_state = transition(session.state, LifecycleEvent.START_REQUESTED)
                if new_state == session.state:
                    session_logger.warning(f"Cannot start session {session_id} in state {session.state}")
                    return False

                # Issue #2293: a new start attempt supersedes any prior failure; clear
                # the error fields so a restart from ERROR doesn't leave a stale reason.
                # Persisted by the single _update_session_state() call below.
                session.error_message = None
                session.error_subtype = None
                session.error_terminal_reason = None
                session.error_api_error_status = None
                session.error_list = None

                await self._update_session_state(session_id, new_state)
                await self._notify_lifecycle_record_callbacks(session_id, action)

                # Session will remain in STARTING state until SDK is ready
                # SDK will call mark_session_active() when context manager is initialized
                session_logger.info(f"Session {session_id} moved to STARTING state - waiting for SDK initialization")
                return True

            except Exception as e:
                logger.error(f"Failed to start session {session_id}: {e}")
                await self._update_session_state(session_id, SessionState.ERROR, str(e))
                return False

    async def mark_session_active(self, session_id: str) -> bool:
        """Mark session as active when SDK is ready"""
        try:
            async with self._get_session_lock(session_id):
                session = self._active_sessions.get(session_id)
                if not session:
                    logger.error(f"Session {session_id} not found")
                    return False

                new_state = transition(session.state, LifecycleEvent.SDK_READY)
                if new_state == session.state:
                    session_logger.warning(f"Cannot activate session {session_id} in state {session.state}")
                    return False

                await self._update_session_state(session_id, new_state)
                session_logger.info(f"Session {session_id} marked as ACTIVE - SDK ready")
                return True

        except Exception as e:
            logger.error(f"Failed to mark session {session_id} as active: {e}")
            return False

    async def pause_session(self, session_id: str) -> bool:
        """Pause an active session (used internally for permission prompt waiting).

        Issue #2159: called by PermissionService only when a permission request just
        became the first one open for this session — open_permission_count=1 reflects
        that fact, not a caller-supplied target state; transition() decides PAUSED vs.
        leaving the state alone.
        """
        async with self._get_session_lock(session_id):
            try:
                session = self._active_sessions.get(session_id)
                if not session:
                    logger.error(f"Session {session_id} not found")
                    return False

                new_state = transition(
                    session.state, LifecycleEvent.PERMISSION_OPENED, open_permission_count=1
                )
                if new_state == session.state:
                    session_logger.warning(f"Cannot pause session {session_id} in state {session.state}")
                    return False

                await self._update_session_state(session_id, new_state)
                await self._notify_lifecycle_record_callbacks(session_id, "pause")
                session_logger.info(f"Paused session {session_id}")
                return True

            except Exception as e:
                logger.error(f"Failed to pause session {session_id}: {e}")
                return False

    async def resolve_permission_closed(self, session_id: str) -> bool:
        """Restore PAUSED -> ACTIVE once no permission request remains open.

        Issue #2159: the ACTIVE-restore counterpart to pause_session() — called by
        PermissionService._maybe_resume_session() once open_permission_count reaches 0.
        A no-op (not an error) if the session isn't currently PAUSED.
        """
        async with self._get_session_lock(session_id):
            try:
                session = self._active_sessions.get(session_id)
                if not session:
                    logger.error(f"Session {session_id} not found")
                    return False

                new_state = transition(
                    session.state, LifecycleEvent.PERMISSION_CLOSED, open_permission_count=0
                )
                if new_state == session.state:
                    return True

                await self._update_session_state(session_id, new_state)
                await self._notify_lifecycle_record_callbacks(session_id, "resume")
                session_logger.info(f"Restored session {session_id} to ACTIVE after permission decision")
                return True

            except Exception as e:
                logger.error(f"Failed to resolve permission-closed for session {session_id}: {e}")
                return False

    def begin_terminate(self, session_id: str) -> bool:
        """Mark a terminate sequence in flight; True if this call owns the mark (and must
        call ``end_terminate``), False if one is already marked by an outer caller."""
        if session_id in self._terminate_in_flight:
            return False
        self._terminate_in_flight.add(session_id)
        return True

    def end_terminate(self, session_id: str) -> None:
        self._terminate_in_flight.discard(session_id)

    def is_terminate_in_flight(self, session_id: str) -> bool:
        return session_id in self._terminate_in_flight

    async def recover_stale_terminating(self, session_id: str) -> bool:
        """Force a stale TERMINATING session to TERMINATED (no data loss).

        Returns False only when a termination is genuinely in flight (the caller must
        refuse with a retry hint); True otherwise (nothing to do, or recovered).
        """
        session = self._active_sessions.get(session_id)
        if session is None or session.state is not SessionState.TERMINATING:
            return True
        if self.is_terminate_in_flight(session_id):
            return False
        session_logger.warning(
            f"Session {session_id} found in stale TERMINATING state; recovering to TERMINATED"
        )
        return await self.recover_session(session_id)

    async def recover_all_terminating(self) -> None:
        """Shutdown sweep: no session may keep TERMINATING on disk (boot normalization is the
        fallback)."""
        for info in await self.list_sessions():
            if is_terminating(info.state):
                await self.recover_session(info.session_id)

    async def terminate_session(self, session_id: str) -> bool:
        """Terminate a session and cleanup resources.

        Always ends in TERMINATED (or ERROR with a message): the TERMINATING write is
        UI feedback only and cannot outlive this call, even on cancellation. Calling it
        on a TERMINATING session completes the termination; on TERMINATED it is a no-op.
        """
        owns_mark = self.begin_terminate(session_id)
        try:
            async with self._get_session_lock(session_id):
                try:
                    session = self._active_sessions.get(session_id)
                    if not session:
                        session_logger.warning(f"Session {session_id} not found for termination")
                        return False

                    if session.state is SessionState.TERMINATED:
                        session_logger.info(f"Session {session_id} already terminated")
                        return True

                    terminating_state = transition(session.state, LifecycleEvent.TERMINATE_REQUESTED)
                    if session.state is not SessionState.TERMINATING:
                        await self._update_session_state(session_id, terminating_state)

                    try:
                        # Issue #827: Clear per-session secrets token on termination.
                        if hasattr(session, "secret_fetch_token") and session.secret_fetch_token:
                            session.secret_fetch_token = None

                        # Perform cleanup tasks
                        await asyncio.sleep(0.1)  # Placeholder for cleanup logic
                    finally:
                        # Never leave TERMINATING on disk (error and cancellation included).
                        if session.state is SessionState.TERMINATING:
                            await self._update_session_state(
                                session_id, transition(terminating_state, LifecycleEvent.TERMINATED)
                            )
                    # Issue #2184: one lifecycle record for the whole logical "terminate"
                    # action, covering both the TERMINATING and TERMINATED sub-transitions
                    # above — preserves the pre-existing one-record-per-logical-action
                    # granularity the committed raw_log.jsonl fixtures depend on (AC7).
                    await self._notify_lifecycle_record_callbacks(session_id, "terminate")
                    session_logger.info(f"Terminated session {session_id}")
                    return True

                except Exception as e:
                    logger.error(f"Failed to terminate session {session_id}: {e}")
                    await self._update_session_state(session_id, SessionState.ERROR, str(e))
                    return False
        finally:
            if owns_mark:
                self.end_terminate(session_id)

    async def recover_session(self, session_id: str) -> bool:
        """Force a session back to TERMINATED regardless of its current state
        (issue #2184, RECOVERY_REQUESTED — unguarded like ERROR_OCCURRED).

        Replaces the direct `update_session_state(session_id, SessionState.TERMINATED)`
        writes previously duplicated across restart_session()/reset_session() (4 call
        sites) and scheduler_service's auto-resume (#1572 "issue #1019 pattern") — all
        five wanted identical semantics: force into a startable state in a single hop
        (no TERMINATING flash), preserving claude_code_session_id so the next
        start_session() resumes the same underlying conversation. A no-op (not an
        error) if the session is already TERMINATED and not processing.
        """
        async with self._get_session_lock(session_id):
            try:
                session = self._active_sessions.get(session_id)
                if not session:
                    logger.error(f"Session {session_id} not found")
                    return False

                new_state = transition(session.state, LifecycleEvent.RECOVERY_REQUESTED)
                new_processing = transition_processing(
                    session.is_processing, LifecycleEvent.RECOVERY_REQUESTED
                )
                if new_state == session.state and new_processing == session.is_processing:
                    return True

                session.is_processing = new_processing
                session.clear_turn_runtime()
                await self._update_session_state(session_id, new_state)
                session_logger.info(f"Recovered session {session_id} to TERMINATED")
                return True

            except Exception as e:
                logger.error(f"Failed to recover session {session_id}: {e}")
                return False

    async def transition_to_error(
        self,
        session_id: str,
        error_message: str,
        *,
        error_subtype: str | None = None,
        error_terminal_reason: str | None = None,
        error_api_error_status: int | None = None,
        error_list: list[str] | None = None,
    ) -> bool:
        """Transition a session to ERROR (issue #2184, ERROR_OCCURRED — unguarded,
        reachable from any state).

        Collapses the state-transition half of the ERROR path into one state_change
        emission — replaces 3 separately-maintained copies of
        `update_session_state(ERROR)` + `update_processing_state(False)` that had
        drifted into a real redundant-emission bug (update_session_state() already
        fired its own state_change event on its own; the follow-up
        update_processing_state() call fired a second, redundant emission for the
        same transition — AC1/AC5).

        error_subtype/error_terminal_reason/error_api_error_status/error_list are
        optional structured fields populated when the failure originated from a
        ResultError (issue #1902); they default to None so existing call sites are
        unaffected.
        """
        async with self._get_session_lock(session_id):
            try:
                session = self._active_sessions.get(session_id)
                if not session:
                    logger.error(f"Session {session_id} not found")
                    return False

                session.is_processing = transition_processing(
                    session.is_processing, LifecycleEvent.ERROR_OCCURRED
                )
                session.clear_turn_runtime()
                await self._update_session_state(
                    session_id,
                    SessionState.ERROR,
                    error_message,
                    error_subtype=error_subtype,
                    error_terminal_reason=error_terminal_reason,
                    error_api_error_status=error_api_error_status,
                    error_list=error_list,
                )
                session_logger.info(f"Transitioned session {session_id} to ERROR")
                return True
            except Exception as e:
                logger.error(f"Failed to transition session {session_id} to ERROR: {e}")
                return False

    async def start_turn(self, session_id: str) -> bool:
        """Mark a session as actively processing a turn (issue #2184, TURN_STARTED).

        Replaces update_processing_state(session_id, True) — fires the dedicated
        processing_change callback, never state_change (the SessionState itself never
        changes for a turn start/end).
        """
        async with self._get_session_lock(session_id):
            try:
                session = self._active_sessions.get(session_id)
                if not session:
                    logger.error(f"Session {session_id} not found")
                    return False

                new_processing = transition_processing(
                    session.is_processing, LifecycleEvent.TURN_STARTED
                )
                # Issue #1029: Early-return if value unchanged. The reactive approach
                # fires this on every assistant message (every streaming chunk).
                # Without this guard, each token triggers a full JSON file write +
                # callback dispatch.
                if new_processing == session.is_processing:
                    return True

                session.is_processing = new_processing
                session.processing_since = datetime.now(UTC)
                session.updated_at = datetime.now(UTC)
                await self._persist_processing_state_only(session_id)
                await self._notify_processing_change_callbacks(session_id, new_processing)
                session_logger.info(f"Updated session {session_id} processing state to {new_processing}")
                return True
            except Exception as e:
                logger.error(f"Failed to start turn for session {session_id}: {e}")
                return False

    async def end_turn(self, session_id: str) -> bool:
        """Mark a session's turn as finished (issue #2184, TURN_ENDED).

        Replaces update_processing_state(session_id, False) — fires the dedicated
        processing_change callback, never state_change.
        """
        async with self._get_session_lock(session_id):
            try:
                session = self._active_sessions.get(session_id)
                if not session:
                    logger.error(f"Session {session_id} not found")
                    return False

                new_processing = transition_processing(
                    session.is_processing, LifecycleEvent.TURN_ENDED
                )
                if new_processing == session.is_processing:
                    return True

                session.is_processing = new_processing
                session.clear_turn_runtime()
                session.updated_at = datetime.now(UTC)
                await self._persist_processing_state_only(session_id)
                await self._notify_processing_change_callbacks(session_id, new_processing)
                session_logger.info(f"Updated session {session_id} processing state to {new_processing}")
                return True
            except Exception as e:
                logger.error(f"Failed to update session {session_id} processing state: {e}")
                return False

    async def get_session_info(self, session_id: str) -> SessionInfo | None:
        """Get session information"""
        return self._active_sessions.get(session_id)

    def peek_session(self, session_id: str) -> SessionInfo | None:
        """Synchronous in-memory lookup (issue #2630)."""
        return self._active_sessions.get(session_id)

    def snapshot_sessions(self) -> list[SessionInfo]:
        """All sessions, unsorted, as a fresh list (issue #2630)."""
        return list(self._active_sessions.values())

    async def set_finished_headline(self, session_id: str, headline: dict[str, Any]) -> bool:
        """Persist the headline of the latest finished turn (issue #2630). No metadata event: the
        attention stream reports it."""
        async with self._get_session_lock(session_id):
            session = self._active_sessions.get(session_id)
            if session is None:
                return False
            session.finished_headline = headline
            try:
                await self._persist_session_state(session_id)
            except Exception:
                return False
            return True

    async def list_sessions(self) -> list[SessionInfo]:
        """List all sessions sorted by order"""
        sessions = list(self._active_sessions.values())

        # Sort by order (None/missing order gets high value), then by created_at as fallback
        def sort_key(session: SessionInfo):
            order = session.order if session.order is not None else 999999
            return (order, session.created_at)

        return sorted(sessions, key=sort_key)

    async def get_all_descendants(self, session_id: str, same_project: bool = False) -> list[dict]:
        """
        Get all descendant sessions (children, grandchildren, etc.) of a session.

        Returns a list of session info dicts for all descendants, or empty list
        if the session has no children or doesn't exist. ``same_project`` stops at a project edge
        (issue #2746): a child in another project, and everything below it, is left out.
        """
        descendants = []

        session_info = await self.get_session_info(session_id)
        if not session_info:
            return descendants

        # Check if session has any children - any session with child_minion_ids
        # can have descendants, regardless of is_minion/is_overseer flags
        if not session_info.child_minion_ids:
            return descendants

        # Process each child
        for child_id in session_info.child_minion_ids:
            child_info = await self.get_session_info(child_id)
            if child_info and same_project and child_info.project_id != session_info.project_id:
                continue
            if child_info:
                descendants.append({
                    "session_id": child_id,
                    "name": child_info.name,
                    "project_id": child_info.project_id,
                    "role": child_info.role,
                    "state": child_info.state.value if hasattr(child_info.state, 'value') else str(child_info.state),
                    "parent_id": session_id
                })
                # Recursively get grandchildren
                grandchildren = await self.get_all_descendants(child_id, same_project)
                descendants.extend(grandchildren)

        return descendants

    async def get_descendants(self, session_id: str, limit: int = 50, offset: int = 0) -> dict:
        """
        Get descendant sessions of a session, paginated.

        Returns paginated dict with descendants, total, limit, offset, has_more.
        """
        all_descendants = await self.get_all_descendants(session_id, same_project=True)
        total = len(all_descendants)
        sliced = all_descendants[offset : offset + limit]
        # Issue #2746: children in other projects survive a delete and become top-level
        owners = [session_id, *(d["session_id"] for d in all_descendants)]
        survivors = []
        for oid in owners:
            owner = self._active_sessions.get(oid)
            for kid in cross_project_children(self, owner) if owner else []:
                survivors.append({"session_id": kid.session_id, "name": kid.name, "project_id": kid.project_id,
                                  "parent_id": oid})
        return {
            "cross_project_children": survivors,
            "descendants": sliced,
            "total": total,
            "limit": limit,
            "offset": offset,
            "has_more": offset + len(sliced) < total,
        }

    async def count_descendants(self, session_id: str) -> int:
        """
        Count total number of descendants (children, grandchildren, etc.).

        Returns count of all descendant sessions.
        """
        descendants = await self.get_all_descendants(session_id, same_project=True)
        return len(descendants)

    async def get_sessions_by_ids(self, session_ids: list[str]) -> list[SessionInfo]:
        """Get sessions by IDs in the order provided"""
        sessions = []
        for session_id in session_ids:
            session = self._active_sessions.get(session_id)
            if session:
                sessions.append(session)
            else:
                session_logger.warning(f"Session {session_id} not found in get_sessions_by_ids")
        return sessions

    async def get_session_directory(self, session_id: str) -> Path | None:
        """Get the data directory path for a session"""
        if session_id not in self._active_sessions:
            return None
        return self.sessions_dir / session_id

    def _get_session_lock(self, session_id: str) -> asyncio.Lock:
        """Get or create lock for session"""
        if session_id not in self._session_locks:
            self._session_locks[session_id] = asyncio.Lock()
        return self._session_locks[session_id]

    async def _update_session_state(
        self,
        session_id: str,
        new_state: SessionState,
        error_message: str | None = None,
        *,
        error_subtype: str | None = None,
        error_terminal_reason: str | None = None,
        error_api_error_status: int | None = None,
        error_list: list[str] | None = None,
    ):
        """Update session state and persist changes"""
        session = self._active_sessions.get(session_id)
        if not session:
            raise ValueError(f"Session {session_id} not found")

        state_changed = session.state != new_state
        session.state = new_state
        session.updated_at = datetime.now(UTC)
        if state_changed:
            session.state_changed_at = session.updated_at
        # disposed_at tracks "is currently disposed", not "was ever disposed" —
        # restart_session()/reset_session() route back through TERMINATED before
        # reactivating (recover_session()), so it must clear on any transition
        # away from TERMINATED or a reactivated minion shows a stale "Disposed"
        # fallback in the hierarchy view until its next message.
        if is_not_terminated(new_state):
            if session.disposed_at is not None:
                session.disposed_at = None
        else:
            session.disposed_at = session.updated_at
        # Issue #2630: every entry into ERROR (also a repeated one) stamps a new time; leaving it clears
        if is_errored(new_state):
            session.error_at = session.updated_at
        elif session.error_at is not None:
            session.error_at = None
        if error_message:
            session.error_message = error_message
        if error_subtype is not None:
            session.error_subtype = error_subtype
        if error_terminal_reason is not None:
            session.error_terminal_reason = error_terminal_reason
        if error_api_error_status is not None:
            session.error_api_error_status = error_api_error_status
        if error_list is not None:
            session.error_list = error_list

        await self._persist_session_state(session_id)
        await self._notify_state_change_callbacks(session_id, new_state)

    async def _persist_session_state(self, session_id: str):
        """Persist session state to filesystem (alphabetized JSON)."""
        try:
            from .storage_utils import write_alphabetized_json
            session = self._active_sessions[session_id]
            session_dir = self.sessions_dir / session_id
            session_dir.mkdir(exist_ok=True)

            state_file = session_dir / "state.json"
            state = session.to_state_dict()
            state.pop("restart_required", None)  # issue #2333: runtime-only, never persisted
            state.pop("relay_summary", None)  # issue #2103: runtime-only, never persisted
            state.pop("unread", None)  # issue #2488: derived from the counters
            write_alphabetized_json(state_file, state)

        except Exception as e:
            logger.error(f"Failed to persist session state for {session_id}: {e}")
            raise

    async def _persist_processing_state_only(self, session_id: str):
        """Persist only is_processing and updated_at to state.json (targeted write).

        Reads the existing file, patches two fields, and writes back.
        Falls back to full write if the file doesn't exist yet.
        """
        try:
            from .storage_utils import write_alphabetized_json
            session = self._active_sessions[session_id]
            state_file = self.sessions_dir / session_id / "state.json"

            if not state_file.exists():
                # No existing file — fall back to full write
                await self._persist_session_state(session_id)
                return

            with open(state_file) as f:
                data = json.load(f)

            data["is_processing"] = session.is_processing
            data["updated_at"] = session.updated_at.isoformat()

            write_alphabetized_json(state_file, data)

        except Exception as e:
            logger.error(f"Failed to persist processing state for {session_id}: {e}")
            raise

    async def update_claude_code_session_id(self, session_id: str, claude_code_session_id: str | None):
        """Update the Claude Code session ID for a session (including setting to None for reset)"""
        async with self._get_session_lock(session_id):
            try:
                session = self._active_sessions.get(session_id)
                if not session:
                    raise ValueError(f"Session {session_id} not found")

                session.claude_code_session_id = claude_code_session_id
                session.updated_at = datetime.now(UTC)
                await self._persist_session_state(session_id)
                session_logger.info(f"Updated Claude Code session ID for {session_id}: {claude_code_session_id}")

            except Exception as e:
                logger.error(f"Failed to update Claude Code session ID for {session_id}: {e}")
                raise

    async def update_session_name(self, session_id: str, name: str) -> bool:
        """Update session name"""
        async with self._get_session_lock(session_id):
            try:
                session = self._active_sessions.get(session_id)
                if not session:
                    logger.error(f"Session {session_id} not found")
                    return False

                session.name = name.strip()
                session.slug = slugify_name(name.strip())
                session.updated_at = datetime.now(UTC)
                await self._persist_session_state(session_id)
                await self._notify_metadata_change_callbacks(session_id)
                session_logger.info(f"Updated session {session_id} name to '{name}'")
                return True
            except Exception as e:
                logger.error(f"Failed to update session {session_id} name: {e}")
                return False

    async def update_relay_policy(
        self, session_id: str, relay_id: str, target: str, policy: str | None,
        *, source: str, sole_relay_id: str | None = None,
        audit_extra: dict[str, Any] | None = None,
    ) -> bool:
        """Set (or remove, when *policy* is None) one session-tier policy of one relay.

        Touches only ``config["relay_channel_policies"][relay_id][target]``; empty relay entries
        and an empty dict are pruned. A legacy flat dict is normalised first (wrapped under
        *sole_relay_id*, else dropped), so the first runtime edit upgrades the session. Effective
        policy is merged live per call (backend/relay/service.py), so no restart is needed
        (issue #2103, #2346).

        *source* (``editor`` | ``prompt`` here; ``update_session`` reports ``config``; required:
        no default so no caller can skip the audit attribution) names what made the edit; the change is diffed under the session lock and
        reported once through the policy-change callbacks (issue #2355). *audit_extra* carries
        caller-specific audit fields.
        """
        async with self._get_session_lock(session_id):
            session = self._active_sessions.get(session_id)
            if not session:
                return False
            old_policies = normalize_policies(
                session.config.get("relay_channel_policies"), sole_relay_id
            )
            policies = {rid: dict(entries) for rid, entries in old_policies.items()}
            entry = dict(policies.get(relay_id) or {})
            if policy is None:
                entry.pop(target, None)
            else:
                entry[target] = policy
            if entry:
                policies[relay_id] = entry
            else:
                policies.pop(relay_id, None)
            if policies:
                session.config["relay_channel_policies"] = policies
            else:
                session.config.pop("relay_channel_policies", None)
            session.updated_at = datetime.now(UTC)
            await self._persist_session_state(session_id)
            self._notify_policy_change_callbacks(
                session_id, diff_policies(old_policies, policies), source, audit_extra
            )
            await self._notify_metadata_change_callbacks(session_id)
            return True

    async def set_relay_handle(self, session_id: str, handle: str) -> bool:
        """Persist ``config["relay_handle"]``. Never derived from the name here: the handle
        is rename-stable and independent of ``slug`` (issue #2103)."""
        async with self._get_session_lock(session_id):
            session = self._active_sessions.get(session_id)
            if not session:
                return False
            session.config["relay_handle"] = handle
            session.updated_at = datetime.now(UTC)
            await self._persist_session_state(session_id)
            await self._notify_metadata_change_callbacks(session_id)
            return True

    async def set_reach_ceilings(self, session_id: str, ceilings: list[dict]) -> bool:
        """Store the limits inherited from the creating agents (issue #2745); [] lifts them."""
        async with self._get_session_lock(session_id):
            session = self._active_sessions.get(session_id)
            if not session:
                return False
            session.reach_ceilings = list(ceilings)
            session.updated_at = datetime.now(UTC)
            await self._persist_session_state(session_id)
            return True

    async def record_reply_grant(self, session_id: str, sender_id: str, ts: float) -> bool:
        """Remember that ``sender_id`` messaged this session at ``ts`` (issue #2745)."""
        async with self._get_session_lock(session_id):
            session = self._active_sessions.get(session_id)
            if not session:
                return False
            session.reply_grants[sender_id] = ts
            await self._persist_session_state(session_id)
            return True

    async def clear_reply_grants(self, session_id: str) -> None:
        """A reset or delete of ``session_id`` ends every reply grant it holds or appears in."""
        for sid, session in list(self._active_sessions.items()):
            if sid == session_id:
                changed = bool(session.reply_grants)
                session.reply_grants = {}
            else:
                changed = session.reply_grants.pop(session_id, None) is not None
            if changed:
                async with self._get_session_lock(sid):
                    await self._persist_session_state(sid)

    def has_session(self, session_id: str) -> bool:
        return session_id in self._active_sessions

    def iter_relay_handles(self) -> list[tuple[str, str | None]]:
        """(session_id, relay_handle) for every known session (handle index build)."""
        return [(sid, s.config.get("relay_handle")) for sid, s in self._active_sessions.items()]

    async def update_sdk_generated_name(self, session_id: str, sdk_name: str) -> bool:
        """Update SDK-generated session title (issue #904)"""
        async with self._get_session_lock(session_id):
            try:
                session = self._active_sessions.get(session_id)
                if not session:
                    return False
                if session.sdk_generated_name == sdk_name:
                    return True  # No change needed — idempotent success
                session.sdk_generated_name = sdk_name
                session.updated_at = datetime.now(UTC)
                await self._persist_session_state(session_id)
                await self._notify_metadata_change_callbacks(session_id)
                session_logger.info(f"Updated session {session_id} sdk_generated_name to '{sdk_name}'")
                return True
            except Exception as e:
                logger.error(f"Failed to update session {session_id} sdk_generated_name: {e}")
                return False

    async def update_permission_mode(
        self,
        session_id: str,
        mode: str,
        template_manager: TemplateManager | None = None,
    ) -> bool:
        """Update session permission mode.

        Updates both the live runtime field (current_permission_mode) and the
        persistent config dict (config["permission_mode"]).
        """
        async with self._get_session_lock(session_id):
            try:
                session = self._active_sessions.get(session_id)
                if not session:
                    logger.error(f"Session {session_id} not found")
                    return False

                # Validate mode
                if mode not in PermissionMode._value2member_map_:
                    logger.error(f"Invalid permission mode: {mode}")
                    return False

                session.current_permission_mode = mode
                session.config["permission_mode"] = mode
                session.updated_at = datetime.now(UTC)
                await self._persist_session_state(session_id)
                await self._notify_metadata_change_callbacks(session_id)
                session_logger.info(f"Updated session {session_id} permission mode to '{mode}'")
                return True
            except Exception as e:
                logger.error(f"Failed to update session {session_id} permission mode: {e}")
                return False

    async def update_model(
        self,
        session_id: str,
        model: str,
        template_manager: TemplateManager | None = None,
    ) -> bool:
        """Update session model.

        Updates both the live runtime field (current_model) and the
        persistent config dict (config["model"]).
        """
        async with self._get_session_lock(session_id):
            try:
                session = self._active_sessions.get(session_id)
                if not session:
                    logger.error(f"Session {session_id} not found")
                    return False

                model = model.strip()
                if not model:
                    logger.error("Invalid model: empty string")
                    return False

                session.current_model = model
                session.config["model"] = model
                session.updated_at = datetime.now(UTC)
                await self._persist_session_state(session_id)
                await self._notify_metadata_change_callbacks(session_id)
                session_logger.info(f"Updated session {session_id} model to '{model}'")
                return True
            except Exception as e:
                logger.error(f"Failed to update session {session_id} model: {e}")
                return False

    async def update_provider_model(
        self,
        session_id: str,
        catalog_id: str,
        model_id: str,
        current_model: str | None = None,
    ) -> bool:
        """Issue #2333: persist a provider-routed session's catalog entry + model.

        Deliberately NOT update_model(): that writes config["model"] (the plain Model field,
        #1673), which would pollute a provider session's config with the catalog alias.
        ``current_model`` (the alias being served) is only set when the change was applied live.
        """
        async with self._get_session_lock(session_id):
            session = self._active_sessions.get(session_id)
            if not session:
                logger.error(f"Session {session_id} not found")
                return False
            previous = (
                session.config.get("provider_catalog_id"),
                session.config.get("provider_model_id"),
                session.current_model,
            )
            try:
                session.config["provider_catalog_id"] = catalog_id
                session.config["provider_model_id"] = model_id
                if current_model is not None:
                    session.current_model = current_model
                session.updated_at = datetime.now(UTC)
                await self._persist_session_state(session_id)
            except Exception as e:
                session.config["provider_catalog_id"], session.config["provider_model_id"], \
                    session.current_model = previous
                logger.error(f"Failed to update session {session_id} provider model: {e}")
                return False
            await self._notify_metadata_change_callbacks(session_id)
            session_logger.info(
                f"Updated session {session_id} provider model to '{catalog_id}--{model_id}'"
            )
            return True

    async def set_restart_required(self, session_id: str, reasons: list[str]) -> bool:
        """Issue #2333: replace the runtime restart-required reasons; broadcast only on change.

        Not persisted (state.json never carries it), so no disk write.
        """
        session = self._active_sessions.get(session_id)
        if not session or session.restart_required == reasons:
            return False
        session.restart_required = list(reasons)
        await self._notify_metadata_change_callbacks(session_id)
        return True

    async def set_relay_summary(self, session_id: str, summary: dict | None) -> bool:
        """Issue #2103: replace the runtime relay summary; broadcast only on change (no disk)."""
        session = self._active_sessions.get(session_id)
        if not session or session.relay_summary == summary:
            return False
        session.relay_summary = summary
        await self._notify_metadata_change_callbacks(session_id)
        return True

    async def set_current_model(self, session_id: str, model: str) -> bool:
        """Issue #2333: set the runtime current_model only (config untouched), persisted."""
        async with self._get_session_lock(session_id):
            session = self._active_sessions.get(session_id)
            if not session or session.current_model == model:
                return False
            session.current_model = model
            await self._persist_session_state(session_id)
        await self._notify_metadata_change_callbacks(session_id)
        return True

    def clear_restart_required(self, session_id: str) -> None:
        """Issue #2333: silent clear (the caller's own state broadcast carries the new value)."""
        session = self._active_sessions.get(session_id)
        if session:
            session.restart_required = []

    async def upsert_link(self, session_id: str, label: str, url: str) -> dict:
        """Upsert a named link for a session (upsert by exact label match).

        Issue #1530: Registers a persistent named link on the session. If a link with
        the same label already exists, its URL is updated. Otherwise a new entry is appended.
        Persists to state.json immediately.
        """
        async with self._get_session_lock(session_id):
            session = self._active_sessions.get(session_id)
            if not session:
                raise ValueError(f"Session {session_id} not found")
            now = datetime.now(UTC).isoformat()
            for entry in session.links:
                if entry["label"] == label:
                    entry["url"] = url
                    # Legacy entries lack the first time; their previous update is the best estimate.
                    entry.setdefault("first_registered_at", entry.get("registered_at") or now)
                    entry["registered_at"] = now
                    session.updated_at = datetime.now(UTC)
                    await self._persist_session_state(session_id)
                    return dict(entry)
            entry = {"label": label, "url": url, "registered_at": now, "first_registered_at": now}
            session.links.append(entry)
            session.updated_at = datetime.now(UTC)
            await self._persist_session_state(session_id)
            return dict(entry)

    async def remove_link(self, session_id: str, label: str) -> bool:
        """Remove a named link by exact label. Returns False when no such link exists."""
        async with self._get_session_lock(session_id):
            session = self._active_sessions.get(session_id)
            if not session:
                raise ValueError(f"Session {session_id} not found")
            remaining = [e for e in session.links if e["label"] != label]
            if len(remaining) == len(session.links):
                return False
            session.links = remaining
            session.updated_at = datetime.now(UTC)
            await self._persist_session_state(session_id)
            return True

    async def update_additional_directories(self, session_id: str, dirs_to_add: list[str]) -> bool:
        """Add directories to session's config["additional_directories"] list (deduplicated).

        Issue #630: Persist addDirectories permission suggestions to session configuration.
        """
        async with self._get_session_lock(session_id):
            try:
                session = self._active_sessions.get(session_id)
                if not session:
                    logger.error(f"Session {session_id} not found")
                    return False

                existing = set(session.config.get("additional_directories") or [])
                added = []
                for d in dirs_to_add:
                    d = d.strip()
                    if d and d not in existing:
                        existing.add(d)
                        added.append(d)

                if added:
                    session.config["additional_directories"] = list(existing)
                    session.updated_at = datetime.now(UTC)
                    await self._persist_session_state(session_id)
                    session_logger.info(
                        f"Added {len(added)} directories to session {session_id}: {added}"
                    )
                return True
            except Exception as e:
                logger.error(f"Failed to update session {session_id} additional_directories: {e}")
                return False

    async def update_allowed_tools(self, session_id: str, tools_to_add: list[str]) -> bool:
        """Add tools to session's config["allowed_tools"] list (case-sensitive, deduplicated).

        Issue #433: Persist permission approvals to session configuration.
        """
        async with self._get_session_lock(session_id):
            try:
                session = self._active_sessions.get(session_id)
                if not session:
                    logger.error(f"Session {session_id} not found")
                    return False

                existing = set(session.config.get("allowed_tools") or [])
                new_tools = [t for t in tools_to_add if t not in existing]
                if not new_tools:
                    return True  # Already present

                session.config["allowed_tools"] = list(existing | set(new_tools))
                session.updated_at = datetime.now(UTC)
                await self._persist_session_state(session_id)
                await self._notify_metadata_change_callbacks(session_id)
                session_logger.info(
                    f"Added {len(new_tools)} tools to session {session_id} "
                    f"allowed_tools: {new_tools}"
                )
                return True
            except Exception as e:
                logger.error(
                    f"Failed to update allowed_tools for session {session_id}: {e}"
                )
                return False

    async def update_queue_config(self, session_id: str, config: dict) -> bool:
        """Update session's queue configuration (merged into existing config dict).

        Issue #500: Persist per-session queue tuning (max_queue_size, min_wait_seconds,
        min_idle_seconds, default_reset_session).
        """
        async with self._get_session_lock(session_id):
            try:
                session = self._active_sessions.get(session_id)
                if not session:
                    logger.error(f"Session {session_id} not found")
                    return False

                current = session.queue_config or {}
                current.update(config)
                session.queue_config = current
                session.updated_at = datetime.now(UTC)
                await self._persist_session_state(session_id)
                await self._notify_metadata_change_callbacks(session_id)
                session_logger.info(f"Updated session {session_id} queue config")
                return True
            except Exception as e:
                logger.error(f"Failed to update session {session_id} queue config: {e}")
                return False

    async def update_latest_message(
        self,
        session_id: str,
        content: str,
        message_type: str,
        timestamp: datetime
    ) -> bool:
        """Update latest message tracking for a session (issue #291)"""
        async with self._get_session_lock(session_id):
            try:
                session = self._active_sessions.get(session_id)
                if not session:
                    logger.error(f"Session {session_id} not found")
                    return False

                # Update fields
                session.latest_message = content
                session.latest_message_type = message_type
                session.latest_message_time = timestamp
                session.updated_at = datetime.now(UTC)

                # Persist to disk
                await self._persist_session_state(session_id)

                # Trigger state change callback
                await self._notify_metadata_change_callbacks(session_id)

                session_logger.debug(f"Updated latest message for session {session_id}: {message_type}")
                return True
            except Exception as e:
                logger.error(f"Failed to update latest message for session {session_id}: {e}")
                return False

    def note_turn_trigger(self, session_id: str, kind: str, name: str | None) -> None:
        """Issue #2681: remember what started the running turn (first message of the turn wins; a message
        folded into a running turn keeps it). In memory only, hot path safe; cleared when the turn ends."""
        session = self._active_sessions.get(session_id)
        if session and session.turn_started_by is None:
            session.turn_started_by = kind
            session.turn_started_by_name = name
            session.turn_activity = "Thinking"

    def note_turn_activity(self, session_id: str, label: str) -> None:
        """Issue #2681: short label of what the running turn is doing (a tool NAME or a fixed phrase, never content)."""
        session = self._active_sessions.get(session_id)
        if session:
            session.turn_activity = label

    def note_turn_origin(self, session_id: str, quiet: bool) -> None:
        """Issue #2616: remember whether the newest display-user message started a turn whose
        completion must not make the session unread (a scheduled run with the setting off).
        The owner's or any other message replaces it, so a turn the owner starts counts normally."""
        (self._quiet_turn_sessions.add if quiet else self._quiet_turn_sessions.discard)(session_id)

    async def mark_completion(
        self, session_id: str, timestamp: datetime, result_id: str | None = None
    ) -> bool:
        """Count one finished turn when a ResultMessage is stored (issues #1513, #2488).

        *result_id* is the stored record's message id: a repeat of the last counted id is a
        no-op. Without an id every call counts. A quiet turn (#2616) is still counted but leaves
        the read state as it was: a read session stays read (``read_up_to`` and
        ``read_through_at`` follow the new count), an unread one stays unread.
        """
        async with self._get_session_lock(session_id):
            try:
                session = self._active_sessions.get(session_id)
                if not session:
                    return False
                if result_id and result_id == session.last_counted_result_id:
                    return True
                was_read = not is_unread(session.finished_turn_count, session.read_up_to)
                session.finished_turn_count = (session.finished_turn_count or 0) + 1
                if session.read_up_to is None:
                    session.read_up_to = session.finished_turn_count - 1
                quiet = session_id in self._quiet_turn_sessions and was_read
                if quiet:
                    session.read_up_to = session.finished_turn_count
                session.last_counted_result_id = result_id
                session.last_completion_at = timestamp
                if quiet:
                    session.read_through_at = timestamp
                session.updated_at = datetime.now(UTC)
                await self._persist_session_state(session_id)
                await self._notify_metadata_change_callbacks(session_id)
                session_logger.debug(f"Marked completion for session {session_id} at {timestamp}")
                completion = (not quiet, session.is_ephemeral)
            except Exception as e:
                logger.error(f"Failed to mark completion for session {session_id}: {e}")
                return False
        # Outside the session lock: a slow analytics write must not hold up the session.
        for callback in self._completion_callbacks:
            try:
                await callback(session_id, *completion)
            except Exception as e:
                logger.error(f"Error in completion callback: {e}")
        return True

    async def _commit_read_change(self, session: SessionInfo, session_id: str, what: str) -> None:
        session.clamp_read_state()
        session.updated_at = datetime.now(UTC)
        await self._persist_session_state(session_id)
        await self._notify_metadata_change_callbacks(session_id)
        session_logger.debug(f"Marked {what} for session {session_id}")

    async def mark_viewed(self, session_id: str, turn: int) -> bool:
        """Record that the owner saw finished turns up to *turn* (issues #1513, #2472, #2488, #2489).

        ``read_up_to = max(read_up_to, min(turn, count))``; a no-op repeat writes nothing.
        ``read_through_at`` is stamped (now) when this read reaches the newest finished turn.
        """
        async with self._get_session_lock(session_id):
            try:
                session = self._active_sessions.get(session_id)
                if not session:
                    return False
                count = session.finished_turn_count or 0
                target = min(turn, count)
                current = session.read_up_to or 0
                if target <= current:
                    return True
                session.read_up_to = target
                if target == count:
                    session.read_through_at = datetime.now(UTC)
                await self._commit_read_change(session, session_id, "viewed")
                return True
            except Exception as e:
                logger.error(f"Failed to mark viewed for session {session_id}: {e}")
                return False

    async def set_global_group_id(
        self, session_id: str, group_id: str | None, *, only_if_unset: bool = False
    ) -> str:
        """Issue #2550: set a session's global group. Returns ``updated``, ``unchanged``,
        ``missing`` or ``rejected`` (ephemeral; removing a membership is always allowed).
        ``only_if_unset`` (promote, #2554) never overwrites another group: a session that
        already has one returns ``unchanged``. Persists only; the caller emits the one
        ``global_group_assignment`` event, so no per-session metadata notification here."""
        async with self._get_session_lock(session_id):
            session = self._active_sessions.get(session_id)
            if not session:
                return "missing"
            if group_id is not None and session.is_ephemeral:
                return "rejected"
            if session.global_group_id == group_id or (
                only_if_unset and session.global_group_id
            ):
                return "unchanged"
            session.global_group_id = group_id
            await self._persist_session_state(session_id)
            return "updated"

    MOVE_FIELDS = frozenset({
        "project_id", "parent_overseer_id", "overseer_level", "child_minion_ids", "is_overseer",
        "name", "slug",
    })

    async def apply_move_fields(self, session_id: str, fields: dict[str, Any]) -> bool:
        """Project move: set exactly these fields (``MOVE_FIELDS`` only) and persist.

        Idempotent; never notifies (the move service notifies once everything is in place).
        Returns False for an unknown session."""
        async with self._get_session_lock(session_id):
            session = self._active_sessions.get(session_id)
            if not session:
                return False
            for key, value in fields.items():
                if key in self.MOVE_FIELDS:
                    setattr(session, key, list(value or []) if key == "child_minion_ids" else value)
            session.updated_at = datetime.now(UTC)
            await self._persist_session_state(session_id)
            return True

    async def notify_metadata_changed(self, session_id: str) -> None:
        await self._notify_metadata_change_callbacks(session_id)

    async def mark_unread(self, session_id: str) -> bool:
        """Restore the unread indicator (issues #1597, #2488).

        Returns False if the session is missing or has no finished turn yet. The newest
        finished turn becomes unread; ``read_through_at`` is cleared.
        """
        async with self._get_session_lock(session_id):
            try:
                session = self._active_sessions.get(session_id)
                if not session:
                    return False
                count = session.finished_turn_count or 0
                if count == 0:
                    return False
                session.read_up_to = max(0, count - 1)
                session.read_through_at = None
                await self._commit_read_change(session, session_id, "unread")
                return True
            except Exception as e:
                logger.error(f"Failed to mark unread for session {session_id}: {e}")
                return False

    async def mark_read(self, session_id: str) -> bool:
        """Mark every finished turn read (issues #1646, #2488). Idempotent.

        Returns False if the session is missing or has no finished turn yet.
        """
        async with self._get_session_lock(session_id):
            try:
                session = self._active_sessions.get(session_id)
                if not session:
                    return False
                if not session.finished_turn_count:
                    return False
                session.read_up_to = session.finished_turn_count
                session.read_through_at = session.last_completion_at
                await self._commit_read_change(session, session_id, "read")
                return True
            except Exception as e:
                logger.error(f"Failed to mark read for session {session_id}: {e}")
                return False

    def record_activity(self, session_id: str) -> None:
        """Update last_activity_at in memory for watchdog tracking (issue #1130).

        Hot-path safe: in-memory only, no disk write.
        """
        session = self._active_sessions.get(session_id)
        if session:
            session.last_activity_at = datetime.now(UTC)

    async def delete_session(self, session_id: str) -> bool:
        """Delete a session and all its data"""
        async with self._get_session_lock(session_id):
            try:
                session = self._active_sessions.get(session_id)
                if not session:
                    logger.error(f"Session {session_id} not found")
                    return False

                # First try to delete session directory and all contents
                session_dir = self.sessions_dir / session_id
                if session_dir.exists():
                    try:
                        shutil.rmtree(session_dir)
                        session_logger.info(f"Deleted session directory: {session_dir}")
                    except Exception as e:
                        session_logger.warning(f"Standard deletion failed for {session_dir}: {e}")

                        # Try Windows-specific fallback deletion
                        if os.name == 'nt':  # Windows
                            try:
                                session_logger.info(f"Attempting Windows-specific deletion for {session_dir}")

                                result = await asyncio.to_thread(self._windows_rmtree_fallback, session_dir)

                                if result.returncode == 0:
                                    session_logger.info(f"Successfully deleted directory using Windows rmdir: {session_dir}")
                                else:
                                    logger.error(f"Windows rmdir failed: {result.stderr}")
                                    # Don't proceed with memory cleanup if file deletion failed
                                    return False

                            except Exception as fallback_e:
                                logger.error(f"Windows fallback deletion also failed for {session_dir}: {fallback_e}")
                                # Don't proceed with memory cleanup if file deletion failed
                                return False
                        else:
                            # Not Windows, re-raise original error
                            logger.error(f"Failed to delete session directory {session_dir}: {e}")
                            return False

                # Only remove from memory after successful file deletion
                del self._active_sessions[session_id]
                self._awaiting_override_pass.discard(session_id)
                for other in self._active_sessions.values():  # issue #2745: a delete ends reply rights
                    other.reply_grants.pop(session_id, None)

                # Remove session lock
                if session_id in self._session_locks:
                    del self._session_locks[session_id]

                session_logger.info(f"Successfully deleted session {session_id}")
                return True

            except Exception as e:
                logger.error(f"Failed to delete session {session_id}: {e}")
                return False

    async def set_run_number(self, session_id: str, run_number: int) -> bool:
        """Persist the session's run number (no metadata notification: not user-visible state)."""
        async with self._get_session_lock(session_id):
            session = self._active_sessions.get(session_id)
            if not session:
                return False
            session.run_number = run_number
            await self._persist_session_state(session_id)
            return True

    async def update_session_order(self, session_id: str, order: int) -> bool:
        """Update session order"""
        async with self._get_session_lock(session_id):
            try:
                session = self._active_sessions.get(session_id)
                if not session:
                    logger.error(f"Session {session_id} not found")
                    return False

                session.order = order
                session.updated_at = datetime.now(UTC)
                await self._persist_session_state(session_id)
                await self._notify_metadata_change_callbacks(session_id)
                session_logger.info(f"Updated session {session_id} order to {order}")
                return True
            except Exception as e:
                logger.error(f"Failed to update session {session_id} order: {e}")
                return False

    async def update_session(
        self,
        session_id: str,
        template_manager: TemplateManager | None = None,
        **kwargs,
    ) -> bool:
        """Update session fields dynamically (for hierarchy management and config updates).

        CONFIG_FIELDS (permission_mode, allowed_tools, model, etc.) are written to
        session.config dict. All other known fields are set directly on the dataclass.

        Example:
            await session_manager.update_session(
                session_id,
                is_overseer=True,
                child_minion_ids=["child1", "child2"]
            )
        """
        async with self._get_session_lock(session_id):
            try:
                session = self._active_sessions.get(session_id)
                if not session:
                    logger.error(f"Session {session_id} not found")
                    return False

                touches_policies = "_replace_config" in kwargs or "relay_channel_policies" in kwargs
                sole = self._policy_sole_relay_id() if self._policy_sole_relay_id else None
                old_policies = (
                    normalize_policies(session.config.get("relay_channel_policies"), sole)
                    if touches_policies else {}
                )
                if "_replace_config" in kwargs and session_id in self._awaiting_override_pass:
                    self._awaiting_override_pass.discard(session_id)
                    old_policies = {}  # create-time overrides: nothing existed before
                for key, value in kwargs.items():
                    if key == "secret_fetch_token" and not value:
                        # Never blank the stored credential through a generic update.
                        continue
                    if key == "_replace_config":
                        config = {k: v for k, v in value.items() if k in CONFIG_FIELDS}
                        if isinstance(config.get("model"), str):
                            config["model"] = config["model"].strip() or None
                        session.config = config
                    elif key in CONFIG_FIELDS:
                        session.config[key] = value
                    elif hasattr(session, key):
                        setattr(session, key, value)
                    else:
                        logger.warning(f"Session field '{key}' does not exist, skipping")

                session.updated_at = datetime.now(UTC)
                await self._persist_session_state(session_id)
                if touches_policies:
                    self._notify_policy_change_callbacks(session_id, diff_policies(
                        old_policies,
                        normalize_policies(session.config.get("relay_channel_policies"), sole),
                    ), "config")
                await self._notify_metadata_change_callbacks(session_id)
                session_logger.info(f"Updated session {session_id} fields: {list(kwargs.keys())}")
                return True
            except Exception as e:
                logger.error(f"Failed to update session {session_id}: {e}")
                return False

    async def reorder_sessions(self, session_ids: list[str]) -> bool:
        """Reorder sessions by assigning sequential order values (within project context)"""
        try:
            # Filter sessions to only those that exist
            valid_session_ids = []
            for session_id in session_ids:
                session = self._active_sessions.get(session_id)
                if session:
                    valid_session_ids.append(session_id)
                else:
                    session_logger.warning(f"Session {session_id} not found during reorder")

            if not valid_session_ids:
                logger.error("No valid sessions found for reordering")
                return False

            # Update order values sequentially
            tasks = []
            for i, session_id in enumerate(valid_session_ids):
                tasks.append(self.update_session_order(session_id, i))

            results = await asyncio.gather(*tasks, return_exceptions=True)

            # Check if all updates succeeded
            success_count = sum(1 for result in results if result is True)

            if success_count == len(valid_session_ids):
                session_logger.info(f"Successfully reordered {success_count} sessions")
                return True
            else:
                logger.error(f"Reorder partially failed: {success_count}/{len(valid_session_ids)} sessions updated")
                return False

        except Exception as e:
            logger.error(f"Failed to reorder sessions: {e}")
            return False

    def add_state_change_callback(self, callback: Callable):
        """Add callback for session state changes"""
        self._state_change_callbacks.append(callback)

    async def _notify_state_change_callbacks(self, session_id: str, new_state: SessionState):
        """Notify registered callbacks about state changes"""
        session = self._active_sessions.get(session_id)
        is_processing = session.is_processing if session else False
        project_id = session.project_id if session else None
        for callback in self._state_change_callbacks:
            try:
                await callback(session_id, new_state, is_processing, project_id=project_id)
            except Exception as e:
                logger.error(f"Error in state change callback: {e}")

    def add_policy_change_callback(
        self, callback: Callable, sole_relay_id: Callable[[], str | None] | None = None
    ):
        """Register a sync ``callback(session_id, changes, source, extra)`` for audited relay
        policy writes (issue #2355). *sole_relay_id* lets legacy flat policy dicts be diffed
        under the Backend's only relay, as the read path does."""
        self._policy_change_callbacks.append(callback)
        if sole_relay_id is not None:
            self._policy_sole_relay_id = sole_relay_id

    def _notify_policy_change_callbacks(
        self, session_id: str, changes: list[dict], source: str,
        extra: dict[str, Any] | None = None,
    ) -> None:
        """Report one write's policy diff. Called under the session lock, so it must not
        block: callbacks only schedule work, and a failing one never breaks the write."""
        if not changes:
            return
        for callback in self._policy_change_callbacks:
            try:
                callback(session_id, changes, source, extra)
            except Exception:
                logger.exception("Error in policy change callback")

    def add_metadata_change_callback(self, callback: Callable):
        """Add callback for metadata-only session updates (issue #2159)."""
        self._metadata_change_callbacks.append(callback)

    async def _notify_metadata_change_callbacks(self, session_id: str):
        """Notify registered callbacks about a metadata-only update (issue #2159).

        Unlike _notify_state_change_callbacks, there is no new_state to report — the
        SessionState didn't change. Callbacks re-read current session info themselves.
        """
        for callback in self._metadata_change_callbacks:
            try:
                await callback(session_id)
            except Exception as e:
                logger.error(f"Error in metadata change callback: {e}")

    def add_processing_change_callback(self, callback: Callable):
        """Add callback for is_processing-only updates (issue #2184)."""
        self._processing_change_callbacks.append(callback)

    async def _notify_processing_change_callbacks(self, session_id: str, is_processing: bool):
        """Notify registered callbacks about an is_processing-only update (issue #2184).

        Unlike _notify_state_change_callbacks, there is no new SessionState to report —
        the state itself didn't change, only the processing flag.
        """
        for callback in self._processing_change_callbacks:
            try:
                await callback(session_id, is_processing)
            except Exception as e:
                logger.error(f"Error in processing change callback: {e}")

    def add_completion_callback(self, callback: Callable):
        """Add callback ``(session_id, marked_unread, is_ephemeral)`` for each counted finished turn
        (issue #2639); ``marked_unread`` is False for a quiet scheduled turn (#2616)."""
        self._completion_callbacks.append(callback)

    def add_lifecycle_record_callback(self, callback: Callable):
        """Add callback for a logical lifecycle action (issue #2184) — start/restart/
        reset/pause/resume/terminate, fired alongside (not instead of) the state_change
        emission for that transition."""
        self._lifecycle_record_callbacks.append(callback)

    async def _notify_lifecycle_record_callbacks(self, session_id: str, action: str):
        """Notify registered callbacks about a logical lifecycle action (issue #2184)."""
        for callback in self._lifecycle_record_callbacks:
            try:
                await callback(session_id, action)
            except Exception as e:
                logger.error(f"Error in lifecycle record callback: {e}")


def _derive_last_completion_from_jsonl(path: Path) -> datetime | None:
    """Scan messages.jsonl backwards for the most recent ResultMessage timestamp (issue #1513)."""
    try:
        with open(path, encoding='utf-8') as f:
            for line in reversed(f.readlines()):
                line = line.strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if msg.get('type') == 'result':
                    ts = msg.get('timestamp')
                    if isinstance(ts, str):
                        try:
                            return datetime.fromisoformat(ts)
                        except ValueError:
                            return None
                    elif isinstance(ts, (int, float)):
                        try:
                            return datetime.fromtimestamp(ts, tz=UTC)
                        except (OSError, OverflowError, ValueError):
                            return None
                    return None
        return None
    except Exception:
        return None
