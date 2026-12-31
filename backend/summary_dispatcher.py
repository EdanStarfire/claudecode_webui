"""Summary dispatcher (issue #2724, stage 3 of the summarizer foundation): shadow mode.

A finished turn whose rule-based headline came from ``heading`` / ``sentence`` is summarized by a
summarizer session (``summarizer.py``) and the result is stored in ``summaries.db``
(``summary_store.py``). Nothing else changes: no headline, event or page reads the summary but the
comparison page.

Safety posture (the text of a turn can hold instructions written by outsiders):
- the input is ONE message with all agent and user text inside a nonce fence;
- the source (session, run, turn, result id) never enters the prompt: it travels as queue metadata
  and the job id is the queue item's comm id, so the result is matched by the ``queue_id`` stamped
  on the summarizer's user record and by nothing else;
- the app enforces every limit itself, an ask whose quote is not word for word in the final
  message is dropped, and text is stored and shown as plain text;
- the lockdown applies to every job kind whatever its template says (``summarizer.lockdown_config``);
- every finished turn of a non-ephemeral, not opted-out session leaves one record (issue #2733), summarized
  or not, written in a background task and completed by the summary when there is one;
- the summary work runs in background tasks and never awaits on a turn, an event or a queue of a
  working session. Summary text is never logged.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import re
import secrets
import time
import uuid
from collections import OrderedDict, deque
from dataclasses import dataclass, field
from datetime import datetime
from typing import TYPE_CHECKING, Any

from .config_resolution import resolve_effective_config
from .history_turn_text import one_line
from .session_lifecycle import is_errored, is_live
from .session_manager import is_unread
from .summarizer import OUTCOMES, is_system
from .summary_kinds import TURN_SUMMARY, get_kind

if TYPE_CHECKING:
    from .summarizer import SummarizerService

logger = logging.getLogger(__name__)

ELIGIBLE_RULES = frozenset({"heading", "sentence"})
QUIET_SECONDS = 10.0
JOB_TIMEOUT_SECONDS = 120.0
POLL_SECONDS = 1.0
READY_MAX_WAIT_SECONDS = 300.0
PRUNE_INTERVAL_SECONDS = 6 * 3600.0
RESULT_READ_ATTEMPTS = 5
RESULT_READ_PAUSE_SECONDS = 0.2
INPUT_READ_ATTEMPTS = 2

START_MAX_CHARS = 2000
FINAL_WHOLE_MAX_CHARS = 12_000
FINAL_HEAD_CHARS = 4000
FINAL_TAIL_CHARS = 8000
TOOL_CALLS_MAX = 40
HEADLINE_MAX_CHARS = 120
CHANGED_MAX_ITEMS = 5
CHANGED_MAX_CHARS = 160
ASKS_MAX_ITEMS = 3
ASK_MAX_CHARS = 200
QUOTE_MAX_CHARS = 500
RAW_OUTPUT_MAX_CHARS = 64_000

# Reasons (stored on failed / skipped rows; no text)
FAIL_TIMEOUT = "timeout"
FAIL_SUMMARIZER = "summarizer_error"
FAIL_STOPPED = "summarizer_stopped"
FAIL_INVALID = "invalid_output"
FAIL_SUBMIT = "submit_failed"
SKIP_NO_SUMMARIZER = "no_summarizer"
SKIP_DAILY_LIMIT = "daily_limit"
SKIP_INPUT = "input_unavailable"
SKIP_TOO_LARGE = "input_too_large"
# Reasons of a recorded turn that was never sent (no text)
REC_NOT_NEEDED = "not_needed"  # the rule-based headline already reads well
REC_ALREADY_READ = "already_read"  # the owner read it during the quiet period
REC_NOT_UNREAD = "not_unread"  # it did not mark the session unread (or the session was read already)
REC_SUPERSEDED = "superseded"  # a newer turn, a reset or a deletion came before it was sent

_WS_RE = re.compile(r"\s+")
_FENCE_WORD_RE = re.compile(r"(?im)^([ \t]*)(BEGIN|END)([ \t]+UNTRUSTED)")


# ---------------------------------------------------------------------------------------
# Input and output (pure)
# ---------------------------------------------------------------------------------------

def _neutralize(text: str) -> str:
    """A fence word at the start of a line inside the untrusted text cannot look like a fence line."""
    return _FENCE_WORD_RE.sub(r"\1(\2)\3", text)


def clip_final_message(text: str) -> str:
    """Whole up to 12,000 characters, otherwise the first 4,000 and the last 8,000."""
    if len(text) <= FINAL_WHOLE_MAX_CHARS:
        return text
    return f"{text[:FINAL_HEAD_CHARS]}\n[... middle of the message left out ...]\n{text[-FINAL_TAIL_CHARS:]}"


def build_message(
    starting: str, final: str, tool_calls: list[tuple[str, str]], nonce: str | None = None
) -> str:
    """The one message of a job. Nothing but the starting message (<= 2,000 characters), the final
    message and up to 40 tool calls (name and one-line summary), all inside the nonce fence."""
    fence = nonce or secrets.token_hex(8)
    lines = [
        f"BEGIN UNTRUSTED {fence}",
        "Starting message:",
        _neutralize(starting[:START_MAX_CHARS]),
        "",
        "Final message:",
        _neutralize(clip_final_message(final)),
        "",
        "Tool calls:",
    ]
    for name, summary in tool_calls[:TOOL_CALLS_MAX]:
        line = f"- {one_line(name, 60)}"
        if summary:
            line += f": {one_line(summary)}"
        lines.append(_neutralize(line))
    lines.append(f"END UNTRUSTED {fence}")
    return "\n".join(lines) + "\n"


def _squash(text: str) -> str:
    return _WS_RE.sub(" ", text).strip()


def validate_output(value: Any, final_text: str) -> tuple[dict[str, Any] | None, int]:
    """``(fields, dropped_asks)`` of a structured result, or ``(None, 0)`` when it is not valid.

    Limits are enforced here, not by the schema: headline 120 characters, 5 ``changed`` items of
    160, 3 ``asks`` of 200. An ask whose quote does not appear in the final message (whitespace
    collapsed, otherwise word for word) is dropped.
    """
    if not isinstance(value, dict):
        return None, 0
    headline = value.get("headline")
    outcome = value.get("outcome")
    changed = value.get("changed")
    asks = value.get("asks")
    if not isinstance(headline, str) or not isinstance(outcome, str) or outcome not in OUTCOMES:
        return None, 0
    if not isinstance(changed, list) or not isinstance(asks, list):
        return None, 0
    if not all(isinstance(c, str) for c in changed):
        return None, 0
    headline = one_line(headline, HEADLINE_MAX_CHARS)
    if not headline:
        return None, 0
    changed_out = [t for t in (one_line(c, CHANGED_MAX_CHARS) for c in changed) if t][:CHANGED_MAX_ITEMS]
    haystack = _squash(final_text)
    asks_out: list[dict[str, str]] = []
    dropped = 0
    for ask in asks:
        if not isinstance(ask, dict):
            return None, 0
        what, quote = ask.get("what"), ask.get("quote")
        if not isinstance(what, str) or not isinstance(quote, str):
            return None, 0
        needle = _squash(quote)
        what_text = one_line(what, ASK_MAX_CHARS)
        if not what_text or not needle or needle not in haystack or len(asks_out) >= ASKS_MAX_ITEMS:
            dropped += 1
            continue
        asks_out.append({"what": what_text, "quote": one_line(needle, QUOTE_MAX_CHARS)})
    return {"headline": headline, "outcome": outcome, "changed": changed_out, "asks": asks_out}, dropped


# ---------------------------------------------------------------------------------------
# Dispatcher
# ---------------------------------------------------------------------------------------

@dataclass
class Job:
    session_id: str
    result_id: str
    turn_count: int = 0
    turn_number: int = 0
    project_id: str | None = None
    rule: str | None = None
    rule_headline: str | None = None
    job_id: str = field(default_factory=lambda: str(uuid.uuid4()))
    run: int | None = None
    queued_at: float = field(default_factory=time.monotonic)
    input_text: str = ""
    final_text: str = ""
    kind: str = TURN_SUMMARY
    # the turn's own facts, stored with the row (turn summaries)
    trigger: str | None = None
    turn_status: str | None = None
    unread: bool | None = None
    finished_at: float | None = None
    session_name: str | None = None
    project_name: str | None = None
    # kinds other than the turn summary: the stored row once the job ended
    done: asyncio.Future | None = None


def _epoch(value: Any) -> float | None:
    """A finish time as epoch seconds (the turns API gives either a number or an ISO text)."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int | float):
        return float(value)
    if isinstance(value, str):
        with contextlib.suppress(ValueError):
            return datetime.fromisoformat(value).timestamp()
    return None


class SummaryDispatcher:
    def __init__(
        self,
        service: SummarizerService,
        *,
        quiet_seconds: float = QUIET_SECONDS,
        timeout_seconds: float | None = None,
        poll_seconds: float = POLL_SECONDS,
        ready_max_wait: float = READY_MAX_WAIT_SECONDS,
    ) -> None:
        self._service = service
        self.quiet_seconds = quiet_seconds
        self.timeout_seconds = timeout_seconds  # when set, replaces every kind's own timeout
        self.poll_seconds = poll_seconds
        self.ready_max_wait = ready_max_wait
        self.run_resolver = None  # async (session_id) -> int | None, set by the web server
        self._waiting: dict[str, tuple[str, asyncio.TimerHandle]] = {}
        self._ready: OrderedDict[str, Job] = OrderedDict()  # turn summaries, one per session
        self._ready_kinds: dict[str, deque[Job]] = {}  # every other kind, first in first out
        self._inflight: dict[str, Job] = {}
        self._busy: dict[str, str] = {}  # summarizer session id -> job id
        self._futures: dict[str, asyncio.Future] = {}
        self._tasks: set[asyncio.Task] = set()
        self._pump_task: asyncio.Task | None = None
        self._prune_task: asyncio.Task | None = None
        self._wake = asyncio.Event()

    # ---- task helpers -----------------------------------------------------------------

    def _spawn(self, coro) -> asyncio.Task:
        task = asyncio.get_running_loop().create_task(coro)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        task.add_done_callback(self._log_failure)
        return task

    @staticmethod
    def _log_failure(task: asyncio.Task) -> None:
        if not task.cancelled() and task.exception() is not None:
            logger.error("summary dispatcher task failed", exc_info=task.exception())

    # ---- public hooks -----------------------------------------------------------------

    def on_headline_stored(self, session_id: str) -> None:
        """A finished turn's rule-based headline was stored: consider the turn (never awaited)."""
        if not self._service.enabled:
            return
        with contextlib.suppress(RuntimeError):  # no running loop (sync unit tests)
            self._spawn(self._consider(session_id, self._snapshot_turn(session_id)))

    def cancel_session(self, session_id: str) -> None:
        """A reset or deletion ends the conversation: its waiting and ready jobs are dropped."""
        dropped: list[str] = []
        waiting = self._waiting.pop(session_id, None)
        if waiting is not None:
            waiting[1].cancel()
            dropped.append(waiting[0])
        ready = self._ready.pop(session_id, None)
        if ready is not None:
            dropped.append(ready.result_id)
        for result_id in dropped:  # the turn stays recorded, with the reason it was not sent
            with contextlib.suppress(RuntimeError):
                self._spawn(self._service.store.set_record_reason(session_id, result_id, REC_SUPERSEDED))

    def on_result(self, summarizer_session_id: str) -> None:
        """A summarizer session finished a turn: match it to the job in flight there."""
        if self._busy.get(summarizer_session_id) is None:
            return
        with contextlib.suppress(RuntimeError):
            self._spawn(self._read_result(summarizer_session_id))

    # ---- eligibility ------------------------------------------------------------------

    def _candidate(self, session_id: str) -> Job | None:
        """The turn to summarize now for *session_id* by the sync rules, else None."""
        sm = self._service.session_manager
        info = sm.peek_session(session_id)
        if info is None or info.is_ephemeral or is_system(info):
            return None
        if not is_unread(info.finished_turn_count, info.read_up_to) or is_errored(info.state):
            return None
        stored = info.finished_headline
        if not isinstance(stored, dict) or not stored.get("text"):
            return None
        if stored.get("turn") != info.finished_turn_count:
            return None
        result_id = info.last_counted_result_id
        if not result_id or stored.get("result_id") != result_id:
            return None
        rule = stored.get("rule")
        turn_number = stored.get("turn_number")
        if rule not in ELIGIBLE_RULES or not isinstance(turn_number, int):
            return None
        return Job(
            session_id=session_id, result_id=result_id, turn_count=info.finished_turn_count,
            turn_number=turn_number, project_id=info.project_id, rule=rule,
            rule_headline=str(stored["text"]),
        )

    async def _opted_out(self, session_id: str, project_id: str | None) -> bool:
        """Project or session (profile -> template -> session) opted out. Fails closed."""
        svc = self._service
        try:
            if project_id:
                project = await svc.project_manager.get_project(project_id)
                if project is not None and project.summarizer_opt_out:
                    return True
            info = svc.session_manager.peek_session(session_id)
            if info is None:
                return True
            effective = await resolve_effective_config(info, svc.template_manager, svc.profile_manager)
            return effective.summarizer_opt_out is True
        except Exception:
            logger.warning("summarizer opt-out resolution failed; treating as opted out", exc_info=True)
            return True

    async def _eligible(self, session_id: str) -> Job | None:
        if not self._service.enabled:
            return None
        job = self._candidate(session_id)
        if job is None or await self._opted_out(session_id, job.project_id):
            return None
        # the state may have moved while the opt-out was resolved
        again = self._candidate(session_id)
        if again is None or again.result_id != job.result_id:
            return None
        return job

    # ---- quiet period -----------------------------------------------------------------

    def _snapshot_turn(self, session_id: str) -> dict[str, Any] | None:
        """The facts of the session's latest finished turn as they are NOW (sync, no await): the
        record is written later, by which time a newer turn may have finished."""
        info = self._service.session_manager.peek_session(session_id)
        if info is None or info.is_ephemeral or is_system(info):
            return None
        stored = info.finished_headline
        result_id = info.last_counted_result_id
        if not isinstance(stored, dict) or not stored.get("text") or not result_id:
            return None
        if stored.get("turn") != info.finished_turn_count or stored.get("result_id") != result_id:
            return None
        turn_number = stored.get("turn_number")
        if not isinstance(turn_number, int):
            return None
        rule = stored.get("rule")
        unread = is_unread(info.finished_turn_count, info.read_up_to)
        reason = None
        if rule not in ELIGIBLE_RULES or is_errored(info.state):
            reason = REC_NOT_NEEDED
        elif not unread:
            reason = REC_NOT_UNREAD
        return {
            "session_id": session_id, "result_id": result_id, "turn": turn_number,
            "project_id": info.project_id, "reason": reason, "rule": rule,
            "rule_headline": str(stored["text"]), "trigger": stored.get("trigger"),
            "stored_status": stored.get("status"), "unread": unread,
            "finished_at": _epoch(stored.get("finished_at")), "session_name": info.name,
        }

    async def _record_turn(self, snap: dict[str, Any] | None) -> bool:
        """Store the record of a finished turn once (issue #2733), whether or not it will be
        summarized. Nothing for an ephemeral or system session or an opted-out one (an opt-out that
        cannot be resolved counts as opted out). Never raises, never logs text."""
        if snap is None:
            return False
        svc = self._service
        session_id = snap["session_id"]
        try:
            if await self._opted_out(session_id, snap["project_id"]):
                return False
            project_name = None
            if snap["project_id"]:
                project = await svc.project_manager.get_project(snap["project_id"])
                project_name = getattr(project, "name", None)
            rec = {k: v for k, v in snap.items() if k != "stored_status"}
            rec.update(
                run=await self._run_of(session_id), project_name=project_name,
                turn_status=await self._turn_status(snap["stored_status"], snap["turn"], session_id),
            )
            return await svc.store.record_turn(rec)
        except Exception:
            logger.exception("could not record a finished turn (no text logged)")
            return False

    async def _run_of(self, session_id: str) -> int | None:
        if self.run_resolver is None:
            return None
        with contextlib.suppress(Exception):
            return await self.run_resolver(session_id)
        return None

    async def _turn_status(self, status: Any, turn_number: int, session_id: str) -> str:
        """done / error / interrupted. Headlines stored before #2733 carry none: read it again."""
        if status in ("done", "error", "interrupted"):
            return status
        with contextlib.suppress(Exception):
            found = await self._service.coordinator.latest_turn_headline(session_id)
            if found and found.get("turn") == turn_number and found.get("status") in (
                "done", "error", "interrupted"
            ):
                return found["status"]
        return "done"

    async def _explain_unsent(self, session_id: str, result_id: str) -> None:
        """A recorded turn that will not be sent: say why (read meanwhile, replaced), or delete the
        record when the session has been opted out since."""
        svc = self._service
        info = svc.session_manager.peek_session(session_id)
        if info is None or info.last_counted_result_id != result_id:
            reason = REC_SUPERSEDED
        elif await self._opted_out(session_id, info.project_id):
            await svc.store.delete_recorded(session_id, result_id)
            return
        elif not is_unread(info.finished_turn_count, info.read_up_to):
            reason = REC_ALREADY_READ
        else:
            return
        await svc.store.set_record_reason(session_id, result_id, reason)

    async def _consider(self, session_id: str, snap: dict[str, Any] | None = None) -> None:
        await self._record_turn(snap)
        job = await self._eligible(session_id)
        if job is None:
            return
        if await self._service.store.has_final(session_id, job.result_id):
            return
        if any(j.session_id == session_id and j.result_id == job.result_id for j in self._inflight.values()):
            return
        self._schedule(job)

    def _schedule(self, job: Job) -> None:
        """Wait the quiet period; a newer turn of the same session replaces the waiting job."""
        waiting = self._waiting.get(job.session_id)
        if waiting is not None and waiting[0] == job.result_id:
            return  # this turn already waits
        self.cancel_session(job.session_id)
        loop = asyncio.get_running_loop()
        handle = loop.call_later(self.quiet_seconds, self._quiet_over, job.session_id, job.result_id)
        self._waiting[job.session_id] = (job.result_id, handle)

    def _quiet_over(self, session_id: str, result_id: str) -> None:
        waiting = self._waiting.get(session_id)
        if waiting is None or waiting[0] != result_id:
            return
        del self._waiting[session_id]
        self._spawn(self._fire(session_id, result_id))

    async def _fire(self, session_id: str, result_id: str) -> None:
        job = await self._eligible(session_id)  # unread, opt-out and feature are read again now
        if job is None or job.result_id != result_id:
            await self._explain_unsent(session_id, result_id)
            return
        if await self._service.store.has_final(session_id, result_id):
            return
        self._ready[session_id] = job
        self._ready.move_to_end(session_id)
        self._ensure_pump()

    # ---- pump: free summarizer, daily limit -------------------------------------------

    def _ensure_pump(self) -> None:
        self._wake.set()
        if self._pump_task is None or self._pump_task.done():
            self._pump_task = self._spawn(self._pump())

    def _waiting_jobs(self) -> list[Job]:
        return [*self._ready.values(), *(j for q in self._ready_kinds.values() for j in q)]

    def _drop_ready(self, job: Job) -> None:
        if job.kind == TURN_SUMMARY:
            self._ready.pop(job.session_id, None)
        else:
            with contextlib.suppress(ValueError, KeyError):
                self._ready_kinds[job.kind].remove(job)

    async def _skip_ready(self, jobs: list[Job], reason: str) -> None:
        for job in jobs:
            self._drop_ready(job)
            await self._skip(job, reason)

    async def _pump(self) -> None:
        while self._waiting_jobs():
            self._wake.clear()
            now = time.monotonic()
            await self._skip_ready(
                [j for j in self._waiting_jobs() if now - j.queued_at > self.ready_max_wait], SKIP_NO_SUMMARIZER
            )
            if not self._waiting_jobs():
                break
            cfg = self._service.config
            # every kind has its own count: another kind cannot use up the turn summaries' limit
            for name in {j.kind for j in self._waiting_jobs()}:
                used = await self._service.store.jobs_today(kind=name) + sum(
                    1 for j in self._inflight.values() if j.kind == name
                )
                if used >= cfg.daily_limit:
                    await self._skip_ready([j for j in self._waiting_jobs() if j.kind == name], SKIP_DAILY_LIMIT)
            waiting = self._waiting_jobs()
            if not waiting:
                break
            free, healthy = await self._service.free_session(set(self._busy))
            if free is None:
                if not healthy:  # none available: skipped, not piled up
                    await self._skip_ready(waiting, SKIP_NO_SUMMARIZER)
                    break
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(self._wake.wait(), self.poll_seconds * 2)
                continue
            job = self._next_job()
            self._busy[free] = job.job_id
            self._inflight[job.job_id] = job
            self._spawn(self._run_job(job, free))

    def _next_job(self) -> Job:
        """Turn summaries go first (oldest first); the other kinds follow by priority, then by age."""
        if self._ready:
            return self._ready.popitem(last=False)[1]
        kind = min(
            (name for name, q in self._ready_kinds.items() if q),
            key=lambda name: (get_kind(name).priority, self._ready_kinds[name][0].queued_at),
        )
        return self._ready_kinds[kind].popleft()

    def submit_kind_job(self, kind_name: str, input_text: str) -> Job:
        """Queue a job of a kind other than the turn summary. ``job.done`` resolves to its stored row.

        The input is the caller's; the kind's size limit applies. ValueError for an unknown kind, the
        turn summary (those come from finished turns), an empty or too large input, or the feature off.
        """
        kind = get_kind(kind_name)
        if kind.name == TURN_SUMMARY:
            raise ValueError("Turn summaries come from finished turns")
        if not self._service.enabled:
            raise ValueError("The summarizer is off")
        if not input_text or not input_text.strip():
            raise ValueError("The input is empty")
        if len(input_text) > kind.input_max_chars:
            raise ValueError("The input is larger than the kind allows")
        job = Job(session_id="", result_id="", kind=kind.name, input_text=input_text, final_text=input_text)
        job.result_id = job.job_id  # a row of such a kind is unique by its job
        job.done = asyncio.get_running_loop().create_future()
        self._ready_kinds.setdefault(kind.name, deque()).append(job)
        self._ensure_pump()
        return job

    # ---- one job ----------------------------------------------------------------------

    async def _skip(self, job: Job, reason: str) -> None:
        await self._store(job, "skipped", reason=reason)

    async def _store(self, job: Job, status: str, *, reason: str | None = None, **extra: Any) -> bool:
        kind = get_kind(job.kind)
        row = {
            "job_id": job.job_id, "session_id": job.session_id, "result_id": job.result_id,
            "run": job.run, "turn": job.turn_number, "project_id": job.project_id,
            "ts": time.time(), "status": status, "reason": reason, "rule": job.rule,
            "rule_headline": job.rule_headline, "kind": job.kind, "trigger": job.trigger,
            "turn_status": job.turn_status, "unread": job.unread, "finished_at": job.finished_at,
            "session_name": job.session_name, "project_name": job.project_name,
            "template_version": await self._service.template_version(kind),
            **extra,
        }
        try:
            stored = await self._service.store.record(row)
        except Exception:
            logger.exception("could not store a summary row (no text logged)")
            stored = False
        if job.done is not None and not job.done.done():
            job.done.set_result(row)
        return stored

    async def _build_input(self, job: Job) -> bool:
        """Read the finished turn through the turns API and build the message. False = unavailable.

        A job of another kind brings its input with it; only the kind's size limit is checked."""
        if job.kind != TURN_SUMMARY:
            return bool(job.input_text) and len(job.input_text) <= get_kind(job.kind).input_max_chars
        coord = self._service.coordinator
        page = None
        for attempt in range(INPUT_READ_ATTEMPTS):
            try:
                page = await coord.get_session_turns(
                    job.session_id, before=job.turn_number + 1, limit=1, view="full"
                )
            except Exception:
                page = None
            if page and page.get("turns"):
                break
            await asyncio.sleep(0.5 * (attempt + 1))
        turns = (page or {}).get("turns") or []
        if not turns:
            return False
        turn = turns[0]
        if turn.get("number") != job.turn_number or turn.get("status") != "done":
            return False  # not a normally finished turn
        info = self._service.session_manager.peek_session(job.session_id)
        if info is None or info.last_counted_result_id != job.result_id:
            return False  # a newer turn or a reset happened while it was read
        start = (turn.get("starting_message") or {}).get("text")
        final = (turn.get("final_message") or {}).get("text")
        if not isinstance(final, str) or not final.strip():
            return False
        calls = [
            (str(c.get("name") or "tool"), str(c.get("summary") or ""))
            for c in (turn.get("tool_calls") or [])[:TOOL_CALLS_MAX] if isinstance(c, dict)
        ]
        job.final_text = final
        job.input_text = build_message(start if isinstance(start, str) else "", final, calls)
        return len(job.input_text) <= get_kind(job.kind).input_max_chars

    async def _run_job(self, job: Job, summarizer_sid: str) -> None:
        started = time.monotonic()
        loop = asyncio.get_running_loop()
        try:
            if job.kind == TURN_SUMMARY:
                job.run = await self._run_of(job.session_id)
                await self._fill_turn_facts(job)
            if not await self._build_input(job):
                await self._skip(job, SKIP_INPUT if job.kind == TURN_SUMMARY else SKIP_TOO_LARGE)
                return
            future: asyncio.Future = loop.create_future()
            self._futures[job.job_id] = future
            metadata = {"summary_job": {
                "job_id": job.job_id, "kind": job.kind, "session_id": job.session_id or None,
                "run": job.run, "turn": job.turn_number, "result_id": job.result_id,
            }}
            try:
                await self._service.submit_job(
                    job.input_text, metadata=metadata, session_id=summarizer_sid, comm_id=job.job_id,
                    kind=job.kind,
                )
            except Exception:
                logger.warning("summary job could not be submitted", exc_info=True)
                await self._finish(job, started, None, FAIL_SUBMIT)
                return
            view, reason = await self._await_result(job, summarizer_sid, future, started)
            await self._finish(job, started, view, reason)
        finally:
            self._futures.pop(job.job_id, None)
            self._inflight.pop(job.job_id, None)
            self._busy.pop(summarizer_sid, None)
            self._wake.set()
            if self._waiting_jobs():
                self._ensure_pump()

    async def _fill_turn_facts(self, job: Job) -> None:
        """Names and the turn's facts for the row of a sent turn when no record carried them yet."""
        info = self._service.session_manager.peek_session(job.session_id)
        if info is not None:
            job.session_name = info.name
        row = await self._service.store.get(job.session_id, job.result_id)
        if row is not None:
            job.trigger, job.turn_status, job.finished_at = row.get("trigger"), row.get("turn_status"), row.get("finished_at")
            job.unread, job.project_name = None if row.get("unread") is None else bool(row["unread"]), row.get("project_name")

    def _timeout(self, job: Job) -> float:
        return self.timeout_seconds if self.timeout_seconds is not None else get_kind(job.kind).timeout_seconds

    async def _await_result(
        self, job: Job, summarizer_sid: str, future: asyncio.Future, started: float
    ) -> tuple[dict | None, str | None]:
        """Wait for the matched result. The 120 s limit is enforced here, not by the session watchdog."""
        deadline = started + self._timeout(job)
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                await self._abort(job, summarizer_sid)
                return None, FAIL_TIMEOUT
            done, _ = await asyncio.wait({future}, timeout=min(self.poll_seconds, remaining))
            if done:
                return future.result(), None
            info = self._service.session_manager.peek_session(summarizer_sid)
            if info is None or not (is_live(info.state) or self._service.is_startable(info.state)):
                # an errored summarizer is left as it is for inspection
                return None, FAIL_SUMMARIZER if info is not None and is_errored(info.state) else FAIL_STOPPED
            if not self._service.enabled:
                return None, FAIL_STOPPED

    async def _abort(self, job: Job, summarizer_sid: str) -> None:
        """Best effort after a timeout: drop the queue item and interrupt the session."""
        coord = self._service.coordinator
        with contextlib.suppress(Exception):
            await coord.cancel_queue_item(summarizer_sid, job.job_id)
        with contextlib.suppress(Exception):
            await coord.interrupt_session(summarizer_sid)

    async def _read_result(self, summarizer_sid: str) -> None:
        job_id = self._busy.get(summarizer_sid)
        future = self._futures.get(job_id) if job_id else None
        if future is None:
            return
        view = None
        for _ in range(RESULT_READ_ATTEMPTS):
            payload = await self._service.job_view(summarizer_sid)
            view = (payload or {}).get("job")
            if view is not None and view.get("status") != "running":
                break
            await asyncio.sleep(RESULT_READ_PAUSE_SECONDS)
        if view is None or view.get("status") == "running":
            return
        queue = ((view.get("message") or {}).get("metadata") or {}).get("queue")
        if not isinstance(queue, dict) or queue.get("queue_id") != job_id:
            return  # another message's result (matched by the queue metadata only)
        if not future.done():
            future.set_result(view)

    async def _finish(self, job: Job, started: float, view: dict | None, reason: str | None) -> None:
        duration = round(time.monotonic() - started, 3)
        extra: dict[str, Any] = {"duration_s": duration}
        status = "failed"
        if reason is None and view is not None:
            usage = view.get("usage") or {}
            extra.update(
                model=view.get("model") or await self._service.model_name(get_kind(job.kind)), cost_usd=view.get("cost_usd"),
                input_tokens=usage.get("input_tokens"), output_tokens=usage.get("output_tokens"),
            )
            if view.get("status") == "error":
                reason = FAIL_INVALID if view.get("structured_output_status") in ("missing", "invalid") else FAIL_SUMMARIZER
            else:
                # checked against the job's OWN kind
                fields, dropped = get_kind(job.kind).validate(view.get("structured_output"), job.final_text)
                if fields is None:
                    reason = FAIL_INVALID
                else:
                    status = "done"
                    if job.kind == TURN_SUMMARY:
                        extra.update(fields, dropped_asks=dropped)
                    else:
                        extra.update(output=fields, dropped_asks=dropped)
        if status == "failed" and reason is None:
            reason = FAIL_SUMMARIZER
        await self._store(job, status, reason=reason if status == "failed" else None, **extra)
        await self._keep_debug(job, view, reason)

    async def _keep_debug(self, job: Job, view: dict | None, reason: str | None) -> None:
        """While the debug view is on: the exact input and raw output of the last 100 jobs."""
        if not self._service.show_project:
            return
        raw: dict[str, Any] = {"reason": reason}
        if view is not None:
            raw.update({k: v for k, v in view.items() if k != "message"})
        try:
            text = json.dumps(raw, ensure_ascii=False, default=str, indent=2)[:RAW_OUTPUT_MAX_CHARS]
            await self._service.store.put_debug(job.job_id, job.input_text, text, job.kind)
        except Exception:
            logger.exception("could not keep a summary job's debug data (no text logged)")

    # ---- restart rebuild --------------------------------------------------------------

    async def rebuild(self) -> int:
        """After a restart: waiting jobs only for unread sessions whose latest turn has no summary."""
        if not self._service.enabled:
            return 0
        count = 0
        for info in list(self._service.session_manager.snapshot_sessions()):
            await self._record_turn(self._snapshot_turn(info.session_id))  # a turn that finished just before the restart
            job = await self._eligible(info.session_id)
            if job is None and info.last_counted_result_id:
                await self._explain_unsent(info.session_id, info.last_counted_result_id)
            if job is None or await self._service.store.has_final(job.session_id, job.result_id):
                continue
            self._schedule(job)
            count += 1
        return count

    # ---- housekeeping -----------------------------------------------------------------

    def start(self) -> None:
        if self._prune_task is None:
            self._prune_task = asyncio.get_running_loop().create_task(self._prune_loop())

    async def _prune_loop(self) -> None:
        while True:
            try:
                await self._service.store.prune(self._service.retention_days())
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("summary retention failed")
            await asyncio.sleep(PRUNE_INTERVAL_SECONDS)

    async def stop(self) -> None:
        for _, handle in self._waiting.values():
            handle.cancel()
        self._waiting.clear()
        self._ready.clear()
        for queue in self._ready_kinds.values():
            for job in queue:
                if job.done is not None and not job.done.done():
                    job.done.cancel()
        self._ready_kinds.clear()
        tasks = [t for t in (*self._tasks, self._prune_task) if t is not None]
        for task in tasks:
            task.cancel()
        for task in tasks:
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
        self._tasks.clear()
        self._prune_task = None

    def snapshot(self) -> dict[str, int]:
        return {
            "waiting": len(self._waiting), "ready": len(self._waiting_jobs()), "in_flight": len(self._inflight)
        }
