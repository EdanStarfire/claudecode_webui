"""Answered AskUserQuestion calls of a turn (issue #2568): the questions, the owner's answers and
notes and how the call ended, read from the ``tool_call`` records ``scan_forward`` already decodes
(no extra scan, content never logged).

The answers are NOT on the call's ``input`` or ``result`` of the last record: they exist only in
``_triggering_message.updated_input`` (``{questions, answers, annotations}``) of the record written
when the owner answered; the later ``completed`` record overwrites ``_triggering_message`` with the
tool_result. Therefore ``fold_call`` folds EVERY record of a call and never reads "latest record
only". A legacy call without ``updated_input`` falls back to the CLI result text
(``Your questions have been answered: "Q"="A", ...`` / ``The user answered: ...``).
"""
from __future__ import annotations

import json
from typing import Any

from .history_turn_text import one_line

QUESTION_TOOL = "AskUserQuestion"
MAX_QUESTION_CALLS = 20  # per turn; outside (independent of) the tool-call list cap
MAX_QUESTIONS = 8
MAX_OPTIONS = 12
ANSWERED_MAX_BYTES = 256 * 1024  # per turn, serialized
_QUESTION_CHARS = 2000
_HEADER_CHARS = 120
_LABEL_CHARS = 400
_DESCRIPTION_CHARS = 1000
_ANSWER_CHARS = 4000
_NOTE_CHARS = 4000
REASON_CHARS = 300
RESULT_TEXT_CHARS = 4000

_PREFIXES = ("Your questions have been answered: ", "The user answered: ")
_SUFFIXES = (
    ". You can now continue with these answers in mind.",
    ". Read the answers carefully",
)
_NO_ANSWER_TEXT = "The user did not answer the questions."


# ---------------------------------------------------------------- questions

def normalize_questions(raw: Any) -> list[dict]:
    """The question list of an AskUserQuestion input in the API shape (``multi_select``);
    ``multiSelect`` and ``multi_select`` are both read. Not capped (see ``cap_questions``)."""
    questions = []
    for q in raw or []:
        if not isinstance(q, dict):
            continue
        options = [
            {"label": o.get("label"), "description": o.get("description")}
            for o in (q.get("options") or [])
            if isinstance(o, dict)
        ]
        questions.append({
            "question": q.get("question"),
            "header": q.get("header"),
            "multi_select": bool(q.get("multiSelect") or q.get("multi_select")),
            "options": options,
        })
    return questions


def _s(value: Any, limit: int) -> str | None:
    if not isinstance(value, str):
        return None
    return value if len(value) <= limit else value[:limit]


def cap_questions(questions: list[dict]) -> list[dict]:
    out = []
    for q in questions[:MAX_QUESTIONS]:
        out.append({
            "question": _s(q.get("question"), _QUESTION_CHARS),
            "header": _s(q.get("header"), _HEADER_CHARS),
            "multi_select": bool(q.get("multi_select")),
            "options": [
                {"label": _s(o.get("label"), _LABEL_CHARS),
                 "description": _s(o.get("description"), _DESCRIPTION_CHARS)}
                for o in (q.get("options") or [])[:MAX_OPTIONS]
            ],
        })
    return out


# ---------------------------------------------------------------- fold

def new_fold() -> dict:
    return {
        "name": None, "input": None, "status": None, "created_at": None, "completed_at": None,
        "error": None, "result": None, "updated_input": None, "answered_at": None,
        "permission_granted": None,
    }


def fold_call(state: dict, rec: dict) -> None:
    """Fold one ``tool_call`` record (file order) of one call into ``state``: the last non-empty
    ``input``, the last status / timing / error / result, and the ``updated_input`` of the first
    record that carries one (with the time of that answer)."""
    if isinstance(rec.get("name"), str):
        state["name"] = rec["name"]
    tool_input = rec.get("input")
    if isinstance(tool_input, dict) and tool_input:
        state["input"] = tool_input
    if rec.get("status") is not None:
        state["status"] = rec["status"]
    created = rec.get("created_at") or rec.get("timestamp")
    if state["created_at"] is None and created is not None:
        state["created_at"] = created
    if rec.get("completed_at") is not None:
        state["completed_at"] = rec["completed_at"]
    if rec.get("error") is not None:
        state["error"] = rec["error"]
    if rec.get("result") is not None:
        state["result"] = rec["result"]
    if rec.get("permission_granted") is not None:
        state["permission_granted"] = rec["permission_granted"]
    trig = rec.get("_triggering_message")
    if state["updated_input"] is None and isinstance(trig, dict):
        updated = trig.get("updated_input")
        if isinstance(updated, dict):
            state["updated_input"] = updated
            state["answered_at"] = trig.get("timestamp") or rec.get("permission_response_at")


# ---------------------------------------------------------------- legacy result text

def _result_text(result: Any) -> str | None:
    if isinstance(result, str):
        return result
    if isinstance(result, list):
        parts = [b.get("text") for b in result if isinstance(b, dict) and isinstance(b.get("text"), str)]
        return "\n".join(parts) if parts else None
    return None


def parse_result_answers(text: str, questions: list[dict]) -> dict[str, str] | None:
    """Answers of a CLI result text (``"Q"="A", "Q2"="A2"``) located by the known question texts.
    ``None`` when the text is not an answered-questions text or nothing could be recovered."""
    body = None
    for prefix in _PREFIXES:
        if text.startswith(prefix):
            body = text[len(prefix):]
            break
    if body is None:
        return {} if text.strip() == _NO_ANSWER_TEXT else None
    for suffix in _SUFFIXES:
        at = body.find(suffix)
        if at != -1:
            body = body[:at]
            break
    marks = []
    for q in questions:
        name = q.get("question")
        if not isinstance(name, str) or not name:
            continue
        at = body.find(f'"{name}"=')
        if at != -1:
            marks.append((at, name, len(f'"{name}"=')))
    marks.sort()
    answers: dict[str, str] = {}
    for i, (at, name, width) in enumerate(marks):
        end = marks[i + 1][0] if i + 1 < len(marks) else len(body)
        seg = body[at + width:end].rstrip()
        if seg.endswith(","):
            seg = seg[:-1].rstrip()
        if seg.startswith('"'):
            cuts = [c for c in (seg.find('" notes: '), seg.find('" selected preview:')) if c > 0]
            close = min(cuts) if cuts else -1
            seg = seg[1:close] if close > 0 else (seg[1:-1] if seg.endswith('"') else seg[1:])
        else:
            continue  # "(no option selected)" or something unknown: no answer
        answers[name] = seg
    return answers or None


# ---------------------------------------------------------------- the view

def _outcome(state: dict, answered: bool) -> str:
    if answered:
        return "answered"
    status = state.get("status")
    if status in ("pending", "awaiting_permission"):
        return "waiting"
    if status == "running":
        return "running"
    if status == "denied" or state.get("permission_granted") is False:
        return "denied"
    if status == "interrupted":
        return "interrupted"
    if status == "failed":
        err = state.get("error")
        if isinstance(err, str) and "denied" in err.lower():
            return "denied"
        return "failed"
    return "unknown"


def _str_map(value: Any, cap: int) -> dict[str, str]:
    out: dict[str, str] = {}
    if isinstance(value, dict):
        for k, v in value.items():
            if not isinstance(k, str):
                continue
            if isinstance(v, list):
                v = ", ".join(x for x in v if isinstance(x, str))
            if isinstance(v, str):
                out[k] = v if len(v) <= cap else v[:cap]
    return out


def question_view(tool_use_id: str, state: dict) -> dict:
    """The compact ``answered_questions`` entry of one folded call (see ``fold_call``)."""
    updated = state.get("updated_input")
    raw_questions = (state.get("input") or {}).get("questions")
    if not raw_questions and isinstance(updated, dict):
        raw_questions = updated.get("questions")
    all_questions = normalize_questions(raw_questions)
    answers: dict[str, str] | None = None
    source = None
    annotations: dict[str, dict] | None = None
    if isinstance(updated, dict) and isinstance(updated.get("answers"), dict):
        answers, source = _str_map(updated["answers"], _ANSWER_CHARS), "permission_response"
        notes = updated.get("annotations")
        if isinstance(notes, dict):
            ann = {}
            for key, value in notes.items():
                note = value.get("notes") if isinstance(value, dict) else None
                if isinstance(key, str) and isinstance(note, str) and note.strip():
                    ann[key] = {"notes": note[:_NOTE_CHARS]}
            annotations = ann or None
    text = _result_text(state.get("result"))
    if answers is None and text:
        parsed = parse_result_answers(text, all_questions)
        if parsed is not None:
            answers, source = _str_map(parsed, _ANSWER_CHARS), "result_text"
    outcome = _outcome(state, answers is not None)
    err = state.get("error")
    reason = one_line(err, REASON_CHARS) if isinstance(err, str) and outcome != "answered" else ""
    if outcome in ("denied", "interrupted", "failed") and not reason and text:
        reason = one_line(text, REASON_CHARS)
    shown_text = None
    if answers is None and text and outcome in ("unknown", "failed", "interrupted"):
        shown_text = text[:RESULT_TEXT_CHARS]
    return {
        "tool_use_id": tool_use_id,
        "asked_at": state.get("created_at"),
        "answered_at": state.get("answered_at") or state.get("completed_at"),
        "outcome": outcome,
        "reason": reason or None,
        "questions": cap_questions(all_questions),
        "answers": answers,
        "answers_source": source,
        "annotations": annotations,
        "result_text": shown_text,
    }


def bound_views(views: list[dict]) -> tuple[list[dict], bool]:
    """Oldest-first views kept while the serialized size stays within ``ANSWERED_MAX_BYTES``;
    ``(kept, truncated)``."""
    kept: list[dict] = []
    total = 0
    for view in views:
        try:
            size = len(json.dumps(view, ensure_ascii=False))
        except (TypeError, ValueError):
            continue
        if total + size > ANSWERED_MAX_BYTES:
            return kept, True
        total += size
        kept.append(view)
    return kept, False

