"""Builders for history backfill tests (issue #2437): synthetic messages.jsonl records."""
from __future__ import annotations

import itertools
import json
from pathlib import Path

_ids = itertools.count(1)


def _mid() -> str:
    return f"m{next(_ids):06d}"


def user(ts, text="hello", **extra):
    return {"type": "user", "timestamp": ts, "message_id": _mid(), "content": text, **extra}


def carrier(ts):
    return {"type": "user", "timestamp": ts, "message_id": _mid(),
            "content": "Tool results: 1 results", "metadata": {"has_tool_results": True}}


def subagent_user(ts):
    return {"type": "user", "timestamp": ts, "message_id": _mid(), "content": "do it",
            "metadata": {"parent_tool_use_id": "toolu_parent"}}


def continuation(ts):
    return {"type": "user", "timestamp": ts, "message_id": _mid(),
            "content": "This session is being continued from a previous conversation that ran "
                       "out of context."}


def assistant(ts, text="ok"):
    return {"type": "assistant", "timestamp": ts, "message_id": _mid(), "content": text}


def result(ts):
    return {"type": "result", "timestamp": ts, "message_id": _mid(), "content": "done"}


def error(ts):
    return {"type": "error", "timestamp": ts, "message_id": _mid(), "content": "boom"}


def system(ts, subtype):
    return {"type": "system", "timestamp": ts, "message_id": _mid(), "content": "sys",
            "subtype": subtype}


def interrupt(ts):
    return system(ts, "interrupt")


def client_launched(ts):
    return system(ts, "client_launched")


def session_failed(ts):
    return system(ts, "session_failed")


def tool_call(ts, tid, status, response_at=None):
    rec = {"type": "tool_call", "timestamp": ts, "message_id": _mid(), "content": None,
           "display": {"state": status}, "tool_use_id": tid, "name": "Edit",
           "input": {"file_path": "/x"}, "status": status, "created_at": ts}
    if response_at is not None:
        rec["permission_response_at"] = response_at
    return rec


def awaiting(ts, tid):
    return tool_call(ts, tid, "awaiting_permission")


def write_history(path: Path, records, *, raw_lines=(), torn=None) -> Path:
    """Write ``records`` (dicts or raw str/bytes lines) to ``path`` (parents created)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "wb") as f:
        for r in records:
            line = r if isinstance(r, (str, bytes)) else json.dumps(r)
            f.write(line.encode() if isinstance(line, str) else line)
            f.write(b"\n")
        if torn is not None:
            f.write(torn.encode() if isinstance(torn, str) else torn)
    return path
