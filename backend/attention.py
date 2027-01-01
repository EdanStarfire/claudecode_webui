"""Fleet-wide attention data (issue #2630, At a Glance stage AG3).

For every non-ephemeral session that needs the owner: its open prompts (kind, tool, one-line
summary, raised-at), its error (text, time of entering ERROR) and the headline of its latest
finished turn when it is unread. Served by one request (``GET /api/attention``) that reads
only memory, and kept current by the ``attention_changed`` UI event.

Where the data comes from, so that a request never reads a history:
- prompts: stored here by ``PermissionService.request_decision`` when raised, dropped when the
  request leaves ``pending_by_session``; in-memory only (a restart has no open prompts);
- error time: ``SessionInfo.error_at``, stamped on entering ERROR, persisted;
- headline: ``SessionInfo.finished_headline``, computed through the turns API path when a turn
  finishes (or by the bounded catch-up for sessions already unread at upgrade), persisted.

Prompt, headline and error text is never logged.
"""
from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from collections.abc import Callable
from datetime import datetime
from typing import Any

from .history_turn_text import HEADLINE_MAX_CHARS, compute_headline, one_line
from .session_lifecycle import is_errored
from .session_manager import SessionInfo, is_unread

logger = logging.getLogger(__name__)

SCHEMA_VERSION = 1
TOOL_NAME_MAX_CHARS = 100
ERROR_MAX_CHARS = HEADLINE_MAX_CHARS
CATCH_UP_MAX_SESSIONS = 300
CATCH_UP_PAUSE_S = 0.05
TURN_BUSY_RETRY_S = 1.0
HEADLINE_RETRIES = 3

# Reasons carried by ``attention_changed``
PROMPT_REASONS = ("answered", "denied", "cancelled", "abandoned")


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value else None


def _epoch_iso(value: Any) -> str | None:
    try:
        return datetime.fromtimestamp(float(value)).astimezone().isoformat()
    except (TypeError, ValueError, OverflowError, OSError):
        return None


class AttentionService:
    """In-memory prompt store plus the builder of the per-session attention entry."""

    def __init__(self, session_manager: Any, headline_reader: Callable | None = None) -> None:
        self.session_manager = session_manager
        # async (session_id) -> {"headline": {text, rule}, "finished_at": float | None} | None
        self.headline_reader = headline_reader
        self.auto_resume_lookup: Callable[[str], float | None] | None = None
        self.emitter: Callable[[dict], None] | None = None
        # issue #2732: (session_id, result_id) -> {"text", "changed"} of the turn's summary, or None
        self.summary_lookup: Callable[[str, str | None], dict | None] | None = None
        # issue #2724: called (sync, never awaited) after a finished turn's headline was stored
        self.on_headline_stored: Callable[[str], None] | None = None
        self._prompts: dict[str, dict[str, dict]] = {}
        self._last_entry: dict[str, dict] = {}
        self._tasks: set[asyncio.Task] = set()
        self._attempted: set[str] = set()
        self._catch_up_task: asyncio.Task | None = None

    @classmethod
    def for_coordinator(cls, coordinator: Any) -> AttentionService:
        """Wired to a SessionCoordinator's session manager, turns API and scheduler (lazily)."""
        service = cls(coordinator.session_manager, headline_reader=coordinator.latest_turn_headline)
        service.auto_resume_lookup = lambda sid: (
            coordinator.legion_system.scheduler_service.planned_auto_resume_at(sid)
            if coordinator.legion_system else None
        )
        return service

    # ------------------------------------------------------------------ prompts

    def prompt_raised(
        self, session_id: str, request_id: str, tool_name: str, input_params: Any,
        *, relay: bool = False, raised_at: float | None = None,
    ) -> None:
        """Remember one open prompt (summary only, never the tool input) and report it."""
        try:
            question = tool_name == "AskUserQuestion"
            kind = "relay" if relay else ("question" if question else "permission")
            data = input_params if isinstance(input_params, dict) else {}
            prompt: dict[str, Any] = {"kind": kind, "tool": tool_name, "input": data}
            if question:
                prompt["questions"] = [
                    {"question": q.get("question")} for q in (data.get("questions") or [])
                    if isinstance(q, dict)
                ]
            summary = compute_headline("waiting_on_you", [prompt], "", None)["text"]
            self._prompts.setdefault(session_id, {})[request_id] = {
                "request_id": request_id,
                "kind": kind,
                "tool": one_line(tool_name, TOOL_NAME_MAX_CHARS) or None,
                "summary": one_line(summary, HEADLINE_MAX_CHARS),
                "raised_at": time.time() if raised_at is None else raised_at,
            }
        except Exception:
            logger.exception("attention: could not record a prompt for session %s", session_id)
            return
        self.refresh(session_id, "prompt_raised")

    def prompt_closed(self, session_id: str, request_id: str, reason: str) -> None:
        """Forget a prompt (idempotent: only the first close reports)."""
        open_prompts = self._prompts.get(session_id)
        if not open_prompts or open_prompts.pop(request_id, None) is None:
            return
        if not open_prompts:
            self._prompts.pop(session_id, None)
        self.refresh(session_id, f"prompt_{reason}")

    def clear_session_prompts(self, session_id: str, reason: str) -> None:
        for request_id in list(self._prompts.get(session_id, ())):
            self.prompt_closed(session_id, request_id, reason)

    def open_prompt_count(self, session_id: str) -> int:
        return len(self._prompts.get(session_id, ()))

    # ------------------------------------------------------------------ entries

    def entry_for(self, info: SessionInfo | None) -> dict[str, Any] | None:
        """The attention entry of one session, or ``None`` when it needs nothing (or is ephemeral)."""
        if info is None or info.is_ephemeral:
            return None
        prompts = sorted(
            self._prompts.get(info.session_id, {}).values(), key=lambda p: p["raised_at"]
        )
        error = None
        if is_errored(info.state):
            resume_at = None
            if self.auto_resume_lookup is not None:
                try:
                    resume_at = self.auto_resume_lookup(info.session_id)
                except Exception:
                    resume_at = None
            error = {
                "message": one_line(info.error_message or "", ERROR_MAX_CHARS) or None,
                "at": _iso(info.error_at),
                "at_known": info.error_at is not None,
                "resume_at": _epoch_iso(resume_at) if resume_at else None,
            }
        unread = None
        if is_unread(info.finished_turn_count, info.read_up_to):
            unread = self._unread_part(info)
        if not prompts and error is None and unread is None:
            return None
        return {
            "session_id": info.session_id,
            "project_id": info.project_id,
            "state": info.state.value,
            "prompts": [
                {
                    "request_id": p["request_id"], "kind": p["kind"], "tool": p["tool"],
                    "summary": p["summary"], "raised_at": _epoch_iso(p["raised_at"]),
                }
                for p in prompts
            ],
            "error": error,
            "unread": unread,
        }

    @staticmethod
    def _stored_headline(info: SessionInfo) -> dict | None:
        """The stored headline when it describes the session's current latest finished turn."""
        stored = info.finished_headline
        if not isinstance(stored, dict) or not stored.get("text"):
            return None
        if stored.get("turn") != info.finished_turn_count:
            return None
        if stored.get("result_id") != info.last_counted_result_id:
            return None
        return stored

    def _unread_part(self, info: SessionInfo) -> dict[str, Any]:
        stored = self._stored_headline(info)
        summary = None
        if stored is not None and self.summary_lookup is not None:
            try:
                found = self.summary_lookup(info.session_id, info.last_counted_result_id)
            except Exception:
                found = None
            if found and found.get("text"):
                summary = {"text": found["text"]}
        return {
            "summary": summary,
            "finished_turns": info.finished_turn_count,
            "read_up_to": info.read_up_to,
            "headline": (
                {"text": one_line(stored["text"], HEADLINE_MAX_CHARS), "rule": stored.get("rule")} if stored else None
            ),
            "headline_missing": stored is None,
            "latest_turn": stored.get("turn_number") if stored else None,
            "trigger": stored.get("trigger") if stored else None,
            "finished_at": _epoch_iso(stored.get("finished_at")) if stored else None,
        }

    def build_all(self) -> dict[str, Any]:
        entries = []
        for info in self.session_manager.snapshot_sessions():
            entry = self.entry_for(info)
            if entry is not None:
                entries.append(entry)
        entries.sort(key=lambda e: e["session_id"])
        return {
            "schema_version": SCHEMA_VERSION,
            "generated_at": datetime.now().astimezone().isoformat(),
            "sessions": entries,
        }

    # ------------------------------------------------------------------ events

    def refresh(self, session_id: str, reason: str, *, force: bool = False) -> None:
        """Emit ``attention_changed`` for a session when its entry differs from the last one
        reported (or ``force``)."""
        try:
            entry = self.entry_for(self.session_manager.peek_session(session_id))
            if not force and self._last_entry.get(session_id) == entry:
                return
            if entry is None:
                self._last_entry.pop(session_id, None)
            else:
                self._last_entry[session_id] = entry
            if self.emitter is not None:
                self.emitter({"session_id": session_id, "reason": reason, "attention": entry})
        except Exception:
            logger.exception("attention: could not report a change for session %s", session_id)

    def on_state_changed(self, session_id: str) -> None:
        info = self.session_manager.peek_session(session_id)
        in_error = bool(info and is_errored(info.state))
        was_error = bool((self._last_entry.get(session_id) or {}).get("error"))
        reason = "error_entered" if in_error else ("error_cleared" if was_error else "state_changed")
        self.refresh(session_id, reason)

    def on_metadata_changed(self, session_id: str) -> None:
        self.refresh(session_id, "read_state_changed")

    def on_session_deleted(self, session_id: str) -> None:
        self._prompts.pop(session_id, None)
        self._last_entry.pop(session_id, None)
        self._attempted.discard(session_id)
        if self.emitter is not None:
            self.emitter({"session_id": session_id, "reason": "session_deleted", "attention": None})

    async def on_session_reset(self, session_id: str) -> None:
        """A reset ends the conversation the stored headline described."""
        self._prompts.pop(session_id, None)
        self._attempted.discard(session_id)
        with contextlib.suppress(Exception):
            await self.session_manager.set_finished_headline(session_id, None)
        self.refresh(session_id, "session_reset", force=True)

    # ------------------------------------------------------------------ headlines

    def schedule_turn_finished(self, session_id: str) -> None:
        """Compute and store the headline of the turn that just finished, off the message path."""
        if self.headline_reader is None:
            return
        task = asyncio.create_task(self.record_turn_finished(session_id))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def record_turn_finished(self, session_id: str) -> bool:
        """Store the latest finished turn's headline (same rule as the turns API). Returns whether
        one was stored."""
        for attempt in range(HEADLINE_RETRIES):
            info = self.session_manager.peek_session(session_id)
            if info is None or info.is_ephemeral:
                return False
            count, result_id = info.finished_turn_count, info.last_counted_result_id
            try:
                found = await self.headline_reader(session_id)
            except Exception:
                found = None
                logger.debug("attention: headline read failed for session %s", session_id)
            if found is None:
                await asyncio.sleep(TURN_BUSY_RETRY_S * (attempt + 1))
                continue
            current = self.session_manager.peek_session(session_id)
            if current is None or (current.finished_turn_count, current.last_counted_result_id) != (
                count, result_id
            ):
                continue  # another turn finished meanwhile: read again
            headline = found["headline"]
            stored = await self.session_manager.set_finished_headline(session_id, {
                "text": one_line(headline.get("text"), HEADLINE_MAX_CHARS),
                "rule": headline.get("rule"),
                "finished_at": found.get("finished_at"),
                "turn_number": found.get("turn"),
                "trigger": found.get("trigger"),
                "status": found.get("status"),
                "turn": count,
                "result_id": result_id,
            })
            if stored:
                self.refresh(session_id, "headline_changed")
                if self.on_headline_stored is not None:
                    try:
                        self.on_headline_stored(session_id)
                    except Exception:
                        logger.exception("attention: headline hook failed for session %s", session_id)
            return stored
        return False

    def start_catch_up(self) -> None:
        """Bounded background fill of headlines for sessions that were unread before this feature
        stored them. One pass, sequential, never blocks a request."""
        if self.headline_reader is None or self._catch_up_task is not None:
            return
        self._catch_up_task = asyncio.create_task(self._catch_up())

    async def _catch_up(self) -> None:
        done = 0
        try:
            for info in self.session_manager.snapshot_sessions():
                if done >= CATCH_UP_MAX_SESSIONS:
                    break
                if info.is_ephemeral or info.session_id in self._attempted:
                    continue
                if not is_unread(info.finished_turn_count, info.read_up_to):
                    continue
                stored = self._stored_headline(info)
                if stored is not None and "trigger" in stored:
                    continue  # stored before the trigger was kept: read once more
                self._attempted.add(info.session_id)
                done += 1
                await self.record_turn_finished(info.session_id)
                await asyncio.sleep(CATCH_UP_PAUSE_S)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("attention: headline catch-up failed")

    async def stop(self) -> None:
        for task in [*self._tasks, self._catch_up_task]:
            if task is not None and not task.done():
                task.cancel()
        self._tasks.clear()
        self._catch_up_task = None
