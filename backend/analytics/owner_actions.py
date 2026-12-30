"""Owner actions (issue #2671): what started each turn and which prompts the owner answered.

Each owner action is stored ONCE in ``owner_actions`` when it happens, in one of three classes:

* ``followup_response``: a reply (with or without mark done) or a mark done on a follow-up; also
  a chat message sent while the session had an open or snoozed follow-up that the agent closed
  or updated in the turn the message started (the row is first written as ``turn_started`` and
  re-classed, so it is counted once however many follow-ups change).
* ``prompt_answered``: a permission prompt or question the owner answered (auto-approved tools
  never reach the owner, so they are never recorded).
* ``turn_started``: any other owner message that starts a turn (chat, queued by the owner, Slack
  self-DM instruction).

Not recorded: turns started by schedules, other agents, Slack relay monitors, the first turn of a
run (launch or owner reset), ephemeral sessions. Rows hold ids and a timestamp only, never text.
Recording is a few dict operations on the hot path; the writes are batched off it, and a failure
here never reaches turn handling.
"""
from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Callable
from typing import Any

from ..history_index import _COMPACTION_CONTINUATION_PREFIX, is_display_user, resolve_message_id
from ..history_turns import classify_trigger

logger = logging.getLogger(__name__)

FOLLOWUP_RESPONSE = "followup_response"
PROMPT_ANSWERED = "prompt_answered"
TURN_STARTED = "turn_started"
CLASSES = (FOLLOWUP_RESPONSE, PROMPT_ANSWERED, TURN_STARTED)

FLUSH_DELAY = 0.2
MAX_PENDING_OPS = 10000
SINCE_KEY = "owner_actions_since"

_INSERT = (
    "INSERT OR IGNORE INTO owner_actions (ts, session_id, project_id, class, key, source) "
    "VALUES (?, ?, ?, ?, ?, 'live')"
)


def display_user_message_id(record: dict) -> str | None:
    """Message id of a record that opens a turn (display-user, not a compaction continuation)."""
    if record.get("type") != "user" or not is_display_user(record):
        return None
    content = record.get("content")
    if isinstance(content, str) and content.startswith(_COMPACTION_CONTINUATION_PREFIX):
        return None
    return resolve_message_id(record)


def is_owner_chat(record: dict) -> bool:
    """True when the owner started this turn by a message: chat, a message the owner queued, or
    a Slack self-DM instruction. Schedules, comms from agents, relay monitors and follow-up
    replies are not."""
    source, detail = classify_trigger(record)
    if source == "user":
        return True
    if source == "comm":
        return detail == "relay:instruction"
    if source == "queue":
        meta = record.get("metadata")
        queue = meta.get("queue") if isinstance(meta, dict) else None
        return isinstance(queue, dict) and queue.get("owner") is True
    return False


def followup_reply_id(record: dict) -> str | None:
    meta = record.get("metadata")
    reply = meta.get("followup_reply") if isinstance(meta, dict) else None
    rid = reply.get("reply_id") if isinstance(reply, dict) else None
    return rid if isinstance(rid, str) and rid else None


def reply_key(reply_id: str) -> str:
    return f"reply:{reply_id}"


def prompt_key(request_id: str) -> str:
    return f"prompt:{request_id}"


def message_key(message_id: str) -> str:
    return f"msg:{message_id}"


def done_key(followup_id: str, closed_at: str | None) -> str:
    return f"done:{followup_id}:{closed_at or ''}"


class OwnerActionRecorder:
    """Live recorder; owned by the ``AuditWriter``. Every method is non-raising from the caller's
    point of view (the writer wraps them) and never reads message history."""

    def __init__(self, db: Any) -> None:
        self._db = db
        self._ops: list[tuple[str, tuple]] = []
        self._task: asyncio.Task | None = None
        # session -> True: this run already had its first turn; False: it has not (after reset)
        self._first_seen: dict[str, bool] = {}
        self._first_lock = asyncio.Lock()
        # session -> [(row key, follow-up ids open when the message was sent)]
        self._pending: dict[str, list[tuple[str, frozenset[str]]]] = {}
        self._project_lookup: Callable[[str], str | None] | None = None
        self.is_ephemeral: Callable[[str], bool] | None = None
        self.finished_turns: Callable[[str], int | None] | None = None
        self.open_followups: Callable[[str], set[str]] | None = None

    def set_project_lookup(self, lookup: Callable[[str], str | None]) -> None:
        self._project_lookup = lookup

    # ------------------------------------------------------------------ writes

    def _project(self, session_id: str) -> str | None:
        if self._project_lookup is None:
            return None
        try:
            return self._project_lookup(session_id)
        except Exception:
            return None

    def _eph(self, session_id: str) -> bool:
        if self.is_ephemeral is None:
            return False
        try:
            return bool(self.is_ephemeral(session_id))
        except Exception:
            return False

    def _queue_op(self, sql: str, params: tuple) -> None:
        if len(self._ops) >= MAX_PENDING_OPS:
            logger.warning("owner action queue full; dropping a write")
            return
        self._ops.append((sql, params))
        if self._task is None or self._task.done():
            try:
                self._task = asyncio.ensure_future(self._flush_later())
            except RuntimeError:  # no running loop
                self._task = None

    def record(self, session_id: str, cls: str, key: str, ts: float | None = None) -> None:
        if self._eph(session_id):
            return
        self._queue_op(
            _INSERT, (ts if ts is not None else time.time(), session_id,
                      self._project(session_id), cls, key),
        )

    async def _flush_later(self) -> None:
        await asyncio.sleep(FLUSH_DELAY)
        await self.flush()

    async def flush(self) -> None:
        ops, self._ops = self._ops, []
        if not ops or self._db is None:
            return
        try:
            await self._db.execute_transaction(ops)
        except Exception:
            logger.exception("owner action flush failed (rows dropped: %d)", len(ops))

    # ------------------------------------------------------------------ sources

    def prompt_answered(self, session_id: str, request_id: str) -> None:
        self.record(session_id, PROMPT_ANSWERED, prompt_key(request_id))

    def reply_delivered(self, session_id: str, reply_id: str) -> None:
        self.record(session_id, FOLLOWUP_RESPONSE, reply_key(reply_id))

    def owner_done(self, session_id: str, followup_id: str, closed_at: str | None) -> None:
        self.record(session_id, FOLLOWUP_RESPONSE, done_key(followup_id, closed_at))

    async def on_user_record(self, session_id: str, record: dict, ts: float) -> None:
        """A user record was stored. Counts it when the owner started the turn."""
        message_id = display_user_message_id(record)
        if message_id is None or self._eph(session_id):
            return
        if await self._is_first_turn(session_id, ts):
            return
        if not is_owner_chat(record):
            return
        key = message_key(message_id)
        self.record(session_id, TURN_STARTED, key, ts)
        open_ids = self._open_ids(session_id)
        if open_ids:
            self._pending.setdefault(session_id, []).append((key, open_ids))

    def _open_ids(self, session_id: str) -> frozenset[str]:
        if self.open_followups is None:
            return frozenset()
        try:
            return frozenset(self.open_followups(session_id))
        except Exception:
            return frozenset()

    def agent_changed_followup(self, session_id: str, followup_id: str) -> None:
        """The agent closed or updated a follow-up: chat messages of the running turn that were
        sent while it was open or snoozed become follow-up responses (each once)."""
        pending = self._pending.get(session_id)
        if not pending:
            return
        keep = []
        for key, ids in pending:
            if followup_id in ids:
                self._queue_op(
                    "UPDATE owner_actions SET class=? WHERE key=? AND class=?",
                    (FOLLOWUP_RESPONSE, key, TURN_STARTED),
                )
            else:
                keep.append((key, ids))
        if keep:
            self._pending[session_id] = keep
        else:
            self._pending.pop(session_id, None)

    def on_followup_event(self, kind: str, session_id: str, **info: Any) -> None:
        """Observer of ``FollowUpService`` (owner replies / mark done, agent changes). Never raises."""
        try:
            if kind == "reply_delivered":
                self.reply_delivered(session_id, info["reply_id"])
            elif kind == "owner_done":
                self.owner_done(session_id, info["followup_id"], info.get("closed_at"))
            elif kind == "agent_change":
                self.agent_changed_followup(session_id, info["followup_id"])
        except Exception:
            logger.exception("owner action follow-up event failed (non-fatal)")

    def turn_ended(self, session_id: str) -> None:
        self._pending.pop(session_id, None)

    def reset(self, session_id: str) -> None:
        """An owner reset starts a new run: its first turn is excluded again."""
        self._pending.pop(session_id, None)
        self._first_seen[session_id] = False
        self._queue_op("DELETE FROM owner_action_runs WHERE session_id=?", (session_id,))

    async def _is_first_turn(self, session_id: str, ts: float) -> bool:
        seen = self._first_seen.get(session_id)
        if seen is True:
            return False
        async with self._first_lock:
            seen = self._first_seen.get(session_id)
            if seen is True:
                return False
            if seen is None:  # unknown since startup
                await self.flush()  # a queued reset delete must reach the table first
                row = await self._db.execute_scalar(
                    "SELECT 1 FROM owner_action_runs WHERE session_id=?", (session_id,)
                )
                if row is not None:
                    self._first_seen[session_id] = True
                    return False
                done = None
                if self.finished_turns is not None:
                    try:
                        done = self.finished_turns(session_id)
                    except Exception:
                        done = None
                if done and done > 0:  # a session that had turns before this was recorded
                    self._first_seen[session_id] = True
                    self._queue_op(
                        "INSERT OR IGNORE INTO owner_action_runs (session_id, first_ts) "
                        "VALUES (?, ?)", (session_id, ts),
                    )
                    return False
            self._first_seen[session_id] = True
            self._queue_op(
                "INSERT OR IGNORE INTO owner_action_runs (session_id, first_ts) VALUES (?, ?)",
                (session_id, ts),
            )
            return True


async def owner_actions_status(db: Any, retention_days: int, now: float | None = None) -> dict:
    """Where the data is complete from, plus the backfill coverage (counts only)."""
    now = time.time() if now is None else now
    since = await db.execute_scalar(
        "SELECT value FROM digest_meta WHERE key=?", (SINCE_KEY,)
    )
    since = float(since) if since is not None else now
    rows = await db.execute_read(
        "SELECT status, COUNT(*) AS n FROM owner_action_backfill GROUP BY status"
    )
    by_status = {r["status"]: r["n"] for r in rows}
    return {
        "recording_since": since,
        "complete_from": max(since, now - retention_days * 86400.0),
        "retention_days": retention_days,
        "backfill": {
            "sessions_complete": by_status.get("complete", 0),
            "sessions_unrebuildable": by_status.get("unrebuildable", 0),
            "sessions_total": sum(by_status.values()),
        },
    }
