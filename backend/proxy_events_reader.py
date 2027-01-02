"""Merging reader for the unified v2 access-event stream (issue #1464).

One session's events live in two files with one schema (``docker/proxy/access_events.py``):
``access.log`` (sidecar: http, socks5, routing) and ``litellm.log`` (Backend: litellm). This
module tail-reads both, normalizes every line (v2, legacy v1 access lines and legacy
second-resolution timestamps) and merges them by time.

Bounds (memory is independent of file size): at most ``MAX_SCAN_BYTES`` (8 MiB) are read from
the end of each file and at most ``MAX_LIMIT`` (5000) entries are returned; ``truncated`` tells
the caller that older lines exist. Corrupt lines, a half-written last line, a missing or
unreadable file are skipped, never raised.
"""

from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path

from backend.docker.proxy import access_events

EVENT_LOG_NAMES = ("access.log", "litellm.log")  # merge order on equal timestamps
MAX_LIMIT = 5000
MAX_SCAN_BYTES = 8 * 1024 * 1024
_BLOCK = 256 * 1024
# Fields of a normalized entry, besides ``v`` / ``ts`` / ``file``.
_ENTRY_FIELDS = tuple(f for f in access_events._FIELDS if f not in ("v", "ts"))
_LEGACY_DEFAULT_SOURCE = "http"


def parse_ts(value) -> float | None:
    """Epoch seconds of a v2 (ms, ``+00:00``) or legacy (``%z``, seconds) timestamp."""
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed.timestamp()


def _iso(epoch: float) -> str:
    return datetime.fromtimestamp(epoch, UTC).isoformat(timespec="milliseconds")


def normalize_line(line: str, file_name: str) -> dict | None:
    """One log line as a normalized entry (with private ``_epoch``), or None if unusable."""
    line = line.strip()
    if not line:
        return None
    try:
        raw = json.loads(line)
    except ValueError:
        return None
    if not isinstance(raw, dict):
        return None
    version = raw.get("v") if isinstance(raw.get("v"), int) else 1
    entry: dict = {"v": version, "file": file_name}
    for key in _ENTRY_FIELDS:
        entry[key] = raw.get(key)
    if version < 2:
        # Legacy access.log / socks5-style line: derive the v2 names from the v1 ones.
        entry["source"] = raw.get("source") or _LEGACY_DEFAULT_SOURCE
        allowed = raw.get("allowed")
        if entry["event"] is None:
            if raw.get("rewrite_failed"):
                entry["event"] = "error"
            else:
                entry["event"] = "deny" if allowed is False else "allow"
        entry["original_host"] = raw.get("original_host") or raw.get("host")
        entry["error_code"] = entry["error_code"] or raw.get("rewrite_failed")
        if entry["status"] == 0:
            entry["status"] = None  # v1 wrote 0 for "no response"
    entry["routed_via_litellm"] = bool(raw.get("routed_via_litellm", False))
    epoch = parse_ts(raw.get("ts"))
    entry["_epoch"] = epoch
    entry["ts"] = _iso(epoch) if epoch is not None else raw.get("ts")
    return entry


def tail_lines(path: Path, limit: int, max_scan: int = MAX_SCAN_BYTES) -> tuple[list[str], bool]:
    """Last ``limit`` complete-or-partial lines of a file and whether older data exists.

    Reads backwards in blocks, never more than ``max_scan`` bytes.
    """
    try:
        with open(path, "rb") as fh:
            size = fh.seek(0, 2)
            pos, data = size, b""
            while pos > 0 and data.count(b"\n") <= limit and size - pos < max_scan:
                step = min(_BLOCK, pos)
                pos -= step
                fh.seek(pos)
                data = fh.read(step) + data
    except OSError:
        return [], False
    lines = data.split(b"\n")
    if lines and lines[-1] == b"":
        lines.pop()
    more = pos > 0
    if more and lines:
        lines = lines[1:]  # the first line may start mid-line
    if len(lines) > limit:
        lines = lines[-limit:]
        more = True
    return [x.decode("utf-8", errors="replace") for x in lines], more


def count_lines(path: Path) -> int:
    """Newline count, streamed in blocks (memory-bounded)."""
    total = 0
    try:
        with open(path, "rb") as fh:
            while chunk := fh.read(1024 * 1024):
                total += chunk.count(b"\n")
    except OSError:
        return 0
    return total


def read_events(proxy_dir: Path, limit: int = 200, *, count_total: bool = True) -> dict:
    """Merged, time-ordered tail of the unified stream: ``{entries, total_lines, truncated}``."""
    limit = max(1, min(int(limit), MAX_LIMIT))
    ordered: list[tuple[float, int, int, dict]] = []
    truncated = False
    total = 0
    for file_index, name in enumerate(EVENT_LOG_NAMES):
        path = proxy_dir / name
        if not path.is_file():
            continue
        lines, more = tail_lines(path, limit)
        truncated = truncated or more
        if count_total:
            total += count_lines(path)
        last_epoch = 0.0
        for line_index, line in enumerate(lines):
            entry = normalize_line(line, name)
            if entry is None:
                continue
            # A line without a usable timestamp sorts with its predecessor in the same file.
            epoch = entry.pop("_epoch")
            if epoch is None:
                epoch = last_epoch
            else:
                last_epoch = epoch
            ordered.append((epoch, file_index, line_index, entry))
    ordered.sort(key=lambda item: item[:3])
    if len(ordered) > limit:
        ordered = ordered[-limit:]
        truncated = True
    return {"entries": [item[3] for item in ordered], "total_lines": total, "truncated": truncated}
