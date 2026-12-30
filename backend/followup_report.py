"""Fleet-wide follow-up history views (issue #2672, H3): recently closed items, the actions list
and the 7/14/30-day report.

Everything here reads the in-memory follow-up records (``FollowUpService.iter_records``, deleted
sessions' records included, read-only) and, for the report, aggregated rows of the analytics
``owner_actions`` table. No session history is ever read. Payloads carry plain text fields only
and nothing here logs text.

A period is whole LOCAL days, today included: it starts at local midnight ``days - 1`` days before
today and ends at the next local midnight (exclusive). The period before has the same length and
ends where the period starts. Day boundaries are real local midnights, so a day of 23 or 25 hours
(daylight-saving change) is one day. Every number of one response uses the same boundaries.

An **action** is the creation of an item (by its source) or one history entry written by the owner
or the agent (a close, ignore, reopen, snooze, reply, agent update); system entries (a snooze
returning to open, reconciliation) are not actions.
"""

from __future__ import annotations

import statistics
from bisect import bisect_right
from collections.abc import Iterable, Iterator
from datetime import date, datetime, time, timedelta
from typing import Any

from .followups import CLOSED_STATUSES, OPEN_STATUSES, STATUSES, _ts, latest_agent_note

PERIOD_DAYS = (7, 14, 30)
DEFAULT_PERIOD_DAYS = 7
DEFAULT_PAGE = 50
MAX_PAGE = 200
TOP_ITEMS = 10  # rows per list in the report (counts are complete)
MAX_SESSION_ROWS = 500  # per-session rows in the report; the rest is summed into ``other``
MAX_QUERY = 200  # characters of a search term

ACTION_ACTORS = ("owner", "agent")
OWNER_ACTION_CLASSES = ("followup_response", "prompt_answered", "turn_started")


def day_start(day: date) -> float:
    """Epoch of 00:00 local time on ``day``."""
    return datetime.combine(day, time.min).astimezone().timestamp()


def keep_since(today: date, days: int) -> float:
    """Start of the whole-local-day window of ``days`` days that ends with today."""
    return day_start(today - timedelta(days=days - 1))


class Period:
    """``days`` whole local days ending with today, and the same number of days before it."""

    def __init__(self, today: date, days: int):
        self.days = days
        self.first = today - timedelta(days=days - 1)
        self.dates = [self.first + timedelta(days=i) for i in range(days)]
        self.previous_first = self.first - timedelta(days=days)
        # day_start of previous_first .. first .. each day .. the day after today
        all_days = [self.previous_first + timedelta(days=i) for i in range(2 * days + 1)]
        self.bounds = [day_start(d) for d in all_days]
        self.prev_lo, self.lo, self.hi = self.bounds[0], self.bounds[days], self.bounds[-1]

    def locate(self, ts: float | None) -> int | None:
        """Day index 0..2n-1 over the previous period then the period, ``None`` outside both."""
        if ts is None or ts < self.prev_lo or ts >= self.hi:
            return None
        return bisect_right(self.bounds, ts) - 1

    def in_period(self, ts: float | None) -> bool:
        return ts is not None and self.lo <= ts < self.hi


def action_stamps(item: dict[str, Any]) -> Iterator[tuple[float, str]]:
    """``(epoch, actor)`` of every action on an item: the creation, then owner/agent entries."""
    created = _ts(item.get("created_at"))
    if created is not None:
        yield created, "agent" if item.get("source") == "agent" else "owner"
    for entry in item.get("history") or ():
        if entry.get("actor") not in ACTION_ACTORS:
            continue
        at = _ts(entry.get("at"))
        if at is not None:
            yield at, entry["actor"]


def actions_between(item: dict[str, Any], lo: float, hi: float) -> tuple[int, float | None]:
    """Number of actions with ``lo <= time < hi`` and the latest one's time."""
    count, last = 0, None
    for at, _actor in action_stamps(item):
        if lo <= at < hi:
            count += 1
            if last is None or at > last:
                last = at
    return count, last


def _iso(ts: float | None) -> str | None:
    return None if ts is None else datetime.fromtimestamp(ts).astimezone().isoformat()


def closed_how(item: dict[str, Any]) -> str:
    """How the item was closed: ``reply`` (a reply with mark done), ``owner``, ``agent``,
    ``system``; derived from the closing history entry."""
    closing = None
    for entry in reversed(item.get("history") or ()):
        if entry.get("to") == item.get("status"):
            closing = entry
            break
    if closing is not None and closing.get("reply"):
        return "reply"
    by = item.get("closed_by")
    return by if by in ("owner", "agent", "system") else "system"


def row(item: dict[str, Any], names: dict[str, Any]) -> dict[str, Any]:
    """The plain-text row shared by the three views (no history, no reply text)."""
    note = latest_agent_note(item)
    return {
        "followup_id": item["followup_id"],
        "session_id": item["session_id"],
        "session_name": names["session_name"],
        "project_id": names["project_id"],
        "project_name": names["project_name"],
        "session_deleted": names["deleted"],
        "what": item["what"],
        "who": item.get("who"),
        "direction": item["direction"],
        "due": item.get("due"),
        "status": item["status"],
        "source": item.get("source"),
        "created_at": item.get("created_at"),
        "closed_at": item.get("closed_at"),
        "closed_by": item.get("closed_by"),
        "close_reason": item.get("close_reason"),
        "agent_note": note,
    }


# --------------------------------------------------------------------------- recently closed


def recently_closed(
    records: Iterable[tuple[dict[str, Any], dict[str, Any]]], since: float, limit: int, offset: int
) -> dict[str, Any]:
    """Done and ignored items whose (latest) close is at or after ``since``, newest close first."""
    found = []
    for item, names in records:
        if item["status"] not in CLOSED_STATUSES:
            continue
        closed = _ts(item.get("closed_at"))
        if closed is not None and closed >= since:
            found.append((closed, item["followup_id"], item, names))
    found.sort(key=lambda t: (t[0], t[1]), reverse=True)
    out = []
    for _closed, _fid, item, names in found[offset:offset + limit]:
        r = row(item, names)
        r["closed_how"] = closed_how(item)
        r["sent_to_session"] = bool(item.get("close_sent"))
        out.append(r)
    return {"followups": out, "total": len(found)}


# --------------------------------------------------------------------------- actions list


def _contains(hay: Any, needle: str) -> bool:
    return isinstance(hay, str) and needle in hay.lower()


def actions_list(
    records: Iterable[tuple[dict[str, Any], dict[str, Any]]],
    period: Period,
    *,
    q: str | None = None,
    person: str | None = None,
    session: str | None = None,
    project: str | None = None,
    statuses: frozenset[str] | None = None,
    direction: str | None = None,
    limit: int = DEFAULT_PAGE,
    offset: int = 0,
) -> dict[str, Any]:
    """Items with at least one action in the period, filtered, most actions first (then latest
    action), paged. An item without an action in the period is never returned."""
    q, person = (q or "").strip().lower(), (person or "").strip().lower()
    session, project = (session or "").strip().lower(), (project or "").strip().lower()
    found = []
    for item, names in records:
        if statuses is not None and item["status"] not in statuses:
            continue
        if direction is not None and item["direction"] != direction:
            continue
        if person and not _contains(item.get("who"), person):
            continue
        if session and not (
            item["session_id"].lower() == session or _contains(names["session_name"], session)
        ):
            continue
        if project and not (
            str(names["project_id"] or "").lower() == project
            or _contains(names["project_name"], project)
        ):
            continue
        count, last = actions_between(item, period.lo, period.hi)
        if not count:
            continue
        if q:
            note = latest_agent_note(item)
            if not (
                _contains(item.get("what"), q) or _contains(item.get("why"), q)
                or _contains(note["text"] if note else None, q)
            ):
                continue
        found.append((count, last, item["followup_id"], item, names))
    found.sort(key=lambda t: (t[0], t[1], t[2]), reverse=True)
    out = []
    for count, last, _fid, item, names in found[offset:offset + limit]:
        r = row(item, names)
        r["action_count"] = count
        r["last_action_at"] = _iso(last)
        out.append(r)
    return {"followups": out, "total": len(found)}


# --------------------------------------------------------------------------- report


def _blank_day(day: date) -> dict[str, Any]:
    return {
        "date": day.isoformat(), "completed": 0, "completed_by_owner": 0,
        "completed_by_agent": 0, "completed_by_system": 0, "ignored": 0, "new": 0,
        "followup_response": 0, "prompt_answered": 0, "turn_started": 0,
    }


def agent_asked_first(responses: int, prompts: int, turns: int) -> float | None:
    """(responses + prompts) / (responses + prompts + turns started); ``None`` without any
    activity (never 0%)."""
    total = responses + prompts + turns
    return None if total == 0 else (responses + prompts) / total


def _totals(days: Iterable[dict[str, Any]], close_seconds: list[float]) -> dict[str, Any]:
    t = {k: 0 for k in _blank_day(date.min) if k != "date"}
    for d in days:
        for k in t:
            t[k] += d[k]
    out = {
        "completed": {
            "total": t["completed"], "by_owner": t["completed_by_owner"],
            "by_agent": t["completed_by_agent"], "by_system": t["completed_by_system"],
        },
        "ignored": t["ignored"],
        "new": t["new"],
        "median_close_seconds": statistics.median(close_seconds) if close_seconds else None,
        "followup_responses": t["followup_response"],
        "prompts_answered": t["prompt_answered"],
        "turns_started": t["turn_started"],
    }
    out["agent_asked_first"] = agent_asked_first(
        t["followup_response"], t["prompt_answered"], t["turn_started"]
    )
    return out


def followup_side(
    records: Iterable[tuple[dict[str, Any], dict[str, Any]]], period: Period
) -> dict[str, Any]:
    """One pass over the records: per-day completed/ignored/new for both periods, the close
    durations, and the items with actions in the period."""
    per_day = [_blank_day(period.previous_first + timedelta(days=i)) for i in range(2 * period.days)]
    close_seconds: tuple[list[float], list[float]] = ([], [])
    completed_rows: list[tuple] = []
    open_rows: list[tuple] = []
    open_without_action = 0
    for item, names in records:
        created = _ts(item.get("created_at"))
        idx = period.locate(created)
        if idx is not None:
            per_day[idx]["new"] += 1
        status = item["status"]
        closed = _ts(item.get("closed_at")) if status in CLOSED_STATUSES else None
        idx = period.locate(closed)
        if idx is not None:
            day = per_day[idx]
            if status == "done":
                day["completed"] += 1
                by = item.get("closed_by")
                day[f"completed_by_{by}" if by in ("owner", "agent") else "completed_by_system"] += 1
                if created is not None and closed is not None:
                    close_seconds[idx >= period.days].append(max(0.0, closed - created))
            else:
                day["ignored"] += 1
        count, last = actions_between(item, period.lo, period.hi)
        if status in OPEN_STATUSES and not names["deleted"] and not count:
            open_without_action += 1
        if count and status == "done":
            completed_rows.append((count, last, item["followup_id"], item, names))
        elif count and status in OPEN_STATUSES:
            open_rows.append((count, last, item["followup_id"], item, names))
    return {
        "per_day": per_day,
        "close_seconds": close_seconds,
        "completed_rows": completed_rows,
        "open_rows": open_rows,
        "open_without_action": open_without_action,
    }


def _top(rows: list[tuple], limit: int) -> list[dict[str, Any]]:
    rows.sort(key=lambda t: (t[0], t[1], t[2]), reverse=True)
    out = []
    for count, last, _fid, item, names in rows[:limit]:
        r = row(item, names)
        r["action_count"] = count
        r["last_action_at"] = _iso(last)
        out.append(r)
    return out


async def owner_action_counts(db: Any, period: Period) -> tuple[list[dict[str, int]], dict]:
    """Owner-action rows of both periods, aggregated in SQL by local day, session and class:
    ``(per_day_counts[2n], {session_id: {class: count}})`` (sessions: current period only)."""
    inner = period.bounds[1:-1]
    whens = " ".join(f"WHEN ts < ? THEN {i}" for i in range(len(inner)))
    case = f"CASE {whens} ELSE {len(inner)} END"
    rows = await db.execute_read(
        f"SELECT {case} AS d, session_id, class, COUNT(*) AS n FROM owner_actions "
        "WHERE ts >= ? AND ts < ? GROUP BY d, session_id, class",
        [*inner, period.prev_lo, period.hi],
    )
    per_day = [dict.fromkeys(OWNER_ACTION_CLASSES, 0) for _ in range(2 * period.days)]
    per_session: dict[str, dict[str, int]] = {}
    for r in rows:
        if r["class"] not in OWNER_ACTION_CLASSES:
            continue
        per_day[r["d"]][r["class"]] += r["n"]
        if r["d"] >= period.days:
            per_session.setdefault(
                r["session_id"], dict.fromkeys(OWNER_ACTION_CLASSES, 0)
            )[r["class"]] += r["n"]
    return per_day, per_session


def session_rows(
    per_session: dict[str, dict[str, int]], names_for: Any
) -> tuple[list[dict[str, Any]], dict[str, int] | None]:
    """Per-session counts of the three classes, most actions first, at most MAX_SESSION_ROWS rows;
    the rest is summed into the returned ``other`` so the rows plus ``other`` equal the totals."""
    ordered = sorted(per_session.items(), key=lambda kv: (-sum(kv[1].values()), kv[0]))
    out = []
    for sid, counts in ordered[:MAX_SESSION_ROWS]:
        names = names_for(sid)
        out.append({
            "session_id": sid, "session_name": names["session_name"],
            "project_id": names["project_id"], "project_name": names["project_name"],
            "session_deleted": names["deleted"], **counts,
        })
    other = None
    if len(ordered) > MAX_SESSION_ROWS:
        other = dict.fromkeys(OWNER_ACTION_CLASSES, 0)
        for _sid, counts in ordered[MAX_SESSION_ROWS:]:
            for k, v in counts.items():
                other[k] += v
        other["sessions"] = len(ordered) - MAX_SESSION_ROWS
    return out, other


def build_report(
    side: dict[str, Any],
    owner_per_day: list[dict[str, int]],
    owner_per_session: dict[str, dict[str, int]],
    period: Period,
    complete_from: float,
    names_for: Any,
) -> dict[str, Any]:
    """Assemble the report from the follow-up pass and the owner-action aggregates."""
    n = period.days
    days = side["per_day"]
    for i, counts in enumerate(owner_per_day):
        for cls, v in counts.items():
            days[i][cls] = v
    cur, prev = days[n:], days[:n]
    previous_covered = period.prev_lo >= complete_from
    sessions, other = session_rows(owner_per_session, names_for)
    return {
        "days": n,
        "data_complete_from": complete_from,
        "period": {
            "start": period.dates[0].isoformat(), "end": period.dates[-1].isoformat(),
            "start_ts": period.lo, "end_ts": period.hi,
            "starts_before_data": period.lo < complete_from,
        },
        "previous_period": {
            "start": period.previous_first.isoformat(),
            "end": (period.first - timedelta(days=1)).isoformat(),
            "start_ts": period.prev_lo, "end_ts": period.lo,
            "starts_before_data": period.prev_lo < complete_from,
            "available": previous_covered,
        },
        "totals": _totals(cur, side["close_seconds"][1]),
        "previous_totals": _totals(prev, side["close_seconds"][0]) if previous_covered else None,
        "per_day": cur,
        "per_session": sessions,
        "per_session_other": other,
        "completed_with_actions": {
            "total": len(side["completed_rows"]), "items": _top(side["completed_rows"], TOP_ITEMS),
        },
        "open_with_actions": {
            "total": len(side["open_rows"]), "items": _top(side["open_rows"], TOP_ITEMS),
        },
        "open_without_action": side["open_without_action"],
    }


def parse_statuses(value: str | None) -> frozenset[str] | None:
    """Comma list of statuses; raises ValueError naming an unknown one."""
    if not value:
        return None
    wanted = frozenset(s.strip() for s in value.split(",") if s.strip())
    unknown = sorted(wanted - set(STATUSES))
    if unknown:
        raise ValueError(f"status: unknown value {unknown[0]!r}")
    return wanted or None
