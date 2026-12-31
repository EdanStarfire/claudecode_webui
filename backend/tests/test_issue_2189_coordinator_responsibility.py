"""AC1 (issue #2189, epic #1990 stage 7 coordinator-split, PR 11 FINAL): an
allowlist-with-per-entry-ceiling AST test over backend/session_coordinator.py.

session_coordinator.py is not purely construction-and-delegation by design — this
stage's own earlier PRs deliberately kept a real-logic residual in place (session
lifecycle operations, the state-change notify/relay cluster, PR 7's template-
override cluster). A bare whole-file line-count ceiling would be too brittle (any
future one-line delegation addition anywhere nudges the total), and a zero-
tolerance scan (AC4's router-boundary pattern, test_issue_2189_router_boundary.py)
doesn't fit a file that legitimately still carries real logic. Instead, modeled
directly on test_issue_2159_predicate_consistency.py's ALLOWLIST-with-inverse-
check pattern: every method/module-level function gets a per-name ceiling pinned
to its CURRENT size. Anything NOT in ALLOWLIST whose body exceeds DELEGATE_CEILING
(10 lines — comfortably enough for a thin pass-through to one of the 9 extracted
modules) fails, forcing a reviewed allowlist addition for any genuinely new
non-delegating logic. An inverse check confirms every allowlisted name still
exists (catches a stale entry left behind by a rename/removal).
"""

from __future__ import annotations

import ast
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
COORDINATOR_PATH = REPO_ROOT / "backend" / "session_coordinator.py"

# A thin delegating method/function (pass args through to an extracted module,
# maybe with a one-line docstring) fits comfortably within this many lines.
# Anything longer either belongs in ALLOWLIST (reviewed, pinned to its current
# size) or should be delegated to one of the 9 extracted modules instead.
DELEGATE_CEILING = 10

# name -> ceiling (body lines, lineno..end_lineno inclusive), pinned to the
# CURRENT size confirmed by direct file read during the issue #2189 PR 11
# investigation. Do NOT raise or lower these as a drive-by "improvement" —
# they're deliberately permissive of this stage's own acknowledged residual
# (see PR 11's plan, "Current State" section). A reviewer bumping a ceiling
# should be reacting to a real, reviewed change to that function, not
# smoothing over an unrelated refactor.
ALLOWLIST: dict[str, int] = {
    # --- Construction ---
    # Issue #2267 AC1: __init__ shrank 378->333 — the ~18 pure/already-built-
    # manager collaborators it used to construct inline now come from
    # coordinator_builder.build_core_managers()/build_legion_system(). The
    # remainder (plain-dict state init, and the 6 self-referential
    # X(coordinator=self) collaborators that need `self` to exist first) is
    # an acknowledged residual per AC1's own design — see coordinator_builder.py.
    # Issue #2268 AC1: 333->344 — constructs the one TenantContext for this
    # process (replacing the data_dir/Path("data") fallback expression) and
    # threads it into build_core_managers()/build_legion_system()/the 10
    # self-referential constructions below. The 10 inline constructions
    # themselves deliberately stayed put (see coordinator_builder.py's own
    # docstring) — only tenant_context construction/threading grew this.
    # Issue #2145: 344->346 — one process-bound `_background_tasks` state dict
    # (plain-dict state init, same residual category as above) plus its comment.
    # Issue #2333: 346->347 — one line constructing ProviderModelSwitch(self).
    # Issue #2103: 347->348 — one `self.relay = core.relay` line (RelayRuntime from
    # build_core_managers(); relay_manager/service/audit/gate/bridge/mcp_tools are properties).
    # Issue #2103 stage 3a: 348->349 — one `self.relay.inbound.bind(self)` line (delivery sink).
    # Issue #2362: 349->350 — one `self._pending_boot = PendingBoot(self)` line.
    # Issue #2550: 351->352 — one `self.global_group_manager = core.global_group_manager` line.
    # Issue #2631: 352->353 — one `self.followups = core.followups` line.
    # Issue #2637: 353->354 — one `FollowUpReplyPort(self).wire()` line.
    "__init__": 354,
    # --- Orchestration ---
    # Issue #2103: 69->70 — one `await self.relay_service.initialize()` line.
    # Issue #2103 stage 3a: 70->71 — one `await self.relay.inbound.start()` line.
    # Issue #2362: 71->72 — `await self._pending_boot.initialize()` (after the legacy queues)
    # plus `await self._pending_boot.arm()` as the last step, net one line.
    # Issue #2637: 72->73 — one `await self.followups.reconcile_replies()` line.
    # Issue #2723: 73->74 — one `self.summarizer.refresh_flags()` line.
    "initialize": 74,
    # Issue #2103 stage 3a: 23->24 — one `await self.relay.inbound.stop()` line.
    # Issue #2362: 24->25 — one `await self._pending_boot.stop()` line.
    "cleanup": 25,
    # --- Acknowledged "real logic" residual kept on the coordinator by
    # design: session lifecycle operations, the state-change notify/relay
    # cluster, callback-factory setters, tool-call tracking entry points. ---
    # Issue #2723: 76->78 — the `system_kind` parameter and its pass-through to the session manager.
    "create_session": 78,
    "create_ephemeral_session": 66,
    # Issue #2267 AC1: delete_session shrank 208->37 — now an orchestrator
    # calling the 11 step-split helpers below, in order, inside one try/except.
    # Issue #2103 stage 3a: 37->38 — one `await self.relay.inbound.on_session_deleted(...)` line.
    # Issue #2670: 38->39 — preserve the follow-ups before removal (+1), settle them in the
    # except path (+1), the success branch lost its follow-up line (-1).
    "delete_session": 39,
    "send_message": 65,
    "interrupt_session": 63,
    "set_permission_mode": 55,
    "set_model": 55,
    "add_directory": 45,
    "get_session_messages": 52,  # issue #2030: window kwargs delegate to SessionQuery
    "get_or_create_storage_manager": 33,
    "_validate_and_cleanup_projects": 74,
    "_initialize_existing_session_storage": 20,
    "set_audit_writer": 17,
    "set_permission_callback_factory": 17,
    "set_message_callback_registrar": 17,
    "update_session_name": 13,
    # Bumped 13->56 (issue #2193 PR 6): enqueue_message() stopped delegating to
    # queue_processor.py and now builds+delivers a Comm through pending_store/
    # delivery_gate directly (the regression-fix site for the inject_timestamp
    # heuristic — see delivery_gate.py's _should_inject_timestamp() docstring).
    # Issue #2637: 56->57 — the preset `comm_id` parameter line.
    "enqueue_message": 57,
    "get_session_resources": 12,
    "get_mcp_status": 12,
    "get_archive_resources": 13,
    # Added (issue #2193 PR 6): pause_queue() now re-starts delivery_gate's
    # when_idle loop itself when unpausing a session with a WHEN_IDLE item
    # pending, instead of delegating that decision to queue_processor.py.
    "pause_queue": 11,
    "create_tool_call": 19,
    "update_tool_call_permission_request": 11,
    "update_tool_call_permission_response": 11,
    "update_tool_call_result": 17,
    "_build_permission_handler": 21,
    "_send_session_failure_message": 20,
    "_check_sdk_generated_name": 24,
    "_notify_state_change": 20,
    "_notify_metadata_change": 13,
    "_notify_processing_change": 13,
    "_on_session_manager_lifecycle_record": 18,
    # --- PR 7's template-override cluster (deliberately kept here rather
    # than relocated to a 4th extracted module this late in the stage) ---
    "_init_session_overrides": 40,
    "_prune_inherited_mcp_snapshot": 31,
    "_migrate_stale_mcp_snapshots": 16,
    # --- Module-level helper functions: real logic that sits outside the
    # class but is late-imported back by message_pipeline.py/session_launcher.py.
    # Issue #2267 AC2: _normalize_result_usage/_delta_from_baseline/
    # _accumulate_subagent_usage moved to backend/analytics/usage.py (no longer
    # in this file at all — removed from this allowlist, not just shrunk).
    # _all_tier_fields_set/_build_model_map removed too: both are 8 lines,
    # already under DELEGATE_CEILING, so they never needed an entry here. ---
    "_render_inject_file": 38,
    "_resolve_analytics_model_label": 19,
    "_nested_metadata": 18,
    "_extract_send_comm_sender_attachments": 19,
    # Issue #2267 AC1: delete_session's own former body was split along its
    # existing step-boundary comments (0, 1, 1.5, 1.55, 1.6, 1.65, 1.7, 1.8, 2,
    # 3, 4) into private helpers — every one of them (and every further
    # sub-helper carved out of the larger steps, e.g. archiving's
    # kwargs-building/logging pieces) lands at or under DELEGATE_CEILING, so
    # none of delete_session's own step-split helpers need an entry here at
    # all (confirmed by AST re-measurement — see the allowlist-shrink note in
    # this issue's PR description for the before/after counts).
}


def _parse_coordinator() -> ast.Module:
    return ast.parse(COORDINATOR_PATH.read_text())


def _function_defs(tree: ast.Module):
    """Yield (name, body_len) for every module-level function and every
    SessionCoordinator method. body_len is end_lineno - lineno + 1 (the AST
    span of the def, including its own signature/docstring/body lines)."""
    for node in tree.body:
        if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef):
            yield node.name, node.end_lineno - node.lineno + 1
        if isinstance(node, ast.ClassDef) and node.name == "SessionCoordinator":
            for item in node.body:
                if isinstance(item, ast.FunctionDef | ast.AsyncFunctionDef):
                    yield item.name, item.end_lineno - item.lineno + 1


class TestAC1CoordinatorResponsibility:
    """Generic regression guard: any method/module-level function in
    session_coordinator.py exceeding the thin-delegate ceiling must be an
    explicit, reviewed ALLOWLIST entry — not silently-grown non-delegating
    logic."""

    def test_no_unallowlisted_function_exceeds_delegate_ceiling(self):
        violations: list[str] = []
        for name, length in _function_defs(_parse_coordinator()):
            ceiling = ALLOWLIST.get(name, DELEGATE_CEILING)
            if length > ceiling:
                violations.append(f"{name}: {length} lines (ceiling {ceiling})")
        assert not violations, (
            "Non-delegating method/function exceeds its line ceiling in "
            "session_coordinator.py — either delegate it to one of the 9 "
            "extracted modules, or add a reviewed ALLOWLIST entry pinned to "
            "its current size:\n" + "\n".join(sorted(violations))
        )

    def test_allowlist_entries_still_exist(self):
        """The inverse check: every ALLOWLIST entry must correspond to a
        function/method that still exists — an entry left behind by a
        rename/removal would silently exempt nothing, hiding whatever it was
        meant to cover."""
        found = {name for name, _ in _function_defs(_parse_coordinator())}
        stale = sorted(set(ALLOWLIST) - found)
        assert not stale, (
            "Stale ALLOWLIST entries (no function/method with this name "
            "exists in session_coordinator.py anymore):\n" + "\n".join(stale)
        )
