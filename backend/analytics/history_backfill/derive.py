"""Pure derivation of processing / paused / error intervals from ``messages.jsonl`` (issue #2437).

One forward pass over a session's history file feeds a small state machine that mirrors the
live ``is_processing`` semantics (see CLAUDE.md, "Portfolio history backfill"): a turn opens at a
display user record (``history_index.is_display_user``, never a compaction continuation) or an
``assistant`` record while idle, and closes at ``result``, ``system/interrupt``, ``type=error``,
or a process boundary (``client_launched`` / ``session_failed`` / EOF, where the end is the last
record time seen so downtime is never claimed). Permission waits (``awaiting_permission`` until
the resolving record of the same ``tool_use_id``) become paused intervals inside the turn.

Everything here is content-free: only timestamps, ids and record kinds are kept. File order is
authoritative; every derived time is clamped monotone (timestamps invert by milliseconds in real
captures).
"""
from __future__ import annotations

import math
import re
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from ...history_index import _CARRIER_RE, _HAS_TOOL_RESULTS_RE, is_display_user
from ...message_history_reader import _COMPACTION_CONTINUATION_PREFIX

COALESCE_GAP_SECONDS = 2.0
CORRUPT_LINE_LIMIT = 100
CORRUPT_LINE_FRACTION = 0.01  # corrupt = >= LIMIT undecodable lines AND > 1% of candidate lines
OVERSIZED_LINE_BYTES = 1024 * 1024
DIAG_SAMPLES = 3
# diagnostic categories (counts + first offsets / lengths only, never content)
NOT_JSON = "not_json"  # decode failed, no header fast path involved (corrupt)
MISS_DECODE_FAILED = "header_miss_decode_failed"  # header regex missed, fallback decode failed (corrupt)
MISS_DECODED = "header_miss_decoded_ok"  # header regex missed, fallback decode worked (fine)
NO_TIMESTAMP = "no_usable_timestamp"  # valid JSON without a usable timestamp (fine, ignored)
OVERSIZED = "oversized_line"  # informational: decoded / failed line over 1 MiB

PROCESSING = "processing"
PAUSED = "paused"
ERROR = "error"

PREFILTERS = (
    r'"type"\s*:\s*"(?:user|assistant|result|error)"',
    r'"subtype"\s*:\s*"(?:client_launched|interrupt|session_failed)"',
    r'"status"\s*:\s*"(?:awaiting_permission|running|denied|completed|failed|interrupted)"',
)

_RESOLVING = frozenset({"running", "denied", "completed", "failed", "interrupted"})
_BOUNDARY_SUBTYPES = frozenset({"client_launched", "session_failed"})
_TS_RE = re.compile(rb'"timestamp"\s*:\s*(-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)')
_TID_RE = re.compile(rb'"tool_use_id"\s*:\s*"([^"\\]+)"')
_AWAITING_RE = re.compile(rb'"status"\s*:\s*"awaiting_permission"')
_SUBTYPE_RE = re.compile(rb'"subtype"\s*:\s*"(?:client_launched|interrupt|session_failed)"')
_HEAD_BYTES = 600


def coerce_timestamp(value: Any) -> float | None:
    """Epoch seconds from a stored timestamp (number, numeric string or ISO-8601), else None."""
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value) if math.isfinite(value) else None
    if isinstance(value, str) and value.strip():
        text = value.strip()
        try:
            out = float(text)
            return out if math.isfinite(out) else None
        except ValueError:
            pass
        try:
            dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            return None
        return dt.timestamp()
    return None


@dataclass
class Stint:
    """One derived interval; ``*_key`` are source-record ids used for deterministic row keys."""

    kind: str
    start: float
    end: float
    start_key: str
    end_key: str


@dataclass
class Unit:
    """A closed turn (or error interval) and the file offset it is safe to resume from."""

    stints: list[Stint]
    end_offset: int
    turns: int = 0
    paused: int = 0
    errors: int = 0


@dataclass
class _Turn:
    start: float
    start_key: str
    perms: dict[str, tuple[float, str]] = field(default_factory=dict)
    pauses: list[tuple[float, float, str, str]] = field(default_factory=list)


def _key(record: dict, ts: float) -> str:
    mid = record.get("message_id")
    return str(mid) if isinstance(mid, str) and mid else f"t{int(ts * 1e6)}"


def turn_stints(turn: _Turn, end: float, end_key: str) -> list[Stint]:
    """Processing / paused stints of one turn closed at ``end`` (permission waits unioned)."""
    for ts, key in list(turn.perms.values()):  # unresolved at turn end
        turn.pauses.append((ts, end, key, end_key))
    turn.perms.clear()
    merged: list[list[Any]] = []
    for ps, pe, sk, ek in sorted(turn.pauses, key=lambda p: (p[0], p[1])):
        ps = max(ps, turn.start)
        pe = min(pe, end)
        if pe <= ps:
            continue
        if merged and ps <= merged[-1][1]:
            if pe > merged[-1][1]:
                merged[-1][1] = pe
                merged[-1][3] = ek
        else:
            merged.append([ps, pe, sk, ek])
    out: list[Stint] = []
    cursor = turn.start
    cursor_key = f"ps:{turn.start_key}"
    for ps, pe, sk, ek in merged:
        if ps > cursor:
            out.append(Stint(PROCESSING, cursor, ps, cursor_key, f"b:pa:{sk}"))
        out.append(Stint(PAUSED, ps, pe, f"pa:{sk}", f"b:pr:{ek}"))
        cursor, cursor_key = pe, f"pr:{ek}"
    if end > cursor:
        out.append(Stint(PROCESSING, cursor, end, cursor_key, f"pe:{end_key}"))
    return out


class Deriver:
    """Feed records in file order; collect closed units via :meth:`take`."""

    def __init__(self) -> None:
        self.turn: _Turn | None = None
        self.error: tuple[float, str] | None = None
        self.prev = 0.0  # monotone clamp
        self.last_ts = 0.0
        self.first_ts: float | None = None
        self.turns = 0
        self.paused = 0
        self.errors = 0
        self.unclosed = 0
        self.skipped = 0  # lines that are genuinely not valid JSON (the only corruption signal)
        self.lines_seen = 0  # candidate lines the prefilter matched
        self.diag: dict[str, dict[str, Any]] = {}
        self._miss_pending = False
        self.scan_end = 0
        self._held: Unit | None = None
        self._ready: list[Unit] = []

    # -- diagnostics ---------------------------------------------------------------------------

    def note(self, category: str, offset: int | None, length: int) -> None:
        bucket = self.diag.setdefault(category, {"count": 0, "first": []})
        bucket["count"] += 1
        if len(bucket["first"]) < DIAG_SAMPLES:
            bucket["first"].append((offset, length))

    def on_unparsable(self, offset: int, length: int) -> None:
        """Reader callback: a matched line that is not valid JSON."""
        self.skipped += 1
        self.note(MISS_DECODE_FAILED if self._miss_pending else NOT_JSON, offset, length)
        if length > OVERSIZED_LINE_BYTES:
            self.note(OVERSIZED, offset, length)
        self._miss_pending = False

    @property
    def is_corrupt(self) -> bool:
        """Relative policy: a few torn lines in a huge file never make a session unrebuildable."""
        return (
            self.skipped >= CORRUPT_LINE_LIMIT
            and self.skipped > CORRUPT_LINE_FRACTION * max(self.lines_seen, 1)
        )

    # -- clock ---------------------------------------------------------------------------------

    def _clamp(self, ts: float) -> float:
        t = max(ts, self.prev)
        self.prev = t
        self.last_ts = t
        if self.first_ts is None:
            self.first_ts = t
        return t

    @property
    def open_perm_ids(self) -> dict[str, tuple[float, str]]:
        return self.turn.perms if self.turn is not None else {}

    # -- events --------------------------------------------------------------------------------

    def on_start(self, ts: float, key: str, *, display_user: bool, offset: int = 0) -> None:
        t = self._clamp(ts)
        if self.error is not None and display_user:
            self._close_error(t, key, offset)  # resume from this user record: it opens the turn
        if self.turn is None:
            self.turn = _Turn(t, key)

    def on_activity(self, ts: float) -> None:
        self._clamp(ts)

    def on_end(self, ts: float, key: str, offset: int) -> None:
        t = self._clamp(ts)
        if self.turn is not None:
            self._close_turn(t, key, offset)

    def on_boundary(self, subtype: str, ts: float, key: str, start: int, end: int) -> None:
        before = self.last_ts
        t = self._clamp(ts)
        if self.turn is not None:  # the process died: the turn ended at its last activity
            # resume from the boundary record itself so a following error interval is not lost
            self._close_turn(max(before, self.turn.start), key, start)
        if subtype == "client_launched":
            if self.error is not None:
                self._close_error(t, key, end)
        elif self.error is None:  # session_failed
            self.error = (t, key)

    def on_perm_open(self, tid: str, ts: float, key: str) -> None:
        t = self._clamp(ts)
        if self.turn is not None and tid not in self.turn.perms:
            self.turn.perms[tid] = (t, key)

    def on_perm_close(self, tid: str, ts: float, key: str) -> None:
        t = self._clamp(ts)
        if self.turn is not None and tid in self.turn.perms:
            s, sk = self.turn.perms.pop(tid)
            self.turn.pauses.append((s, max(t, s), sk, key))

    # -- closing -------------------------------------------------------------------------------

    def _close_turn(self, end: float, end_key: str, offset: int) -> None:
        turn, self.turn = self.turn, None
        stints = turn_stints(turn, end, end_key)
        paused = sum(1 for s in stints if s.kind == PAUSED)
        self.turns += 1
        self.paused += paused
        if stints:
            self._emit(Unit(stints, offset, turns=1, paused=paused))

    def _close_error(self, end: float, end_key: str, offset: int) -> None:
        start, start_key = self.error  # type: ignore[misc]
        self.error = None
        self.errors += 1
        if end > start:
            self._emit(Unit(
                [Stint(ERROR, start, end, f"es:{start_key}", f"ee:{end_key}")], offset, errors=1,
            ))

    def _emit(self, unit: Unit) -> None:
        held = self._held
        if held is not None:
            if unit.turns and held.turns and (
                unit.stints[0].start - held.stints[-1].end <= COALESCE_GAP_SECONDS
            ):
                last, first = held.stints[-1], unit.stints[0]
                if last.kind == PROCESSING and first.kind == PROCESSING:
                    last.end, last.end_key = first.end, first.end_key
                    held.stints.extend(unit.stints[1:])
                else:
                    held.stints.append(Stint(
                        PROCESSING, last.end, first.start, last.end_key, first.start_key
                    ))
                    held.stints.extend(unit.stints)
                held.end_offset = unit.end_offset or held.end_offset
                held.turns += unit.turns
                held.paused += unit.paused
                return
            self._ready.append(held)
            self._held = None
        if unit.turns:
            self._held = unit
        else:
            self._ready.append(unit)

    def take(self, *, flush: bool = False) -> list[Unit]:
        if flush and self._held is not None:
            self._ready.append(self._held)
            self._held = None
        out, self._ready = self._ready, []
        return out

    def finish(self, *, close_open: bool, offset: int) -> None:
        """EOF: bound an open turn / error by the last record time, or drop a live open turn."""
        if self.turn is not None:
            if close_open:
                self._close_turn(max(self.last_ts, self.turn.start), "eof", offset)
            else:
                self.turn = None
            self.unclosed += 1
        if self.error is not None:
            if close_open and self.last_ts > self.error[0]:
                self._close_error(self.last_ts, "eof", offset)
            else:
                self.error = None

    # -- decoded records -----------------------------------------------------------------------

    def feed_record(self, start: int, end: int, record: dict) -> None:
        rtype = record.get("type")
        if self._miss_pending:
            self._miss_pending = False
            self.note(MISS_DECODED, start, end - start)
        if end - start > OVERSIZED_LINE_BYTES:
            self.note(OVERSIZED, start, end - start)
        ts = coerce_timestamp(record.get("timestamp"))
        if ts is None:
            self.note(NO_TIMESTAMP, start, end - start)
            return
        if rtype == "user":
            content = record.get("content")
            if isinstance(content, str) and content.startswith(_COMPACTION_CONTINUATION_PREFIX):
                self.on_activity(ts)
            elif is_display_user(record):
                self.on_start(ts, _key(record, ts), display_user=True, offset=start)
            else:
                self.on_activity(ts)
        elif rtype == "assistant":
            self.on_start(ts, _key(record, ts), display_user=False)
        elif rtype in ("result", "error"):
            self.on_end(ts, _key(record, ts), end)
        elif rtype == "system":
            meta = record.get("metadata")
            subtype = record.get("subtype") or (
                meta.get("subtype") if isinstance(meta, dict) else None
            )
            if subtype == "interrupt":
                self.on_end(ts, _key(record, ts), end)
            elif subtype in _BOUNDARY_SUBTYPES:
                self.on_boundary(subtype, ts, _key(record, ts), start, end)
        elif rtype == "tool_call":
            tid = record.get("tool_use_id")
            status = record.get("status")
            if not isinstance(tid, str):
                return
            if status == "awaiting_permission":
                self.on_perm_open(tid, ts, _key(record, ts))
            elif status in _RESOLVING and tid in self.open_perm_ids:
                resp = record.get("permission_response_at")
                use = resp if isinstance(resp, (int, float)) and not isinstance(resp, bool) else ts
                self.on_perm_close(tid, use, _key(record, ts))

    # -- raw-line fast paths (no JSON decode) --------------------------------------------------

    def skip_line(self, data: bytes, start: int, end: int) -> bool:
        """``iter_records_with_offsets`` hook: True when the line was fully handled / irrelevant."""
        self.lines_seen += 1
        if not data.startswith(b'{"type": "', start):
            return False  # unknown layout: decode
        head_end = min(end, start + _HEAD_BYTES)
        if data.startswith(b'{"type": "assistant"', start):
            m = _TS_RE.search(data, start, head_end)
            if m is None:  # never corruption: fall back to a full decode
                self._miss_pending = True
                return False
            self.on_start(float(m.group(1)), f"t{m.group(1).decode()}", display_user=False)
            return True
        if data.startswith(b'{"type": "user"', start):
            if _HAS_TOOL_RESULTS_RE.search(data, start, end) and _CARRIER_RE.search(
                data, start, end
            ):
                m = _TS_RE.search(data, start, head_end)
                if m is not None:
                    self.on_activity(float(m.group(1)))
                return True
            return False
        if data.startswith(b'{"type": "tool_call"', start):
            if _AWAITING_RE.search(data, start, end):
                return False
            m = _TID_RE.search(data, start, min(end, start + 1500))
            return not (m is not None and m.group(1).decode() in self.open_perm_ids)
        if data.startswith(b'{"type": "system"', start):
            return _SUBTYPE_RE.search(data, start, end) is None
        # result / error decode; any other top-level type matched only via nested content
        return not (
            data.startswith(b'{"type": "result"', start)
            or data.startswith(b'{"type": "error"', start)
        )


def iter_units(
    reader: Any, deriver: Deriver, *, start: int = 0, cancel: Any = None, throttle: float = 0.0,
    close_open: bool = True,
) -> Iterator[Unit]:
    """Scan ``reader`` from ``start`` and yield closed units; sets ``deriver`` totals.

    Raises ``LegacyMessageFormatError`` from the reader for a pre-canonical file. After the
    generator is exhausted ``deriver.scan_end`` is the offset consumed.
    """
    progress = [start]
    for _s, end, record in reader.iter_records_with_offsets(
        PREFILTERS, cancel=cancel, progress=progress, regex=True, skip_line=deriver.skip_line,
        include_unterminated=False, throttle=throttle, start=start, on_unparsable=deriver.on_unparsable,
    ):
        deriver.feed_record(_s, end, record)
        yield from deriver.take()
    deriver.scan_end = progress[0]
    if cancel is not None and cancel.is_set():
        return
    deriver.finish(close_open=close_open, offset=progress[0])
    yield from deriver.take(flush=True)

