"""Registry of every top-level EventQueue event type (issue #2063, epic #1990 stage 2a-A).

Enumerates the 31 distinct `type` values actually produced across the 35 direct + 8 indirect
queue-append call sites audited for #2063 (see the issue for the full call-site table). Kept
honest by `shared/tests/test_event_registry_completeness.py`, which source-scans the producer
modules and asserts every literal `type` it finds is a key here.
"""

from dataclasses import dataclass, field

from shared.event_envelope import QUEUE_AUDIT, QUEUE_SESSION, QUEUE_UI


@dataclass(frozen=True)
class EventTypeSpec:
    queues: frozenset[str]  # one or more of QUEUE_UI/QUEUE_SESSION/QUEUE_AUDIT
    required_keys: frozenset[str] = field(default_factory=frozenset)
    # compare=False keeps EventTypeSpec hashable under @dataclass(frozen=True) — a plain
    # dict field would otherwise make the auto-generated __hash__ raise TypeError for
    # every spec, not just the ones that populate this override.
    required_keys_by_queue: dict[str, frozenset[str]] = field(
        default_factory=dict, compare=False
    )

    def required_keys_for(self, family: str) -> frozenset[str]:
        return self.required_keys_by_queue.get(family, self.required_keys)


TOP_LEVEL_EVENT_TYPES: dict[str, EventTypeSpec] = {
    "audit_event": EventTypeSpec(frozenset({QUEUE_AUDIT}), frozenset({"data"})),
    "audit_event_flush": EventTypeSpec(frozenset({QUEUE_AUDIT})),
    "notification": EventTypeSpec(frozenset({QUEUE_UI}), frozenset({"data"})),
    "schedule_monitor_error": EventTypeSpec(
        frozenset({QUEUE_UI}), frozenset({"legion_id", "schedule_id", "error"})
    ),
    "schedule_updated": EventTypeSpec(frozenset({QUEUE_UI}), frozenset({"schedule", "deleted"})),
    "schedule_execution": EventTypeSpec(
        frozenset({QUEUE_UI}), frozenset({"execution", "schedule_id"})
    ),
    "project_updated": EventTypeSpec(frozenset({QUEUE_UI}), frozenset({"data"})),
    "project_deleted": EventTypeSpec(frozenset({QUEUE_UI}), frozenset({"data"})),
    # Issue #2550: global groups. Definitions (full list) and batched membership changes get
    # their own events so the frontend never refetches sessions (project_updated would).
    "global_groups_updated": EventTypeSpec(frozenset({QUEUE_UI}), frozenset({"data"})),
    "global_group_assignment": EventTypeSpec(frozenset({QUEUE_UI}), frozenset({"data"})),
    # Issue #2744: a group of sessions changed project ({moves, projects, schedule_ids}); patches
    # the stores in place, never a session refetch.
    "sessions_moved": EventTypeSpec(frozenset({QUEUE_UI}), frozenset({"data"})),
    # Issue #2630: one session's fleet attention entry changed (None = needs nothing any more)
    "attention_changed": EventTypeSpec(frozenset({QUEUE_UI}), frozenset({"data"})),
    "summary_headline": EventTypeSpec(frozenset({QUEUE_UI}), frozenset({"data"})),
    "summary_headlines_changed": EventTypeSpec(frozenset({QUEUE_UI}), frozenset({"data"})),
    # Issue #2631: one event per follow-up change (data: {followup}); separate from attention.
    "followup_updated": EventTypeSpec(frozenset({QUEUE_UI}), frozenset({"data"})),
    "session_deleted": EventTypeSpec(frozenset({QUEUE_UI}), frozenset({"data"})),
    "state_change": EventTypeSpec(frozenset({QUEUE_UI}), frozenset({"data"})),
    # Issue #2159 (epic #1990 stage 6a): the 13 session metadata setters (name,
    # sdk_generated_name, permission_mode, model, allowed_tools, latest_message,
    # mark_completion/viewed/unread/read, order, the generic update_session(), and
    # the ephemeral-flag broadcast) used to piggyback on state_change even though
    # the SessionState itself never changed. Same payload shape as state_change
    # (same consumer-side `_broadcast_state_change`-style handler), just its own
    # type — same pattern as stream_reset's own additive entry (stage 5a).
    "session_metadata_updated": EventTypeSpec(frozenset({QUEUE_UI}), frozenset({"data"})),
    # Issue #2184 (epic #1990 stage 6 residuals): is_processing-only updates split out
    # of state_change the same way session_metadata_updated was in #2159 — a turn
    # starting/ending never changes SessionState itself. Same payload shape as
    # session_metadata_updated (same consumer-side `_broadcast_metadata_change`-style
    # handler), just its own type.
    "processing_change": EventTypeSpec(frozenset({QUEUE_UI}), frozenset({"data"})),
    "server_restarting": EventTypeSpec(frozenset({QUEUE_UI}), frozenset({"message"})),
    "mcp_oauth_complete": EventTypeSpec(frozenset({QUEUE_UI}), frozenset({"server_id"})),
    "secret_oauth_complete": EventTypeSpec(
        frozenset({QUEUE_UI}), frozenset({"flow_id", "success"})
    ),
    "secret_refreshed": EventTypeSpec(frozenset({QUEUE_UI}), frozenset({"secret_name"})),
    "secret_refresh_failed": EventTypeSpec(
        frozenset({QUEUE_UI, QUEUE_SESSION}),
        required_keys=frozenset({"secret_name", "error"}),  # web_server.py's flat UI-queue shape
        required_keys_by_queue={QUEUE_SESSION: frozenset({"data"})},  # routers/secrets.py's wrapped shape
    ),
    "mcp_oauth_refreshed": EventTypeSpec(frozenset({QUEUE_UI}), frozenset({"server_id"})),
    "rate_limits_update": EventTypeSpec(frozenset({QUEUE_UI}), frozenset({"data"})),
    "session_reset": EventTypeSpec(frozenset({QUEUE_UI}), frozenset({"data"})),
    "session_watchdog_alert": EventTypeSpec(
        frozenset({QUEUE_UI}), frozenset({"session_id", "watchdog", "details"})
    ),
    # required_keys={"data"} matches these two types' sole producer
    # (legion_mcp_tools.py's broadcast_ui_event() calls, which nest their fields
    # under "data") — found via emit()'s registry validation during 2a-B; previously
    # invisible since raw .append() never checked shape (issue #2063).
    "session_self_restart": EventTypeSpec(
        frozenset({QUEUE_UI}), frozenset({"data"})
    ),
    "session_restart_error": EventTypeSpec(
        frozenset({QUEUE_UI}), frozenset({"data"})
    ),
    "resource_registered": EventTypeSpec(frozenset({QUEUE_SESSION}), frozenset({"resource"})),
    "link_registered": EventTypeSpec(frozenset({QUEUE_SESSION}), frozenset({"link"})),
    "link_removed": EventTypeSpec(frozenset({QUEUE_SESSION}), frozenset({"label"})),
    "queue_update": EventTypeSpec(frozenset({QUEUE_SESSION}), frozenset({"action", "item"})),
    "usage_updated": EventTypeSpec(frozenset({QUEUE_SESSION}), frozenset({"session_id", "usage"})),
    "assistant_delta": EventTypeSpec(
        frozenset({QUEUE_SESSION}), frozenset({"session_id", "data"})
    ),
    "thinking_tokens_update": EventTypeSpec(
        frozenset({QUEUE_SESSION}), frozenset({"session_id", "data"})
    ),
    "message": EventTypeSpec(frozenset({QUEUE_SESSION}), frozenset({"session_id", "data"})),
    "context_update": EventTypeSpec(
        frozenset({QUEUE_SESSION}), frozenset({"input_tokens", "context_window", "context_pct"})
    ),
    "tool_call": EventTypeSpec(frozenset({QUEUE_SESSION}), frozenset({"session_id", "data"})),
    "resource_removed": EventTypeSpec(frozenset({QUEUE_SESSION}), frozenset({"resource_id"})),
    # Epic #1990 stage 5a: emitted by src/poll_relay.py into a LOCAL queue (never by a
    # Backend-side producer) when it observes the polled Backend epoch change from what
    # it last saw for that stream — a Backend restart made explicit, not inferred from
    # cursor magnitude. Valid on both queue families: the UI relay and every session relay
    # can each independently observe an epoch change.
    "stream_reset": EventTypeSpec(
        frozenset({QUEUE_UI, QUEUE_SESSION}), frozenset({"old_epoch", "new_epoch"})
    ),
    "proxy_event": EventTypeSpec(
        frozenset({QUEUE_SESSION}), frozenset({"data"})
    ),  # the arbitrary-type default; AC4 pins/validates this at the HTTP boundary in 2a-B
}

# Nested within `message`'s `data.type` (MessageType enum, backend/message_parser.py) + "tool_call"
MESSAGE_DATA_TYPES: frozenset[str] = frozenset(
    {
        "system",
        "assistant",
        "user",
        "result",
        "tool_use",
        "tool_result",
        "tool_error",
        "permission_request",
        "permission_response",
        "thinking",
        "session_start",
        "session_end",
        "status_update",
        "processing",
        "error",
        "warning",
        "exception",
        "unknown",
        "tool_call",
    }
)  # 18 MessageType values + tool_call = 19

# `system`-typed messages' `subtype` field
SYSTEM_SUBTYPES: frozenset[str] = frozenset(
    {
        "client_launched",
        "ephemeral_orphan_resolved",  # issue #2165: boot-recovered orphaned ephemeral session
        "interrupt",
        "mcp_server_degraded",
        "session_failed",
        "stderr",
        "task_notification",
        "task_progress",
        "task_started",
        "task_updated",
        "unknown",
        "local_command_response",
        "agent_notification",
        "api_retry",
        "permission_mode_change",
        "replay_complete",  # mock-SDK fixture-replay-finished marker (backend/mock_sdk.py)
        # Issue #2084 stage 3-A: real, currently-flowing SDK-native subtype values that are
        # only ever *compared* in existing code, never literal-constructed — so the regex-based
        # completeness scan above can't detect their absence, but they are real values a
        # "reconciled" vocabulary (AC5) must list.
        "init",                   # real SDK init-message subtype; code only used it as a
                                   # fallback default (`... or "init"`), never literal-constructed
        "hook_started",
        "hook_response",
        "status",
        "compact_boundary",
        "microcompact_boundary",  # explicitly distinct from compact_boundary (session_coordinator.py)
        "tengu_api_retry",        # alternate spelling of api_retry, both real, both kept distinct
    }
)

# issue #310 DisplayProjection — present on `message`/`tool_call` data as an optional nested
# dict (`tool_states`, etc.); not deep-validated here, just recorded as a known optional key
# so the completeness test doesn't flag it as an unexpected field.
KNOWN_OPTIONAL_DATA_KEYS: frozenset[str] = frozenset({"display"})


def export_json() -> dict:
    """Flattened, JSON-serializable form of the registry for 2b's frontend test (AC8)."""
    return {
        "top_level_event_types": {
            event_type: {
                "queues": sorted(spec.queues),
                "required_keys": sorted(spec.required_keys),
                "required_keys_by_queue": {
                    queue: sorted(keys)
                    for queue, keys in sorted(spec.required_keys_by_queue.items())
                },
            }
            for event_type, spec in TOP_LEVEL_EVENT_TYPES.items()
        },
        "message_data_types": sorted(MESSAGE_DATA_TYPES),
        "system_subtypes": sorted(SYSTEM_SUBTYPES),
        "known_optional_data_keys": sorted(KNOWN_OPTIONAL_DATA_KEYS),
    }
