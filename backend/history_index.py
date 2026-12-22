"""Server history index reducer (issue #2030, stage 2 PR A).

A pure reducer over a session's stored records, in file order with each record's start byte
offset, producing what the browser cannot derive from a partially loaded history:

- ``turns``: the *display-user* records — the rows the browser's turn navigation counts
  (``MessageList.vue`` ``turnBoundaryIndices`` over ``buildDisplayableItems``): a ``user``
  record that survives ``shouldDisplayMessage`` (``frontend/src/utils/displayableItems.js``)
  and is not part of a compaction group.
- ``compactions``: the first-record ``message_id`` of every compaction group, whatever its state
  (complete banner, in-progress or interrupted pill). Issue #2415: a group is decided by the same
  state machine as the browser's ``findCompactionGroups`` (``frontend/src/utils/compactionGroups.js``):
  it starts at a ``compacting`` status (or, when that is not stored, a ``compact_boundary`` /
  continuation record), absorbs every other system record except client_launched / session_failed /
  interrupt (hooks, repeated or null statuses, init, microcompact_boundary, ...) and ends at the
  continuation user record; any other record (assistant, user, result, permission, tool-result
  carrier, those three system records) ends it early. The continuation is never a turn.

Like ``task_list.py`` there are two implementations (this one, the browser's) that must not
drift: the shared case file ``backend/tests/fixtures/history_index_cases.json`` is run by both
a pytest and a vitest test, and a fixture-level test compares the two on every committed fixture.

Sequence elements mirror the browser's message list: every record except ``tool_call`` (tool
store) and ``status/requesting`` is an element. Records other than user/status/init/boundary only
matter while a group is open (they extend or end it), so a file scan visits just the prefiltered
lines (``INDEX_PREFILTERS``) and reads the (rare) gap between matches only while a group is open;
the live feed sees every record.
"""

import re
from array import array
from typing import Any

from .message_history_reader import _COMPACTION_CONTINUATION_PREFIX
from .task_list import _truthy as _js_truthy

# Substring prefilters: every sequence element's serialized line contains one of these, so
# non-matching lines (tool_call/result/assistant/...) are never JSON-decoded by the scan.
# Regex fragments (``regex=True``): `"user"` for user records, and the subtype of the system
# records that can belong to a group. NOT a bare `"status"` — every tool_call record carries
# `"status": "completed"`, which would make the scan parse most of the file.
INDEX_PREFILTERS = ('"user"', r'"subtype"\s*:\s*"(?:status|init|compact_boundary)"')

# JS `\s` (no `u` flag) — what ``String.prototype.trim`` strips. Python's ``str.strip()`` differs
# (it also strips U+001C-U+001F and does not strip U+FEFF).
_JS_WS_CHARS = (
    "\t\n\u000b\u000c\r \u00a0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff"
    + "".join(chr(c) for c in range(0x2000, 0x200B))
)
_TOOL_RESULTS_RE = re.compile(r"Tool results?: [0-9]+ results?", re.ASCII | re.IGNORECASE)

# Element kinds.
_USER = "user"
_CONTINUATION = "continuation"
_COMPACTING = "compacting"
_BOUNDARY = "boundary"
_TOLERATED = "tolerated"  # absorbed by an open group, irrelevant otherwise
_OTHER = "other"  # ends an open group, irrelevant otherwise

# System records that are NOT part of a compaction (a restart / failure / interrupt ends a group).
_GROUP_BREAKING_SYSTEM = frozenset({"client_launched", "session_failed", "interrupt"})


def resolve_message_id(record: dict) -> str | None:
    """``resolveMessageId`` (messageSearch.js): ``message.id || message.message_id``."""
    return record.get("id") or record.get("message_id") or None


def _metadata(record: dict) -> dict:
    metadata = record.get("metadata")
    return metadata if isinstance(metadata, dict) else {}


def _content_text(record: dict) -> str:
    """``message.content || ''`` for the string ops of ``shouldDisplayMessage``."""
    content = record.get("content")
    return content if isinstance(content, str) else ""


def is_display_user(record: dict) -> bool:
    """The user-record part of the browser's ``shouldDisplayMessage`` (record is ``type=user``)."""
    metadata = _metadata(record)
    content = _content_text(record)
    stripped = content.strip(_JS_WS_CHARS)
    if stripped == "Tool loaded.":  # issue #684
        return False
    if _js_truthy(metadata.get("has_tool_results")):
        if _TOOL_RESULTS_RE.fullmatch(content) or stripped == "":
            return False
    if "<command-message>" in content and "skill is running" in content:
        return False
    if content.startswith("Base directory for this skill:"):
        return False
    if content.startswith("(Re-invocation of /") and "previously loaded" in content:  # #1724
        return False
    if "<command-message>" in content and "<command-name>" in content and "<command-args>" in content:
        return False
    if "ARGUMENTS:" in content and ("<command-name>" in content or "\nARGUMENTS:" in content):
        return False
    if _js_truthy(metadata.get("parent_tool_use_id")) and not _js_truthy(
        metadata.get("has_tool_results")
    ):
        return False
    return True


def _classify(record: dict, archive: bool) -> str | None:
    """Sequence-element kind of a record, or None when the record never reaches the browser's
    message list (``tool_call`` goes to the tool store; ``status/requesting`` is dropped by
    ``_applyMessageRecord``; archive-only filters). EVERY other record is an element — the
    browser's ``isCompactionStart`` matches consecutive LIST entries, so an assistant, hook,
    permission or other record interleaved inside a compaction group breaks the pattern."""
    rtype = record.get("type")
    if rtype == "tool_call":
        return None
    if not rtype:
        return _OTHER  # the browser lists a typeless record, and it ends an open group
    if rtype == "user":
        content = record.get("content")
        if archive and isinstance(content, list) and not any(
            not (isinstance(b, dict) and b.get("type") == "tool_result") for b in content
        ):
            # archive-only filter (message.js _applyArchiveRecords): tool-result-only user rows
            return None
        if isinstance(content, str) and content.startswith(_COMPACTION_CONTINUATION_PREFIX):
            return _CONTINUATION
        return _USER
    if rtype != "system":
        return _OTHER
    metadata = _metadata(record)
    subtype = record.get("subtype") or metadata.get("subtype")
    init_data = metadata.get("init_data")
    status = init_data.get("status") if isinstance(init_data, dict) else None
    if subtype == "status":
        if status == "requesting":  # dropped by _applyMessageRecord (issues #1486/#1575)
            return None
        return _COMPACTING if status == "compacting" else _TOLERATED
    if subtype == "init" and archive and not record.get("content"):
        return None  # archive drops empty-content init rows
    if subtype == "compact_boundary":
        return _BOUNDARY
    if subtype in _GROUP_BREAKING_SYSTEM:
        return _OTHER
    return _TOLERATED


class HistoryIndexBuildingError(Exception):
    """No index is available within the waiter cap (route answers 503 ``index_building``)."""


class HistoryIndexState:
    """Streaming reducer state: feed records in file order via :meth:`apply`.

    ``end`` is the byte offset just past the last line consumed (the scan/feed progress marker
    used for hydrate/feed de-duplication and gap detection).
    """

    def __init__(self, history_id: str = "", *, archive: bool = False):
        self.history_id = history_id
        self.archive = archive
        self.end = 0
        # Compact storage: ~8 B offset + one id string per turn.
        self._turn_offsets = array("Q")
        self._turn_ids: list[str] = []
        self.compactions: list[str] = []
        # state per group, parallel to ``compactions``; state is complete | in_progress |
        # interrupted (an open group at the end of the records stays in_progress).
        self.group_states: list[str] = []
        self._group_open = False  # a compaction group started and has not ended yet
        self._open_group_recorded = False

    # ------------------------------------------------------------------ reducer

    def advance(self, end: int) -> None:
        if end > self.end:
            self.end = end

    def apply(self, offset: int, end: int, record: dict) -> None:
        """Consume one record that starts at byte ``offset`` and whose line ends at ``end``."""
        kind = _classify(record, self.archive)
        if kind is not None:
            self._push(kind, offset, record)
        self.advance(end)

    @property
    def group_pending(self) -> bool:
        """A compaction group is open: the next record (even an unrelated one) matters."""
        return self._group_open

    def _push(self, kind: str, offset: int, record: dict) -> None:
        if self._group_open:
            if kind == _CONTINUATION:
                self._group_open = False
                self._set_state("complete")
                return
            if kind in (_COMPACTING, _BOUNDARY, _TOLERATED):
                return
            self._group_open = False  # a normal record ends the group early (interrupted)
            self._set_state("interrupted")
        if kind in (_COMPACTING, _BOUNDARY):
            self._group_open = True
            self._open_group_recorded = self._add_compaction(record, "in_progress")
        elif kind == _CONTINUATION:  # no start in the stored records: a group anchored at itself
            self._add_compaction(record, "complete")
        elif kind == _USER:
            self._plain(offset, record)

    def _add_compaction(self, record: dict, state: str) -> bool:
        key = resolve_message_id(record)
        if not key:
            return False
        self.compactions.append(key)
        self.group_states.append(state)
        return True

    def _set_state(self, state: str) -> None:
        # the open group is the last one, unless it had no id (then nothing was recorded)
        if self._open_group_recorded and self.group_states:
            self.group_states[-1] = state

    def _plain(self, offset: int, record: dict) -> None:
        if not is_display_user(record):
            return
        message_id = resolve_message_id(record)
        if message_id:
            self._turn_offsets.append(offset)
            self._turn_ids.append(message_id)

    # ------------------------------------------------------------------ output

    @property
    def turn_count(self) -> int:
        return len(self._turn_ids)

    def turn_ids(self) -> list[str]:
        return list(self._turn_ids)

    def turn_offset(self, index: int) -> int:
        """Start byte offset of the 0-based turn ``index`` (issue #2459 turns API)."""
        return self._turn_offsets[index]

    def turn_message_id(self, index: int) -> str:
        return self._turn_ids[index]

    def turns(self) -> list[list[Any]]:
        """``[[cursor, message_id, size_hint], ...]`` — ``size_hint`` is the record's byte
        position (a hint, like the history progress use of ``b:`` cursors)."""
        return [
            [f"b:{offset}", message_id, offset]
            for offset, message_id in zip(self._turn_offsets, self._turn_ids, strict=True)
        ]

    def to_payload(self) -> dict[str, Any]:
        return {
            "history_id": self.history_id,
            "total_bytes": self.end,
            "turns": self.turns(),
            "compactions": list(self.compactions),
        }

    def approx_bytes(self) -> int:
        """Rough retained size, for the cache-memory report (ids dominate)."""
        return (
            self._turn_offsets.buffer_info()[1] * 8
            + sum(len(i) + 49 for i in self._turn_ids)
            + 8 * len(self._turn_ids)
            + sum(len(c) + 49 for c in self.compactions)
        )


_CARRIER_RE = re.compile(rb'"content"\s*:\s*"Tool results?: [0-9]+ results?"', re.IGNORECASE)
_HAS_TOOL_RESULTS_RE = re.compile(rb'"has_tool_results"\s*:\s*true')


# Duty-cycle throttle of the (optional, low-priority) index scan: sleep this multiple of each
# batch's busy time (1.0 = at most ~50 % CPU duty), leaving the event loop GIL headroom.
INDEX_SCAN_THROTTLE = 1.0


def scan_file_into(
    reader: Any, state: HistoryIndexState, cancel: Any = None, throttle: float | None = None
) -> None:
    """Forward scan of ``reader``'s file into ``state`` (worker-thread code). Only prefiltered
    lines are parsed; the gap between two matches is read (and classified) only while a
    compaction group is open, so unrelated records interleaved inside a group break it
    exactly as they do in the browser's list."""
    progress = [0]
    throttle = INDEX_SCAN_THROTTLE if throttle is None else throttle

    def skip_carrier(data: bytes, start: int, end: int) -> bool:
        # A hidden tool-result carrier ("Tool results: N results", has_tool_results) is neither a
        # turn nor a group member; it only matters while a group is open (then the gap
        # read below classifies it). About a third of a tool-heavy file — worth not parsing.
        return (
            not state.group_pending
            and _HAS_TOOL_RESULTS_RE.search(data, start, end) is not None
            and _CARRIER_RE.search(data, start, end) is not None
        )

    for offset, end, record in reader.iter_records_with_offsets(
        INDEX_PREFILTERS, cancel=cancel, progress=progress, regex=True, skip_line=skip_carrier,
        include_unterminated=False, throttle=throttle,
    ):
        if state.group_pending and offset > state.end:
            _resolve_gap(reader, state, offset)
        state.apply(offset, end, record)
    if state.group_pending and progress[0] > state.end:
        _resolve_gap(reader, state, progress[0])
    state.advance(progress[0])


def _resolve_gap(reader: Any, state: HistoryIndexState, upto: int) -> None:
    """Classify the unmatched lines between ``state.end`` and ``upto`` while a group is
    open; stops as soon as the group ends (the rest of the gap cannot matter)."""
    for gap_start, gap_end, gap_record in reader.read_range(state.end, upto):
        state.apply(gap_start, gap_end, gap_record)
        if not state.group_pending:
            return


def reduce_records(
    records: list[dict], *, archive: bool = False, history_id: str = ""
) -> HistoryIndexState:
    """Reduce an in-memory record list (tests, shared case file); offsets are synthetic."""
    state = HistoryIndexState(history_id, archive=archive)
    offset = 0
    for record in records:
        state.apply(offset, offset + 1, record)
        offset += 1
    return state
