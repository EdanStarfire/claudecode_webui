"""Pure text helpers of the per-session turns API (issue #2459): one-line tool-call summaries,
the headline rule table and the final-message cap. No I/O, never raises on odd input.

The headline is rule based on purpose (``rule`` is returned with the text) so a later LLM
summarizer can replace ``text`` without any UI change.
"""
from __future__ import annotations

import re
from typing import Any

SUMMARY_MAX_CHARS = 160
HEADLINE_SHORT_MAX = 160
HEADLINE_MAX_CHARS = 200
FINAL_MESSAGE_MAX_CHARS = 64_000
DETAIL_MAX_CHARS = 120

_CONTROL_RE = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")
_WS_RE = re.compile(r"\s+")
_HEADING_RE = re.compile(r"^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$")
_LIST_MARKER_RE = re.compile(r"^\s*(?:[-*+]|\d+[.)])\s+")
_FENCE_RE = re.compile(r"^\s*(```|~~~)")
# sentence end: terminator (ASCII or CJK) followed by whitespace, or a CJK terminator directly
_SENTENCE_END_RE = re.compile(r"(?:[.!?](?=\s)|[。！？])")
_ABBREVIATIONS = ("e.g.", "i.e.", "etc.", "vs.", "cf.", "approx.", "no.", "mr.", "mrs.", "dr.")

PLACEHOLDER_TEXT = "Assistant response"


def one_line(text: Any, limit: int = SUMMARY_MAX_CHARS) -> str:
    """Whitespace collapsed, control characters removed, cut with an ellipsis at ``limit``."""
    if not isinstance(text, str):
        return ""
    cleaned = _WS_RE.sub(" ", _CONTROL_RE.sub("", text)).strip()
    if len(cleaned) > limit:
        return cleaned[: max(1, limit - 1)].rstrip() + "…"
    return cleaned


def _first_line(text: Any) -> str:
    if not isinstance(text, str):
        return ""
    for line in text.splitlines():
        if line.strip():
            return line
    return ""


_CD_PREFIX_RE = re.compile(r"^\s*cd\s+(?:\"[^\"]*\"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*")
_CD_ONLY_RE = re.compile(r"^\s*cd(?:\s+\S.*)?$")


def _command_line(command: Any) -> str:
    """The first meaningful line of a shell command: backslash continuations are joined into one
    logical line, blank and comment-only lines are skipped, and a leading ``cd <dir> &&`` (or
    ``;``) is dropped when something follows it. Falls back to the first non-blank line."""
    if not isinstance(command, str):
        return ""
    logical: list[str] = []
    current = ""
    for raw in command.splitlines():
        line = raw.rstrip()
        if line.endswith("\\"):
            current += line[:-1].strip() + " "
            continue
        logical.append((current + line.strip()).strip())
        current = ""
    if current.strip():
        logical.append(current.strip())
    for line in logical:
        if not line or line.startswith("#"):
            continue
        stripped = line
        while True:
            m = _CD_PREFIX_RE.match(stripped)
            if not m:
                break
            stripped = stripped[m.end():]
        if _CD_ONLY_RE.match(stripped):
            continue
        if stripped.strip() and not stripped.lstrip().startswith("#"):
            return stripped.strip()
    return _first_line(command)


def _bash_text(data: dict) -> str:
    """Bash description when present, else the first meaningful command line (shared by the tool
    summary and the permission headline)."""
    return _first_str(data, "description") or _command_line(data.get("command"))


def _tail(path: str, limit: int = 100) -> str:
    return path if len(path) <= limit else "…" + path[-(limit - 1):]


def _first_string(value: Any) -> str:
    if isinstance(value, dict):
        for item in value.values():
            if isinstance(item, str) and item.strip():
                return item
    return ""


def _mcp_summary(name: str, tool_input: Any) -> str:
    parts = name.split("__", 2)
    server, tool = (parts[1], parts[2]) if len(parts) == 3 else ("mcp", name)
    short = ""
    if isinstance(tool_input, dict):
        for item in tool_input.values():
            if isinstance(item, str) and 0 < len(item.strip()) <= 80:
                short = item
                break
    head = f"{server}.{tool}"
    return f"{head}: {one_line(short)}" if short else head


def tool_summary(name: Any, tool_input: Any) -> str:
    """One line (<= 160 chars) describing a tool call, table driven; never the input body,
    never raises (bad input yields the tool name only)."""
    tool = name if isinstance(name, str) and name else "tool"
    try:
        data = tool_input if isinstance(tool_input, dict) else {}
        text = ""
        if tool == "Bash":
            text = _bash_text(data)
        elif tool in ("Read", "Write", "Edit", "MultiEdit", "NotebookEdit"):
            path = _first_str(data, "file_path", "notebook_path", "path")
            text = _tail(path) if path else ""
        elif tool in ("Grep", "Glob"):
            pattern = _first_str(data, "pattern")
            where = _first_str(data, "path")
            text = f"{pattern} in {_tail(where)}" if pattern and where else pattern
        elif tool in ("Agent", "Task"):
            text = _first_str(data, "description", "prompt")
        elif tool == "WebFetch":
            text = _first_str(data, "url")
        elif tool == "WebSearch":
            text = _first_str(data, "query")
        elif tool == "AskUserQuestion":
            text = _first_question(data)
        elif tool == "TodoWrite":
            todos = data.get("todos")
            text = f"{len(todos)} todos" if isinstance(todos, list) else ""
        elif tool in ("TaskCreate", "TaskUpdate", "TaskGet", "TaskList"):
            text = _first_str(data, "subject", "taskId", "task_id")
        elif tool == "ExitPlanMode":
            text = "Plan ready"
        elif tool.startswith("mcp__"):
            return one_line(_mcp_summary(tool, data))
        else:
            text = _first_string(data)
        text = one_line(text)
        return text or tool
    except Exception:  # a summary must never break a response
        return tool


def _first_str(data: dict, *keys: str) -> str:
    for key in keys:
        value = data.get(key)
        if isinstance(value, str) and value.strip():
            return value
    return ""


def _first_question(data: dict) -> str:
    questions = data.get("questions")
    if isinstance(questions, list):
        for q in questions:
            if isinstance(q, dict) and isinstance(q.get("question"), str) and q["question"].strip():
                return q["question"]
    return ""


def _strip_markup(line: str) -> str:
    return _LIST_MARKER_RE.sub("", line).strip()


def _first_sentence(text: str) -> str:
    """First sentence of ``text`` outside code fences, list markers stripped."""
    lines: list[str] = []
    in_fence = False
    for raw in text.splitlines():
        if _FENCE_RE.match(raw):
            in_fence = not in_fence
            continue
        if in_fence or not raw.strip() or _HEADING_RE.match(raw):
            if lines and not raw.strip():
                break  # paragraph end
            continue
        lines.append(_strip_markup(raw))
    flat = _WS_RE.sub(" ", " ".join(lines)).strip()
    pos = 0
    while True:
        m = _SENTENCE_END_RE.search(flat, pos)
        if m is None:
            return flat
        head = flat[: m.end()]
        low = head.lower()
        if any(low.endswith(a) for a in _ABBREVIATIONS):
            pos = m.end()
            continue
        return head


def compute_headline(
    status: str, pending: list[dict] | None, error_text: str | None, final_text: str | None,
    trigger_text: str | None = None,
) -> dict[str, str]:
    """``{text, rule}`` of a turn. Priority: pending permission / question, error message, the
    final message (whole when short, else heading, else first sentence), for a ``continued`` turn
    without text the first line of the message that started it (``trigger_text``), then a fixed
    fallback."""
    pending = pending or []
    if pending:
        first = pending[0]
        if first.get("kind") == "question":
            questions = first.get("questions") or []
            q = ""
            if questions and isinstance(questions[0], dict):
                q = questions[0].get("question") or ""
            extra = len(questions) - 1
            text = one_line(q or "Has a question", HEADLINE_MAX_CHARS)
            if extra > 0:
                text += f" (+{extra} more)"
            return {"text": text, "rule": "question"}
        tool = first.get("tool") or "a tool"
        detail = one_line(_first_line_of_input(first), 140)
        text = f"Wants to run {tool}" + (f": {detail}" if detail else "")
        return {"text": one_line(text, HEADLINE_MAX_CHARS), "rule": "permission"}
    if status == "error":
        message = one_line(_first_line(error_text or ""), HEADLINE_MAX_CHARS)
        if message:
            return {"text": message, "rule": "error"}
    text = final_text if isinstance(final_text, str) else ""
    stripped = text.strip()
    if stripped:
        collapsed = _WS_RE.sub(" ", stripped)
        if len(collapsed) <= HEADLINE_SHORT_MAX and "\n\n" not in stripped:
            return {"text": one_line(collapsed, HEADLINE_MAX_CHARS), "rule": "short_message"}
        first_line = _first_line(stripped)
        m = _HEADING_RE.match(first_line)
        if m and not _FENCE_RE.match(first_line):
            heading = one_line(m.group(1), HEADLINE_MAX_CHARS)
            if heading:
                return {"text": heading, "rule": "heading"}
        sentence = one_line(_first_sentence(stripped), HEADLINE_MAX_CHARS)
        if sentence:
            return {"text": sentence, "rule": "sentence"}
    if status == "continued":
        first = one_line(_first_line(trigger_text or ""), HEADLINE_MAX_CHARS)
        if first:
            return {"text": first, "rule": "trigger_text"}
    fallback = {
        "continued": "Continued",
        "interrupted": "Interrupted", "running": "Running…", "waiting_on_you": "Waiting for you",
        "error": "Failed",
    }.get(status, "Finished")
    return {"text": fallback, "rule": "fallback"}


def _first_line_of_input(prompt: dict) -> str:
    """One line describing the pending tool input: exactly the tool-call summary rule (Bash
    description, else first meaningful command line, a bare `cd <dir>` line skipped; paths, URLs, ...)."""
    tool = prompt.get("tool")
    data = prompt.get("input")
    if isinstance(data, dict):
        summary = tool_summary(tool, data) if tool else ""
        return "" if summary == tool else summary
    return ""


def cap_text(text: str, limit: int = FINAL_MESSAGE_MAX_CHARS) -> tuple[str, bool]:
    """Cut ``text`` to ``limit`` code points, preferring a paragraph break in the last 10 %."""
    if len(text) <= limit:
        return text, False
    cut = text[:limit]
    brk = cut.rfind("\n\n", int(limit * 0.9))
    if brk > 0:
        cut = cut[:brk]
    return cut, True


def is_real_text(content: Any, metadata: Any) -> bool:
    """A top-level assistant ``content`` that is real text, not the ``Assistant response``
    placeholder stored for tool-use / thinking-only messages."""
    if not isinstance(content, str) or not content.strip():
        return False
    if content == PLACEHOLDER_TEXT:
        meta = metadata if isinstance(metadata, dict) else {}
        if meta.get("has_tool_uses") or meta.get("has_thinking"):
            return False
    return True
