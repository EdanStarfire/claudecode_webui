"""
SchedulerService - Background asyncio service for cron-based schedule execution.

Ticks every 30 seconds, evaluates cron expressions via croniter, and delivers
due prompts to owning minions through SessionCoordinator.enqueue_message().
"""

import asyncio
import json
import os
import shlex
import time
import uuid
from datetime import UTC, datetime
from typing import TYPE_CHECKING

from backend.config_resolution import resolve_effective_config
from backend.docker_utils import (
    find_session_container,
    find_session_container_any_state,
    run_command_in_container,
    run_command_on_host,
)
from backend.models.legion_models import SenderType
from backend.models.schedule_models import (
    Schedule,
    ScheduleExecution,
    ScheduleMetrics,
    ScheduleStatus,
    cap_stream,
    get_next_run,
    get_next_run_after,
    is_error_status,
    validate_cron_expression,
)
from backend.session_lifecycle import (
    is_auto_startable,
    is_deliverable,
    is_errored,
    is_live,
    is_paused,
    is_terminal,
    is_terminating,
)
from backend.session_manager import SessionState
from backend.task_utils import task_done_log_exception
from shared.logging_config import get_logger

if TYPE_CHECKING:
    from backend.legion_system import LegionSystem

legion_logger = get_logger("legion", "SCHEDULER")

# Issue #2638: longest stored failure text, and the cap when counting runs missed in a downtime.
MAX_FAILURE_TEXT = 300
MAX_MISSED_COUNT = 1000


class _ScheduleAutoDeletedError(Exception):
    """Sentinel raised by update_schedule when edit-time recompute triggers auto-delete."""

    def __init__(self, schedule: "Schedule"):
        super().__init__("schedule auto-deleted")
        self.schedule = schedule


class ScheduleLookupError(Exception):
    """Base class for resolve_schedule_for_minion() failures."""


class ScheduleNotFoundError(ScheduleLookupError):
    """No schedule matched the given identifier."""

    def __init__(self, identifier_type: str, identifier: str):
        super().__init__(f"Schedule not found by {identifier_type}: {identifier}")
        self.identifier_type = identifier_type
        self.identifier = identifier


class ScheduleAmbiguousNameError(ScheduleLookupError):
    """More than one of the caller's own schedules share the given name."""

    def __init__(self, schedule_name: str, count: int):
        super().__init__(f"Ambiguous schedule name '{schedule_name}': {count} matches")
        self.schedule_name = schedule_name
        self.count = count


class ScheduleOwnershipError(ScheduleLookupError):
    """The resolved schedule is not owned by the calling minion."""

    def __init__(self, schedule: "Schedule"):
        super().__init__(f"Schedule {schedule.schedule_id} is not owned by the caller")
        self.schedule = schedule


TICK_INTERVAL = 30  # seconds between scheduler evaluations


class SchedulerService:
    """Background service that evaluates cron schedules and fires due prompts."""

    def __init__(self, system: "LegionSystem"):
        self.system = system
        self._schedules: dict[str, Schedule] = {}  # schedule_id -> Schedule
        self._task: asyncio.Task | None = None
        self._running = False
        self._schedule_broadcast_callback = None
        # Per-session inflight script tracking (issue #1356)
        self._inflight_scripts_by_session: dict[str, set[str]] = {}  # session_id -> {schedule_id}
        # Issue #1372: Per-legion metrics cache and rotation trigger counter
        self._metrics_cache: dict[str, dict[str, ScheduleMetrics]] = {}  # legion_id -> {schedule_id -> ScheduleMetrics}
        self._appends_since_rotation: dict[str, int] = {}  # legion_id -> count
        # Held while a tick fires schedules, a manual run fires one, or a project move transfers
        # schedules: a due run is neither fired against half-moved data nor lost (it fires on
        # the next tick, in the new project).
        self._move_lock = asyncio.Lock()

    def set_schedule_broadcast_callback(self, callback):
        """Set callback for broadcasting schedule events to WebSocket clients.

        Args:
            callback: Async function(legion_id, event_data) to broadcast schedule events
        """
        self._schedule_broadcast_callback = callback

    async def start(self):
        """Start the scheduler background loop."""
        if self._running:
            return
        self._running = True
        self._task = asyncio.create_task(self._scheduler_loop())
        legion_logger.info("SchedulerService started")

    async def stop(self):
        """Stop the scheduler background loop gracefully."""
        self._running = False
        if self._task and not self._task.done():
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
        self._task = None
        legion_logger.info("SchedulerService stopped")

    async def _scheduler_loop(self):
        """Main loop: tick every TICK_INTERVAL seconds, fire due schedules."""
        while self._running:
            try:
                await self._tick()
            except Exception as e:
                legion_logger.error(f"Scheduler tick error: {e}")
            try:
                await asyncio.sleep(TICK_INTERVAL)
            except asyncio.CancelledError:
                break

    async def _tick(self):
        """Evaluate all active schedules and fire any that are due."""
        async with self._move_lock:
            await self._tick_locked()

    async def _tick_locked(self):
        now = datetime.now(UTC).timestamp()
        for schedule in list(self._schedules.values()):
            if schedule.status != ScheduleStatus.ACTIVE:
                continue
            if schedule.next_run is None:
                continue
            if now < schedule.next_run:
                continue

            if schedule.schedule_type == "script":
                target_id = schedule.minion_id or schedule.ephemeral_agent_id
                # Same-schedule overlap guard: skip if previous fire still in-flight
                if schedule.schedule_id in self._inflight_scripts_by_session.get(target_id, set()):
                    legion_logger.info(
                        f"Skipping script schedule {schedule.schedule_id} — "
                        "previous run still in progress"
                    )
                    schedule.next_run = get_next_run(schedule.cron_expression)
                    await self._record_missed(schedule, "still_running", now)
                    continue
                self._inflight_scripts_by_session.setdefault(target_id, set()).add(schedule.schedule_id)
                t = asyncio.create_task(self._fire_script_with_cleanup(schedule, target_id, now))
                t.add_done_callback(task_done_log_exception)
            elif schedule.schedule_type == "auto_resume":
                await self._fire_auto_resume_schedule(schedule, now)
            else:
                await self._fire_schedule(schedule, now)

    # ── CRUD Operations ──

    async def create_schedule(
        self,
        legion_id: str,
        name: str,
        cron_expression: str,
        prompt: str = "",
        minion_id: str | None = None,
        minion_name: str | None = None,
        reset_session: bool = False,
        max_retries: int = 3,
        timeout_seconds: int = 3600,
        session_config: dict | None = None,
        ephemeral_agent_id: str | None = None,
        schedule_type: str = "prompt",
        script_command: str | None = None,
        script_timeout_seconds: int = 60,
        repeat_count: int | None = None,
        mark_unread: bool = False,
    ) -> Schedule:
        """Create a new schedule.

        Either minion_id (permanent) or session_config (ephemeral) must be provided.
        For ephemeral schedules, ephemeral_agent_id should be the pre-created agent session.

        Raises:
            ValueError: If cron expression is invalid or neither mode specified.
        """
        if not validate_cron_expression(cron_expression):
            raise ValueError(f"Invalid cron expression: {cron_expression}")

        if not minion_id and not session_config:
            raise ValueError("Either minion_id (permanent) or session_config (ephemeral) is required")

        schedule = Schedule(
            schedule_id=str(uuid.uuid4()),
            legion_id=legion_id,
            minion_id=minion_id,
            minion_name=minion_name,
            name=name,
            cron_expression=cron_expression,
            prompt=prompt,
            reset_session=reset_session,
            status=ScheduleStatus.ACTIVE,
            max_retries=max_retries,
            timeout_seconds=timeout_seconds,
            next_run=get_next_run(cron_expression),
            session_config=session_config,
            ephemeral_agent_id=ephemeral_agent_id,
            schedule_type=schedule_type,
            script_command=script_command,
            script_timeout_seconds=script_timeout_seconds,
            repeat_count=repeat_count,
            mark_unread=mark_unread,
        )

        self._schedules[schedule.schedule_id] = schedule
        await self._persist_schedules(legion_id)
        await self._broadcast_schedule_event(legion_id, schedule)

        mode = "ephemeral" if session_config else "permanent"
        target = minion_id or ephemeral_agent_id or "ephemeral"
        legion_logger.info(
            f"Schedule created: {schedule.schedule_id} '{name}' "
            f"({mode}) for {target} in legion {legion_id}"
        )
        return schedule

    async def list_schedules(
        self,
        legion_id: str,
        minion_id: str | None = None,
        status: ScheduleStatus | None = None,
    ) -> list[Schedule]:
        """List schedules with optional filters."""
        results = []
        for s in self._schedules.values():
            if s.legion_id != legion_id:
                continue
            if minion_id and s.minion_id != minion_id:
                continue
            if status and s.status != status:
                continue
            results.append(s)
        return sorted(results, key=lambda s: s.created_at, reverse=True)

    async def get_schedule(self, schedule_id: str) -> Schedule | None:
        """Get a single schedule by ID."""
        return self._schedules.get(schedule_id)

    async def resolve_schedule_for_minion(
        self,
        minion_id: str,
        schedule_id: str | None = None,
        schedule_name: str | None = None,
    ) -> Schedule:
        """Resolve a schedule owned by minion_id, by ID or by name.

        ID lookups are global-then-ownership-checked. Name lookups are pre-scoped
        to the calling minion's own schedules, so a name collision with another
        minion's schedule is invisible — it surfaces as not-found, never as
        someone else's schedule.

        Raises:
            ScheduleNotFoundError: No schedule matched the given identifier.
            ScheduleAmbiguousNameError: More than one of the caller's schedules share the name.
            ScheduleOwnershipError: The ID-resolved schedule belongs to a different minion.
        """
        if schedule_id:
            schedule = self._schedules.get(schedule_id)
            if not schedule:
                raise ScheduleNotFoundError("ID", schedule_id)
            if schedule.minion_id != minion_id:
                raise ScheduleOwnershipError(schedule)
            return schedule

        matches = [
            s for s in self._schedules.values()
            if s.minion_id == minion_id and s.name == schedule_name
        ]
        if not matches:
            raise ScheduleNotFoundError("name", schedule_name)
        if len(matches) > 1:
            raise ScheduleAmbiguousNameError(schedule_name, len(matches))
        return matches[0]

    async def update_schedule(self, schedule_id: str, **fields) -> Schedule:
        """Update mutable schedule fields (name, cron_expression, prompt, max_retries, timeout_seconds).

        Raises:
            ValueError: If schedule not found or invalid cron expression.
        """
        schedule = self._schedules.get(schedule_id)
        if not schedule:
            raise ValueError(f"Schedule {schedule_id} not found")

        # Issue #1572: auto_resume schedules are internally-created-only — editing
        # cron_expression here would recalculate next_run from the inert placeholder
        # cron via get_next_run() below, silently discarding the real one-time
        # fire_at it depends on (same hazard _load_schedules() guards against on
        # boot reload). Reject the whole edit rather than allow-listing individual
        # safe fields, since nothing about this schedule type is meant to be
        # user-editable.
        if schedule.schedule_type == "auto_resume":
            raise ValueError("Auto-resume schedules cannot be edited — cancel (delete) instead")

        if "cron_expression" in fields:
            if not validate_cron_expression(fields["cron_expression"]):
                raise ValueError(f"Invalid cron expression: {fields['cron_expression']}")

        allowed = {
            "name", "cron_expression", "prompt", "max_retries", "timeout_seconds",
            "session_config", "script_command", "script_timeout_seconds", "repeat_count", "mark_unread",
        }
        for key, value in fields.items():
            if key in allowed:
                setattr(schedule, key, value)

        # Recalculate next_run if cron changed
        if "cron_expression" in fields and schedule.status == ScheduleStatus.ACTIVE:
            schedule.next_run = get_next_run(schedule.cron_expression)

        # Issue #2638: a missed time may no longer fit the edited plan
        if "cron_expression" in fields:
            schedule.missed_at = schedule.missed_cause = None
            schedule.missed_count = 0

        schedule.updated_at = datetime.now(UTC).timestamp()

        # Edit-time recompute: if the new repeat_count has already been reached, auto-delete
        if "repeat_count" in fields and schedule.repeat_count is not None:
            if schedule.fire_count >= schedule.repeat_count:
                await self.delete_schedule(schedule_id)
                raise _ScheduleAutoDeletedError(schedule)

        await self._persist_schedules(schedule.legion_id)
        await self._broadcast_schedule_event(schedule.legion_id, schedule)
        return schedule

    async def pause_schedule(self, schedule_id: str, reason: str = "owner") -> Schedule:
        """Pause an active schedule; reason is "owner" (REST) or "agent" (MCP tool), issue #2638.

        Raises:
            ValueError: If schedule not found or not active.
        """
        schedule = self._schedules.get(schedule_id)
        if not schedule:
            raise ValueError(f"Schedule {schedule_id} not found")
        if schedule.status != ScheduleStatus.ACTIVE:
            raise ValueError(f"Schedule {schedule_id} is not active (status: {schedule.status.value})")

        schedule.status = ScheduleStatus.PAUSED
        schedule.paused_reason = reason
        schedule.paused_at = datetime.now(UTC).timestamp()
        schedule.updated_at = schedule.paused_at
        await self._persist_schedules(schedule.legion_id)
        await self._broadcast_schedule_event(schedule.legion_id, schedule)
        legion_logger.info(f"Schedule paused ({reason}): {schedule_id}")
        return schedule

    async def resume_schedule(self, schedule_id: str) -> Schedule:
        """Resume a paused schedule.

        Raises:
            ValueError: If schedule not found or not paused.
        """
        schedule = self._schedules.get(schedule_id)
        if not schedule:
            raise ValueError(f"Schedule {schedule_id} not found")
        if schedule.status != ScheduleStatus.PAUSED:
            raise ValueError(
                f"Schedule {schedule_id} is not paused (status: {schedule.status.value})"
            )

        schedule.status = ScheduleStatus.ACTIVE
        schedule.next_run = get_next_run(schedule.cron_expression)
        schedule.failure_count = 0
        schedule.paused_reason = None
        schedule.paused_at = None
        schedule.last_failure_at = None
        schedule.last_failure_message = None
        schedule.updated_at = datetime.now(UTC).timestamp()
        await self._persist_schedules(schedule.legion_id)
        await self._broadcast_schedule_event(schedule.legion_id, schedule)
        legion_logger.info(f"Schedule resumed: {schedule_id}")
        return schedule

    async def delete_schedule(self, schedule_id: str) -> bool:
        """Remove a schedule entirely.

        Raises:
            ValueError: If schedule not found.
        """
        schedule = self._schedules.get(schedule_id)
        if not schedule:
            raise ValueError(f"Schedule {schedule_id} not found")

        legion_id = schedule.legion_id
        del self._schedules[schedule_id]
        await self._persist_schedules(legion_id)
        await self._broadcast_schedule_event(legion_id, schedule, deleted=True)
        legion_logger.info(f"Schedule deleted: {schedule_id}")
        return True

    async def delete_schedules_for_minion(self, minion_id: str) -> int:
        """Delete all schedules owned by a minion (used on disposal / session delete).

        Returns:
            Number of schedules deleted.
        """
        deleted = 0
        affected_legions = set()
        for schedule_id, schedule in list(self._schedules.items()):
            if schedule.minion_id != minion_id:
                continue
            affected_legions.add(schedule.legion_id)
            del self._schedules[schedule_id]
            await self._broadcast_schedule_event(schedule.legion_id, schedule, deleted=True)
            deleted += 1

        for legion_id in affected_legions:
            await self._persist_schedules(legion_id)

        if deleted > 0:
            legion_logger.info(
                f"Deleted {deleted} schedules for disposed minion {minion_id}"
            )
        return deleted

    # ── Auto-Resume (issue #1572) ──

    def _find_auto_resume_schedule(self, session_id: str) -> Schedule | None:
        return next(
            (
                s for s in self._schedules.values()
                if s.minion_id == session_id and s.schedule_type == "auto_resume"
            ),
            None,
        )

    def planned_auto_resume_at(self, session_id: str) -> float | None:
        """Epoch time of the session's planned auto-resume, if one is scheduled (issue #2630)."""
        schedule = self._find_auto_resume_schedule(session_id)
        if schedule is None or schedule.status != ScheduleStatus.ACTIVE:
            return None
        return schedule.next_run

    async def upsert_auto_resume_schedule(
        self,
        legion_id: str,
        session_id: str,
        session_name: str | None,
        fire_at: float,
        fire_at_source: str | None = None,
    ) -> Schedule:
        """Create, or bump the fire time of, the one pending auto-resume schedule
        for a session.

        Identity is `(minion_id=session_id, schedule_type="auto_resume")` — at most
        one exists per session at a time. A second rate-limit hit before the first
        one fires bumps `next_run` to the new (later) expiry instead of creating a
        duplicate. Bypasses update_schedule()'s allowed-fields whitelist since
        `next_run` is scheduler-internal state, not a user-editable field.

        `fire_at_source` records which tier of the fire_at resolver produced this
        expiry (issue #2190, AC2) — purely informational, not consulted for firing.
        """
        existing = self._find_auto_resume_schedule(session_id)
        if existing is not None:
            existing.next_run = fire_at
            existing.fire_at_source = fire_at_source
            existing.updated_at = datetime.now(UTC).timestamp()
            await self._persist_schedules(existing.legion_id)
            await self._broadcast_schedule_event(existing.legion_id, existing)
            legion_logger.info(
                f"Auto-resume schedule {existing.schedule_id} for session {session_id} "
                f"bumped to fire_at={fire_at}"
            )
            return existing

        schedule = Schedule(
            schedule_id=str(uuid.uuid4()),
            legion_id=legion_id,
            minion_id=session_id,
            minion_name=session_name,
            name="Auto-resume after rate limit",
            # Inert placeholder — never consulted for firing decisions. next_run is
            # set directly below, and repeat_count=1 deletes the schedule right
            # after its one fire, so the cron engine never runs against this.
            cron_expression="0 0 * * *",
            prompt="",
            status=ScheduleStatus.ACTIVE,
            next_run=fire_at,
            schedule_type="auto_resume",
            repeat_count=1,
            fire_at_source=fire_at_source,
        )
        self._schedules[schedule.schedule_id] = schedule
        await self._persist_schedules(legion_id)
        await self._broadcast_schedule_event(legion_id, schedule)
        legion_logger.info(
            f"Auto-resume schedule {schedule.schedule_id} created for session "
            f"{session_id}, fire_at={fire_at}"
        )
        return schedule

    async def cancel_auto_resume_schedule(self, session_id: str) -> bool:
        """Delete the pending auto-resume schedule for a session, if any.

        No-op if none exists. Scoped to the manual-user-send call site only (issue
        #1572 decision #4) — other delivery paths must not call this.
        """
        existing = self._find_auto_resume_schedule(session_id)
        if existing is None:
            return False
        await self.delete_schedule(existing.schedule_id)
        legion_logger.info(
            f"Auto-resume schedule {existing.schedule_id} for session {session_id} "
            "cancelled (manual user send)"
        )
        return True

    async def get_schedule_history(
        self,
        legion_id: str,
        schedule_id: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> list[ScheduleExecution]:
        """Read execution history from schedule_history.jsonl."""
        data_dir = self.system.session_port.data_dir
        history_file = data_dir / "legions" / legion_id / "schedule_history.jsonl"
        if not history_file.exists():
            return []

        executions = []
        try:
            with open(history_file) as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    data = json.loads(line)
                    if schedule_id and data.get("schedule_id") != schedule_id:
                        continue
                    executions.append(ScheduleExecution.from_dict(data))
        except Exception as e:
            legion_logger.error(f"Error reading schedule history for legion {legion_id}: {e}")
            return []

        # Return newest first, with pagination
        executions.reverse()
        return executions[offset : offset + limit]

    # ── Project move ──

    async def move_schedules(
        self, session_ids: list[str], src: str, dst: str, planned_ids: set[str] | None = None,
    ) -> set[str]:
        """Move the schedules of ``session_ids`` (plus ``planned_ids``) from project ``src`` to ``dst``.

        State, next run, history and figures are copied as they are; only ``legion_id`` changes.
        Idempotent. Runs under the tick lock. Returns the moved schedule ids."""
        from backend.legion import schedule_transfer
        from backend.legion.history_rotator import HistoryRotator

        wanted = set(session_ids)
        async with self._move_lock:
            ids = set(planned_ids or ())
            ids |= {
                s.schedule_id for s in self._schedules.values()
                if s.legion_id == src and s.minion_id in wanted
            }
            moved = [self._schedules[i] for i in ids if i in self._schedules]
            for schedule in moved:
                schedule.legion_id = dst
            if moved:
                await self._persist_schedules(dst)
            data_dir = self.system.session_port.data_dir
            rotator = getattr(self.system, "history_rotator", None)
            if isinstance(rotator, HistoryRotator):
                first, second = sorted((src, dst))
                async with rotator.appender_lock(first), rotator.appender_lock(second):
                    schedule_transfer.transfer_all(data_dir, ids, list(session_ids), src, dst)
            else:
                schedule_transfer.transfer_all(data_dir, ids, list(session_ids), src, dst)
            self._metrics_cache.pop(src, None)
            self._metrics_cache.pop(dst, None)
            for schedule in moved:
                await self._broadcast_schedule_event(src, schedule, deleted=True)
                await self._broadcast_schedule_event(dst, schedule)
            return ids

    # ── Manual Trigger ──

    async def run_now(self, schedule_id: str) -> dict:
        """Manually trigger a schedule execution immediately.

        Reuses existing fire logic with trigger="manual".
        Does NOT recalculate next_run — preserves cron schedule.

        Raises:
            ValueError: If schedule not found or cancelled.
            RuntimeError: If ephemeral agent is currently active.
        """
        async with self._move_lock:
            return await self._run_now_locked(schedule_id)

    async def _run_now_locked(self, schedule_id: str) -> dict:
        schedule = self._schedules.get(schedule_id)
        if not schedule:
            raise ValueError(f"Schedule {schedule_id} not found")

        # For ephemeral schedules, check if agent is currently active
        if schedule.session_config is not None and schedule.ephemeral_agent_id:
            session_info = (
                await self.system.session_port.session_manager.get_session_info(
                    schedule.ephemeral_agent_id
                )
            )
            if session_info and (is_live(session_info.state) or is_deliverable(session_info.state)):
                raise RuntimeError(
                    f"Ephemeral agent {schedule.ephemeral_agent_id} is currently active"
                )

        now = datetime.now(UTC).timestamp()

        # Save next_run before firing (fire methods recalculate it for cron)
        saved_next_run = schedule.next_run

        if schedule.schedule_type == "script":
            target_id = schedule.minion_id or schedule.ephemeral_agent_id
            self._inflight_scripts_by_session.setdefault(target_id, set()).add(schedule.schedule_id)
            t = asyncio.create_task(
                self._fire_script_with_cleanup(schedule, target_id, now, trigger="manual")
            )
            t.add_done_callback(task_done_log_exception)
        elif schedule.schedule_type == "auto_resume":
            await self._fire_auto_resume_schedule(schedule, now, trigger="manual")
        else:
            await self._fire_schedule(schedule, now, trigger="manual")

        # Restore next_run to preserve cron schedule
        schedule.next_run = saved_next_run
        schedule.updated_at = datetime.now(UTC).timestamp()
        await self._persist_schedules(schedule.legion_id)

        legion_logger.info(f"Schedule {schedule_id} manually triggered")
        return {"status": "queued", "schedule_id": schedule_id}

    # ── Execution ──

    async def _fire_schedule(self, schedule: Schedule, now: float, trigger: str = "cron"):
        """Fire a due schedule — delegates to permanent or ephemeral path."""
        if schedule.session_config is not None:
            await self._fire_ephemeral_schedule(schedule, now, trigger=trigger)
        else:
            await self._fire_permanent_schedule(schedule, now, trigger=trigger)

    async def _fire_permanent_schedule(self, schedule: Schedule, now: float, trigger: str = "cron"):
        """Fire a permanent schedule by enqueuing the prompt to an existing minion."""
        legion_logger.info(
            f"Firing schedule {schedule.schedule_id} '{schedule.name}' "
            f"for minion {schedule.minion_id}"
        )

        # Issue #2638: the previous run still waiting in the queue is a missed run; the new
        # run is queued anyway (this only records).
        if trigger == "cron":
            if self._previous_run_queued(schedule):
                await self._record_missed(schedule, "still_queued", now, persist=False)
            else:
                self._clear_missed(schedule)

        # Increment fire_count before work so crashes still consume the count (issue #1538)
        schedule.fire_count += 1
        await self._persist_schedules(schedule.legion_id)

        # Get minion state for execution record
        minion_state = "unknown"
        try:
            session_info = (
                await self.system.session_port.session_manager.get_session_info(
                    schedule.minion_id
                )
            )
            if session_info:
                minion_state = session_info.state.value
        except Exception:
            pass

        formatted_prompt = (
            f"**[Scheduled Task: {schedule.name}]**\n\n"
            f"{schedule.prompt}"
        )

        execution = ScheduleExecution(
            execution_id=str(uuid.uuid4()),
            schedule_id=schedule.schedule_id,
            scheduled_time=schedule.next_run or now,
            actual_time=now,
            status="queued",
            minion_state=minion_state,
            trigger=trigger,
        )

        try:
            result = await self.system.session_port.enqueue_message(
                session_id=schedule.minion_id,
                content=formatted_prompt,
                reset_session=schedule.reset_session,
                metadata={
                    "source": trigger,
                    "schedule_id": schedule.schedule_id,
                    "schedule_name": schedule.name,
                    "schedule_mark_unread": schedule.mark_unread,
                    "trigger_time": now,
                },
                sender_type=SenderType.SCHEDULE,
            )

            # Capture queue_id from response
            execution.queue_id = result.get("queue_id")
            schedule.last_queue_id = execution.queue_id

            # Success
            schedule.last_run = now
            schedule.last_status = "queued"
            schedule.execution_count += 1
            schedule.failure_count = 0
            self._clear_failure(schedule)
            execution.status = "queued"
            legion_logger.info(f"Schedule {schedule.schedule_id} fired successfully")

        except Exception as e:
            legion_logger.error(f"Schedule {schedule.schedule_id} fire failed: {e}")
            execution.status = "failed"
            execution.error_message = str(e)
            schedule.last_status = "failed"
            schedule.failure_count += 1
            self._record_failure(schedule, str(e))

            # Retry logic
            if schedule.failure_count <= schedule.max_retries:
                await self._handle_retry(schedule)
                execution.status = "retry"
            else:
                legion_logger.warning(
                    f"Schedule {schedule.schedule_id} exceeded max retries "
                    f"({schedule.max_retries}), pausing"
                )
                self._auto_pause(schedule)

        # Calculate next run (if still active and not retrying)
        if schedule.status == ScheduleStatus.ACTIVE and schedule.failure_count == 0:
            schedule.next_run = get_next_run(schedule.cron_expression)

        schedule.updated_at = datetime.now(UTC).timestamp()
        await self._persist_schedules(schedule.legion_id)
        await self._record_execution(schedule, execution)
        await self._broadcast_execution_event(schedule.legion_id, execution)
        await self._broadcast_schedule_event(schedule.legion_id, schedule)

        # Auto-delete when repeat_count reached (issue #1538)
        if schedule.repeat_count is not None and schedule.fire_count >= schedule.repeat_count:
            try:
                await self.delete_schedule(schedule.schedule_id)
            except ValueError:
                pass  # already deleted

    async def _fire_auto_resume_schedule(self, schedule: Schedule, now: float, trigger: str = "cron"):
        """Fire a one-time auto-resume schedule: unstick an ERROR'd session, resume it,
        and nudge it to continue (issue #1572).

        Issue #1019 pattern: an ERROR session has no SDK left to disconnect, so bump
        ERROR -> TERMINATED via recover_session() (issue #2184) — skipping
        reset_session()'s destructive history/claude_code_session_id clearing — so
        start_session() resumes the same underlying Claude conversation via the
        preserved claude_code_session_id.

        Issue #1918/#2159 guard: PAUSED (mid-permission-wait) must never be
        force-restarted. Unlike the ephemeral-schedule guard (which defers to the
        next *cron* cycle), this defers to the next scheduler tick (~30s) without
        consuming a fire — fire_count is only incremented once we've actually
        committed to firing (ACTIVE or auto-startable), mirroring how
        _fire_ephemeral_schedule's own eligibility check precedes its fire_count
        increment.
        """
        session_id = schedule.minion_id
        session_manager = self.system.session_port.session_manager
        session_info = await session_manager.get_session_info(session_id)

        if session_info is None:
            # Edge case: session deleted before the timer fired — nothing to resume.
            schedule.fire_count += 1
            await self._persist_schedules(schedule.legion_id)
            execution = ScheduleExecution(
                execution_id=str(uuid.uuid4()),
                schedule_id=schedule.schedule_id,
                scheduled_time=schedule.next_run or now,
                actual_time=now,
                status="skipped",
                minion_state="unknown",
                error_message="Session no longer exists",
                trigger=trigger,
            )
            schedule.last_run = now
            schedule.last_status = "skipped"
            schedule.execution_count += 1
            schedule.updated_at = datetime.now(UTC).timestamp()
            await self._persist_schedules(schedule.legion_id)
            await self._record_execution(schedule, execution)
            await self._broadcast_execution_event(schedule.legion_id, execution)
            await self._broadcast_schedule_event(schedule.legion_id, schedule)
            legion_logger.warning(
                f"Auto-resume schedule {schedule.schedule_id}: session {session_id} "
                "no longer exists — discarding"
            )
            try:
                await self.delete_schedule(schedule.schedule_id)
            except ValueError:
                pass  # already deleted
            return

        if is_terminating(session_info.state):
            # A stale TERMINATING (no termination in flight) is recovered; a live one defers.
            await session_manager.recover_stale_terminating(session_id)
            session_info = await session_manager.get_session_info(session_id)
        elif is_errored(session_info.state):
            await session_manager.recover_session(session_id)
            session_info = await session_manager.get_session_info(session_id)

        if not (session_info.state == SessionState.ACTIVE or is_auto_startable(session_info.state)):
            # PAUSED (mid-permission-wait) or an in-flight STARTING/live TERMINATING —
            # don't force anything. Defer to the next tick; deferred indefinitely is
            # the correct behavior if the session stays stuck, not a failure.
            legion_logger.debug(
                f"Deferring auto-resume schedule {schedule.schedule_id} — "
                f"session {session_id} in state {session_info.state.value}"
            )
            schedule.next_run = now + TICK_INTERVAL
            schedule.updated_at = datetime.now(UTC).timestamp()
            await self._persist_schedules(schedule.legion_id)
            return

        legion_logger.info(
            f"Firing auto-resume schedule {schedule.schedule_id} for session {session_id}"
        )

        # Issue #2190: lift the queue-hold set at detection time (Option B — the
        # ordinary-result 429 path pauses the queue without an ERROR transition, so
        # recover_session() below never touches queue_paused). Unconditional once
        # we're committed to firing, covering both the ERROR-recovery branch above
        # and the already-ACTIVE direct-nudge branch, which is now the common case
        # for this detection path.
        await self.system.session_port.pause_queue(session_id, False)

        # Increment fire_count only once committed to firing (issue #1538 bookkeeping) —
        # so a run of PAUSED defers above never consumes the repeat_count=1 budget.
        schedule.fire_count += 1
        await self._persist_schedules(schedule.legion_id)

        execution = ScheduleExecution(
            execution_id=str(uuid.uuid4()),
            schedule_id=schedule.schedule_id,
            scheduled_time=schedule.next_run or now,
            actual_time=now,
            status="queued",
            minion_state=session_info.state.value,
            trigger=trigger,
        )

        try:
            if session_info.state != SessionState.ACTIVE:
                started = await self._ensure_session_active(session_id)
                if not started:
                    raise RuntimeError(f"Could not start session {session_id}")

            result = await self.system.session_port.enqueue_message(
                session_id=session_id,
                content="Please continue where you left off.",
                reset_session=False,
                metadata={
                    "source": trigger,
                    "schedule_id": schedule.schedule_id,
                    "auto_resume": True,
                    "schedule_mark_unread": True,  # a resume after a limit is real work, never quiet
                    "trigger_time": now,
                },
                sender_type=SenderType.SCHEDULE,
            )

            execution.queue_id = result.get("queue_id")
            execution.status = "queued"
            execution.minion_state = "active"

            schedule.last_run = now
            schedule.last_status = "queued"
            schedule.execution_count += 1
            schedule.failure_count = 0

            legion_logger.info(
                f"Auto-resume schedule {schedule.schedule_id} fired — "
                f"session {session_id} resumed"
            )

        except Exception as e:
            legion_logger.error(f"Auto-resume schedule {schedule.schedule_id} fire failed: {e}")
            execution.status = "failed"
            execution.error_message = str(e)
            schedule.last_status = "failed"
            schedule.failure_count += 1

        schedule.updated_at = datetime.now(UTC).timestamp()
        await self._persist_schedules(schedule.legion_id)
        await self._record_execution(schedule, execution)
        await self._broadcast_execution_event(schedule.legion_id, execution)
        await self._broadcast_schedule_event(schedule.legion_id, schedule)

        # Auto-delete when repeat_count reached (issue #1538) — always true here since
        # repeat_count=1 and fire_count was just incremented above: a one-time schedule
        # "runs once, and disappears" regardless of whether the fire itself succeeded.
        if schedule.repeat_count is not None and schedule.fire_count >= schedule.repeat_count:
            try:
                await self.delete_schedule(schedule.schedule_id)
            except ValueError:
                pass  # already deleted

    async def _fire_ephemeral_schedule(self, schedule: Schedule, now: float, trigger: str = "cron"):
        """Fire an ephemeral schedule using its static agent session.

        The agent is created once at schedule creation. On each fire:
        1. Start the terminated agent session
        2. Enqueue the prompt
        3. Monitor for completion — archive + clear + terminate on idle
        """
        agent_id = schedule.ephemeral_agent_id

        # Migration: old-format schedule without agent_id — create one now
        if not agent_id:
            agent_id = await self._migrate_ephemeral_schedule(schedule)
            if not agent_id:
                return

        # Check agent session state
        session_info = (
            await self.system.session_port.session_manager.get_session_info(
                agent_id
            )
        )

        # Agent was deleted — recreate from session_config
        if not session_info:
            legion_logger.warning(
                f"Ephemeral agent {agent_id} for schedule {schedule.schedule_id} not found — recreating"
            )
            try:
                agent_id = await self.system.session_port.create_ephemeral_session(
                    session_config=schedule.session_config,
                    schedule_name=schedule.name,
                    project_id=schedule.legion_id,
                )
                schedule.ephemeral_agent_id = agent_id
                await self._persist_schedules(schedule.legion_id)
            except Exception as e:
                legion_logger.error(f"Failed to recreate ephemeral agent: {e}")
                return
            session_info = (
                await self.system.session_port.session_manager.get_session_info(
                    agent_id
                )
            )

        # Guard: skip unless agent is in an auto-start-eligible state (issue #1918 —
        # must not force-start a session PAUSED mid-permission-wait)
        if session_info and not is_auto_startable(session_info.state):
            legion_logger.info(
                f"Skipping ephemeral schedule {schedule.schedule_id} '{schedule.name}' — "
                f"agent {agent_id} in state {session_info.state.value}"
            )
            if trigger == "cron":
                state = session_info.state
                cause = (
                    "session_error" if is_errored(state)
                    else "session_waiting" if is_paused(state)
                    else "session_busy"
                )
                await self._record_missed(
                    schedule, cause, now, persist=False,
                    minion_state=state.value,
                )
            schedule.next_run = get_next_run(schedule.cron_expression)
            schedule.updated_at = datetime.now(UTC).timestamp()
            await self._persist_schedules(schedule.legion_id)
            await self._broadcast_schedule_event(schedule.legion_id, schedule)
            return

        if trigger == "cron":
            self._clear_missed(schedule)

        legion_logger.info(
            f"Firing ephemeral schedule {schedule.schedule_id} '{schedule.name}' "
            f"with agent {agent_id}"
        )

        # Increment fire_count before work so crashes still consume the count (issue #1538)
        schedule.fire_count += 1
        await self._persist_schedules(schedule.legion_id)

        execution = ScheduleExecution(
            execution_id=str(uuid.uuid4()),
            schedule_id=schedule.schedule_id,
            scheduled_time=schedule.next_run or now,
            actual_time=now,
            status="queued",
            minion_state=session_info.state.value if session_info else "unknown",
            trigger=trigger,
        )

        try:
            # Start the terminated/created agent session
            await self.system.session_port.start_session(agent_id)

            # Enqueue the scheduled prompt
            formatted_prompt = (
                f"**[Scheduled Task: {schedule.name}]**\n\n"
                f"{schedule.prompt}"
            )
            result = await self.system.session_port.enqueue_message(
                session_id=agent_id,
                content=formatted_prompt,
                reset_session=False,
                metadata={
                    "source": trigger,
                    "schedule_id": schedule.schedule_id,
                    "schedule_name": schedule.name,
                    "schedule_mark_unread": schedule.mark_unread,
                    "trigger_time": now,
                    "ephemeral": True,
                },
                sender_type=SenderType.SCHEDULE,
            )

            execution.queue_id = result.get("queue_id")
            execution.minion_state = "active"
            execution.status = "queued"

            schedule.last_run = now
            schedule.last_status = "queued"
            schedule.execution_count += 1
            schedule.failure_count = 0
            self._clear_failure(schedule)

            # Launch monitoring task
            t = asyncio.create_task(
                self._monitor_ephemeral_session(schedule.schedule_id, agent_id, schedule.legion_id)
            )
            t.add_done_callback(task_done_log_exception)

            legion_logger.info(
                f"Ephemeral schedule {schedule.schedule_id} fired — agent {agent_id} started"
            )

        except Exception as e:
            legion_logger.error(
                f"Ephemeral schedule {schedule.schedule_id} fire failed: {e}"
            )
            execution.status = "failed"
            execution.error_message = str(e)
            schedule.last_status = "failed"
            schedule.failure_count += 1
            self._record_failure(schedule, str(e))

            if schedule.failure_count <= schedule.max_retries:
                await self._handle_retry(schedule)
                execution.status = "retry"
            else:
                legion_logger.warning(
                    f"Ephemeral schedule {schedule.schedule_id} exceeded max retries, pausing"
                )
                self._auto_pause(schedule)

        # Calculate next run
        if schedule.status == ScheduleStatus.ACTIVE and schedule.failure_count == 0:
            schedule.next_run = get_next_run(schedule.cron_expression)

        schedule.updated_at = datetime.now(UTC).timestamp()
        await self._persist_schedules(schedule.legion_id)
        await self._record_execution(schedule, execution)
        await self._broadcast_execution_event(schedule.legion_id, execution)
        await self._broadcast_schedule_event(schedule.legion_id, schedule)

        # Auto-delete when repeat_count reached (issue #1538)
        if schedule.repeat_count is not None and schedule.fire_count >= schedule.repeat_count:
            try:
                await self.delete_schedule(schedule.schedule_id)
            except ValueError:
                pass  # already deleted

    async def _migrate_ephemeral_schedule(self, schedule: Schedule) -> str | None:
        """Migrate old-format ephemeral schedule by creating a persistent agent."""
        try:
            agent_id = await self.system.session_port.create_ephemeral_session(
                session_config=schedule.session_config,
                schedule_name=schedule.name,
                project_id=schedule.legion_id,
            )
            schedule.ephemeral_agent_id = agent_id
            await self._persist_schedules(schedule.legion_id)
            legion_logger.info(
                f"Migrated ephemeral schedule {schedule.schedule_id} — created agent {agent_id}"
            )
            return agent_id
        except Exception as e:
            legion_logger.error(
                f"Failed to migrate ephemeral schedule {schedule.schedule_id}: {e}"
            )
            return None

    async def _monitor_ephemeral_session(self, schedule_id: str, session_id: str, legion_id: str):
        """Monitor an ephemeral session and archive+terminate when it finishes.

        Polls every 10 seconds. Once idle for a grace period, archives session
        data (with completion timestamp), clears messages, and terminates — leaving
        the agent ready for its next scheduled fire.

        Issue #2193 PR7 (AC13): deliberately NOT folded onto any DeliveryGate
        primitive, despite being an independent is_processing polling loop — a
        confirmed scope decision, not an oversight. Reasons: (1) a gone/errored
        session means "done, proceed to archive" here, the opposite of
        _wait_for_idle()'s hard-failure treatment of the same conditions; (2) it has
        no use for _wait_for_idle()'s has_inflight_scripts() check — an ephemeral
        session doesn't run cron script schedules against itself; (3) it also
        re-checks every iteration whether the schedule itself still exists
        (self._schedules.get(schedule_id)), a scheduler-bookkeeping concern with no
        relationship to session readiness; (4) a shared primitive accumulating
        parameters serving only this one caller's idiosyncrasies isn't real reuse.

        Only the pending-queue check below was removed, per AC13's own explicit
        instruction not to have one here. It is dead for every producer this loop
        actually cares about: no ephemeral-schedule-fired prompt has written to
        queue_manager since PR6's cutover to pending_store. It is not literally
        unreachable for every possible queue_manager entry — a user could still
        manually queue a message against this same session_id via the generic
        Queue REST/UI path, independent of the ephemeral-schedule machinery — but
        AC13 deliberately accepts that: this loop's idle signal is is_processing
        only, by design, not "is_processing AND no queued work of any kind."
        """
        poll_interval = 10  # seconds
        idle_grace = 10  # seconds of idle before cleanup
        idle_since = None

        legion_logger.info(
            f"Monitoring ephemeral session {session_id} for schedule {schedule_id}"
        )

        try:
            while True:
                await asyncio.sleep(poll_interval)

                schedule = self._schedules.get(schedule_id)
                if not schedule:
                    legion_logger.warning(
                        f"Schedule {schedule_id} no longer exists — stopping monitor"
                    )
                    break

                # Check session state
                session_info = (
                    await self.system.session_port.session_manager.get_session_info(
                        session_id
                    )
                )
                if not session_info:
                    legion_logger.warning(
                        f"Ephemeral session {session_id} no longer exists"
                    )
                    break

                # If session already terminated or errored externally, just update state
                if is_terminal(session_info.state):
                    legion_logger.info(
                        f"Ephemeral session {session_id} is {session_info.state.value}"
                    )
                    break

                # Check if session is idle
                is_idle = not session_info.is_processing

                if is_idle:
                    if idle_since is None:
                        idle_since = asyncio.get_event_loop().time()
                    elif asyncio.get_event_loop().time() - idle_since >= idle_grace:
                        legion_logger.info(
                            f"Ephemeral session {session_id} idle for {idle_grace}s — archiving"
                        )
                        break
                else:
                    idle_since = None

        except asyncio.CancelledError:
            legion_logger.info(f"Ephemeral monitor for {session_id} cancelled")
            return
        except Exception as e:
            legion_logger.error(
                f"Ephemeral monitor failed for schedule {schedule_id}: {e}", exc_info=True
            )
            if self._schedule_broadcast_callback:
                try:
                    await self._schedule_broadcast_callback(legion_id, {
                        "type": "schedule_monitor_error",
                        "legion_id": legion_id,
                        "schedule_id": schedule_id,
                        "error": str(e),
                        "timestamp": datetime.now(UTC).isoformat(),
                    })
                except Exception:
                    legion_logger.exception("Failed to broadcast schedule_monitor_error")

        # Archive on completion: archive data, clear messages, terminate
        try:
            await self.system.session_port.archive_and_clear_session(session_id)
        except Exception as e:
            legion_logger.error(
                f"Failed to archive ephemeral session {session_id}: {e}"
            )

        # Update schedule state
        schedule = self._schedules.get(schedule_id)
        if schedule:
            schedule.updated_at = datetime.now(UTC).timestamp()
            await self._persist_schedules(schedule.legion_id)
            await self._broadcast_schedule_event(schedule.legion_id, schedule)

    # ── Script Schedule Helpers (issue #1356) ──

    async def _ensure_session_active(self, session_id: str, timeout: float = 30.0) -> bool:
        """Ensure the target session is ACTIVE before script execution.

        Mirrors queue_processor.py auto-start pattern. start_session() is non-blocking;
        polls session state until ACTIVE or timeout.

        Issue #2159: PAUSED is_deliverable but not is_auto_startable — it used to fall
        through to the unconditional start_session() call below, force-restarting a
        session mid-permission-wait (discarding the in-flight turn) instead of simply
        waiting for the permission decision like the poll loop already does.

        Issue #2193 PR7 (AC13): deliberately NOT folded onto DeliveryGate.ensure_session_active(),
        despite being exactly the kind of is_processing/state poll loop AC13 targets — review
        during this PR found the shared primitive encodes two comm-delivery-specific assumptions
        that don't hold here: (1) it treats PAUSED as "already fine, nothing to wait for" (correct
        for comm delivery's queue-and-wait semantics; wrong here — a script/prompt firing against a
        session mid-permission-wait would reintroduce the exact #2159 race), and (2) it
        unconditionally wires in the live, interactive permission_callback_factory for an
        auto-start (correct for a user-facing comm; wrong for this scheduler-triggered, unattended
        auto-start, which would now hang on a permission prompt nobody will ever answer instead of
        this method's original fail-fast auto-deny via no callback). Both are genuine per-caller
        forks, not single-caller idiosyncrasies — same "don't force a shared primitive to
        accumulate single-caller special cases" reasoning already applied to
        wait_for_not_processing()'s split from _wait_for_busy_clear() and to
        _monitor_ephemeral_session's non-fold, elsewhere in this PR.
        """
        session_info = await self.system.session_port.session_manager.get_session_info(session_id)
        if not session_info:
            return False
        if session_info.state == SessionState.ERROR:
            return False
        if session_info.state == SessionState.ACTIVE:
            return True

        if is_auto_startable(session_info.state):
            started = await self.system.session_port.start_session(session_id)
            if not started:
                return False
        elif not is_deliverable(session_info.state):
            # Neither auto-startable nor already-deliverable (e.g. STARTING) — nothing
            # to kick off, just poll below until it resolves.
            pass
        # else: PAUSED — is_deliverable but not auto-startable; don't force-restart,
        # just wait for it to resolve to ACTIVE below.

        deadline = asyncio.get_event_loop().time() + timeout
        while asyncio.get_event_loop().time() < deadline:
            info = await self.system.session_port.session_manager.get_session_info(session_id)
            if info and info.state == SessionState.ACTIVE:
                return True
            if info and info.state == SessionState.ERROR:
                return False
            await asyncio.sleep(0.5)
        return False

    def has_inflight_scripts(self, session_id: str) -> bool:
        """Return True if any script schedule is currently running against this session.

        Used by the queue processor to gate its post-item idle wait — the queue
        must not advance to the next item while a script that may be about to
        enqueue is still running.
        """
        return bool(self._inflight_scripts_by_session.get(session_id))

    def _build_command_argv(
        self,
        schedule: "Schedule",
        session_info,
        docker_enabled: bool,
    ) -> list[str]:
        """Expand template variables in script_command and return shlex.split argv."""
        import json as _json
        import tempfile
        from pathlib import Path

        class _SafeFormatDict(dict):
            def __missing__(self, key):
                return "{" + key + "}"

        session_data_payload = {
            "session_id": session_info.session_id,
            "name": session_info.name,
            "state": session_info.state.value,
            "working_directory": session_info.working_directory,
            "config": session_info.config if hasattr(session_info, "config") else {},
        }

        # Build session_data_path on host for writing
        data_dir = self.system.session_port.data_dir
        session_dir = data_dir / "sessions" / session_info.session_id
        if session_dir.exists():
            tmp_dir = session_dir / "tmp"
            tmp_dir.mkdir(exist_ok=True, parents=True)
            host_data_path = tmp_dir / f"schedule_{schedule.schedule_id}_data.json"
        else:
            # Fallback for defensive case
            tf = tempfile.NamedTemporaryFile(delete=False, suffix=".json")
            host_data_path = Path(tf.name)
            tf.close()

        host_data_path.write_text(_json.dumps(session_data_payload))

        # Path as seen from inside the command
        if docker_enabled:
            cmd_data_path = f"/tmp/schedule_{schedule.schedule_id}_data.json"
        else:
            cmd_data_path = str(host_data_path)

        expanded = (schedule.script_command or "").format_map(
            _SafeFormatDict(
                session_id=session_info.session_id,
                working_dir=session_info.working_directory or "",
                session_data=cmd_data_path,
            )
        )
        return shlex.split(expanded)

    async def _fire_script_with_cleanup(
        self,
        schedule: "Schedule",
        target_id: str,
        now: float,
        trigger: str = "cron",
    ):
        """Wrapper that fires a script schedule and always removes from inflight set."""
        try:
            await self._fire_script_schedule(schedule, now, trigger=trigger)
        finally:
            session_set = self._inflight_scripts_by_session.get(target_id, set())
            session_set.discard(schedule.schedule_id)
            if not session_set:
                self._inflight_scripts_by_session.pop(target_id, None)

    async def _fire_script_schedule(self, schedule: "Schedule", now: float, trigger: str = "cron"):
        """Fire a script schedule: auto-start session, run command, route outcome.

        **Security:** For Docker sessions, vault secrets are passed as proxy placeholders
        (CC_SECRET_*) so the sidecar substitutes them on outbound HTTP. For host sessions
        (docker_enabled=False), the proxy is unavailable; vault secrets are resolved to
        plaintext and visible via process listing. Use Docker sessions for sensitive scripts.
        """
        target_id = schedule.minion_id or schedule.ephemeral_agent_id
        started_clock = time.monotonic()

        # Increment fire_count before work so crashes still consume the count (issue #1538)
        schedule.fire_count += 1
        await self._persist_schedules(schedule.legion_id)

        execution = ScheduleExecution(
            execution_id=str(uuid.uuid4()),
            schedule_id=schedule.schedule_id,
            scheduled_time=schedule.next_run or now,
            actual_time=now,
            status="error",
            minion_state="unknown",
            trigger=trigger,
            schedule_type="script",
        )

        stdout = stderr = ""
        exit_code: int | None = None

        try:
            # 1. Auto-start (self-healing)
            ok = await self._ensure_session_active(target_id)
            if not ok:
                raise RuntimeError(f"Could not start session {target_id}")

            session_info = await self.system.session_port.session_manager.get_session_info(target_id)
            execution.minion_state = session_info.state.value

            sc = self.system.session_port
            effective_config = await resolve_effective_config(
                session_info, sc.template_manager, sc.profile_manager,
            )
            docker_enabled = bool(effective_config.docker_enabled)
            workdir = session_info.working_directory or None

            # 2. Render template variables
            try:
                argv = self._build_command_argv(schedule, session_info, docker_enabled)
            except Exception as e:
                raise RuntimeError(f"Failed to parse script_command: {e}") from e

            # 3. Execute
            if docker_enabled:
                container_id = None
                for _ in range(3):
                    container_id = await find_session_container(target_id)
                    if container_id:
                        break
                    await asyncio.sleep(0.5)
                if not container_id:
                    stopped_id = await find_session_container_any_state(target_id)
                    if stopped_id:
                        raise RuntimeError(
                            f"Container for session {target_id} has exited; cannot run script via docker exec"
                        )
                    raise RuntimeError(
                        f"Container did not appear after session start for {target_id}"
                    )

                # Build env dict: extra_env first, then vault secrets as placeholders (secrets win)
                script_env: dict[str, str] = {}
                if effective_config.extra_env:
                    script_env.update(effective_config.extra_env)
                # Issue #1425: invert placeholder→name map to get name→placeholder.
                placeholders_by_name = {
                    name: ph for ph, name in (session_info.secret_placeholders or {}).items()
                }
                if effective_config.assigned_secrets:
                    resolved = await sc.credential_vault.resolve_secrets_for_assignment(
                        effective_config.assigned_secrets
                    )
                    missing: list[str] = []
                    for secret in resolved:
                        inject_env = secret.get("inject_env")
                        name = secret.get("name")
                        if not inject_env:
                            continue
                        placeholder = placeholders_by_name.get(name)
                        if placeholder is None:
                            missing.append(name)
                            continue
                        script_env[inject_env] = placeholder
                    if missing:
                        raise RuntimeError(
                            f"Scheduled script for session {target_id}: secrets {missing} "
                            "are assigned but no proxy placeholder exists. Restart the session "
                            "to regenerate placeholders, or remove the assignment."
                        )
                    legion_logger.debug(
                        f"Script env for {target_id}: {len(script_env)} vars "
                        f"(keys: {sorted(script_env)})"
                    )

                exit_code, stdout, stderr, timed_out = await run_command_in_container(
                    container_id, argv, schedule.script_timeout_seconds, workdir,
                    env=script_env or None,
                )
            else:
                exit_code, stdout, stderr, timed_out = await run_command_on_host(
                    argv, schedule.script_timeout_seconds, workdir,
                )

            # 4. Outcome routing
            if timed_out:
                execution.status = "error"
                execution.error_message = (
                    f"Script exceeded timeout ({schedule.script_timeout_seconds}s)"
                )
            elif exit_code != 0:
                execution.status = "error"
                execution.error_message = f"Script exited with code {exit_code}"
            elif stdout.strip() == "":
                execution.status = "discarded"
            else:
                formatted = f"**[Scheduled Task: {schedule.name}]**\n\n{stdout.rstrip()}"

                # Always enqueue immediately — no pre-enqueue wait.
                # Cross-schedule serialization is on the dequeue side via
                # queue_processor._wait_for_idle + has_inflight_scripts (§6.3).
                result = await self.system.session_port.enqueue_message(
                    session_id=target_id,
                    content=formatted,
                    reset_session=schedule.reset_session,
                    metadata={
                        "source": trigger,
                        "schedule_id": schedule.schedule_id,
                        "schedule_name": schedule.name,
                        "schedule_mark_unread": schedule.mark_unread,
                        "trigger_time": now,
                        "script_filtered": True,
                    },
                    sender_type=SenderType.SCHEDULE,
                )
                execution.queue_id = result.get("queue_id")
                execution.status = "delivered"

        except Exception as e:
            execution.status = "error"
            execution.error_message = str(e)
            if not stderr:
                stderr = str(e)

        # 5. Persist execution + schedule state
        execution.exit_code = exit_code
        execution.stdout = cap_stream(stdout)
        execution.stderr = cap_stream(stderr)
        execution.duration_ms = int((time.monotonic() - started_clock) * 1000)

        schedule.last_run = now
        schedule.last_status = execution.status
        schedule.last_exit_code = exit_code
        schedule.last_stdout = cap_stream(stdout)
        schedule.last_stderr = cap_stream(stderr)
        schedule.execution_count += 1

        if execution.status == "error":
            schedule.failure_count += 1
            self._record_failure(schedule, execution.error_message)
            if schedule.failure_count > schedule.max_retries:
                self._auto_pause(schedule)
        else:
            schedule.failure_count = 0
            self._clear_failure(schedule)
            if trigger == "cron":
                self._clear_missed(schedule)

        if schedule.status == ScheduleStatus.ACTIVE:
            schedule.next_run = get_next_run(schedule.cron_expression)
        schedule.updated_at = datetime.now(UTC).timestamp()

        await self._persist_schedules(schedule.legion_id)
        await self._record_execution(schedule, execution)
        await self._broadcast_execution_event(schedule.legion_id, execution)
        await self._broadcast_schedule_event(schedule.legion_id, schedule)

        # Auto-delete when repeat_count reached (issue #1538)
        if schedule.repeat_count is not None and schedule.fire_count >= schedule.repeat_count:
            try:
                await self.delete_schedule(schedule.schedule_id)
            except ValueError:
                pass  # already deleted

    # ── Schedule health (issue #2638) ──

    @staticmethod
    def _record_failure(schedule: Schedule, message: str | None) -> None:
        """Remember the latest failed run, also while it will be retried."""
        schedule.last_failure_at = datetime.now(UTC).timestamp()
        schedule.last_failure_message = (message or "Run failed")[:MAX_FAILURE_TEXT]

    @staticmethod
    def _clear_failure(schedule: Schedule) -> None:
        schedule.last_failure_at = None
        schedule.last_failure_message = None

    @staticmethod
    def _auto_pause(schedule: Schedule) -> None:
        schedule.status = ScheduleStatus.PAUSED
        schedule.paused_reason = "failures"
        schedule.paused_at = datetime.now(UTC).timestamp()
        schedule.next_run = None

    @staticmethod
    def _clear_missed(schedule: Schedule) -> None:
        schedule.missed_at = schedule.missed_cause = None
        schedule.missed_count = 0

    def _previous_run_queued(self, schedule: Schedule) -> bool:
        """True while the queue item of the schedule's latest run is still pending."""
        if not (schedule.last_queue_id and schedule.minion_id):
            return False
        try:
            item = self.system.session_port.pending_store.get_item(
                schedule.minion_id, schedule.last_queue_id
            )
        except Exception:
            return False
        return item is not None and item.status == "pending"

    async def _record_missed(
        self,
        schedule: Schedule,
        cause: str,
        due_at: float,
        count: int = 1,
        persist: bool = True,
        minion_state: str = "unknown",
    ) -> None:
        """Record runs that did not start in time: schedule fields plus one history entry."""
        schedule.missed_at = due_at
        schedule.missed_cause = cause
        schedule.missed_count = (schedule.missed_count or 0) + count
        execution = ScheduleExecution(
            execution_id=str(uuid.uuid4()),
            schedule_id=schedule.schedule_id,
            scheduled_time=schedule.next_run or due_at,
            actual_time=due_at,
            status="missed",
            minion_state=minion_state,
            error_message=f"Missed {count} run(s): {cause}",
            schedule_type=schedule.schedule_type,
        )
        await self._append_execution(schedule.legion_id, execution)
        await self._broadcast_execution_event(schedule.legion_id, execution)
        if persist:
            schedule.updated_at = datetime.now(UTC).timestamp()
            await self._persist_schedules(schedule.legion_id)
            await self._broadcast_schedule_event(schedule.legion_id, schedule)

    async def get_health(self) -> dict:
        """Problem schedules of every project plus the total (issue #2638).

        Order: auto-paused, failing, missed; a schedule appears once. Prompts, commands and
        outputs are never included. Internal auto-resume schedules are neither listed nor counted.
        """
        session_manager = self.system.session_port.session_manager
        project_manager = self.system.session_port.project_manager
        names: dict[tuple[str, str], str | None] = {}

        async def _name(kind: str, key: str | None):
            if not key:
                return None
            if (kind, key) not in names:
                try:
                    if kind == "project":
                        info = await project_manager.get_project(key)
                    else:
                        info = await session_manager.get_session_info(key)
                    names[(kind, key)] = getattr(info, "name", None) if info else None
                except Exception:
                    names[(kind, key)] = None
            return names[(kind, key)]

        rank = {"auto_paused": 0, "failing": 1, "missed": 2}
        problems = []
        total = 0
        for s in list(self._schedules.values()):
            if s.schedule_type == "auto_resume":
                continue
            total += 1
            problem = self._classify(s)
            if problem is None:
                continue
            kind, at = problem
            metrics = await self.get_schedule_metrics(s.legion_id, s.schedule_id)
            error_at = s.last_failure_at
            error_text = s.last_failure_message
            if error_at is None and s.failure_count > 0 and metrics is not None:
                error_at, error_text = metrics.last_error_time, metrics.last_error_message
            if kind in ("failing", "auto_paused") and at is None:
                at = error_at or s.updated_at
            session_id = s.minion_id or s.ephemeral_agent_id
            session_name = await _name("session", session_id) or s.minion_name
            used = min(max(0, s.failure_count - 1), s.max_retries)
            problems.append({
                "schedule_id": s.schedule_id,
                "project_id": s.legion_id,
                "project_name": await _name("project", s.legion_id),
                "name": s.name,
                "schedule_type": s.schedule_type,
                "kind": kind,
                "at": at,
                "last_error": (error_text or None) if kind != "missed" else None,
                "last_error_at": error_at if kind != "missed" else None,
                "retries_used": used,
                "retries_left": 0 if s.status == ScheduleStatus.PAUSED else s.max_retries - used,
                "next_run": s.next_run,
                "missed_count": s.missed_count if kind == "missed" else 0,
                "missed_cause": s.missed_cause if kind == "missed" else None,
                "session_id": session_id,
                "session_name": session_name,
                # Only a permanent schedule has a session the page may show
                "can_open": bool(s.minion_id and s.session_config is None
                                 and await _name("session", s.minion_id)),
            })
        problems.sort(key=lambda p: (rank[p["kind"]], -(p["at"] or 0)))
        return {"total": total, "problems": problems, "next_run": self._next_active_run()}

    def _next_active_run(self) -> float | None:
        """Earliest `next_run` (epoch) of an active schedule (issue #2681); internal auto-resume ones never count."""
        runs = [
            s.next_run for s in self._schedules.values()
            if s.schedule_type != "auto_resume" and s.status == ScheduleStatus.ACTIVE
            and s.next_run is not None
        ]
        return min(runs) if runs else None

    @staticmethod
    def _classify(s: Schedule) -> tuple[str, float | None] | None:
        """(kind, time of the problem) or None when the schedule is healthy / paused by a person."""
        if s.status == ScheduleStatus.PAUSED:
            if s.paused_reason == "failures":
                return "auto_paused", s.last_failure_at or s.paused_at
            return None
        if s.last_failure_at is not None or (
            s.failure_count > 0 and s.last_status in ("failed", "error")
        ):
            return "failing", s.last_failure_at
        if s.missed_at is not None:
            return "missed", s.missed_at
        return None

    async def _handle_retry(self, schedule: Schedule):
        """Apply exponential backoff for retry: 60s, 120s, 240s, ..."""
        backoff = 60 * (2 ** (schedule.failure_count - 1))
        schedule.next_run = datetime.now(UTC).timestamp() + backoff
        legion_logger.info(
            f"Schedule {schedule.schedule_id} retry #{schedule.failure_count} "
            f"in {backoff}s"
        )

    # ── Metrics (issue #1372) ──

    def _metrics_file(self, legion_id: str):
        data_dir = self.system.session_port.data_dir
        return data_dir / "legions" / legion_id / "schedule_metrics.json"

    async def _load_metrics(self, legion_id: str) -> dict[str, ScheduleMetrics]:
        """Load (or return cached) metrics for a legion. Creates empty cache on miss."""
        if legion_id in self._metrics_cache:
            return self._metrics_cache[legion_id]

        metrics_file = self._metrics_file(legion_id)
        cache: dict[str, ScheduleMetrics] = {}
        if metrics_file.exists():
            try:
                raw = json.loads(metrics_file.read_text())
                for sid, entry in raw.items():
                    cache[sid] = ScheduleMetrics.from_dict(entry)
            except Exception as e:
                legion_logger.warning(f"Failed to read metrics for legion {legion_id}: {e}")
        self._metrics_cache[legion_id] = cache
        return cache

    async def _persist_metrics(self, legion_id: str):
        """Write metrics cache for a legion atomically (tmp + os.replace)."""
        cache = self._metrics_cache.get(legion_id, {})
        metrics_file = self._metrics_file(legion_id)
        metrics_file.parent.mkdir(parents=True, exist_ok=True)
        tmp_file = metrics_file.with_suffix(".tmp")
        try:
            payload = {sid: m.to_dict() for sid, m in cache.items()}
            tmp_file.write_text(json.dumps(payload, indent=2))
            os.replace(tmp_file, metrics_file)
        except Exception as e:
            legion_logger.error(f"Failed to persist metrics for legion {legion_id}: {e}")
            tmp_file.unlink(missing_ok=True)

    async def _update_metrics(self, legion_id: str, execution: ScheduleExecution):
        """Update in-memory ScheduleMetrics for one execution and persist."""
        if execution.status in ("retry", "missed"):
            return  # intermediate state / not a run — the retried fire generates its own record

        cache = await self._load_metrics(legion_id)
        schedule_id = execution.schedule_id
        if schedule_id not in cache:
            cache[schedule_id] = ScheduleMetrics(schedule_id=schedule_id)
        m = cache[schedule_id]

        now_ts = execution.actual_time
        m.last_run = now_ts
        m.last_status = execution.status
        m.updated_at = datetime.now(UTC).timestamp()

        if is_error_status(execution.status):
            m.total_runs += 1
            m.total_errors += 1
            m.consecutive_errors += 1
            m.last_error_time = now_ts
            m.last_error_message = execution.error_message
        else:
            m.total_runs += 1
            m.consecutive_errors = 0
            m.last_success_time = now_ts

        await self._persist_metrics(legion_id)

    async def _seed_metrics_from_history(self, legion_id: str):
        """Seed schedule_metrics.json from schedule_history.jsonl if metrics file is absent."""
        metrics_file = self._metrics_file(legion_id)
        if metrics_file.exists():
            await self._load_metrics(legion_id)
            return

        data_dir = self.system.session_port.data_dir
        history_file = data_dir / "legions" / legion_id / "schedule_history.jsonl"
        if not history_file.exists():
            self._metrics_cache.setdefault(legion_id, {})
            return

        cache: dict[str, ScheduleMetrics] = {}
        try:
            with open(history_file) as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        data = json.loads(line)
                        ex = ScheduleExecution.from_dict(data)
                    except Exception:
                        continue
                    if ex.status == "retry":
                        continue
                    sid = ex.schedule_id
                    if sid not in cache:
                        cache[sid] = ScheduleMetrics(schedule_id=sid)
                    m = cache[sid]
                    m.last_run = ex.actual_time
                    m.last_status = ex.status
                    if is_error_status(ex.status):
                        m.total_runs += 1
                        m.total_errors += 1
                        m.consecutive_errors += 1
                        m.last_error_time = ex.actual_time
                        m.last_error_message = ex.error_message
                    else:
                        m.total_runs += 1
                        m.consecutive_errors = 0
                        m.last_success_time = ex.actual_time
        except Exception as e:
            legion_logger.error(f"Failed to seed metrics from history for legion {legion_id}: {e}")

        self._metrics_cache[legion_id] = cache
        await self._persist_metrics(legion_id)
        legion_logger.info(
            f"Seeded metrics for {len(cache)} schedules from history for legion {legion_id}"
        )

        # Queue an immediate rotation to prune the file to the retention window
        rotator = getattr(self.system, "history_rotator", None)
        if rotator is not None:
            asyncio.ensure_future(rotator.request_rotation(legion_id))

    async def get_schedule_metrics(self, legion_id: str, schedule_id: str) -> ScheduleMetrics | None:
        """Return cached ScheduleMetrics for one schedule (or None if never fired)."""
        cache = await self._load_metrics(legion_id)
        return cache.get(schedule_id)

    async def schedule_to_api_dict(self, schedule: Schedule) -> dict:
        """Return schedule.to_dict() enriched with aggregate metrics for API responses."""
        metrics = await self.get_schedule_metrics(schedule.legion_id, schedule.schedule_id)
        return schedule.to_dict(metrics=metrics)

    def _maybe_trigger_rotation(self, legion_id: str):
        """Increment append counter and queue rotation when threshold crossed."""
        from backend.legion.history_rotator import HistoryRotator

        rotator = getattr(self.system, "history_rotator", None)
        if not isinstance(rotator, HistoryRotator) or not rotator.config.enabled:
            return
        count = self._appends_since_rotation.get(legion_id, 0) + 1
        self._appends_since_rotation[legion_id] = count
        if count >= rotator.config.rotation_trigger_count:
            self._appends_since_rotation[legion_id] = 0
            asyncio.ensure_future(rotator.request_rotation(legion_id))

    async def _record_execution(self, schedule: Schedule, execution: ScheduleExecution):
        """Update metrics, append execution record, and trigger rotation if needed."""
        await self._update_metrics(schedule.legion_id, execution)
        await self._append_execution(schedule.legion_id, execution)
        self._maybe_trigger_rotation(schedule.legion_id)

    # ── Persistence ──

    async def _persist_schedules(self, legion_id: str):
        """Write all schedules for a legion to schedules.json."""
        data_dir = self.system.session_port.data_dir
        legion_dir = data_dir / "legions" / legion_id
        legion_dir.mkdir(parents=True, exist_ok=True)
        schedules_file = legion_dir / "schedules.json"

        schedules = [
            s.to_dict() for s in self._schedules.values() if s.legion_id == legion_id
        ]

        try:
            with open(schedules_file, "w") as f:
                json.dump(schedules, f, indent=2)
        except Exception as e:
            legion_logger.error(f"Failed to persist schedules for legion {legion_id}: {e}")

    async def _load_schedules(self, legion_id: str):
        """Load schedules for a specific legion from disk."""
        data_dir = self.system.session_port.data_dir
        schedules_file = data_dir / "legions" / legion_id / "schedules.json"

        if not schedules_file.exists():
            return

        try:
            with open(schedules_file) as f:
                data = json.load(f)
            migrated = 0
            missed = 0
            invalid = 0
            started = datetime.now(UTC).timestamp()
            for item in data:
                had_cancelled = item.get("status") == "cancelled"
                schedule = Schedule.from_dict(item)
                self._schedules[schedule.schedule_id] = schedule
                due_before_start = (
                    schedule.next_run
                    if schedule.status == ScheduleStatus.ACTIVE
                    and schedule.schedule_type != "auto_resume"
                    else None
                )

                if had_cancelled:
                    migrated += 1

                # Recalculate next_run for active schedules (skip missed windows) —
                # except auto_resume (issue #1572): its next_run is a one-time absolute
                # fire_at timestamp, not cron-derived, so recalculating it from the
                # inert placeholder cron_expression would silently discard the real
                # fire time across every backend restart.
                if schedule.status == ScheduleStatus.ACTIVE and schedule.schedule_type != "auto_resume":
                    try:
                        schedule.next_run = get_next_run(schedule.cron_expression)
                    except Exception as e:
                        # Issue #2763: a stored expression the cron library rejects pauses
                        # this schedule only; it must not abort the load (the rest would be
                        # dropped at the next persist).
                        legion_logger.warning(
                            f"Schedule {schedule.schedule_id} has an invalid cron expression "
                            f"{schedule.cron_expression!r}; pausing it: {e}"
                        )
                        schedule.status = ScheduleStatus.PAUSED
                        schedule.next_run = None
                        schedule.paused_reason = f"Invalid cron expression: {e}"
                        schedule.paused_at = datetime.now(UTC).timestamp()
                        due_before_start = None
                        invalid += 1

                # Issue #2638: a run that came due while the server was down is recorded
                # (one entry with the count); it is not caught up.
                if due_before_start is not None and due_before_start < started:
                    count = self._count_due_runs(schedule, due_before_start, started)
                    await self._record_missed(
                        schedule, "downtime", due_before_start, count=count, persist=False
                    )
                    missed += 1

            if migrated or missed or invalid:
                legion_logger.info(
                    f"Migrated {migrated} cancelled schedules to paused for legion {legion_id}"
                )
                await self._persist_schedules(legion_id)

            legion_logger.info(
                f"Loaded {len(data)} schedules for legion {legion_id}"
            )
        except Exception as e:
            legion_logger.error(f"Failed to load schedules for legion {legion_id}: {e}")

    @staticmethod
    def _count_due_runs(schedule: Schedule, first_due: float, until: float) -> int:
        """The run due at first_due plus the cron times after it up to until (bounded)."""
        count = 1
        try:
            at = first_due
            while count < MAX_MISSED_COUNT:
                at = get_next_run_after(schedule.cron_expression, at)
                if at > until:
                    break
                count += 1
        except Exception:
            pass
        return count

    async def load_all_schedules(self):
        """Load schedules from all legions on startup."""
        data_dir = self.system.session_port.data_dir
        legions_dir = data_dir / "legions"
        if not legions_dir.exists():
            return

        legion_ids = []
        for legion_dir in legions_dir.iterdir():
            if legion_dir.is_dir():
                await self._load_schedules(legion_dir.name)
                legion_ids.append(legion_dir.name)

        total = len(self._schedules)
        active = sum(
            1 for s in self._schedules.values() if s.status == ScheduleStatus.ACTIVE
        )
        legion_logger.info(f"Loaded {total} schedules ({active} active) from all legions")

        # Issue #1372: Seed metrics from history for legions that don't have metrics yet
        for legion_id in legion_ids:
            await self._seed_metrics_from_history(legion_id)

        # Issue #578: Recover orphaned ephemeral sessions on startup
        await self._recover_orphaned_ephemeral_sessions()

    async def _recover_orphaned_ephemeral_sessions(self):
        """On startup, recover ephemeral agents left over from a previous run.

        For schedules with an ephemeral_agent_id:
        - If agent is active (crash leftover): terminate it so next fire starts clean
        - If agent doesn't exist: clear ephemeral_agent_id (will recreate on next fire)
        - If agent is PAUSED (issue #2165): no live SDK/Future will ever resolve its
          pending permission decision, so resolve it to ERROR and clear the reference
          so the schedule self-heals on its next fire instead of staying wedged
        """
        recovered = 0
        for schedule in list(self._schedules.values()):
            if not schedule.ephemeral_agent_id:
                continue

            agent_id = schedule.ephemeral_agent_id
            session_info = (
                await self.system.session_port.session_manager.get_session_info(
                    agent_id
                )
            )

            if not session_info:
                # Agent was deleted — clear reference, will recreate on next fire
                legion_logger.info(
                    f"Ephemeral agent {agent_id} for schedule {schedule.schedule_id} "
                    f"no longer exists — clearing reference"
                )
                schedule.ephemeral_agent_id = None
                schedule.updated_at = datetime.now(UTC).timestamp()
                recovered += 1

            elif session_info.state == SessionState.PAUSED:
                # Session paused mid-permission-wait (e.g. AskUserQuestion) — issue #1918:
                # do not misclassify as an orphaned crash leftover and terminate it.
                # Issue #2165: but unlike an interactive session, no process will ever
                # come back to resolve this pending permission, so resolve it to ERROR
                # and clear the reference so the schedule starts a fresh agent next fire.
                legion_logger.info(
                    f"Resolving orphaned PAUSED ephemeral agent {agent_id} "
                    f"for schedule {schedule.schedule_id} to ERROR"
                )
                await self.system.session_port.resolve_orphaned_ephemeral_session(
                    agent_id
                )
                schedule.ephemeral_agent_id = None
                schedule.updated_at = datetime.now(UTC).timestamp()
                recovered += 1

            elif is_live(session_info.state):
                # Agent still running (crash leftover) — terminate it
                legion_logger.info(
                    f"Terminating orphaned active agent {agent_id} "
                    f"for schedule {schedule.schedule_id}"
                )
                try:
                    await self.system.session_port.archive_and_clear_session(agent_id)
                except Exception as e:
                    legion_logger.error(
                        f"Failed to clean up orphaned agent {agent_id}: {e}"
                    )
                recovered += 1

            # terminated/error state is fine — agent is ready for next fire

        if recovered > 0:
            affected_legions = {
                s.legion_id for s in self._schedules.values()
                if s.ephemeral_agent_id is None or True  # persist all affected
            }
            for legion_id in affected_legions:
                await self._persist_schedules(legion_id)
            legion_logger.info(f"Recovered {recovered} orphaned ephemeral agents")

    async def _append_execution(self, legion_id: str, execution: ScheduleExecution):
        """Append execution record to schedule_history.jsonl.

        Acquires the per-legion HistoryRotator lock to prevent write-during-rotation races.
        """
        data_dir = self.system.session_port.data_dir
        legion_dir = data_dir / "legions" / legion_id
        legion_dir.mkdir(parents=True, exist_ok=True)
        history_file = legion_dir / "schedule_history.jsonl"

        from backend.legion.history_rotator import HistoryRotator

        rotator = getattr(self.system, "history_rotator", None)
        lock = rotator.appender_lock(legion_id) if isinstance(rotator, HistoryRotator) else None

        try:
            if lock is not None:
                async with lock:
                    with open(history_file, "a") as f:
                        f.write(json.dumps(execution.to_dict()) + "\n")
            else:
                with open(history_file, "a") as f:
                    f.write(json.dumps(execution.to_dict()) + "\n")
        except Exception as e:
            legion_logger.error(f"Failed to append execution history: {e}")

    # ── WebSocket Broadcasting ──

    async def _broadcast_schedule_event(
        self, legion_id: str, schedule: Schedule, deleted: bool = False
    ):
        """Broadcast schedule change to WebSocket clients."""
        if not self._schedule_broadcast_callback:
            return

        event = {
            "type": "schedule_updated",
            "schedule": await self.schedule_to_api_dict(schedule),
            "deleted": deleted,
            "timestamp": datetime.now(UTC).isoformat(),
        }

        try:
            await self._schedule_broadcast_callback(legion_id, event)
        except Exception as e:
            legion_logger.error(f"Failed to broadcast schedule event: {e}")

    async def _broadcast_execution_event(
        self, legion_id: str, execution: ScheduleExecution
    ):
        """Broadcast a schedule execution record to WebSocket clients."""
        if not self._schedule_broadcast_callback:
            return

        event = {
            "type": "schedule_execution",
            "execution": execution.to_dict(),
            "schedule_id": execution.schedule_id,
            "timestamp": datetime.now(UTC).isoformat(),
        }

        try:
            await self._schedule_broadcast_callback(legion_id, event)
        except Exception as e:
            legion_logger.error(f"Failed to broadcast execution event: {e}")
