"""
Follow-ups (issue #2631, At a Glance stage AG6): next steps recorded per session.

All rules live in ``FollowUpService``; the REST router, the agent tools (AG7) and the reply
flow (AG9) are thin callers. Storage is one ``followups.json`` per session
(``sessions/{id}/followups.json``), mirrored in memory so the fleet request never reads a
session history. Follow-up text is never written to logs.

Statuses: ``open``, ``snoozed``, ``replied`` (the owner's reply is queued or delivered and the
agent has not acted yet; only the reply flow moves an item into it), ``done``, ``ignored``. An operation whose target status already holds is a no-op
(``changed=False``: no history entry, no event). Everything else that does not fit the
current status is refused and changes nothing.
"""

from __future__ import annotations

import asyncio
import copy
import json
import logging
import os
import re
import uuid
from collections.abc import Callable
from datetime import UTC, date, datetime, time
from pathlib import Path
from typing import Any, Protocol

logger = logging.getLogger(__name__)

FILE_NAME = "followups.json"
FILE_VERSION = 1

STATUSES = ("open", "snoozed", "replied", "done", "ignored")
DIRECTIONS = ("you", "others")
ACTORS = ("owner", "agent", "system")
OPEN_STATUSES = frozenset({"open", "snoozed", "replied"})
CLOSED_STATUSES = frozenset({"done", "ignored"})

# Text limits (characters, after trimming).
MAX_WHAT = 500
MAX_WHY = 2000
MAX_WHO = 200
MAX_REASON = 1000
MAX_REPLY = 10000  # characters of an owner reply
MAX_HISTORY = 500  # entries kept per item (oldest dropped)

# A snoozed item returns to ``open`` at this local wall-clock time on its due date.
SNOOZE_RETURN_TIME = time(8, 0)
SWEEP_INTERVAL_SECONDS = 60.0

DEFAULT_CLOSED_PAGE = 100
MAX_CLOSED_PAGE = 500

REASON_NO_UPDATE = "No update from the agent after your reply"
REASON_CANCELLED = "The reply was cancelled before it was delivered."
REASON_EXPIRED = "The reply expired after 24 hours in the queue."
REASON_LOST = "The queued reply could not be found after the server restarted."

_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_EDITABLE = ("what", "why", "who", "due", "direction")


class FollowUpError(Exception):
    """A refused operation. ``code`` is machine-readable; ``field`` names an invalid input."""

    def __init__(self, code: str, message: str, field: str | None = None, **extra: Any):
        super().__init__(message)
        self.code = code
        self.field = field
        self.extra = extra


def local_now() -> datetime:
    """Aware current time in the server's local time zone."""
    return datetime.now().astimezone()


def parse_due(value: Any, field: str = "due") -> date:
    """A calendar date ``YYYY-MM-DD`` (no time part)."""
    if not isinstance(value, str) or not _DATE_RE.match(value):
        raise FollowUpError("validation", f"{field}: must be a date as YYYY-MM-DD", field)
    try:
        return date.fromisoformat(value)
    except ValueError:
        raise FollowUpError("validation", f"{field}: not a valid date", field) from None


def snooze_return_at(due: date) -> datetime:
    """Local moment a snoozed item with this due date returns to ``open``."""
    return datetime.combine(due, SNOOZE_RETURN_TIME).astimezone()


def _clean_text(
    value: Any, field: str, limit: int, *, required: bool = False
) -> str | None:
    if value is None:
        if required:
            raise FollowUpError("validation", f"{field}: is required", field)
        return None
    if not isinstance(value, str):
        raise FollowUpError("validation", f"{field}: must be text", field)
    value = value.strip()
    if not value:
        if required:
            raise FollowUpError("validation", f"{field}: is required", field)
        return None
    if len(value) > limit:
        raise FollowUpError(
            "validation", f"{field}: cannot exceed {limit} characters", field, limit=limit
        )
    return value


def _check_others(item: dict[str, Any]) -> None:
    if item["direction"] == "others":
        if not item.get("who"):
            raise FollowUpError("validation", "who: is required when direction is 'others'", "who")
        if not item.get("due"):
            raise FollowUpError("validation", "due: is required when direction is 'others'", "due")


_PLACEHOLDER_NOTE = "agent_update"  # stored as the reason of a note-less status-returning update


def latest_agent_note(item: dict[str, Any]) -> dict[str, str] | None:
    """The agent's newest note (``text`` <= MAX_REASON characters, ``at``), derived from the
    history entries: the single source. ``None`` when the agent never left one."""
    for entry in reversed(item.get("history") or []):
        if entry.get("actor") != "agent":
            continue
        if not (entry.get("update") or (
            entry.get("to") == "open" and entry.get("from") in ("snoozed", "replied")
        )):
            continue
        text = entry.get("reason")
        if isinstance(text, str) and text and text != _PLACEHOLDER_NOTE:
            return {"text": text[:MAX_REASON], "at": entry.get("at")}
    return None


def public_item(item: dict[str, Any]) -> dict[str, Any]:
    """The item without its history, plus its latest agent note (fleet and event payloads)."""
    out = {k: copy.deepcopy(v) for k, v in item.items() if k != "history"}
    out["agent_note"] = latest_agent_note(item)
    return out


def _load_file(path: Path) -> list[dict[str, Any]]:
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict) or not isinstance(raw.get("items"), list):
        raise ValueError("unexpected document shape")
    seen: set[str] = set()
    for it in raw["items"]:
        if not isinstance(it, dict) or not isinstance(it.get("followup_id"), str):
            raise ValueError("bad item")
        if it["followup_id"] in seen or it.get("status") not in STATUSES:
            raise ValueError("bad or duplicate item")
        if it.get("direction") not in DIRECTIONS or not isinstance(it.get("what"), str):
            raise ValueError("bad item")
        if it.get("due") is not None:
            parse_due(it["due"])
        if not isinstance(it.get("history"), list):
            it["history"] = []
        it.setdefault("reply", None)
        it.setdefault("undelivered_reply", None)
        seen.add(it["followup_id"])
    return raw["items"]


class ReplyPort(Protocol):
    """What the reply flow needs from the queue and the session (bound by the coordinator)."""

    def running_sessions(self) -> list[str]: ...

    async def session_status(self, session_id: str) -> dict[str, Any] | None: ...

    async def is_processing(self, session_id: str) -> bool: ...

    async def enqueue(
        self, session_id: str, content: str, stamp: dict[str, Any], queue_id: str
    ) -> None: ...

    async def queue_item(self, session_id: str, queue_id: str) -> tuple[str, str | None] | None: ...


class FollowUpService:
    """Rules, persistence and the in-memory fleet index for follow-ups."""

    def __init__(
        self,
        sessions_dir: Path,
        session_lookup: Callable[[str], Any] | None = None,
        now_fn: Callable[[], datetime] = local_now,
    ):
        self.sessions_dir = Path(sessions_dir)
        # async (session_id) -> object with ``is_ephemeral`` or None when unknown
        self._session_lookup = session_lookup
        self._now = now_fn
        self.emit: Callable[[dict[str, Any]], None] | None = None  # set by the web server
        # (kind, session_id, **info): owner actions and agent changes for analytics (#2671)
        self.owner_observer: Callable[..., None] | None = None
        self._items: dict[str, list[dict[str, Any]]] = {}
        self._locks: dict[str, asyncio.Lock] = {}
        self._task: asyncio.Task | None = None
        self._port: ReplyPort | None = None
        self._tasks: set[asyncio.Task] = set()
        self.tool_sessions: set[str] = set()  # sessions launched with the follow-up tools
        self._load_all()

    # ------------------------------------------------------------------ persistence

    def _file(self, session_id: str) -> Path:
        return self.sessions_dir / session_id / FILE_NAME

    def _load_all(self) -> None:
        if not self.sessions_dir.is_dir():
            return
        for path in self.sessions_dir.glob(f"*/{FILE_NAME}"):
            self._load_session(path.parent.name)

    def _load_session(self, session_id: str) -> None:
        """Load one session's file; a damaged one is kept aside and treated as empty."""
        path = self._file(session_id)
        try:
            items = _load_file(path)
        except Exception as e:
            aside = path.with_name(
                f"followups.corrupt-{datetime.now(UTC).strftime('%Y%m%dT%H%M%S%f')}.json"
            )
            logger.warning(
                "Unreadable follow-up file for session %s (%s); keeping it as %s",
                session_id, type(e).__name__, aside.name,
            )
            try:
                os.replace(path, aside)
            except OSError:
                logger.exception("Could not move aside follow-up file of session %s", session_id)
            return
        for it in items:
            it["session_id"] = session_id
        self._items[session_id] = items

    def _save(self, session_id: str) -> None:
        path = self._file(session_id)
        if not path.parent.is_dir():
            raise FollowUpError("session_not_found", "Session not found")
        tmp = path.with_suffix(".json.tmp")
        doc = {"version": FILE_VERSION, "items": self._items.get(session_id, [])}
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(doc, f, ensure_ascii=False, sort_keys=True, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)

    def _lock(self, session_id: str) -> asyncio.Lock:
        return self._locks.setdefault(session_id, asyncio.Lock())

    # ------------------------------------------------------------------ helpers

    def _iso_now(self) -> str:
        return self._now().astimezone(UTC).isoformat()

    def _today(self) -> date:
        return self._now().astimezone().date()

    def today(self) -> date:
        """Today's date in the server's local time zone."""
        return self._today()

    def clock(self) -> dict[str, Any]:
        """The server's local date and UTC offset, so a client in another time zone can
        place due dates against the server's day (issue #2636)."""
        now = self._now().astimezone()
        offset = now.utcoffset()
        return {
            "today": now.date().isoformat(),
            "utc_offset_minutes": int(offset.total_seconds() // 60) if offset else 0,
        }

    async def _require_session(self, session_id: str) -> None:
        if self._session_lookup is None:
            return
        info = await self._session_lookup(session_id)
        if info is None:
            raise FollowUpError("session_not_found", "Session not found")
        if getattr(info, "is_ephemeral", False):
            raise FollowUpError(
                "ephemeral_session", "Follow-ups cannot be added to an ephemeral session"
            )

    def _find(self, session_id: str, followup_id: str) -> dict[str, Any]:
        for it in self._items.get(session_id, []):
            if it["followup_id"] == followup_id:
                return it
        raise FollowUpError("not_found", "Follow-up not found")

    @staticmethod
    def _check_actor(actor: str) -> None:
        if actor not in ACTORS:
            raise FollowUpError("validation", "actor: must be owner, agent or system", "actor")

    @staticmethod
    def _check_revision(item: dict[str, Any], expected: int | None) -> None:
        if expected is not None and expected != item["revision"]:
            raise FollowUpError(
                "revision_conflict",
                "The follow-up changed since it was read",
                current=public_item(item),
            )

    def _touch(self, item: dict[str, Any], actor: str) -> None:
        item["updated_at"] = self._iso_now()
        item["revision"] += 1
        if actor == "agent":
            item["agent_updated"] = True
        elif actor == "owner":
            item["agent_updated"] = False

    def _set_status(
        self, item: dict[str, Any], new: str, actor: str, reason: str | None,
        extra: dict[str, Any] | None = None,
    ) -> None:
        now = self._iso_now()
        entry = {"at": now, "actor": actor, "from": item["status"], "to": new, "reason": reason}
        if extra:
            entry.update(extra)
        if actor == "agent" and item.get("reply"):
            entry["after_reply"] = item["reply"]["reply_id"]  # AC19
        item["history"].append(entry)
        del item["history"][:-MAX_HISTORY]
        item["status"] = new
        if new in CLOSED_STATUSES:
            item.update(closed_by=actor, close_reason=reason, closed_at=now)
        else:
            item.update(closed_by=None, close_reason=None, closed_at=None)

    def _commit(self, session_id: str, item: dict[str, Any], before: dict[str, Any]) -> None:
        """Persist; on failure restore ``item`` so memory never runs ahead of disk."""
        try:
            self._save(session_id)
        except Exception:
            item.clear()
            item.update(before)
            raise
        self._notify(item)

    def open_ids(self, session_id: str) -> set[str]:
        """Ids of the session's open or snoozed follow-ups (memory only)."""
        return {
            it["followup_id"] for it in self._items.get(session_id, [])
            if it["status"] in ("open", "snoozed")
        }

    def _observe(self, kind: str, session_id: str, **info: Any) -> None:
        if self.owner_observer is None:
            return
        try:
            self.owner_observer(kind, session_id, **info)
        except Exception:
            logger.exception("Error in follow-up observer")

    def _notify(self, item: dict[str, Any]) -> None:
        if self.emit is None:
            return
        try:
            self.emit({"followup": public_item(item)})
        except Exception:
            logger.exception("Error emitting followup_updated")

    # ------------------------------------------------------------------ operations

    async def create(
        self,
        session_id: str,
        *,
        actor: str,
        what: Any,
        direction: Any = "you",
        who: Any = None,
        why: Any = None,
        due: Any = None,
    ) -> dict[str, Any]:
        self._check_actor(actor)
        await self._require_session(session_id)
        if direction not in DIRECTIONS:
            raise FollowUpError("validation", "direction: must be 'you' or 'others'", "direction")
        now = self._iso_now()
        item: dict[str, Any] = {
            "followup_id": str(uuid.uuid4()),
            "session_id": session_id,
            "direction": direction,
            "who": _clean_text(who, "who", MAX_WHO),
            "what": _clean_text(what, "what", MAX_WHAT, required=True),
            "why": _clean_text(why, "why", MAX_WHY),
            "due": None if due is None else parse_due(due).isoformat(),
            "status": "open",
            "source": "owner" if actor == "owner" else "agent",
            "closed_by": None,
            "close_reason": None,
            "close_sent": False,  # AG4/AG9: whether the close was sent to the session
            "created_at": now,
            "updated_at": now,
            "closed_at": None,
            "agent_updated": False,
            "reply": None,  # the owner's reply in flight: {reply_id, queue_id, state, text, ...}
            "undelivered_reply": None,  # a reply that never arrived: {text, reason, ...}
            "revision": 1,
            "history": [],
        }
        _check_others(item)
        async with self._lock(session_id):
            self._items.setdefault(session_id, []).append(item)
            try:
                self._save(session_id)
            except Exception:
                self._items[session_id].remove(item)
                raise
        self._notify(item)
        return public_item(item)

    async def edit(
        self,
        session_id: str,
        followup_id: str,
        *,
        actor: str,
        changes: dict[str, Any],
        expected_revision: int | None = None,
    ) -> tuple[dict[str, Any], bool]:
        """Edit what/why/who/due/direction (only keys present in ``changes``)."""
        self._check_actor(actor)
        unknown = set(changes) - set(_EDITABLE)
        if unknown:
            field = sorted(unknown)[0]
            raise FollowUpError("validation", f"{field}: cannot be edited", field)
        async with self._lock(session_id):
            item = self._find(session_id, followup_id)
            self._check_revision(item, expected_revision)
            if item["status"] in CLOSED_STATUSES:
                raise FollowUpError(
                    "invalid_transition", f"A {item['status']} follow-up cannot be edited; reopen it"
                )
            before = copy.deepcopy(item)
            new = dict(item)
            if "what" in changes:
                new["what"] = _clean_text(changes["what"], "what", MAX_WHAT, required=True)
            if "why" in changes:
                new["why"] = _clean_text(changes["why"], "why", MAX_WHY)
            if "who" in changes:
                new["who"] = _clean_text(changes["who"], "who", MAX_WHO)
            if "direction" in changes:
                if changes["direction"] not in DIRECTIONS:
                    raise FollowUpError(
                        "validation", "direction: must be 'you' or 'others'", "direction"
                    )
                new["direction"] = changes["direction"]
            if "due" in changes:
                new["due"] = (
                    None if changes["due"] is None else parse_due(changes["due"]).isoformat()
                )
            _check_others(new)
            if all(new[k] == item[k] for k in _EDITABLE):
                return public_item(item), False
            if new["status"] == "snoozed" and "due" in changes and new["due"] is not None and (
                date.fromisoformat(new["due"]) <= self._today()
            ):
                raise FollowUpError(
                    "validation", "due: a snoozed follow-up needs a date after today", "due"
                )
            item.update({k: new[k] for k in _EDITABLE})
            self._touch(item, actor)
            if item["status"] == "snoozed" and item["due"] is None:
                self._set_status(item, "open", actor, "due_cleared")
            self._commit(session_id, item, before)
            return public_item(item), True

    async def agent_update(
        self,
        session_id: str,
        followup_id: str,
        *,
        changes: dict[str, Any],
        note: Any = None,
    ) -> tuple[dict[str, Any], bool]:
        """The agent's update (AG7): edit what/why/who/due/direction and/or add a note.

        An open item stays open; a snoozed or replied one returns to ``open`` at
        once (a reply that is still queued stays tracked); an ignored one stays ignored (the item only gets the agent-updated flag, so
        the owner sees it); a done one is refused. Every applied update adds one history
        entry, carrying the note.
        """
        unknown = set(changes) - set(_EDITABLE)
        if unknown:
            field = sorted(unknown)[0]
            raise FollowUpError("validation", f"{field}: cannot be edited", field)
        note = _clean_text(note, "note", MAX_REASON)
        if not changes and note is None:
            raise FollowUpError(
                "validation", "Nothing to update: pass at least one of what, why, who, due, "
                "direction or note", "note",
            )
        async with self._lock(session_id):
            item = self._find(session_id, followup_id)
            if item["status"] == "done":
                raise FollowUpError(
                    "invalid_transition", self.closed_message(item), status="done",
                    closed_by=item["closed_by"], close_reason=item["close_reason"],
                )
            before = copy.deepcopy(item)
            new = dict(item)
            if "what" in changes:
                new["what"] = _clean_text(changes["what"], "what", MAX_WHAT, required=True)
            for key, limit in (("why", MAX_WHY), ("who", MAX_WHO)):
                if key in changes:
                    new[key] = _clean_text(changes[key], key, limit)
            if "direction" in changes:
                if changes["direction"] not in DIRECTIONS:
                    raise FollowUpError(
                        "validation", "direction: must be 'you' or 'others'", "direction"
                    )
                new["direction"] = changes["direction"]
            if "due" in changes:
                new["due"] = (
                    None if changes["due"] is None else parse_due(changes["due"]).isoformat()
                )
            _check_others(new)
            edited = any(new[k] != item[k] for k in _EDITABLE)
            if not edited and note is None:
                return public_item(item), False
            item.update({k: new[k] for k in _EDITABLE})
            status = item["status"]
            if status in ("snoozed", "replied"):
                self._set_status(item, "open", "agent", note or _PLACEHOLDER_NOTE)
            else:
                entry = {
                    "at": self._iso_now(), "actor": "agent", "from": status, "to": status,
                    "reason": note, "update": True,
                }
                if item.get("reply"):
                    entry["after_reply"] = item["reply"]["reply_id"]
                item["history"].append(entry)
                del item["history"][:-MAX_HISTORY]
            self._settle_reply(item, "agent_update")
            self._touch(item, "agent")
            self._commit(session_id, item, before)
            self._observe("agent_change", session_id, followup_id=followup_id)
            return public_item(item), True

    @staticmethod
    def closed_message(item: dict[str, Any]) -> str:
        """Who closed an item and why (for refusals that must say it)."""
        by = item.get("closed_by") or "someone"
        reason = item.get("close_reason")
        return (
            f"This follow-up is already {item['status']}, closed by {by}"
            + (f" on {(item.get('closed_at') or '')[:10]}" if item.get("closed_at") else "")
            + (f" with the reason: {reason}" if reason else " (no reason given)")
            + ". Nothing was changed."
        )

    async def get(self, session_id: str, followup_id: str) -> dict[str, Any]:
        return public_item(self._find(session_id, followup_id))

    def list_session(self, session_id: str) -> list[dict[str, Any]]:
        """Open, snoozed and replied items of one session, oldest first."""
        items = [
            public_item(it) for it in self._items.get(session_id, [])
            if it["status"] in OPEN_STATUSES
        ]
        items.sort(key=lambda i: (i["created_at"], i["followup_id"]))
        return items

    async def _transition(
        self,
        session_id: str,
        followup_id: str,
        *,
        target: str,
        allowed_from: frozenset[str],
        actor: str,
        reason: Any,
        expected_revision: int | None,
        until: str | None = None,
    ) -> tuple[dict[str, Any], bool]:
        self._check_actor(actor)
        reason = _clean_text(reason, "reason", MAX_REASON)
        async with self._lock(session_id):
            item = self._find(session_id, followup_id)
            self._check_revision(item, expected_revision)
            if target == "snoozed":
                until_date = parse_due(until, "until")
                if item["status"] in ("open", "snoozed") and not item["due"]:
                    raise FollowUpError(
                        "validation", "until: only a follow-up with a due date can be snoozed",
                        "until",
                    )
                if until_date <= self._today():
                    raise FollowUpError(
                        "validation", "until: must be a date after today", "until"
                    )
                until = until_date.isoformat()
                if item["status"] == "snoozed" and item["due"] == until:
                    return public_item(item), False
            elif item["status"] == target:
                return public_item(item), False
            if item["status"] not in allowed_from and not (
                target == "snoozed" and item["status"] == "snoozed"
            ):
                raise FollowUpError(
                    "invalid_transition",
                    f"A {item['status']} follow-up cannot be set to {target}",
                    status=item["status"],
                )
            before = copy.deepcopy(item)
            if until is not None:
                item["due"] = until
            self._set_status(item, target, actor, reason)
            self._settle_reply(item, f"{actor}_{target}")
            self._touch(item, actor)
            self._commit(session_id, item, before)
            if actor == "agent":
                self._observe("agent_change", session_id, followup_id=followup_id)
            elif actor == "owner" and target == "done":
                self._observe(
                    "owner_done", session_id, followup_id=followup_id, closed_at=item["closed_at"]
                )
            return public_item(item), True

    async def complete(self, session_id, followup_id, *, actor, reason=None, expected_revision=None):
        return await self._transition(
            session_id, followup_id, target="done", allowed_from=OPEN_STATUSES, actor=actor,
            reason=reason, expected_revision=expected_revision,
        )

    async def ignore(self, session_id, followup_id, *, actor, reason=None, expected_revision=None):
        return await self._transition(
            session_id, followup_id, target="ignored", allowed_from=OPEN_STATUSES, actor=actor,
            reason=reason, expected_revision=expected_revision,
        )

    async def snooze(
        self, session_id, followup_id, *, actor, until, reason=None, expected_revision=None
    ):
        return await self._transition(
            session_id, followup_id, target="snoozed", allowed_from=frozenset({"open"}),
            actor=actor, reason=reason, expected_revision=expected_revision, until=until,
        )

    async def reopen(self, session_id, followup_id, *, actor, reason=None, expected_revision=None):
        return await self._transition(
            session_id, followup_id, target="open",
            allowed_from=frozenset({"snoozed", "replied", "done", "ignored"}), actor=actor,
            reason=reason, expected_revision=expected_revision,
        )

    # ------------------------------------------------------------------ reads

    def list_fleet(self) -> list[dict[str, Any]]:
        """Open, snoozed and replied items, ignored ones the agent updated since the owner last
        acted, and closed ones whose reply never arrived. Memory only: never touches a history."""
        out = []
        for items in self._items.values():
            for it in items:
                if (
                    it["status"] in OPEN_STATUSES
                    or (it["status"] == "ignored" and it.get("agent_updated"))
                    or it.get("undelivered_reply")
                ):
                    out.append(public_item(it))
        out.sort(key=lambda i: (i["created_at"], i["followup_id"]))
        return out

    def digest_counts(self, window_seconds: float = 86400.0) -> dict[str, int]:
        """Counts for the At a Glance digest (issue #2639), memory only: ``came_due`` = items
        whose due moment (00:00 local on the due date; a snoozed item returns at 08:00) fell in
        the last ``window_seconds``, that existed then and were not already closed or ignored;
        ``new_asks`` = follow-ups for the owner that agents created in the window."""
        now = self._now()
        since = now.timestamp() - window_seconds
        came_due = new_asks = 0
        for items in self._items.values():
            for it in items:
                created = datetime.fromisoformat(it["created_at"]).timestamp()
                if (
                    it["source"] == "agent" and it["direction"] == "you"
                    and since <= created <= now.timestamp()
                ):
                    new_asks += 1
                if not it.get("due") or it["status"] == "ignored":
                    continue
                due = date.fromisoformat(it["due"])
                moment = (
                    snooze_return_at(due) if it["status"] == "snoozed"
                    else datetime.combine(due, time.min).astimezone()
                ).timestamp()
                closed_at = it.get("closed_at")
                if (
                    since <= moment <= now.timestamp()
                    and created <= moment
                    and not (closed_at and datetime.fromisoformat(closed_at).timestamp() <= moment)
                ):
                    came_due += 1
        return {"came_due": came_due, "new_asks": new_asks}

    async def list_closed(
        self, session_id: str, limit: int = DEFAULT_CLOSED_PAGE, offset: int = 0
    ) -> dict[str, Any]:
        limit = max(1, min(int(limit), MAX_CLOSED_PAGE))
        offset = max(0, int(offset))
        closed = [it for it in self._items.get(session_id, []) if it["status"] in CLOSED_STATUSES]
        closed.sort(key=lambda i: (i["closed_at"] or "", i["followup_id"]), reverse=True)
        return {
            "followups": [public_item(i) for i in closed[offset:offset + limit]],
            "total": len(closed),
        }

    async def history(self, session_id: str, followup_id: str) -> list[dict[str, Any]]:
        return copy.deepcopy(self._find(session_id, followup_id)["history"])

    # ------------------------------------------------------------------ replies (AG9)

    def sessions_without_tools(self) -> list[str]:
        """Running sessions that cannot update or close an item until restarted."""
        running = self._port.running_sessions() if self._port else []
        return sorted(sid for sid in running if sid not in self.tool_sessions)

    def bind_reply_port(self, port: ReplyPort) -> None:
        """The queue side of the reply flow (set by the coordinator)."""
        self._port = port

    def _reply_entry(self, item: dict[str, Any], reply_id: str) -> dict[str, Any] | None:
        for entry in reversed(item["history"]):
            if (entry.get("reply") or {}).get("reply_id") == reply_id:
                return entry["reply"]
        return None

    def _note_reply(self, item: dict[str, Any], reply_id: str, **fields: Any) -> None:
        rec = self._reply_entry(item, reply_id)
        if rec is not None:
            rec.update(fields)

    def _settle_reply(self, item: dict[str, Any], outcome: str) -> None:
        """A delivered reply stops being tracked once the item moved on (a queued one stays: its
        delivery can still fail and then the owner must be told)."""
        reply = item.get("reply")
        if reply and reply["state"] == "delivered":
            self._note_reply(item, reply["reply_id"], outcome=outcome, ended_at=self._iso_now())
            item["reply"] = None

    @staticmethod
    def build_reply_message(item: dict[str, Any], text: str, *, closing: bool, closed: bool) -> str:
        """The one owner message a reply sends. The owner's text comes last and unchanged, so
        nothing in it can pass for a line of the header."""
        lines = [
            "The owner is replying to one of your follow-ups.",
            f"Follow-up id: {item['followup_id']}",
            f"Direction: {'for the owner to act on' if item['direction'] == 'you' else 'waiting on others'}",
        ]
        if item.get("who"):
            lines.append(f"Who: {item['who']}")
        lines.append(f"What: {item['what']}")
        if item.get("why"):
            lines.append(f"Why: {item['why']}")
        lines.append(f"Due: {item['due'] or 'no date'}")
        lines.append(f"Created: {item['created_at']} by {'the owner' if item['source'] == 'owner' else 'you'}")
        if closing:
            lines.append("Status: the owner has already closed this follow-up with this reply.")
            lines.append("Nothing needs closing. Add a new follow-up only if something new is needed.")
        elif closed:
            lines.append(f"Status: this follow-up is already {item['status']}; the owner sent the reply anyway.")
        else:
            lines.append(
                "Close it with close_followup, change it with update_followup (add a note) or "
                "record a new follow-up with add_followup, as the reply requires."
            )
        lines += ["", "The owner's reply (everything below, unchanged):", text]
        return "\n".join(lines)

    async def reply(
        self,
        session_id: str,
        followup_id: str,
        *,
        text: Any,
        mark_done: bool = False,
        send_anyway: bool = False,
        expected_revision: int | None = None,
    ) -> dict[str, Any]:
        """Send the owner's reply to the item's session as one when-idle message.

        "Send reply" moves the item to ``replied``; "Reply and mark done" closes it at once with
        the text as reason. An already closed item is refused unless ``send_anyway`` (then only
        the message is sent). Returns the item."""
        if not isinstance(text, str) or not text.strip():
            raise FollowUpError("validation", "text: is required", "text")
        if len(text) > MAX_REPLY:
            raise FollowUpError(
                "validation", f"text: cannot exceed {MAX_REPLY} characters", "text", limit=MAX_REPLY
            )
        if self._port is None:
            raise FollowUpError("unavailable", "Replies are not available")
        status = await self._port.session_status(session_id)
        if status is None:
            raise FollowUpError("session_not_found", "Session not found")
        if status.get("error"):
            raise FollowUpError(
                "session_error",
                "The session is in an error state and cannot receive messages. Restart it first.",
            )
        async with self._lock(session_id):
            item = self._find(session_id, followup_id)
            self._check_revision(item, expected_revision)
            if item.get("reply"):
                raise FollowUpError(
                    "reply_in_flight", "A reply to this follow-up is already on its way",
                    current=public_item(item),
                )
            closed = item["status"] in CLOSED_STATUSES
            if closed and not send_anyway:
                raise FollowUpError(
                    "closed", self.closed_message(item), status=item["status"],
                    closed_by=item["closed_by"], close_reason=item["close_reason"],
                )
            closing = bool(mark_done) and not closed
            before = copy.deepcopy(item)
            reply_id, queue_id, now = str(uuid.uuid4()), str(uuid.uuid4()), self._iso_now()
            content = self.build_reply_message(item, text, closing=closing, closed=closed)
            record = {
                "reply_id": reply_id, "text": text, "mark_done": closing, "sent_at": now,
                "delivered_at": None, "queue_id": queue_id, "outcome": None,
            }
            if closing:
                self._set_status(item, "done", "owner", text[:MAX_REASON], {"reply": record})
            elif closed:
                item["history"].append({
                    "at": now, "actor": "owner", "from": item["status"], "to": item["status"],
                    "reason": None, "update": True, "reply": record,
                })
            else:
                self._set_status(item, "replied", "owner", None, {"reply": record})
            del item["history"][:-MAX_HISTORY]
            item["reply"] = {
                "reply_id": reply_id, "queue_id": queue_id, "state": "queued", "text": text,
                "mark_done": closing, "sent_at": now, "delivered_at": None,
            }
            item["undelivered_reply"] = None
            self._touch(item, "owner")
            self._commit_silent(session_id, item, before)
            stamp = {
                "followup_id": followup_id, "reply_id": reply_id, "what": item["what"][:120],
                "text": text, "done": closing,
            }
            try:
                # reset_session=False: never let the session's queue setting reset it (AC4)
                await self._port.enqueue(session_id, content, stamp, queue_id)
            except Exception as e:
                item.clear()
                item.update(before)
                self._save(session_id)
                raise FollowUpError(
                    "reply_not_queued", f"The reply could not be queued: {e}"
                ) from e
            self._notify(item)
            return public_item(item)

    def _commit_silent(self, session_id: str, item: dict[str, Any], before: dict[str, Any]) -> None:
        try:
            self._save(session_id)
        except Exception:
            item.clear()
            item.update(before)
            raise

    async def dismiss_undelivered(
        self, session_id: str, followup_id: str, *, expected_revision: int | None = None
    ) -> tuple[dict[str, Any], bool]:
        """The owner has seen that a reply never arrived (or sent the text again elsewhere)."""
        async with self._lock(session_id):
            item = self._find(session_id, followup_id)
            self._check_revision(item, expected_revision)
            if not item.get("undelivered_reply"):
                return public_item(item), False
            before = copy.deepcopy(item)
            item["undelivered_reply"] = None
            self._touch(item, "owner")
            self._commit(session_id, item, before)
            return public_item(item), True

    # Queue events. The queue's saved status decides every outcome (never an event name).

    def queue_event(
        self, event: str, session_id: str, queue_id: str, stamp: dict[str, Any], error: str | None
    ) -> None:
        """Called synchronously by the pending store; the work runs in a task so it can never
        re-enter a lock held by the caller."""
        try:
            task = asyncio.get_running_loop().create_task(
                self._handle_queue_event(event, session_id, queue_id, stamp, error)
            )
        except RuntimeError:
            return
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def drain(self) -> None:
        while self._tasks:
            tasks = list(self._tasks)
            await asyncio.gather(*tasks, return_exceptions=True)
            self._tasks.difference_update(tasks)

    async def _handle_queue_event(
        self, event: str, session_id: str, queue_id: str, stamp: dict[str, Any], error: str | None
    ) -> None:
        fid, reply_id = stamp.get("followup_id"), stamp.get("reply_id")
        try:
            async with self._lock(session_id):
                try:
                    item = self._find(session_id, fid)
                except FollowUpError:
                    return
                before = copy.deepcopy(item)
                changed = await self._apply_queue_event(
                    item, event, queue_id, reply_id, stamp, error
                )
                if changed:
                    self._touch(item, "system")
                    self._commit(session_id, item, before)
        except Exception:
            logger.exception("Follow-up reply event failed for session %s", session_id)

    async def _apply_queue_event(
        self, item: dict[str, Any], event: str, queue_id: str, reply_id: str | None,
        stamp: dict[str, Any], error: str | None,
    ) -> bool:
        reply = item.get("reply")
        if event == "enqueued":
            # A cancelled or failed reply sent again from the queue list is a NEW queue item
            # (AC12): the item follows it.
            undelivered = item.get("undelivered_reply")
            if reply or not undelivered or undelivered.get("reply_id") != reply_id:
                return False
            now = self._iso_now()
            item["reply"] = {
                "reply_id": reply_id, "queue_id": queue_id, "state": "queued",
                "text": undelivered["text"], "mark_done": undelivered["mark_done"],
                "sent_at": now, "delivered_at": None,
            }
            item["undelivered_reply"] = None
            if item["status"] in ("open", "snoozed") and not undelivered["mark_done"]:
                self._set_status(item, "replied", "owner", None, {"reply": {
                    "reply_id": reply_id, "text": undelivered["text"], "mark_done": False,
                    "sent_at": now, "delivered_at": None, "queue_id": queue_id, "outcome": None,
                }})
            else:
                self._note_reply(item, reply_id, queue_id=queue_id, outcome=None)
            return True
        if not reply or reply["queue_id"] != queue_id:
            return False
        if event == "delivered":
            if reply["state"] != "queued":
                return False
            now = self._iso_now()
            reply["state"], reply["delivered_at"] = "delivered", now
            self._note_reply(item, reply["reply_id"], delivered_at=now)
            self._observe("reply_delivered", item["session_id"], reply_id=reply["reply_id"])
            if reply["mark_done"]:
                item["close_sent"] = True
            running = await self._port.is_processing(item["session_id"]) if self._port else True
            if not running:  # the turn already ended
                self._resolve_ended(item, REASON_NO_UPDATE)
            return True
        if event in ("failed", "cancelled"):
            if reply["state"] != "queued":
                return False
            self._return_reply(item, self._undelivered_reason(event, error))
            return True
        return False

    @staticmethod
    def _undelivered_reason(event: str, error: str | None) -> str:
        if event == "cancelled":
            return REASON_CANCELLED
        if error == "expired":
            return REASON_EXPIRED
        return f"The reply could not be delivered: {(error or 'unknown error')[:300]}"

    def _return_reply(self, item: dict[str, Any], reason: str) -> None:
        """A reply that never arrived: the item returns to ``open`` with the reason (unless the
        owner already moved it), and the text is kept."""
        reply, now = item["reply"], self._iso_now()
        item["undelivered_reply"] = {
            "reply_id": reply["reply_id"], "text": reply["text"], "mark_done": reply["mark_done"],
            "reason": reason, "at": now,
        }
        item["reply"] = None
        self._note_reply(item, reply["reply_id"], outcome="not_delivered", ended_at=now)
        if item["status"] == "replied":
            self._set_status(item, "open", "system", reason)

    def _resolve_ended(self, item: dict[str, Any], reason: str) -> None:
        """The turn started by the reply is over and the agent did not act on the item."""
        reply = item["reply"]
        self._note_reply(
            item, reply["reply_id"], outcome="no_update", ended_at=self._iso_now()
        )
        item["reply"] = None
        if item["status"] == "replied":
            self._set_status(item, "open", "system", reason)

    async def turn_ended(self, session_id: str, reason: str = REASON_NO_UPDATE) -> None:
        """The session's turn ended (result, failure, interrupt) or the session was reset:
        delivered replies the agent did not act on return their item to ``open``."""
        if not any(
            (it.get("reply") or {}).get("state") == "delivered"
            for it in self._items.get(session_id, [])
        ):
            return
        async with self._lock(session_id):
            for item in list(self._items.get(session_id, [])):
                if (item.get("reply") or {}).get("state") != "delivered":
                    continue
                before = copy.deepcopy(item)
                self._resolve_ended(item, reason)
                self._touch(item, "system")
                try:
                    self._commit(session_id, item, before)
                except Exception:
                    logger.exception("Could not persist reply outcome for session %s", session_id)

    async def reconcile_replies(self) -> None:
        """After a restart, from the queue's saved statuses: queued replies stay queued while
        their item is still pending; everything else resolves. Never leaves ``replied`` for good."""
        await self.drain()
        if self._port is None:
            return
        for session_id, items in list(self._items.items()):
            for item in list(items):
                reply = item.get("reply")
                if not reply:
                    continue
                found = await self._port.queue_item(session_id, reply["queue_id"])
                async with self._lock(session_id):
                    reply = item.get("reply")
                    if not reply:
                        continue
                    before = copy.deepcopy(item)
                    if reply["state"] == "delivered" or (found and found[0] == "delivered"):
                        reply["state"] = "delivered"
                        self._resolve_ended(item, REASON_NO_UPDATE)
                    elif found and found[0] == "pending":
                        reply["state"] = "queued"
                        continue
                    elif found and found[0] in ("failed", "cancelled"):
                        self._return_reply(item, self._undelivered_reason(found[0], found[1]))
                    else:
                        self._return_reply(item, REASON_LOST)
                    self._touch(item, "system")
                    try:
                        self._commit(session_id, item, before)
                    except Exception:
                        logger.exception("Could not persist reply recovery for session %s", session_id)

    # ------------------------------------------------------------------ lifecycle

    async def on_session_deleted(self, session_id: str) -> None:
        """The file goes with the session directory; drop the in-memory copy."""
        async with self._lock(session_id):
            self._items.pop(session_id, None)
        self._locks.pop(session_id, None)

    async def sweep_snoozes(self) -> list[str]:
        """Return due snoozed items to ``open`` (once: the status change is the guard)."""
        now = self._now()
        returned: list[str] = []
        due = [
            (sid, it["followup_id"])
            for sid, items in self._items.items()
            for it in items
            if it["status"] == "snoozed" and it.get("due")
            and snooze_return_at(date.fromisoformat(it["due"])) <= now
        ]
        for sid, fid in due:
            async with self._lock(sid):
                try:
                    item = self._find(sid, fid)
                except FollowUpError:
                    continue
                if item["status"] != "snoozed":
                    continue
                before = copy.deepcopy(item)
                self._set_status(item, "open", "system", "snooze_expired")
                self._touch(item, "system")
                try:
                    self._commit(sid, item, before)
                except Exception:
                    logger.exception("Could not persist snooze return for session %s", sid)
                    continue
                returned.append(fid)
        return returned

    async def _sweep_loop(self) -> None:
        while True:
            try:
                await self.sweep_snoozes()
            except Exception:
                logger.exception("Follow-up snooze sweep failed")
            await asyncio.sleep(SWEEP_INTERVAL_SECONDS)

    def start(self) -> None:
        if self._task is None:
            self._task = asyncio.create_task(self._sweep_loop())

    async def stop(self) -> None:
        task, self._task = self._task, None
        if task is not None:
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
