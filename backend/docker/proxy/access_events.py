"""Unified access-event schema (v2) for the proxy sidecar and the host (issue #1464).

Standard library only: the sidecar image copies this file next to ``addon.py`` and the Backend
loads the same file, so both writers produce one schema. Every event is built by
``build_event`` from a whitelist of fields (unknown keys are dropped, enums are closed), so a
caller cannot put a header, body, query string or message text on a line by accident.
"""

from __future__ import annotations

import json
import os
from datetime import UTC, datetime

SCHEMA_VERSION = 2
MAX_LINE_BYTES = 4096
DEFAULT_LOG_MAX_BYTES = 20 * 1024 * 1024
LOG_MAX_BYTES_ENV = "PROXY_ACCESS_LOG_MAX_BYTES"

SOURCES = frozenset({"http", "socks5", "litellm", "routing"})
EVENTS = frozenset({"allow", "deny", "route", "error", "startup", "log_capped"})
DENY_REASONS = frozenset({"not_allowlisted", "ip_literal", "no_address", "empty_address"})

_STR_LIMIT = 256
_PATH_LIMIT = 512
_DETAIL_KEYS = frozenset({
    "routing_enabled", "rewrite_hosts", "has_virtual_key", "secret_count", "default_model",
    "fetch_error_class",
})
# Field order of a serialized line.
_FIELDS = (
    "v", "ts", "session_id", "source", "event", "original_host", "rewritten_host",
    "routed_via_litellm", "scheme", "port", "method", "path", "status", "bytes", "latency_ms",
    "credential_used", "litellm_model", "catalog_entry", "deny_reason", "error_code", "detail",
)
# Written on the same line for one release so old readers keep working (issue #1464 decision 3).
LEGACY_FIELDS = ("host", "allowed", "reason", "rewrite_failed")
_ALL_FIELDS = frozenset(_FIELDS) | frozenset(LEGACY_FIELDS)
_STR_FIELDS = frozenset({
    "session_id", "original_host", "rewritten_host", "scheme", "method", "credential_used",
    "litellm_model", "catalog_entry", "error_code", "host", "reason", "rewrite_failed",
})
_INT_FIELDS = frozenset({"port", "status", "bytes", "latency_ms"})
MODEL_ALIAS_SEP = "--"


def now_ts() -> str:
    """ISO 8601, millisecond resolution, explicit UTC offset."""
    return datetime.now(UTC).isoformat(timespec="milliseconds")


def catalog_entry_of(alias: str | None) -> str | None:
    """Catalog part of a ``catalog--model`` alias (None when it is not an alias)."""
    if alias and MODEL_ALIAS_SEP in alias:
        return alias.split(MODEL_ALIAS_SEP, 1)[0] or None
    return None


def _clean_int(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return int(value)


def _clean_detail(detail) -> dict | None:
    if not isinstance(detail, dict):
        return None
    out = {}
    for key in _DETAIL_KEYS & detail.keys():
        value = detail[key]
        if key == "rewrite_hosts":
            value = [str(h)[:_STR_LIMIT] for h in value][:16] if isinstance(value, (list, tuple)) else []
        elif key in ("routing_enabled", "has_virtual_key"):
            value = bool(value)
        elif key == "secret_count":
            value = _clean_int(value)
        else:
            value = None if value is None else str(value)[:_STR_LIMIT]
        out[key] = value
    return out


def build_event(**fields) -> dict:
    """Whitelist serializer: returns the event dict, dropping unknown keys and bad values.

    ``source`` and ``event`` must be members of the closed enums (ValueError otherwise, a
    programming error); a ``deny_reason`` outside its enum is dropped rather than logged.
    """
    source, event = fields.get("source"), fields.get("event")
    if source not in SOURCES or event not in EVENTS:
        raise ValueError(f"invalid source/event: {source!r}/{event!r}")
    out: dict = {"v": SCHEMA_VERSION, "ts": fields.get("ts") or now_ts()}
    for key in _FIELDS[2:]:
        if key not in fields:
            continue
        value = fields[key]
        if key == "routed_via_litellm":
            value = bool(value)
        elif key == "path":
            value = None if value is None else str(value)[:_PATH_LIMIT]
        elif key in _STR_FIELDS:
            value = None if value is None else str(value)[:_STR_LIMIT]
        elif key in _INT_FIELDS:
            value = _clean_int(value)
        elif key == "deny_reason":
            value = value if value in DENY_REASONS else None
        elif key == "detail":
            value = _clean_detail(value)
        out[key] = value
    out.setdefault("routed_via_litellm", False)
    for key in LEGACY_FIELDS:
        if key in fields:
            value = fields[key]
            out[key] = bool(value) if key == "allowed" else (None if value is None else str(value)[:_STR_LIMIT])
    return out


def serialize_event(event: dict) -> str:
    """One JSON line (with the newline), at most ``MAX_LINE_BYTES``: fields shrink, never split."""
    line = json.dumps(event, separators=(",", ":"), ensure_ascii=False) + "\n"
    if len(line.encode("utf-8")) <= MAX_LINE_BYTES:
        return line
    shrunk = dict(event)
    for key in ("detail", "path", "rewritten_host", "original_host", "host", "litellm_model"):
        if key in shrunk:
            shrunk[key] = None
            line = json.dumps(shrunk, separators=(",", ":"), ensure_ascii=False) + "\n"
            if len(line.encode("utf-8")) <= MAX_LINE_BYTES:
                return line
    keep = {k: shrunk[k] for k in ("v", "ts", "session_id", "source", "event") if k in shrunk}
    return json.dumps(keep, separators=(",", ":")) + "\n"


def log_max_bytes(environ=None) -> int:
    """Per-file cap: ``PROXY_ACCESS_LOG_MAX_BYTES`` when a positive integer, else 20 MiB."""
    raw = (environ if environ is not None else os.environ).get(LOG_MAX_BYTES_ENV, "")
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return DEFAULT_LOG_MAX_BYTES
    return value if value > 0 else DEFAULT_LOG_MAX_BYTES


class LogCap:
    """Size accounting for one append-only log: stop-and-mark once the cap is reached.

    ``admit(n)`` returns ``"ok"`` (write it), ``"cap"`` (write the one ``log_capped`` marker
    instead, then call ``admit`` no more) or ``"drop"`` (write nothing).
    """

    def __init__(self, initial_size: int = 0, max_bytes: int | None = None):
        self.size = max(0, initial_size)
        self.max_bytes = max_bytes if max_bytes is not None else log_max_bytes()
        self.capped = False
        self.dropped = 0

    def admit(self, nbytes: int) -> str:
        if self.capped:
            self.dropped += 1
            return "drop"
        if self.size + nbytes > self.max_bytes:
            self.capped = True
            self.dropped += 1
            return "cap"
        self.size += nbytes
        return "ok"

    def account(self, nbytes: int) -> None:
        """Count bytes written outside ``admit`` (the marker line)."""
        self.size += nbytes
