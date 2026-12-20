"""Tests for AuditWriter."""
import asyncio

import pytest

from backend.analytics.audit_writer import AuditWriter, _make_tool_summary
from backend.models.messages import LegacyMessageFormatError


class MockDB:
    def __init__(self):
        self._initialized = True
        self.rows = []
        self._write_lock = asyncio.Lock()

    async def execute_write_many(self, sql, rows):
        self.rows.extend(rows)


@pytest.mark.asyncio
async def test_lifecycle_hook_produces_row():
    db = MockDB()
    writer = AuditWriter(db)
    writer.start()
    await writer.on_session_state_change("s1", type("S", (), {"value": "active"})())
    await asyncio.sleep(0.3)  # let flush loop run
    await writer.stop()
    assert len(db.rows) >= 1
    row = db.rows[0]
    assert row[5] is None  # turn_id = None for lifecycle
    assert row[6] == "lifecycle"
    assert row[8] == "active"  # status


@pytest.mark.asyncio
async def test_user_message_opens_turn():
    db = MockDB()
    writer = AuditWriter(db)
    writer.start()
    msg = {
        "type": "user",
        "timestamp": 1000.0,
        "message_id": "m1",
        "metadata": {},
    }
    await writer.on_message_append("s1", "proj1", msg)
    # The user message itself doesn't emit a row (no event for user msgs),
    # but a turn should be open now
    assert writer._tracker.current_turn_id("s1") == "s1:1"
    await writer.stop()


@pytest.mark.asyncio
async def test_tool_use_row():
    db = MockDB()
    writer = AuditWriter(db)
    writer.start()
    # Open a turn first
    await writer.on_message_append("s1", "proj1", {"type": "user", "timestamp": 1.0, "message_id": "m0", "metadata": {}})
    msg = {
        "type": "tool_use",
        "timestamp": 2.0,
        "message_id": "m1",
        "metadata": {"tool_name": "Edit", "tool_use_id": "t1", "tool_input": {"file_path": "foo.py"}},
    }
    await writer.on_message_append("s1", "proj1", msg)
    await asyncio.sleep(0.3)
    await writer.stop()
    types = [r[6] for r in db.rows]
    assert "tool_call" in types


@pytest.mark.asyncio
async def test_issue_1964_permission_request_reads_top_level_tool_name():
    """Issue #1964: the permission_flow fixture's tool_name lives at the top level
    of the raw message dict, not nested under metadata — the audit writer's legacy
    permission_request branch must read it from there."""
    db = MockDB()
    writer = AuditWriter(db)
    writer.start()
    msg = {
        "type": "permission_request",
        "timestamp": 2.0,
        "message_id": "m1",
        "tool_name": "Edit",
        "input_params": {"file_path": "foo.py"},
        "request_id": "req1",
        "tool_use_id": "t1",
        "metadata": {"has_permission_requests": True},
    }
    await writer.on_message_append("s1", "proj1", msg)
    await asyncio.sleep(0.3)
    await writer.stop()
    row = db.rows[0]
    assert row[7] == "Edit"
    assert row[8] == "requested"


@pytest.mark.asyncio
async def test_issue_1964_permission_response_reads_top_level_decision():
    """Issue #1964: decision/tool_name live at the top level of the raw
    permission_response dict, not nested under metadata."""
    db = MockDB()
    writer = AuditWriter(db)
    writer.start()
    msg = {
        "type": "permission_response",
        "timestamp": 3.0,
        "message_id": "m2",
        "decision": "deny",
        "tool_name": "Edit",
        "request_id": "req1",
        "tool_use_id": "t1",
        "metadata": {"has_permission_responses": True, "behavior": "deny"},
    }
    await writer.on_message_append("s1", "proj1", msg)
    await asyncio.sleep(0.3)
    await writer.stop()
    row = db.rows[0]
    assert row[7] == "Edit"
    assert row[8] == "denied"


@pytest.mark.asyncio
async def test_watchdog_alert():
    db = MockDB()
    writer = AuditWriter(db)
    writer.start()
    alert = {
        "session_id": "s1",
        "project_id": "p1",
        "watchdog": "idle_timeout",
        "details": {"idle_seconds": 60},
    }
    await writer.on_watchdog_alert(alert)
    await asyncio.sleep(0.3)
    await writer.stop()
    row = db.rows[0]
    assert row[6] == "watchdog"
    assert row[8] == "alert"


@pytest.mark.asyncio
async def test_none_db_is_noop():
    writer = AuditWriter(None)
    writer.start()
    # Should not raise
    await writer.on_session_state_change("s1", type("S", (), {"value": "active"})())
    await writer.on_watchdog_alert({"session_id": "s1", "project_id": None, "watchdog": "x", "details": {}})
    await writer.stop()


def test_make_tool_summary_edit():
    s = _make_tool_summary("Edit", {"file_path": "src/foo.py"})
    assert "Edit" in s
    assert "src/foo.py" in s


def test_make_tool_summary_bash():
    s = _make_tool_summary("Bash", {"command": "git status"})
    assert "Bash" in s
    assert "git status" in s


def test_make_tool_summary_unknown():
    s = _make_tool_summary("Unknown", {})
    assert s == "Unknown"


@pytest.mark.asyncio
async def test_comm_hook():
    db = MockDB()
    writer = AuditWriter(db)
    writer.start()
    comm = {
        "comm_id": "c1",
        "comm_type": "TASK",
        "from_minion_id": "m1",
        "to_minion_id": "m2",
        "summary": "do the thing",
        "timestamp": 100.0,
    }
    await writer.on_comm("m1", "proj1", "legion1", comm)
    await asyncio.sleep(0.3)
    await writer.stop()
    row = db.rows[0]
    assert row[6] == "comm"
    assert row[4] == "legion1"  # legion_id


# ------------------------------------------------------------------
# Issue #1159: is_processing deduplication tests
# ------------------------------------------------------------------

@pytest.mark.asyncio
async def test_lifecycle_deduplication_skips_identical():
    """Calling on_session_state_change twice with same args emits only one row."""
    db = MockDB()
    writer = AuditWriter(db)
    writer.start()
    state = type("S", (), {"value": "active"})()
    await writer.on_session_state_change("s1", state)
    await writer.on_session_state_change("s1", state)  # duplicate — must be skipped
    await asyncio.sleep(0.3)
    await writer.stop()
    lifecycle_rows = [r for r in db.rows if r[6] == "lifecycle"]
    assert len(lifecycle_rows) == 1


@pytest.mark.asyncio
async def test_lifecycle_is_processing_change_emits_new_row():
    """State unchanged but is_processing flip must produce a second row."""
    db = MockDB()
    writer = AuditWriter(db)
    writer.start()
    state = type("S", (), {"value": "active"})()
    await writer.on_session_state_change("s1", state, is_processing=False)
    await writer.on_session_state_change("s1", state, is_processing=True)
    await asyncio.sleep(0.3)
    await writer.stop()
    lifecycle_rows = [r for r in db.rows if r[6] == "lifecycle"]
    assert len(lifecycle_rows) == 2


@pytest.mark.asyncio
async def test_lifecycle_extra_includes_is_processing():
    """extra_json must contain is_processing field."""
    import json
    db = MockDB()
    writer = AuditWriter(db)
    writer.start()
    state = type("S", (), {"value": "active"})()
    await writer.on_session_state_change("s1", state, is_processing=True)
    await asyncio.sleep(0.3)
    await writer.stop()
    row = db.rows[0]
    extra = json.loads(row[11])  # extra_json column
    assert extra.get("is_processing") is True


# ------------------------------------------------------------------
# Issue #2109 AC10: `_type`-tagged StoredMessage-era records (the old nested
# "ToolCallUpdate" shape) now raise instead of being processed. `on_message_append`
# swallows this (AuditWriter errors never propagate to sessions, by design) but
# still logs it loudly via `logger.exception`; `_process_message` itself is
# asserted directly below to confirm the guard fires. Flat-shape (`type:
# "tool_call"`) coverage for every status transition lives in the
# `test_flat_tool_call_*` tests further down.
# ------------------------------------------------------------------

@pytest.mark.asyncio
async def test_legacy_tool_call_update_type_raises():
    """A `_type: ToolCallUpdate` record raises LegacyMessageFormatError from
    `_process_message` directly (issue #2109 AC10)."""
    db = MockDB()
    writer = AuditWriter(db)
    msg = {
        "_type": "ToolCallUpdate",
        "timestamp": 10.0,
        "data": {
            "tool_use_id": "tu1",
            "name": "Edit",
            "status": "pending",
            "input": {"file_path": "foo.py"},
        },
    }
    with pytest.raises(LegacyMessageFormatError, match="s1"):
        await writer._process_message("s1", "proj1", msg)


@pytest.mark.asyncio
async def test_legacy_tool_call_update_swallowed_by_on_message_append():
    """Via the public `on_message_append` hook, the same raise is caught and
    logged (non-fatal by design) rather than propagating or producing a row."""
    db = MockDB()
    writer = AuditWriter(db)
    writer.start()
    msg = {
        "_type": "ToolCallUpdate",
        "timestamp": 10.0,
        "data": {
            "tool_use_id": "tu1",
            "name": "Edit",
            "status": "pending",
            "input": {"file_path": "foo.py"},
        },
    }
    await writer.on_message_append("s1", "proj1", msg)
    await asyncio.sleep(0.3)
    await writer.stop()
    assert len(db.rows) == 0


# ------------------------------------------------------------------
# Issue #1161: on_comm uses minion names instead of session IDs
# ------------------------------------------------------------------

@pytest.mark.asyncio
async def test_issue_1161_on_comm_uses_minion_names():
    """When from_minion_name/to_minion_name are in comm_data, extra uses names and summary uses names not IDs."""
    import json
    db = MockDB()
    writer = AuditWriter(db)
    writer.start()
    comm = {
        "comm_id": "c2",
        "comm_type": "REPORT",
        "from_minion_id": "uuid-aaa",
        "to_minion_id": "uuid-bbb",
        "from_minion_name": "Overseer",
        "to_minion_name": "IssueManager",
        "summary": "task done",
        "timestamp": 200.0,
    }
    await writer.on_comm("uuid-aaa", "proj1", "legion1", comm)
    await asyncio.sleep(0.3)
    await writer.stop()
    assert len(db.rows) == 1
    row = db.rows[0]
    extra = json.loads(row[11])
    assert extra["from_name"] == "Overseer"
    assert extra["to_name"] == "IssueManager"
    # summary field should contain names, not raw UUIDs
    summary = row[9]
    assert "Overseer" in summary
    assert "IssueManager" in summary
    assert "uuid-aaa" not in summary
    assert "uuid-bbb" not in summary


# ------------------------------------------------------------------
# Issue #1162: on_comm stores comm_summary without routing prefix
# ------------------------------------------------------------------

@pytest.mark.asyncio
async def test_issue_1162_on_comm_stores_comm_summary():
    """extra['comm_summary'] contains just the comm text; summary field has the formatted routing string."""
    import json
    db = MockDB()
    writer = AuditWriter(db)
    writer.start()
    comm = {
        "comm_id": "c3",
        "comm_type": "TASK",
        "from_minion_id": "uuid-ccc",
        "to_minion_id": "uuid-ddd",
        "from_minion_name": "Builder",
        "to_minion_name": "Reviewer",
        "summary": "please review the PR",
        "timestamp": 300.0,
    }
    await writer.on_comm("uuid-ccc", "proj1", "legion1", comm)
    await asyncio.sleep(0.3)
    await writer.stop()
    assert len(db.rows) == 1
    row = db.rows[0]
    extra = json.loads(row[11])
    # comm_summary is just the actual text, no routing prefix
    assert extra["comm_summary"] == "please review the PR"
    # summary field has the formatted string with routing
    summary = row[9]
    assert "→" in summary
    assert "please review the PR" in summary


# ------------------------------------------------------------------
# Issue #1164: lifecycle events must store project_id
# ------------------------------------------------------------------

@pytest.mark.asyncio
async def test_issue_1164_lifecycle_event_stores_project_id():
    """on_session_state_change with project_id stores it in the row."""
    db = MockDB()
    writer = AuditWriter(db)
    writer.start()
    state = type("S", (), {"value": "active"})()
    await writer.on_session_state_change("s1", state, is_processing=False, project_id="proj-123")
    await asyncio.sleep(0.3)
    await writer.stop()
    assert len(db.rows) == 1
    row = db.rows[0]
    assert row[3] == "proj-123"  # project_id column index 3


@pytest.mark.asyncio
async def test_issue_1164_lifecycle_event_without_project_id_stores_none():
    """on_session_state_change without project_id stores None (no regression)."""
    db = MockDB()
    writer = AuditWriter(db)
    writer.start()
    state = type("S", (), {"value": "active"})()
    await writer.on_session_state_change("s1", state)
    await asyncio.sleep(0.3)
    await writer.stop()
    assert len(db.rows) == 1
    assert db.rows[0][3] is None  # project_id remains None when not supplied


# ------------------------------------------------------------------
# Issue #1172: audit hook registration regression tests
# ------------------------------------------------------------------


@pytest.mark.asyncio
async def test_issue_1172_apply_audit_writer_registers_hook():
    """on_message_append registered via on_append list receives a flat tool_call and emits a row.

    Simulates the _apply_audit_writer mechanism: a fresh storage manager's on_append list
    gets the audit hook, then a message is routed through it end-to-end.
    """
    db = MockDB()
    writer = AuditWriter(db)
    writer.start()

    # Simulate what _apply_audit_writer does: register the hook on a fresh storage manager
    on_append: list = []
    if writer.on_message_append not in on_append:
        on_append.append(writer.on_message_append)

    assert writer.on_message_append in on_append

    # Fire the registered hook as DataStorageManager would after appending a message
    msg = {
        "type": "tool_call",
        "timestamp": 99.0,
        "tool_use_id": "tu-reg",
        "name": "Edit",
        "status": "pending",
        "input": {"file_path": "x.py"},
    }
    await on_append[0]("s1", "proj1", msg)
    await asyncio.sleep(0.3)
    await writer.stop()

    tool_rows = [r for r in db.rows if r[6] == "tool_call"]
    assert len(tool_rows) == 1
    assert tool_rows[0][7] == "Edit"
    assert tool_rows[0][8] == "started"


@pytest.mark.asyncio
async def test_issue_1172_hook_not_duplicated_on_reapply():
    """Re-registering on_message_append on the same on_append list must not add it twice.

    Covers the idempotency guard in _apply_audit_writer so that repeated calls
    (e.g. set_audit_writer backfill + create_session + start_session) don't double-emit.
    """
    db = MockDB()
    writer = AuditWriter(db)
    writer.start()

    on_append: list = []
    # Simulate _apply_audit_writer called twice (create_session then start_session)
    for _ in range(2):
        if writer.on_message_append not in on_append:
            on_append.append(writer.on_message_append)

    assert on_append.count(writer.on_message_append) == 1

    msg = {
        "type": "tool_call",
        "timestamp": 100.0,
        "tool_use_id": "tu-idem",
        "name": "Bash",
        "status": "completed",
        "input": {},
    }
    await on_append[0]("s1", "proj1", msg)
    await asyncio.sleep(0.3)
    await writer.stop()

    tool_rows = [r for r in db.rows if r[6] == "tool_call"]
    assert len(tool_rows) == 1  # exactly one row, not two


# ------------------------------------------------------------------
# Issue #1183: on_flush callback tests
# ------------------------------------------------------------------

@pytest.mark.asyncio
async def test_on_flush_invoked_once_per_flush():
    """on_flush is called exactly once after each flush that writes rows."""
    from unittest.mock import AsyncMock
    db = MockDB()
    writer = AuditWriter(db)
    flush_mock = AsyncMock()
    writer.on_flush = flush_mock
    writer.start()
    await writer.on_session_state_change("s1", type("S", (), {"value": "active"})())
    await asyncio.sleep(0.3)
    await writer.stop()
    assert flush_mock.call_count == 1


@pytest.mark.asyncio
async def test_on_flush_exception_swallowed():
    """Exception raised by on_flush does not propagate and subsequent flush still works."""
    db = MockDB()
    writer = AuditWriter(db)

    call_count = 0

    async def flaky_flush():
        nonlocal call_count
        call_count += 1
        if call_count == 1:
            raise RuntimeError("flush callback failure")

    writer.on_flush = flaky_flush
    writer.start()
    # First event → flush → exception swallowed
    await writer.on_session_state_change("s1", type("S", (), {"value": "active"})())
    await asyncio.sleep(0.3)
    # Second event with different state → flush → callback runs without error
    await writer.on_session_state_change("s1", type("S", (), {"value": "terminated"})())
    await asyncio.sleep(0.3)
    await writer.stop()
    assert call_count == 2
    assert len(db.rows) >= 1


@pytest.mark.asyncio
async def test_no_flush_no_callback():
    """on_flush is not called when the batch is empty (idle flush loop tick)."""
    from unittest.mock import AsyncMock
    db = MockDB()
    writer = AuditWriter(db)
    flush_mock = AsyncMock()
    writer.on_flush = flush_mock
    writer.start()
    # Let the flush loop tick several times with nothing enqueued
    await asyncio.sleep(0.5)
    await writer.stop()
    flush_mock.assert_not_called()


# ------------------------------------------------------------------
# Issue #2084 (stage 3-D-prep, §4): canonical `tool_call` flat-shape coverage.
# Every live tool-call write has used this flat shape unconditionally since
# 3-B's cutover (#2086). The nested `_type: ToolCallUpdate` shape this used to
# be compared against for parity is now rejected outright by the AC10 guard
# (issue #2109) — see `test_legacy_tool_call_update_type_raises` above.
# ------------------------------------------------------------------

async def _run_flat_tool_call(status: str, *, tool_use_id="tu-new", name="Edit", ts=1.0):
    db = MockDB()
    writer = AuditWriter(db)
    writer.start()
    msg = {
        "type": "tool_call",
        "timestamp": ts,
        "tool_use_id": tool_use_id,
        "name": name,
        "status": status,
        "input": {},
    }
    await writer.on_message_append("s1", "proj1", msg)
    await asyncio.sleep(0.3)
    await writer.stop()
    return db.rows


@pytest.mark.parametrize(
    "status,expected_event_type,expected_status",
    [
        ("pending", "tool_call", "started"),
        ("awaiting_permission", "permission", "requested"),
        ("denied", "permission", "denied"),
        ("completed", "tool_call", "ok"),
        ("failed", "tool_call", "error"),
        ("interrupted", "tool_call", "interrupted"),
    ],
)
@pytest.mark.asyncio
async def test_flat_tool_call_emits_expected_event_for_every_status(
    status, expected_event_type, expected_status
):
    """A canonical flat `tool_call` message produces the correct audit event
    (event_type/status) for every status transition."""
    rows = await _run_flat_tool_call(status)
    assert len(rows) == 1
    assert rows[0][6] == expected_event_type  # event_type
    assert rows[0][7] == "Edit"               # tool_name
    assert rows[0][8] == expected_status       # status


@pytest.mark.asyncio
async def test_flat_tool_call_running_status_emits_nothing():
    """Mirrors ToolCallUpdate's running-state skip (noise, covered by started/permission)."""
    rows = await _run_flat_tool_call("running")
    assert rows == []


# ------------------------------------------------------------------
# Issue #2430: processing flips are audited as lifecycle rows
# ------------------------------------------------------------------

def _lifecycle_writer(db, sessions):
    writer = AuditWriter(db)
    writer.set_session_lookup(lambda sid: sessions.get(sid))
    writer.start()
    return writer


@pytest.mark.asyncio
async def test_issue_2430_processing_hook_writes_lifecycle_rows():
    import json
    db = MockDB()
    writer = _lifecycle_writer(db, {"s1": ("active", "p1")})
    await writer.on_session_processing_change("s1", True)
    await writer.on_session_processing_change("s1", True)  # duplicate: deduped
    await writer.on_session_processing_change("s1", False)
    await asyncio.sleep(0.3)
    await writer.stop()
    rows = [r for r in db.rows if r[6] == "lifecycle"]
    assert [(r[8], json.loads(r[11])["is_processing"]) for r in rows] == [
        ("active", True), ("active", False),
    ]
    assert rows[0][3] == "p1"  # project_id
    assert rows[0][5] is None  # turn_id


@pytest.mark.asyncio
async def test_issue_2430_processing_hook_shares_dedupe_with_state_hook():
    db = MockDB()
    writer = _lifecycle_writer(db, {"s1": ("active", None)})
    state = type("S", (), {"value": "active"})()
    await writer.on_session_state_change("s1", state, is_processing=True)
    await writer.on_session_processing_change("s1", True)  # same pair: no double row
    await asyncio.sleep(0.3)
    await writer.stop()
    assert len([r for r in db.rows if r[6] == "lifecycle"]) == 1


@pytest.mark.asyncio
async def test_issue_2430_processing_hook_ignores_unknown_and_stopped_sessions():
    db = MockDB()
    writer = _lifecycle_writer(db, {"t": ("terminated", None), "e": ("error", None)})
    await writer.on_session_processing_change("missing", True)
    await writer.on_session_processing_change("t", False)
    await writer.on_session_processing_change("e", False)
    await asyncio.sleep(0.3)
    await writer.stop()
    assert db.rows == []


@pytest.mark.asyncio
async def test_issue_2430_processing_hook_never_raises():
    db = MockDB()
    writer = AuditWriter(db)

    def boom(_sid):
        raise RuntimeError("lookup failed")

    writer.set_session_lookup(boom)
    await writer.on_session_processing_change("s1", True)  # must not raise
    await writer.stop()


@pytest.mark.asyncio
async def test_issue_2430_processing_hook_noop_without_db_or_lookup():
    writer = AuditWriter(None)
    writer.set_session_lookup(lambda sid: ("active", None))
    await writer.on_session_processing_change("s1", True)
    writer2 = AuditWriter(MockDB())  # no lookup injected
    await writer2.on_session_processing_change("s1", True)
    assert writer2._batch == []


@pytest.mark.asyncio
async def test_issue_2430_state_change_after_flip_writes_row_and_cache_consistent():
    import json
    db = MockDB()
    sessions = {"s1": ("active", None)}
    writer = _lifecycle_writer(db, sessions)
    await writer.on_session_processing_change("s1", True)
    state = type("S", (), {"value": "paused"})()
    sessions["s1"] = ("paused", None)
    await writer.on_session_state_change("s1", state, is_processing=True)
    await writer.on_session_processing_change("s1", True)  # same (paused, True): deduped
    await writer.on_session_processing_change("s1", False)  # (paused, False): new row
    await asyncio.sleep(0.3)
    await writer.stop()
    got = [(r[8], json.loads(r[11])["is_processing"]) for r in db.rows if r[6] == "lifecycle"]
    assert got == [("active", True), ("paused", True), ("paused", False)]


class _FailingDB(MockDB):
    async def execute_write_many(self, sql, rows):
        raise RuntimeError("store unavailable")


@pytest.mark.asyncio
@pytest.mark.parametrize("make_db", [lambda: None, _FailingDB])
async def test_issue_2430_start_end_turn_unaffected_by_unavailable_store(tmp_path, make_db):
    """start_turn/end_turn with the real hook wired never fail when the store is
    missing (db=None) or every flush raises."""
    import uuid

    from backend.session_config import SessionConfig
    from backend.session_manager import SessionManager

    manager = SessionManager(tmp_path)
    await manager.initialize()
    writer = AuditWriter(make_db())
    writer.set_session_lookup(
        lambda sid: (lambda s: (s.state.value, s.project_id) if s else None)(
            manager._active_sessions.get(sid))
    )
    manager.add_processing_change_callback(writer.on_session_processing_change)
    writer.start()
    sid = str(uuid.uuid4())
    await manager.create_session(sid, config=SessionConfig(working_directory="/test/project"))
    await manager.start_session(sid)
    await manager.mark_session_active(sid)
    assert await manager.start_turn(sid) is True
    assert await manager.end_turn(sid) is True
    await asyncio.sleep(0.3)
    await writer.stop()  # flush failure is swallowed
    info = await manager.get_session_info(sid)
    assert info.is_processing is False
