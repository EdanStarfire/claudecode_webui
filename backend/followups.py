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

History records (issue #2670): an agent action (add, update, close) records ``turn`` and ``run`` in
its history entry (an added item: ``created_turn`` / ``created_run``); a reply records the turn it
started (set when its message opens that turn). Owner and system entries record ``turn`` and ``run``
as ``null``. Turn numbers restart after a reset, so the run (1 + owner resets) is recorded with
every turn. A deleted session keeps its follow-ups in ``followup_records/{session_id}.json`` (read-only,
with the session and project names); closed items are pruned by age from the close
(``analytics.retention_days``), open items of existing sessions never.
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
KEPT_DIR = "followup_records"  # next to ``sessions/``: follow-ups of deleted sessions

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

MAINTENANCE_INTERVAL_SECONDS = 6 * 3600.0  # retention pruning and turn backfill, like analytics
PRUNE_BATCH = 200  # items removed per write
PRUNE_PAUSE_SECONDS = 0.05
SECONDS_PER_DAY = 86400.0

DEFAULT_CLOSED_PAGE = 100
MAX_CLOSED_PAGE = 500
MAX_TRAY_ITEMS = 200  # follow-ups of one session in the turn panel tray read
MAX_TRAY_ACTIONS = 100  # newest history entries per item in that read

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


def _ts(value: Any) -> float | None:
    """Epoch seconds of an ISO timestamp, ``None`` when absent or unreadable."""
    if not isinstance(value, str) or not value:
        return None
    try:
        return datetime.fromisoformat(value).timestamp()
    except ValueError:
        return None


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


def closing_entry(item: dict[str, Any]) -> dict[str, Any] | None:
    """The history entry of the latest close (the newest one that moved the item to its status)."""
    for entry in reversed(item.get("history") or ()):
        if entry.get("to") == item.get("status"):
            return entry
    return None


def closed_how(item: dict[str, Any]) -> str:
    """How the item was closed: ``reply`` (a reply with mark done), ``owner``, ``agent``,
    ``system``; derived from the closing history entry."""
    closing = closing_entry(item)
    if closing is not None and closing.get("reply"):
        return "reply"
    by = item.get("closed_by")
    return by if by in ("owner", "agent", "system") else "system"


def last_reply_info(item: dict[str, Any]) -> dict[str, Any] | None:
    """The newest owner reply without its text: ``{reply_id, turn, run, mark_done, outcome}``
    (``turn``/``run`` of the turn its message opened, ``None`` until it started; ``outcome`` is
    the settled result, ``agent_done`` / ``agent_update`` / ``no_update`` / ..., else ``None``)."""
    for entry in reversed(item.get("history") or ()):
        reply = entry.get("reply")
        if isinstance(reply, dict):
            return {
                "reply_id": reply.get("reply_id"),
                "turn": entry.get("turn"),
                "run": entry.get("run"),
                "mark_done": bool(reply.get("mark_done")),
                "outcome": reply.get("outcome"),
            }
    return None


def public_item(item: dict[str, Any]) -> dict[str, Any]:
    """The item without its history, plus its latest agent note (fleet and event payloads), how
    it was closed and its latest reply (turn and result, no text)."""
    out = {k: copy.deepcopy(v) for k, v in item.items() if k != "history"}
    out["agent_note"] = latest_agent_note(item)
    closed = item.get("status") in CLOSED_STATUSES
    out["closed_how"] = closed_how(item) if closed else None
    out["closed_after_reply"] = bool(closed and (closing_entry(item) or {}).get("after_reply"))
    out["last_reply"] = last_reply_info(item)
    out.setdefault("session_deleted", False)
    return out


def _read_doc(path: Path) -> dict[str, Any]:
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict) or not isinstance(raw.get("items"), list):
        raise ValueError("unexpected document shape")
    _check_items(raw["items"])
    return raw


def _load_file(path: Path) -> list[dict[str, Any]]:
    return _read_doc(path)["items"]


def _check_items(items: list[Any]) -> None:
    seen: set[str] = set()
    for it in items:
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
        # Issue #2670: a file from before the turn records has neither; the one-time backfill
        # (``turn_backfill`` false) places what it can.
        it.setdefault("created_turn", None)
        it.setdefault("created_run", None)
        it.setdefault("turn_backfill", False)
        seen.add(it["followup_id"])


class ReplyPort(Protocol):
    """What the reply flow needs from the queue and the session (bound by the coordinator)."""

    def running_sessions(self) -> list[str]: ...

    async def session_status(self, session_id: str) -> dict[str, Any] | None: ...

    async def is_processing(self, session_id: str) -> bool: ...

    async def enqueue(
        self, session_id: str, content: str, stamp: dict[str, Any], queue_id: str
    ) -> None: ...

    async def queue_item(self, session_id: str, queue_id: str) -> tuple[str, str | None] | None: ...

    async def position(self, session_id: str) -> tuple[int, int] | None:
        """``(turn, run)`` the session is in now, ``None`` when unknown (optional)."""
        ...

    async def turn_windows(self, session_id: str, earliest: float) -> dict[str, Any] | None:
        """The current run's turns back to ``earliest``, ``None`` when unreadable (optional)."""
        ...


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
        self.retention_days: Callable[[], int] | None = None  # set by the web server (live)
        # sync (session_id) -> (session_name, project_id, project_name) of a live session, or None
        self.name_lookup: Callable[[str], tuple[str | None, str | None, str | None] | None] | None = None
        self._task_maint: asyncio.Task | None = None
        # deleted sessions' records: {session_id: {"meta": {...}, "items": [...]}} (read-only)
        self._kept: dict[str, dict[str, Any]] = {}
        self._preserved: dict[str, dict[str, Any]] = {}  # written before a delete, not yet final
        self._load_all()
        self._load_kept_all()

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

    def _kept_dir(self) -> Path:
        return self.sessions_dir.parent / KEPT_DIR

    def _kept_file(self, session_id: str) -> Path:
        return self._kept_dir() / f"{session_id}.json"

    def _load_kept_all(self) -> None:
        """Records of deleted sessions. A file whose session directory still exists is the leftover
        of a delete that did not complete: dropped (the live file is the truth)."""
        folder = self._kept_dir()
        if not folder.is_dir():
            return
        for path in sorted(folder.glob("*.json")):
            sid = path.stem
            if (self.sessions_dir / sid).is_dir():
                try:
                    path.unlink()
                except OSError:
                    logger.exception("Could not remove stale follow-up record of session %s", sid)
                continue
            try:
                doc = _read_doc(path)
                meta = doc.get("session")
                if not isinstance(meta, dict):
                    raise ValueError("no session block")
            except Exception as e:
                aside = path.with_name(
                    f"{sid}.corrupt-{datetime.now(UTC).strftime('%Y%m%dT%H%M%S%f')}.bak"
                )
                logger.warning(
                    "Unreadable follow-up record of deleted session %s (%s); keeping it as %s",
                    sid, type(e).__name__, aside.name,
                )
                try:
                    os.replace(path, aside)
                except OSError:
                    logger.exception("Could not move aside follow-up record of session %s", sid)
                continue
            self._adopt_kept(sid, meta, doc["items"])

    def _adopt_kept(self, session_id: str, meta: dict[str, Any], items: list[dict[str, Any]]) -> None:
        for it in items:
            it.update(
                session_id=session_id, session_deleted=True,
                session_name=meta.get("session_name"), project_id=meta.get("project_id"),
                project_name=meta.get("project_name"), session_deleted_at=meta.get("deleted_at"),
            )
        self._kept[session_id] = {"meta": meta, "items": items}

    def _write_kept(self, session_id: str, meta: dict[str, Any], items: list[dict[str, Any]]) -> None:
        path = self._kept_file(session_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".json.tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(
                {"version": FILE_VERSION, "session": meta, "items": items},
                f, ensure_ascii=False, sort_keys=True, indent=2,
            )
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)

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

    def now_ts(self) -> float:
        """Epoch seconds of the service clock."""
        return self._now().timestamp()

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
        """An item of a live session (every operation that changes something goes through here)."""
        for it in self._items.get(session_id, []):
            if it["followup_id"] == followup_id:
                return it
        if any(it["followup_id"] == followup_id for it in self._kept_items(session_id)):
            raise FollowUpError(
                "session_deleted", "The session was deleted: its follow-ups are read-only"
            )
        raise FollowUpError("not_found", "Follow-up not found")

    def _find_any(self, session_id: str, followup_id: str) -> dict[str, Any]:
        """An item of a live or deleted session (reads only)."""
        for it in [*self._items.get(session_id, []), *self._kept_items(session_id)]:
            if it["followup_id"] == followup_id:
                return it
        raise FollowUpError("not_found", "Follow-up not found")

    def _kept_items(self, session_id: str) -> list[dict[str, Any]]:
        return (self._kept.get(session_id) or {}).get("items", [])

    async def _position(self, session_id: str, actor: str) -> tuple[int, int] | None:
        """``(turn, run)`` of an agent action; owner and system actions record none. Never raises
        and never waits on a lock: a failure just records no turn."""
        fn = getattr(self._port, "position", None) if actor == "agent" else None
        if fn is None:
            return None
        try:
            return await fn(session_id)
        except Exception:
            logger.warning("Turn of a follow-up action unavailable for session %s", session_id)
            return None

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
        extra: dict[str, Any] | None = None, pos: tuple[int, int] | None = None,
    ) -> None:
        now = self._iso_now()
        entry = {
            "at": now, "actor": actor, "from": item["status"], "to": new, "reason": reason,
            "turn": pos[0] if pos else None, "run": pos[1] if pos else None,
        }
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
            "created_turn": None,  # issue #2670: turn / run of an agent-created item
            "created_run": None,
            "turn_backfill": False,
            "revision": 1,
            "history": [],
        }
        _check_others(item)
        pos = await self._position(session_id, actor)
        item["created_turn"], item["created_run"] = pos if pos else (None, None)
        item["turn_backfill"] = True  # born with its record: nothing to place later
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
        pos = await self._position(session_id, actor)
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
                self._set_status(item, "open", actor, "due_cleared", pos=pos)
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
        pos = await self._position(session_id, "agent")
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
                self._set_status(item, "open", "agent", note or _PLACEHOLDER_NOTE, pos=pos)
            else:
                entry = {
                    "at": self._iso_now(), "actor": "agent", "from": status, "to": status,
                    "reason": note, "update": True,
                    "turn": pos[0] if pos else None, "run": pos[1] if pos else None,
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
        return public_item(self._find_any(session_id, followup_id))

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
        pos = await self._position(session_id, actor)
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
            self._set_status(item, target, actor, reason, pos=pos)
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
        closed = [
            it for it in [*self._items.get(session_id, []), *self._kept_items(session_id)]
            if it["status"] in CLOSED_STATUSES
        ]
        closed.sort(key=lambda i: (i["closed_at"] or "", i["followup_id"]), reverse=True)
        return {
            "followups": [public_item(i) for i in closed[offset:offset + limit]],
            "total": len(closed),
        }

    def list_with_actions(self, session_id: str) -> dict[str, Any]:
        """Every follow-up of one session (live or kept) WITH its history, for the turn panel
        tray, in one bounded read: at most ``MAX_TRAY_ITEMS`` items (most recent activity first)
        and ``MAX_TRAY_ACTIONS`` newest history entries each (``action_count`` is the full count,
        ``actions_truncated`` marks a cut). Memory only."""
        items = [*self._items.get(session_id, []), *self._kept_items(session_id)]

        def activity(it: dict[str, Any]) -> str:
            return str(it.get("updated_at") or it.get("created_at") or "")

        items.sort(key=lambda i: (activity(i), i["followup_id"]), reverse=True)
        out = []
        for it in items[:MAX_TRAY_ITEMS]:
            row = public_item(it)
            history = it.get("history") or []
            row["history"] = copy.deepcopy(history[-MAX_TRAY_ACTIONS:])
            row["action_count"] = len(history)
            row["actions_truncated"] = len(history) > MAX_TRAY_ACTIONS
            out.append(row)
        return {"followups": out, "total": len(items), "truncated": len(items) > MAX_TRAY_ITEMS}

    async def history(self, session_id: str, followup_id: str) -> list[dict[str, Any]]:
        return copy.deepcopy(self._find_any(session_id, followup_id)["history"])

    def names_for(self, session_id: str) -> dict[str, Any]:
        """Session and project names of a live or deleted session (``None`` when unknown)."""
        rec = self._kept.get(session_id)
        if rec is not None:
            meta = rec["meta"]
            return {
                "session_name": meta.get("session_name"), "project_id": meta.get("project_id"),
                "project_name": meta.get("project_name"), "deleted": True,
            }
        found = None
        if self.name_lookup is not None:
            try:
                found = self.name_lookup(session_id)
            except Exception:
                found = None
        return {
            "session_name": found[0] if found else None,
            "project_id": found[1] if found else None,
            "project_name": found[2] if found else None,
            "deleted": False,
        }

    def iter_records(self):
        """Every stored item with where it lives, memory only (the fleet-wide history views):
        ``(item, names)`` with ``names = {session_name, project_id, project_name, deleted}``.
        The items are the live objects: callers must not change them or keep them across an
        ``await``. Deleted sessions' records carry the names stored at deletion."""
        for sid, items in self._items.items():
            if not items:
                continue
            found = None
            if self.name_lookup is not None:
                try:
                    found = self.name_lookup(sid)
                except Exception:
                    found = None
            names = {
                "session_name": found[0] if found else None,
                "project_id": found[1] if found else None,
                "project_name": found[2] if found else None,
                "deleted": False,
            }
            for it in items:
                yield it, names
        for rec in self._kept.values():
            meta = rec["meta"]
            names = {
                "session_name": meta.get("session_name"), "project_id": meta.get("project_id"),
                "project_name": meta.get("project_name"), "deleted": True,
            }
            for it in rec["items"]:
                yield it, names

    def agent_action_turns(self) -> set[tuple[str, int, int]]:
        """``(session_id, run, turn)`` of every turn in which the agent added or changed a follow-up
        (created, updated or closed it); memory only, deleted sessions' records included."""
        out: set[tuple[str, int, int]] = set()
        for item, _names in self.iter_records():
            sid = item.get("session_id")
            if item.get("source") == "agent" and item.get("created_turn") is not None \
                    and item.get("created_run") is not None:
                out.add((sid, item["created_run"], item["created_turn"]))
            for entry in item.get("history") or ():
                if entry.get("actor") == "agent" and entry.get("turn") is not None \
                        and entry.get("run") is not None:
                    out.add((sid, entry["run"], entry["turn"]))
        return out

    def list_kept(self) -> list[dict[str, Any]]:
        """Every follow-up of a deleted session (open or closed), read-only, memory only: each
        carries ``session_deleted: true``, the session and project names at deletion and
        ``session_deleted_at``. Never part of ``list_fleet``."""
        out = [public_item(it) for rec in self._kept.values() for it in rec["items"]]
        out.sort(key=lambda i: (i["created_at"], i["followup_id"]))
        return out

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
                    "reason": None, "update": True, "reply": record, "turn": None, "run": None,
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

    def track_task(self, task: asyncio.Task) -> None:
        """Keep a background task until it ends (``drain`` waits for it)."""
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def reply_started(
        self, session_id: str, followup_id: str, reply_id: str, turn: int, run: int
    ) -> bool:
        """The reply's message opened turn ``turn`` of run ``run``: record it on the reply's
        history entry (the newest one of that reply; once, so a repeat is a no-op). Changes
        neither the revision nor the status, and sends no event."""
        async with self._lock(session_id):
            try:
                item = self._find(session_id, followup_id)
            except FollowUpError:
                return False
            for entry in reversed(item["history"]):
                if (entry.get("reply") or {}).get("reply_id") != reply_id:
                    continue
                if entry.get("turn") is not None:
                    return False
                before = copy.deepcopy(item)
                entry["turn"], entry["run"] = turn, run
                try:
                    self._commit_silent(session_id, item, before)
                except Exception:
                    logger.exception("Could not persist the turn of a reply for session %s", session_id)
                    return False
                return True
        return False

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

    async def preserve_for_delete(
        self, session_id: str, *, session_name: str | None = None,
        project_id: str | None = None, project_name: str | None = None,
    ) -> None:
        """Called before a session is deleted: write its follow-ups, with the names, outside the
        session directory. Raises when it cannot (the delete then does not go on)."""
        async with self._lock(session_id):
            items = self._items.get(session_id)
            if not items:
                return
            meta = {
                "session_id": session_id, "session_name": session_name, "project_id": project_id,
                "project_name": project_name, "deleted_at": self._iso_now(),
            }
            self._write_kept(session_id, meta, items)
            self._preserved[session_id] = meta

    async def discard_preserved(self, session_id: str) -> None:
        """The delete failed: drop what ``preserve_for_delete`` wrote, unless the session
        directory is already gone (then the record is the only copy and stays)."""
        async with self._lock(session_id):
            if self._preserved.pop(session_id, None) is None:
                return
            if not self._file(session_id).parent.is_dir():
                return
            try:
                self._kept_file(session_id).unlink(missing_ok=True)
            except OSError:
                logger.exception("Could not remove the preserved follow-ups of session %s", session_id)

    async def on_session_deleted(
        self, session_id: str, *, session_name: str | None = None,
        project_id: str | None = None, project_name: str | None = None,
    ) -> None:
        """The session is gone: its follow-ups become read-only records of the deleted session
        (the names come from ``preserve_for_delete``, else from the arguments)."""
        async with self._lock(session_id):
            items = self._items.pop(session_id, None)
            meta = self._preserved.pop(session_id, None)
            if items:
                if meta is None:
                    meta = {
                        "session_id": session_id, "session_name": session_name,
                        "project_id": project_id, "project_name": project_name,
                        "deleted_at": self._iso_now(),
                    }
                self._adopt_kept(session_id, meta, items)
                try:  # final state (an agent may have acted since the preserve)
                    self._write_kept(session_id, meta, items)
                except Exception:
                    logger.exception("Could not write follow-up records of deleted session %s", session_id)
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

    # ------------------------------------------------------------------ retention (#2670)

    def _newest_record_ts(self) -> float:
        """Newest time on any stored follow-up record (the retention anchor)."""
        newest = 0.0
        groups = [*self._items.values(), *(rec["items"] for rec in self._kept.values())]
        for items in groups:
            for it in items:
                for key in ("created_at", "updated_at", "closed_at", "session_deleted_at"):
                    newest = max(newest, _ts(it.get(key)) or 0.0)
        return newest

    @staticmethod
    def _closed_ts(item: dict[str, Any]) -> float | None:
        return _ts(item.get("closed_at")) or _ts(item.get("updated_at"))

    def _expired_live(self, item: dict[str, Any], cutoff: float) -> bool:
        """A closed item of an existing session, closed before ``cutoff``. Items the owner still
        has to see (an undelivered reply, an ignored item the agent updated, a reply in flight)
        are not pruned: they are part of the fleet view and leave no event when removed."""
        if item["status"] not in CLOSED_STATUSES:
            return False
        if item.get("reply") or item.get("undelivered_reply"):
            return False
        if item["status"] == "ignored" and item.get("agent_updated"):
            return False
        closed = self._closed_ts(item)
        return closed is not None and closed < cutoff

    def _expired_kept(self, item: dict[str, Any], cutoff: float) -> bool:
        """A record of a deleted session: counted from the close, an open one from the deletion."""
        base = (
            self._closed_ts(item) if item["status"] in CLOSED_STATUSES
            else _ts(item.get("session_deleted_at"))
        )
        return base is not None and base < cutoff

    async def prune_retention(self, days: int) -> int:
        """Remove follow-up records older than ``days``: closed items of existing sessions and
        records of deleted sessions (see ``_expired_*``); open items of existing sessions never.
        The cutoff is anchored to the newest stored record (never later than now), like the
        analytics retention: a forward clock jump or an idle install cannot wipe the records.
        Bounded: ``PRUNE_BATCH`` items per write, a pause between writes. Returns the number
        of items removed."""
        newest = self._newest_record_ts()
        if newest <= 0.0 or days < 1:
            return 0
        cutoff = min(self._now().timestamp(), newest) - days * SECONDS_PER_DAY
        removed = 0
        for sid in list(self._items):
            while True:
                async with self._lock(sid):
                    items = self._items.get(sid) or []
                    batch = [it for it in items if self._expired_live(it, cutoff)][:PRUNE_BATCH]
                    if not batch:
                        break
                    gone = {id(it) for it in batch}
                    self._items[sid] = [it for it in items if id(it) not in gone]
                    try:
                        self._save(sid)
                    except Exception:
                        self._items[sid] = items
                        logger.exception("Follow-up retention could not write session %s", sid)
                        break
                    removed += len(batch)
                if len(batch) < PRUNE_BATCH:
                    break
                await asyncio.sleep(PRUNE_PAUSE_SECONDS)
        for sid in list(self._kept):
            while True:
                async with self._lock(sid):
                    rec = self._kept.get(sid)
                    if rec is None:
                        break
                    items = rec["items"]
                    batch = [it for it in items if self._expired_kept(it, cutoff)][:PRUNE_BATCH]
                    if not batch:
                        break
                    gone = {id(it) for it in batch}
                    keep = [it for it in items if id(it) not in gone]
                    try:
                        if keep:
                            self._write_kept(sid, rec["meta"], keep)
                        else:
                            self._kept_file(sid).unlink(missing_ok=True)
                    except Exception:
                        logger.exception("Follow-up retention could not write deleted session %s", sid)
                        break
                    if keep:
                        rec["items"] = keep
                    else:
                        del self._kept[sid]
                    removed += len(batch)
                if len(batch) < PRUNE_BATCH:
                    break
                await asyncio.sleep(PRUNE_PAUSE_SECONDS)
        if removed:
            logger.info("follow-up retention: removed %d records older than %d days", removed, days)
        return removed

    # ------------------------------------------------------------------ turn backfill (#2670)

    @staticmethod
    def _window_turn(windows: dict[str, Any], at: float) -> int | None:
        """The turn whose span clearly contains ``at`` (inside its start and end, or inside the
        one still running), else ``None``: an idle gap, an earlier run or a turn of unknown end
        is never guessed."""
        for w in windows["turns"]:  # newest first, not overlapping
            start, end = w.get("started_at"), w.get("ended_at")
            if start is None or at < start:
                continue
            if end is not None:
                return w["number"] if at <= end else None
            return w["number"] if w.get("status") in ("running", "waiting_on_you") else None
        return None

    @staticmethod
    def _backfill_targets(item: dict[str, Any]) -> list[tuple[dict[str, Any], float | None]]:
        """Entries without the ``turn`` key that can be placed (agent actions by time, replies by
        the queue item that started the turn), as ``(entry, time)``."""
        out = []
        for entry in item["history"]:
            if "turn" in entry:
                continue
            if entry.get("actor") == "agent" or entry.get("reply"):
                out.append((entry, _ts(entry.get("at"))))
        return out

    async def backfill_turns(self) -> int:
        """One-time placement of ``turn`` / ``run`` on records written before they existed, for
        sessions that still exist: an agent action gets the turn of the current run whose span
        clearly contains its time, a reply the turn opened by its queue item; everything else
        stays without one (``null``). Each item is marked done (``turn_backfill``) once its
        session's turns could be read; an unreadable session is retried at the next cycle.
        Idempotent; no revision change, no event. Returns the number of entries placed."""
        fn = getattr(self._port, "turn_windows", None)
        if fn is None:
            return 0
        placed = 0
        for sid in list(self._items):
            todo = [it for it in self._items.get(sid, []) if not it.get("turn_backfill")]
            if not todo:
                continue
            times = [t for it in todo for _e, t in self._backfill_targets(it) if t is not None]
            if any(it["source"] == "agent" and it.get("created_turn") is None for it in todo):
                times += [t for it in todo if (t := _ts(it.get("created_at"))) is not None]
            try:
                windows = await fn(sid, min(times)) if times else {"run": None, "turns": []}
            except Exception:
                logger.warning("Turn backfill could not read the turns of session %s", sid)
                continue
            if windows is None:
                continue
            async with self._lock(sid):
                items = self._items.get(sid) or []
                before = copy.deepcopy(items)
                n = 0
                for it in items:
                    if it.get("turn_backfill"):
                        continue
                    n += self._place_item(it, windows)
                    it["turn_backfill"] = True
                try:
                    self._save(sid)
                except Exception:
                    self._items[sid] = before
                    logger.exception("Turn backfill could not write session %s", sid)
                    continue
                placed += n
            await asyncio.sleep(PRUNE_PAUSE_SECONDS)
        return placed

    def _place_item(self, item: dict[str, Any], windows: dict[str, Any]) -> int:
        run, placed = windows.get("run"), 0
        if item["source"] == "agent" and item.get("created_turn") is None:
            at = _ts(item.get("created_at"))
            turn = self._window_turn(windows, at) if at is not None else None
            if turn is not None and run is not None:
                item["created_turn"], item["created_run"] = turn, run
                placed += 1
        for entry, at in self._backfill_targets(item):
            turn = None
            if entry.get("reply") and entry.get("actor") == "owner":
                qid = (entry["reply"] or {}).get("queue_id")
                turn = next(
                    (w["number"] for w in windows["turns"] if qid and w.get("queue_id") == qid), None
                )
            elif entry.get("actor") == "agent" and at is not None:
                turn = self._window_turn(windows, at)
            known = turn is not None and run is not None
            entry["turn"], entry["run"] = (turn, run) if known else (None, None)
            placed += 1 if known else 0
        for entry in item["history"]:
            entry.setdefault("turn", None)
            entry.setdefault("run", None)
        return placed

    async def _maintenance_loop(self) -> None:
        while True:
            try:
                days = self.retention_days() if self.retention_days else None
                if days:
                    await self.prune_retention(int(days))
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("Follow-up retention failed")
            try:
                await self.backfill_turns()
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("Follow-up turn backfill failed")
            await asyncio.sleep(MAINTENANCE_INTERVAL_SECONDS)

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
        if self._task_maint is None:
            self._task_maint = asyncio.create_task(self._maintenance_loop())

    async def stop(self) -> None:
        tasks = [t for t in (self._task, self._task_maint) if t is not None]
        self._task = self._task_maint = None
        for task in tasks:
            task.cancel()
        for task in tasks:
            try:
                await task
            except asyncio.CancelledError:
                pass
