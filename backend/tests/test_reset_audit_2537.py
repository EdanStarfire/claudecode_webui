"""Issue #2537: a reset / clear writes exactly one ``reset`` audit row at the clear commit point."""
import inspect
import json
import tempfile
import uuid
from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest

from backend import delivery_gate
from backend.analytics.audit_writer import AuditWriter
from backend.analytics.database import AnalyticsDB
from backend.session_config import SessionConfig
from backend.session_coordinator import SessionCoordinator


@pytest.fixture
async def env():
    with tempfile.TemporaryDirectory() as d:
        c = SessionCoordinator(Path(d))
        await c.initialize()
        db = AnalyticsDB(Path(d) / "audit.db")
        await db.initialize()
        writer = AuditWriter(db)
        c._audit_writer = writer
        project = await c.project_manager.create_project(name="P", working_directory="/tmp")
        yield c, db, writer, project.project_id
        await db.close()
        await c.cleanup()


async def make(c, pid, **cfg):
    sid = str(uuid.uuid4())
    await c.create_session(session_id=sid, project_id=pid, config=SessionConfig(**cfg))
    return sid


async def reset_rows(db, writer):
    await writer.flush()
    return await db.execute_read(
        "SELECT * FROM audit_events WHERE event_type='reset' ORDER BY id")


async def do_reset(c, sid, **kw):
    with patch.object(c._session_launcher, "start_session", return_value=True):
        return await c.reset_session(sid, **kw)


@pytest.mark.asyncio
async def test_owner_reset_writes_one_content_free_row(env):
    c, db, writer, pid = env
    sid = await make(c, pid)
    assert await do_reset(c, sid) is True
    rows = await reset_rows(db, writer)
    assert len(rows) == 1
    r = rows[0]
    assert r["session_id"] == sid and r["project_id"] == pid
    assert r["status"] == "reset" and r["summary"] == "Session reset"
    assert json.loads(r["extra_json"]) == {"kind": "reset", "source": "owner"}
    for col in ("turn_id", "tool_name", "message_id", "legion_id", "source_ts"):
        assert r[col] is None


@pytest.mark.asyncio
async def test_queue_reset_records_its_source(env):
    c, db, writer, pid = env
    sid = await make(c, pid)
    assert await do_reset(c, sid, source="queue", _from_queue_processor=True) is True
    rows = await reset_rows(db, writer)
    assert [json.loads(r["extra_json"])["source"] for r in rows] == ["queue"]


def test_both_delivery_gate_call_sites_pass_source_queue():
    src = inspect.getsource(delivery_gate)
    assert src.count("coordinator.reset_session(") == 2
    assert src.count('source="queue"') == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("archive", [True, False])
async def test_clear_writes_a_clear_row_with_archiving_on_and_off(env, archive):
    c, db, writer, pid = env
    sid = await make(c, pid, archive_on_reset_delete=archive)
    assert await c.archive_and_clear_session(sid) is True
    rows = await reset_rows(db, writer)
    assert len(rows) == 1
    assert rows[0]["status"] == "clear" and rows[0]["summary"] == "Session cleared"
    assert json.loads(rows[0]["extra_json"]) == {"kind": "clear", "source": "clear"}


@pytest.mark.asyncio
@pytest.mark.parametrize("archive", [True, False])
async def test_reset_writes_a_row_with_archiving_on_and_off(env, archive):
    c, db, writer, pid = env
    sid = await make(c, pid, archive_on_reset_delete=archive)
    assert await do_reset(c, sid) is True
    assert len(await reset_rows(db, writer)) == 1


@pytest.mark.asyncio
async def test_failure_before_the_clear_writes_nothing(env):
    c, db, writer, pid = env
    sid = await make(c, pid)
    with patch.object(c._session_launcher, "teardown_active_sdk", AsyncMock(side_effect=RuntimeError("x"))):
        assert await c.reset_session(sid) is False
    assert await reset_rows(db, writer) == []


@pytest.mark.asyncio
async def test_failure_after_the_clear_still_records_the_boundary(env):
    c, db, writer, pid = env
    sid = await make(c, pid)
    with patch.object(c._session_launcher, "start_session", return_value=False):
        await c.reset_session(sid)
    assert len(await reset_rows(db, writer)) == 1


@pytest.mark.asyncio
async def test_restart_terminate_delete_write_no_reset_row(env):
    c, db, writer, pid = env
    sid = await make(c, pid)
    with patch.object(c._session_launcher, "start_session", return_value=True):
        await c.restart_session(sid)
    await c.terminate_session(sid)
    await c.delete_session(sid)
    assert await reset_rows(db, writer) == []


@pytest.mark.asyncio
async def test_each_reset_is_its_own_row(env):
    c, db, writer, pid = env
    sid = await make(c, pid)
    await do_reset(c, sid)
    await do_reset(c, sid)
    assert len(await reset_rows(db, writer)) == 2


@pytest.mark.asyncio
async def test_no_writer_or_failing_writer_never_breaks_the_reset(env):
    c, db, writer, pid = env
    sid = await make(c, pid)
    c._audit_writer = None
    assert await do_reset(c, sid) is True
    c._audit_writer = AuditWriter(None)  # no database: a no-op
    assert await do_reset(c, sid) is True
    boom = AuditWriter(db)
    with patch.object(boom, "_enqueue_with_ts", side_effect=RuntimeError("x")):
        c._audit_writer = boom
        assert await do_reset(c, sid) is True
    assert await reset_rows(db, writer) == []


@pytest.mark.asyncio
async def test_reset_rows_survive_a_backfill_rollback_delete(env):
    c, db, writer, pid = env
    sid = await make(c, pid)
    await do_reset(c, sid)
    await writer.flush()
    await db.execute_write(
        "DELETE FROM audit_events WHERE event_type='lifecycle' AND message_id LIKE 'bf:%'")
    assert len(await reset_rows(db, writer)) == 1


def test_history_backfill_only_reads_and_writes_lifecycle_rows():
    """Reset rows never take part in the rebuild: every compose read is filtered to lifecycle rows
    and the rows it writes carry ``bf:`` message ids (a reset row has none)."""
    from backend.analytics.history_backfill import compose
    src = inspect.getsource(compose)
    assert src.count("event_type='lifecycle'") >= 3
    assert "event_type='reset'" not in src
