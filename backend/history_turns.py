"""Per-session turns API core (issue #2459, Portfolio P10): the turn of a session's history as
one object (outcome, headline, tool calls, pending prompts, final message), read straight from
``messages.jsonl`` with bounded cost.

Turn N is the Nth entry of ``HistoryIndexState`` (display-user records, the browser's turn
navigation); its range is ``[offset_N, offset_{N+1})`` and the latest turn's range ends at the
index's last complete line. Activity without a display-user record (assistant-while-idle,
background resumes) stays inside the preceding turn; records before the first display user are
counted in ``leading_unprompted_segments``. The status / pause logic is the shared
``analytics.history_backfill.derive.Deriver`` (driven for one range), not a third copy.

Everything here is synchronous worker-thread code over the ``MessageHistoryReader`` seam. A turn
costs O(its bytes): the outcome and final message come from a BACKWARD scan from the range end
(``TAIL_SCAN_BYTES`` cap), tool calls / links / paused time from one FORWARD scan of the range
(``TURN_SCAN_MAX_BYTES`` per turn, ``CALL_SCAN_MAX_BYTES`` per request; overflow sets
``tool_calls_truncated`` and is never an error). Message content never reaches a log.
"""
from __future__ import annotations

import json
import mimetypes
import re
from dataclasses import dataclass, field
from typing import Any

from .analytics.history_backfill.derive import (
    PAUSED,
    Deriver,
    coerce_timestamp,
)
from .analytics.history_backfill.derive import PREFILTERS as DERIVE_PREFILTERS
from .history_index import HistoryIndexState
from .history_tool_calls import (
    MAX_QUESTION_CALLS,
    QUESTION_TOOL,
    bound_views,
    fold_call,
    new_fold,
    normalize_questions,
    question_view,
)
from .history_turn_text import (
    DETAIL_MAX_CHARS,
    FINAL_MESSAGE_MAX_CHARS,
    cap_text,
    compute_headline,
    is_real_text,
    one_line,
    tool_summary,
)

SCHEMA_VERSION = 1
TAIL_SCAN_BYTES = 2 * 1024 * 1024
TURN_SCAN_MAX_BYTES = 8 * 1024 * 1024
CALL_SCAN_MAX_BYTES = 24 * 1024 * 1024
MAX_TOOL_CALLS = 200
PROMPT_INPUT_MAX_BYTES = 256 * 1024
MAX_LIMIT_FULL = 10
DEFAULT_LIMIT_FULL = 1
MAX_LIMIT_HEADLINES = 50
DEFAULT_LIMIT_HEADLINES = 20

# The Deriver's own prefilters (segments / pauses) plus every tool_call line (call summaries).
_FORWARD_PREFILTERS = (*DERIVE_PREFILTERS, r'"type"\s*:\s*"tool_call"')
_TID_RE = re.compile(rb'"tool_use_id"\s*:\s*"([^"\\]+)"')
_TS_RE = re.compile(rb'"timestamp"\s*:\s*(-?[0-9]+(?:\.[0-9]+)?)')
_AWAITING_RE = re.compile(rb'"status"\s*:\s*"awaiting_permission"')
_SYSTEM_EVENT_RE = re.compile(rb'"subtype"\s*:\s*"(interrupt|client_launched|session_failed)"')
_HEAD = 700
_TYPE_PREFIXES = tuple(
    (f'{{"type": "{t}"'.encode(), t)
    for t in ("tool_call", "assistant", "result", "error", "system", "user")
)


def _line_type(line: bytes) -> str | None:
    for prefix, rtype in _TYPE_PREFIXES:
        if line.startswith(prefix):
            return rtype
    return None

_LINK_TOOL = "mcp__links__register_link"
_RESOURCE_TOOLS = frozenset({"mcp__resources__register_resource", "mcp__resources__register_image"})
_BOUNDARY_SUBTYPES = frozenset({"client_launched", "session_failed"})
_RELAY_KINDS = ("instruction", "monitor", "digest", "unread")


# ---------------------------------------------------------------- trigger source


def classify_trigger(record: dict) -> tuple[str, str | None]:
    """``(source, detail)`` of the display-user record that opened a turn, first match wins:
    comm -> relay -> schedule -> followup_reply -> queue -> user. ``detail`` is a plain string (<= 120 chars)."""
    meta = record.get("metadata")
    meta = meta if isinstance(meta, dict) else {}
    queue = meta.get("queue") if isinstance(meta.get("queue"), dict) else {}
    comm = meta.get("comm")
    if isinstance(comm, dict):
        name = comm.get("from_display_name") or comm.get("from_name")
        return "comm", one_line(name, DETAIL_MAX_CHARS) or None
    relay = meta.get("relay_inbound")
    if isinstance(relay, dict):
        mode = relay.get("mode") or relay.get("kind")
        kind = mode if mode in _RELAY_KINDS else "instruction"
        return "comm", f"relay:{kind}"
    schedule_id = meta.get("schedule_id") or queue.get("schedule_id")
    if schedule_id:
        name = meta.get("schedule_name") or queue.get("schedule_name")
        return "schedule", one_line(name, DETAIL_MAX_CHARS) or None
    reply = meta.get("followup_reply")
    if isinstance(reply, dict):  # the owner's reply to a follow-up (#2637): before `queue`, it is a queue item too
        return "followup_reply", one_line(reply.get("what"), DETAIL_MAX_CHARS) or None
    if queue:
        return "queue", None
    return "user", None


def queue_id_of(record: dict) -> str | None:
    """The queue item id stamped on a delivered user record (``metadata.queue.queue_id``), else None."""
    meta = record.get("metadata")
    queue = meta.get("queue") if isinstance(meta, dict) else None
    qid = queue.get("queue_id") if isinstance(queue, dict) else None
    return qid[:120] if isinstance(qid, str) and qid else None


# ---------------------------------------------------------------- tail (backward) scan


@dataclass
class Tail:
    """What the backward scan of a turn range found. Event order is newest first."""

    last_ts: float | None = None
    first_event: str | None = None  # "terminal" | "boundary" | "assistant" (newest relevant one)
    terminal: dict | None = None
    boundary: bool = False
    final: dict | None = None
    pending: list[dict] = field(default_factory=list)
    skipped: int = 0
    truncated: bool = False
    bytes_read: int = 0


def _line_ts(line: bytes) -> float | None:
    m = _TS_RE.search(line, 0, _HEAD)
    return float(m.group(1)) if m else None


def _prompt_from_record(rec: dict) -> dict:
    """The pending-prompt object of an ``awaiting_permission`` tool_call record (full input)."""
    name = rec.get("name")
    tool_input = rec.get("input") if isinstance(rec.get("input"), dict) else {}
    perm = rec.get("permission") if isinstance(rec.get("permission"), dict) else {}
    trig = rec.get("_triggering_message") if isinstance(rec.get("_triggering_message"), dict) else {}
    request_id = rec.get("request_id") or trig.get("request_id")
    relay = perm.get("relay_prompt") if isinstance(perm.get("relay_prompt"), dict) else None
    kind = "relay" if relay else ("question" if name == "AskUserQuestion" else "permission")
    prompt: dict[str, Any] = {
        "kind": kind,
        "request_id": request_id if isinstance(request_id, str) else None,
        "tool_use_id": rec.get("tool_use_id"),
        "tool": name,
        "suggestions": perm.get("suggestions") or [],
        "message": perm.get("message"),
        "risk_level": perm.get("risk_level"),
        "decision_reason": perm.get("decision_reason"),
        "blocked_path": perm.get("blocked_path"),
        "title": perm.get("title"),
        "display_name": perm.get("display_name"),
        "description": perm.get("description"),
        "relay_prompt": relay,
        "requested_at": rec.get("created_at") or rec.get("timestamp"),
        "answerable": None,  # filled by the service layer for the latest turn
    }
    try:
        size = len(json.dumps(tool_input, ensure_ascii=False))
    except (TypeError, ValueError):
        size = PROMPT_INPUT_MAX_BYTES + 1
    if size > PROMPT_INPUT_MAX_BYTES:
        prompt["input"] = None
        prompt["input_truncated"] = True
    else:
        prompt["input"] = tool_input
        prompt["input_truncated"] = False
    if kind == "question":
        prompt["questions"] = normalize_questions(tool_input.get("questions"))
    return prompt


def scan_tail(reader: Any, start: int, end: int, *, is_latest: bool, cancel: Any = None) -> Tail:
    """Backward scan of ``[start, end)``: newest terminal record, boundary, final assistant text
    and unresolved permission prompts (of a non-latest turn they are only candidates: the
    service layer keeps those still open in the session's live state, ``apply_live_prompts``). Stops as soon as the answers are
    settled or ``TAIL_SCAN_BYTES`` were read."""
    tail = Tail()
    stats = [0]
    seen_calls: set[bytes] = set()
    for _ls, _le, line in reader.iter_lines_backward(start, end, cancel=cancel, stats=stats):
        if tail.last_ts is None:
            tail.last_ts = _line_ts(line)
        rec: dict | None = None
        rtype = _line_type(line)
        if rtype is None:
            rec = _decode(reader, line, tail)  # unknown layout: decode, then dispatch
            rtype = rec.get("type") if rec is not None else None
        if rtype == "tool_call":
            if tail.terminal is None and not tail.boundary:
                m = _TID_RE.search(line, 0, 1500)
                tid = m.group(1) if m else None
                if tid is not None and tid in seen_calls:
                    pass
                else:
                    if tid is not None:
                        seen_calls.add(tid)
                    if _AWAITING_RE.search(line):
                        rec = rec or _decode(reader, line, tail)
                        if rec is not None and rec.get("status") == "awaiting_permission":
                            tail.pending.append(_prompt_from_record(rec))
        elif rtype == "assistant":
            if tail.first_event is None:
                tail.first_event = "assistant"
            if tail.final is None:
                rec = rec or _decode(reader, line, tail)
                if rec is not None and _is_final_candidate(rec):
                    tail.final = rec
        elif rtype in ("result", "error"):
            rec = rec or _decode(reader, line, tail)
            if rec is not None:
                _note_terminal(tail, rec)
        elif rtype == "system" and _SYSTEM_EVENT_RE.search(line) is not None:
            rec = rec or _decode(reader, line, tail)
            meta = rec.get("metadata") if rec is not None else None
            subtype = None
            if rec is not None:
                subtype = rec.get("subtype") or (
                    meta.get("subtype") if isinstance(meta, dict) else None
                )
            if subtype == "interrupt":
                _note_terminal(tail, rec or {})
            elif subtype in _BOUNDARY_SUBTYPES and not tail.boundary:
                tail.boundary = True
                if tail.first_event is None:
                    tail.first_event = "boundary"
        if _tail_settled(tail, is_latest):
            break
        if stats[0] >= TAIL_SCAN_BYTES:
            tail.truncated = True
            break
    tail.bytes_read = stats[0]
    tail.pending.reverse()  # oldest prompt first
    return tail


def _tail_settled(tail: Tail, is_latest: bool) -> bool:
    if tail.final is None:
        return False
    if tail.terminal is not None or tail.boundary:
        return True
    return is_latest and tail.first_event == "assistant"


def _decode(reader: Any, line: bytes, tail: Tail) -> dict | None:
    rec = reader.parse_line(line)
    if rec is None:
        tail.skipped += 1
    return rec


def _is_final_candidate(rec: dict) -> bool:
    meta = rec.get("metadata")
    if isinstance(meta, dict) and meta.get("parent_tool_use_id"):
        return False  # subagent message
    return is_real_text(rec.get("content"), meta)


def _note_terminal(tail: Tail, rec: dict) -> None:
    if tail.first_event is None:
        tail.first_event = "terminal"
    if tail.terminal is None:
        tail.terminal = rec


def _terminal_kind(rec: dict) -> tuple[str, str]:
    """``(status, ended_by)`` of a terminal record."""
    rtype = rec.get("type")
    if rtype == "error":
        return "error", "error"
    if rtype == "result":
        meta = rec.get("metadata") if isinstance(rec.get("metadata"), dict) else {}
        subtype = meta.get("subtype") or ""
        if meta.get("is_error") or (isinstance(subtype, str) and subtype.startswith("error")):
            return "error", "result"
        return "done", "result"
    return "interrupted", "interrupt"


def _error_text(rec: dict) -> str:
    meta = rec.get("metadata") if isinstance(rec.get("metadata"), dict) else {}
    errors = meta.get("errors")
    if isinstance(errors, list) and errors and isinstance(errors[0], str):
        return errors[0]
    for value in (meta.get("error"), rec.get("content")):
        if isinstance(value, str) and value.strip():
            return value
    return ""


def decide_status(tail: Tail, is_latest: bool) -> tuple[str, str | None]:
    """``(status, ended_by)``: last terminal wins; activity after it re-opens a latest turn; a
    non-latest turn with no terminal record and no boundary is ``continued`` (a new display-user
    message arrived while it ran; the work continues in the next turn). ``interrupted`` is only a
    real interrupt record or an explicit boundary."""
    if is_latest and tail.first_event == "assistant":
        return ("waiting_on_you" if tail.pending else "running"), None
    if tail.terminal is not None:
        return _terminal_kind(tail.terminal)
    if tail.boundary:
        return "interrupted", "boundary"
    if is_latest:
        return ("waiting_on_you" if tail.pending else "running"), None
    # no terminal record and no boundary, yet the next display-user message opened a new turn:
    # that message arrived while this turn was still running (queued / comm / mid-turn message)
    return "continued", "next_turn"


# ---------------------------------------------------------------- forward scan


@dataclass
class Forward:
    calls: list[dict] = field(default_factory=list)
    total: int = 0
    truncated: bool = False
    links: list[dict] = field(default_factory=list)
    resource_calls: int = 0
    answered: list[dict] = field(default_factory=list)  # AskUserQuestion views (issue #2568)
    answered_truncated: bool = False
    segments: int = 0  # Deriver segments of the range (1 = only the prompted one)
    paused_s: float = 0.0
    skipped: int = 0
    bytes_read: int = 0


def _call_view(rec: dict) -> dict:
    status = rec.get("status")
    return {
        "tool_use_id": rec.get("tool_use_id"),
        "name": rec.get("name"),
        "summary": tool_summary(rec.get("name"), rec.get("input")),
        "status": status,
        "is_error": status == "failed" or bool(rec.get("error")),
        "parent_tool_use_id": rec.get("parent_tool_use_id"),
        "subagent": bool(rec.get("parent_tool_use_id")),
        "started_at": rec.get("started_at") or rec.get("created_at"),
        "completed_at": rec.get("completed_at"),
        "requires_permission": bool(rec.get("requires_permission")),
        "permission_granted": rec.get("permission_granted"),
    }


def scan_forward(
    reader: Any, start: int, end: int, opening: dict, opening_end: int, *, byte_budget: int,
    cancel: Any = None,
) -> Forward:
    """One forward pass over a turn range: latest record per tool call (no input / result is
    kept), links, resource-call count and paused seconds (Deriver permission intervals)."""
    out = Forward()
    cap = max(0, min(TURN_SCAN_MAX_BYTES, byte_budget))
    scan_end = min(end, start + cap)
    out.truncated = scan_end < end
    out.bytes_read = max(0, scan_end - start)
    if cap == 0:
        return out
    deriver = Deriver()
    deriver.feed_record(start, start + 1, opening)
    units: list[Any] = []
    calls: dict[str, dict] = {}
    order: list[str] = []
    links: dict[str, dict] = {}
    resource_ids: set[str] = set()
    seen_ids: set[str] = set()
    questions: dict[str, dict] = {}  # AskUserQuestion folds, own cap, outside MAX_TOOL_CALLS

    def unparsable(_offset: int, _length: int) -> None:
        out.skipped += 1

    def skip_line(data: bytes, line_start: int, line_end: int) -> bool:
        # tool_call lines are always decoded (call summaries); everything else takes the
        # Deriver's raw-line fast paths (assistant / carrier / irrelevant system lines)
        if data.startswith(b'{"type": "tool_call"', line_start):
            return False
        return deriver.skip_line(data, line_start, line_end)

    for off, e, rec in reader.iter_records_with_offsets(
        _FORWARD_PREFILTERS, cancel=cancel, regex=True, include_unterminated=False,
        start=opening_end, end=scan_end, on_unparsable=unparsable, skip_line=skip_line,
    ):
        rtype = rec.get("type")
        deriver.feed_record(off, e, rec)
        units.extend(deriver.take())
        if rtype != "tool_call":
            continue
        tid = rec.get("tool_use_id")
        if not isinstance(tid, str):
            continue
        seen_ids.add(tid)
        if rec.get("name") == QUESTION_TOOL or tid in questions:
            if tid in questions or len(questions) < MAX_QUESTION_CALLS:
                fold_call(questions.setdefault(tid, new_fold()), rec)
            else:
                out.answered_truncated = True
        view = _call_view(rec)
        if tid in calls:
            calls[tid] = view
        elif len(order) < MAX_TOOL_CALLS:
            calls[tid] = view
            order.append(tid)
        else:
            out.truncated = True
        name = rec.get("name")
        if name in _RESOURCE_TOOLS and rec.get("status") == "completed":
            resource_ids.add(tid)
        elif name == _LINK_TOOL and rec.get("status") == "completed" and not view["is_error"]:
            data = rec.get("input") if isinstance(rec.get("input"), dict) else {}
            label, url = data.get("label"), data.get("url")
            if isinstance(label, str) and isinstance(url, str):
                links[label] = {
                    "label": one_line(label, 200), "url": url[:2000],
                    "registered_at": rec.get("completed_at") or rec.get("timestamp"),
                    "tool_use_id": tid,
                }
    deriver.finish(close_open=True, offset=end)
    units.extend(deriver.take(flush=True))
    out.segments = deriver.turns
    out.paused_s = round(sum(
        s.end - s.start for u in units for s in u.stints if s.kind == PAUSED
    ), 3)
    out.calls = [calls[t] for t in order]
    out.total = len(seen_ids)
    out.links = list(links.values())
    out.resource_calls = len(resource_ids)
    views = [question_view(t, f) for t, f in questions.items() if f["name"] == QUESTION_TOOL]
    out.answered, bounded = bound_views(views)
    out.answered_truncated = out.answered_truncated or bounded
    return out


def count_leading_segments(reader: Any, region_end: int, cancel: Any = None) -> int | None:
    """Deriver segments of ``[0, region_end)``, the records before the first display-user record
    (no turn owns them). ``None`` when the region exceeds ``TURN_SCAN_MAX_BYTES`` (not counted)."""
    if region_end <= 0:
        return 0
    if region_end > TURN_SCAN_MAX_BYTES:
        return None
    deriver = Deriver()
    for off, e, rec in reader.iter_records_with_offsets(
        DERIVE_PREFILTERS, cancel=cancel, regex=True, include_unterminated=False, end=region_end,
        skip_line=deriver.skip_line, on_unparsable=deriver.on_unparsable,
    ):
        deriver.feed_record(off, e, rec)
        deriver.take()
    deriver.finish(close_open=True, offset=region_end)
    return deriver.turns


# ---------------------------------------------------------------- assembly


_ATTACH_SEPARATOR = "\n\n---\nAttached files (use Read tool to access, or embed via markdown URL):\n"
_ATTACH_LINE_RE = re.compile(r"^- (.+?) \([\d.,]+ [KMG]?B\): .+$")
MAX_ATTACHMENTS_LISTED = 20


def _attachments(meta: dict, content: str) -> tuple[list[dict], int, str]:
    """``(items, total, text_without_block)``: structured ``metadata.attachments`` first, else the
    appended "Attached files" block of ``content`` (older records); the block never stays in the text."""
    main, block = content, None
    idx = content.find(_ATTACH_SEPARATOR)
    if idx != -1:
        main, block = content[:idx], content[idx + len(_ATTACH_SEPARATOR):]
    names: list[tuple[str, Any]] = []
    structured = meta.get("attachments")
    if isinstance(structured, list) and structured:
        for a in structured:
            if isinstance(a, dict) and isinstance(a.get("filename"), str) and a["filename"]:
                names.append((a["filename"], a.get("resource_id")))
    elif block:
        for line in block.split("\n"):
            m = _ATTACH_LINE_RE.match(line)
            if m:
                names.append((m.group(1).strip(), None))
    items = []
    for name, rid in names[:MAX_ATTACHMENTS_LISTED]:
        mime = mimetypes.guess_type(name)[0]
        items.append({
            "name": one_line(name, DETAIL_MAX_CHARS),
            "type": mime,
            "is_image": bool(mime and mime.startswith("image/")),
            "resource_id": rid if isinstance(rid, str) else None,
        })
    return items, len(names), main


def _starting_message(opening: dict, source: str, detail: str | None) -> dict | None:
    """The turn's opening user record (already read for the trigger; no extra scan): capped markdown
    source plus the details the panel needs to label it. Additive (issue #2511)."""
    if not opening:
        return None
    meta = opening.get("metadata")
    meta = meta if isinstance(meta, dict) else {}
    raw = opening.get("content")
    content = raw if isinstance(raw, str) else ""
    comm = meta.get("comm") if isinstance(meta.get("comm"), dict) else None
    relay = meta.get("relay_inbound") if isinstance(meta.get("relay_inbound"), dict) else None
    queue = meta.get("queue") if isinstance(meta.get("queue"), dict) else {}
    text = content
    if comm is not None and isinstance(comm.get("content"), str):
        text = comm["content"]  # the sender's own text, not the delivered wrapper
    attachments, attach_total, text = _attachments(meta, text)
    shown, truncated = cap_text(text, FINAL_MESSAGE_MAX_CHARS)
    out: dict[str, Any] = {
        "text": shown, "truncated": truncated, "total_chars": len(text),
        "message_id": opening.get("message_id"), "timestamp": opening.get("timestamp"),
        "source": source, "source_detail": detail,
        "sender": None, "comm_type": None, "comm_summary": None,
        "schedule_name": detail if source == "schedule" else None,
        "queued": bool(queue) and source in ("queue", "schedule"),
        "slack": None,
        "followup_reply": None,
        "attachments": attachments, "attachments_count": attach_total,
    }
    if comm is not None:
        name = comm.get("from_display_name") or comm.get("from_name")
        out["sender"] = {"name": one_line(name, DETAIL_MAX_CHARS) or None, "minion_id": comm.get("from_minion_id")
                         if isinstance(comm.get("from_minion_id"), str) else None}
        ctype = comm.get("comm_type")
        out["comm_type"] = ctype if isinstance(ctype, str) else None
        summary = comm.get("summary")
        out["comm_summary"] = one_line(summary, 300) or None if isinstance(summary, str) else None
    if relay is not None:
        mode = relay.get("mode") or relay.get("kind")
        out["slack"] = {"kind": mode if mode in _RELAY_KINDS else "instruction"}
    reply = meta.get("followup_reply") if isinstance(meta.get("followup_reply"), dict) else None
    if reply is not None and source == "followup_reply":
        owner_text = reply.get("text") if isinstance(reply.get("text"), str) else ""
        shown_text, _ = cap_text(owner_text, FINAL_MESSAGE_MAX_CHARS)
        out["followup_reply"] = {
            "followup_id": reply.get("followup_id") if isinstance(reply.get("followup_id"), str) else None,
            "what": one_line(reply.get("what"), DETAIL_MAX_CHARS) or None,
            "text": shown_text, "done": bool(reply.get("done")),
        }
    return out


def _final_message(rec: dict | None) -> dict | None:
    if rec is None:
        return None
    text = rec.get("content")
    text = text if isinstance(text, str) else ""
    shown, truncated = cap_text(text, FINAL_MESSAGE_MAX_CHARS)
    return {
        "text": shown, "truncated": truncated, "total_chars": len(text),
        "message_id": rec.get("message_id"), "timestamp": rec.get("timestamp"),
    }


STRUCTURED_OUTPUT_MAX_BYTES = 256 * 1024


def _structured_output(rec: dict | None) -> dict | None:
    """``{value, truncated}`` of a result record that carries a structured result
    (issue #2722), else None. ``value`` is dropped (null) above the size cap."""
    if rec is None or rec.get("type") != "result":
        return None
    meta = rec.get("metadata")
    value = meta.get("structured_output") if isinstance(meta, dict) else None
    if value is None:
        return None
    try:
        oversized = len(json.dumps(value, ensure_ascii=False)) > STRUCTURED_OUTPUT_MAX_BYTES
    except (TypeError, ValueError):
        return None
    return {"value": None if oversized else value, "truncated": oversized}


@dataclass
class TurnRead:
    turn: dict
    bytes_read: int
    skipped_lines: int
    truncated: bool
    next_started_at: float | None = None  # start time of the following turn (resource ranges)
    candidates: list[dict] = field(default_factory=list)  # non-latest turn: unresolved-in-range prompts


def read_turn(
    reader: Any, state: HistoryIndexState, number: int, *, view: str, total: int, latest_end: int,
    byte_budget: int = CALL_SCAN_MAX_BYTES, cancel: Any = None, archived: bool = False,
) -> TurnRead:
    """The turn object of turn ``number`` (1-based) of a snapshot of ``total`` turns whose last
    complete line ends at ``latest_end`` (the live index may have grown meanwhile; the snapshot
    is what is read). ``view`` is ``full`` or ``headlines``. Resources and live ``answerable``
    flags are joined by the service layer, not here. ``archived`` (issue #2548): the history is a
    closed archive and nothing in it is live, so a last turn without a terminal record reads
    ``interrupted`` (``ended_by: archive``), never running / waiting_on_you, and has no pending prompts."""
    index = number - 1
    start = state.turn_offset(index)
    is_latest = number == total
    end = latest_end if is_latest else state.turn_offset(index + 1)
    first = next(iter(reader.read_range(start, end)), None)
    opening_end = first[1] if first else start
    opening: dict = first[2] if first else {}
    skipped = 0
    started_at = coerce_timestamp(opening.get("timestamp"))
    source, detail = classify_trigger(opening)
    tail = scan_tail(reader, start, end, is_latest=is_latest, cancel=cancel)
    skipped += tail.skipped
    status, ended_by = decide_status(tail, is_latest)
    candidates = [] if (is_latest or archived) else tail.pending
    if archived and status in ("running", "waiting_on_you"):
        status, ended_by = "interrupted", "archive"
        tail.pending = []
    running = status in ("running", "waiting_on_you")
    final_text = tail.final.get("content") if tail.final else None
    error_text = _error_text(tail.terminal) if tail.terminal is not None and status == "error" else ""
    headline = compute_headline(
        status, tail.pending if is_latest else [], error_text,
        final_text if isinstance(final_text, str) else None,
        trigger_text=opening.get("content") if status == "continued" else None,
    )
    # finished turns end at the last record of their range (a late tool_call / unprompted tail
    # included); running / waiting turns have no end
    ended_at = None if running else tail.last_ts
    if ended_at is not None and started_at is not None:
        ended_at = max(ended_at, started_at)
    duration = None
    if ended_at is not None and started_at is not None:
        duration = round(ended_at - started_at, 3)
    turn: dict[str, Any] = {
        "number": number,
        "message_id": state.turn_message_id(index),
        "cursor": f"b:{start}",
        "started_at": started_at,
        "ended_at": ended_at,
        "status": status,
        "trigger": source,
        "queue_id": queue_id_of(opening),
        "headline": headline,
        "ended_by": ended_by,
        "continued_in": number + 1 if status == "continued" else None,
    }
    bytes_read = tail.bytes_read
    truncated = tail.truncated
    next_start = None
    if not is_latest and view == "full":
        nxt = next(iter(reader.read_range(end, latest_end)), None)
        next_start = coerce_timestamp(nxt[2].get("timestamp")) if nxt else None
    if view == "headlines":
        turn["pending_kinds"] = [p["kind"] for p in tail.pending] if is_latest else []
        return TurnRead(turn, bytes_read, skipped, truncated, candidates=candidates)
    forward = scan_forward(
        reader, start, end, opening, opening_end, byte_budget=byte_budget, cancel=cancel
    )
    skipped += forward.skipped
    bytes_read += forward.bytes_read
    truncated = truncated or forward.truncated
    turn.update({
        "duration_s": None if running else duration,
        "paused_s": forward.paused_s,
        "segments": forward.segments,
        "unprompted_segments": max(0, forward.segments - 1),
        "trigger_detail": detail,
        "starting_message": _starting_message(opening, source, detail),
        "final_message": _final_message(tail.final),
        "structured_output": _structured_output(tail.terminal),
        "pending_prompts": tail.pending if is_latest else [],
        "tool_calls": forward.calls,
        "tool_calls_total": forward.total,
        "tool_calls_truncated": forward.truncated,
        "links": forward.links,
        "resource_calls": forward.resource_calls,
        "resources": [],
        "answered_questions": forward.answered,
        "answered_questions_truncated": forward.answered_truncated,
        "as_of_offset": end,
        "skipped_lines": skipped,
        "tail_truncated": tail.truncated,
    })
    return TurnRead(turn, bytes_read, skipped, truncated, next_start, candidates)


def live_candidates(candidates: list[dict], live_ids: Any) -> list[dict]:
    """The candidate prompts whose request is still open in the session's live state (relay
    prompts are never kept: they are not answerable here)."""
    return [
        c for c in candidates
        if c.get("kind") != "relay" and c.get("request_id") and c["request_id"] in live_ids
    ]


def apply_live_prompts(turn: dict, candidates: list[dict], live_ids: Any) -> dict:
    """A non-latest ``continued`` turn that still owns a request open in the session's live state
    reads ``waiting_on_you`` and lists it in ``pending_prompts`` (answerable: the request is live).
    Returns a new turn dict; the cached one is never mutated."""
    live = live_candidates(candidates, live_ids) if turn.get("status") == "continued" else []
    if not live:
        return turn
    out = dict(turn)
    out.update({
        "status": "waiting_on_you", "ended_by": None, "continued_in": None, "ended_at": None,
        "headline": compute_headline("waiting_on_you", live, "", None),
    })
    if "pending_kinds" in out or "pending_prompts" not in out:
        out["pending_kinds"] = [p["kind"] for p in live]
    if "pending_prompts" in out:
        out["pending_prompts"] = [{**p, "answerable": True} for p in live]
        out["duration_s"] = None
    return out


def select_numbers(
    total: int, *, before: int | None, after: int | None, limit: int
) -> list[int]:
    """Turn numbers of one page, newest first. ``before``: turns < before; ``after``: the newest
    ``limit`` turns > after. Out-of-range values clamp; an empty page is ``[]``."""
    if total <= 0:
        return []
    if after is not None:
        low = max(after + 1, 1)
        if low > total:
            return []
        return list(range(total, max(low, total - limit + 1) - 1, -1))
    high = total if before is None else min(before - 1, total)
    if high < 1:
        return []
    return list(range(high, max(1, high - limit + 1) - 1, -1))


def clamp_limit(view: str, limit: int | None) -> int:
    if view == "headlines":
        default, cap = DEFAULT_LIMIT_HEADLINES, MAX_LIMIT_HEADLINES
    else:
        default, cap = DEFAULT_LIMIT_FULL, MAX_LIMIT_FULL
    if limit is None:
        return default
    return max(1, min(limit, cap))


def group_resources(resources: list[dict]) -> list[dict]:
    """Versioning of a session's resources by lowercase ``original_name`` (oldest = version 1),
    each entry tagged ``version_number`` / ``version_count`` / ``marker`` (``new`` | ``vN``)."""
    groups: dict[str, list[dict]] = {}
    for r in resources:
        groups.setdefault((r.get("original_name") or "").lower(), []).append(r)
    out: list[dict] = []
    for entries in groups.values():
        ordered = sorted(entries, key=lambda x: x.get("timestamp", 0))
        for i, entry in enumerate(ordered):
            out.append(dict(
                entry, version_number=i + 1, version_count=len(ordered),
                marker="new" if i == 0 else f"v{i + 1}",
            ))
    return out


_RESOURCE_FIELDS = (
    "resource_id", "title", "description", "format", "mime_type", "is_image", "is_video",
    "size_bytes", "original_name", "timestamp",
)


def resources_for_turn(
    versioned: list[dict], session_id: str, start: float | None, next_start: float | None,
) -> list[dict]:
    """Resources registered in ``[start, next_start)`` (half-open, so a boundary timestamp goes to
    the earlier turn); the latest turn is open-ended (``next_start`` None). ``original_path`` is
    never returned."""
    if start is None:
        return []
    out = []
    for r in versioned:
        ts = coerce_timestamp(r.get("timestamp"))
        if ts is None or ts < start or (next_start is not None and ts >= next_start):
            continue
        rid = r.get("resource_id")
        item = {k: r.get(k) for k in _RESOURCE_FIELDS}
        item.update({
            "version_number": r["version_number"], "version_count": r["version_count"],
            "marker": r["marker"],
            "preview_url": f"/api/sessions/{session_id}/resources/{rid}",
            "download_url": f"/api/sessions/{session_id}/resources/{rid}/download",
        })
        item["add_to_chat"] = {k: v for k, v in item.items() if k != "add_to_chat"}
        out.append(item)
    return out
