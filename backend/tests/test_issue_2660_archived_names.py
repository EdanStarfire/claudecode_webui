"""Issue #2660: deleted sessions keep their archived name in Analytics and Audit."""
from __future__ import annotations

import json
import os
import time
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest
from httpx import ASGITransport, AsyncClient

from backend.analytics.archive_names import ArchiveNameIndex, get_archive_name_index
from backend.analytics.audit_query import AuditQueryService
from backend.analytics.database import AnalyticsDB

_TS = 1705320000.0
_SID = "11111111-1111-1111-1111-111111111111"


def _archive(data_dir: Path, sid: str, stamp: str, state=None, meta=None, raw_state=None):
    d = data_dir / "archives" / "minions" / sid / stamp
    d.mkdir(parents=True)
    (d / "messages.jsonl").write_text("SECRET MESSAGE CONTENT\n")
    if raw_state is not None:
        (d / "state.json").write_text(raw_state)
    elif state is not None:
        (d / "state.json").write_text(json.dumps(state))
    if meta is not None:
        (d / "disposal_metadata.json").write_text(json.dumps(meta))
    return d


def _index(data_dir: Path) -> ArchiveNameIndex:
    return ArchiveNameIndex(data_dir / "archives" / "minions")


def test_newest_archive_wins(tmp_path):
    _archive(tmp_path, _SID, "20260101_000000_000000", state={"name": "Old"})
    _archive(tmp_path, _SID, "20260301_000000_000000",
             state={"name": "Newest", "parent_overseer_id": "p1", "project_id": "proj"})
    ident = _index(tmp_path).lookup_many([_SID])[_SID]
    assert (ident.name, ident.parent_session_id, ident.project_id) == ("Newest", "p1", "proj")


def test_falls_back_to_disposal_metadata_then_older_archive(tmp_path):
    _archive(tmp_path, _SID, "20260101_000000_000000", state={"name": "Older"})
    _archive(tmp_path, _SID, "20260301_000000_000000", raw_state="{not json",
             meta={"minion_name": "FromMeta", "parent_overseer_id": "p2"})
    ident = _index(tmp_path).lookup_many([_SID])[_SID]
    assert ident.name == "FromMeta" and ident.parent_session_id == "p2"


def test_unreadable_archives_yield_nothing(tmp_path):
    _archive(tmp_path, _SID, "20260101_000000_000000", raw_state="{bad", meta=None)
    idx = _index(tmp_path)
    assert idx.lookup_many([_SID, "missing"]) == {}


def test_unsafe_ids_never_touch_paths(tmp_path):
    secret = tmp_path / "archives" / "secret"
    (secret / "20260101_000000_000000").mkdir(parents=True)
    (secret / "20260101_000000_000000" / "state.json").write_text('{"name": "Leak"}')
    idx = _index(tmp_path)
    assert idx.lookup_many(["../secret", "a/b", "..", "x\x00y"]) == {}


def test_new_archive_invalidates_cache(tmp_path):
    _archive(tmp_path, _SID, "20260101_000000_000000", state={"name": "First"})
    idx = _index(tmp_path)
    assert idx.lookup_many([_SID])[_SID].name == "First"
    d = _archive(tmp_path, _SID, "20260201_000000_000000", state={"name": "Second"})
    # Directory mtime granularity can hide a fast second write; force a distinct mtime.
    parent = d.parent
    st = parent.stat()
    os.utime(parent, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000))
    assert idx.lookup_many([_SID])[_SID].name == "Second"


def test_messages_never_read(tmp_path, monkeypatch):
    _archive(tmp_path, _SID, "20260101_000000_000000", state={"name": "N"})
    opened: list[str] = []
    real_open = open

    def spy(file, *a, **k):
        opened.append(str(file))
        return real_open(file, *a, **k)

    monkeypatch.setattr("builtins.open", spy)
    _index(tmp_path).lookup_many([_SID])
    assert opened and not any("messages.jsonl" in p for p in opened)


def test_shared_index_per_data_dir(tmp_path):
    assert get_archive_name_index(tmp_path) is get_archive_name_index(tmp_path)


# --------------------------------------------------------------------------- analytics


async def _seed(db: AnalyticsDB, sid: str, tokens: int, deleted: bool):
    await db.execute_write(
        "INSERT INTO turn_usage (session_id, turn_seq, model, input_tokens, output_tokens,"
        " cache_write_tokens, cache_read_tokens, sdk_total_cost_usd, ts)"
        " VALUES (?, 1, 'claude-sonnet-4-6', ?, 0, 0, 0, NULL, ?)",
        (sid, tokens, _TS),
    )
    if deleted:
        await db.execute_write(
            "INSERT INTO session_usage (session_id, turn_count, last_updated, deleted_at)"
            " VALUES (?, 1, ?, ?) ON CONFLICT(session_id) DO UPDATE SET deleted_at = excluded.deleted_at",
            (sid, _TS, _TS),
        )


@pytest.fixture
async def client_ctx(tmp_path):
    from fastapi import FastAPI

    from backend.application_service import ApplicationService
    from backend.config_manager import AppConfig
    from backend.routers.analytics import build_router

    db = AnalyticsDB(tmp_path / "analytics.db")
    await db.initialize()
    sm = MagicMock()
    sm.data_dir = tmp_path
    sm.get_session_info = AsyncMock(return_value=None)
    coordinator = MagicMock()
    coordinator.session_manager = sm
    webui = MagicMock()
    webui.analytics_db = db
    webui.service = ApplicationService(coordinator)
    webui.tenant_context.load_config.return_value = AppConfig()
    app = FastAPI()
    app.include_router(build_router(webui))
    yield app, db, sm, tmp_path
    await db.close()


async def _usage(app):
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as c:
        r = await c.get("/api/analytics/usage", params={
            "group_by": "session", "since": int(_TS - 1), "until": int(_TS + 86400)})
    assert r.status_code == 200
    return r.json()


@pytest.mark.asyncio
async def test_issue_2660_deleted_session_with_archive_is_named(client_ctx):
    app, db, _sm, data_dir = client_ctx
    await _seed(db, _SID, 5000, deleted=True)
    _archive(data_dir, _SID, "20260101_000000_000000", state={"name": "Old"})
    _archive(data_dir, _SID, "20260301_000000_000000",
             state={"name": "Builder-AG11", "parent_overseer_id": "boss"})
    data = await _usage(app)
    row = data["rows"][0]
    assert row["session_name"] == "Builder-AG11"
    assert row["deleted"] is True
    assert row["is_minion"] is True and row["parent_session_id"] == "boss"
    top = data["totals"]["top_session"]
    assert top["session_name"] == "Builder-AG11" and top["deleted"] is True


@pytest.mark.asyncio
async def test_issue_2660_deleted_without_archive_stays_deleted(client_ctx):
    app, db, _sm, _ = client_ctx
    await _seed(db, "no-archive", 100, deleted=True)
    row = (await _usage(app))["rows"][0]
    assert row["session_name"] == "(deleted)" and row["deleted"] is True


@pytest.mark.asyncio
async def test_issue_2660_live_name_wins_over_archive(client_ctx):
    app, db, sm, data_dir = client_ctx
    await _seed(db, _SID, 100, deleted=False)
    _archive(data_dir, _SID, "20260101_000000_000000", state={"name": "Archived"})
    info = MagicMock()
    info.name = "Live"
    info.is_minion = False
    info.parent_overseer_id = None
    sm.get_session_info = AsyncMock(return_value=info)
    row = (await _usage(app))["rows"][0]
    assert row["session_name"] == "Live" and not row.get("deleted")


@pytest.mark.asyncio
async def test_issue_2660_search_by_archived_name_is_server_name_field(client_ctx):
    """The Analytics search filters `session_name` client-side, so the archived name
    must be what the row carries for the deleted session to be findable."""
    app, db, _sm, data_dir = client_ctx
    await _seed(db, _SID, 100, deleted=True)
    _archive(data_dir, _SID, "20260101_000000_000000", state={"name": "Builder-AG2"})
    rows = (await _usage(app))["rows"]
    assert [r for r in rows if "builder-ag2" in (r["session_name"] or "").lower()]


# --------------------------------------------------------------------------- audit


@pytest.mark.asyncio
async def test_issue_2660_audit_rows_use_archived_names(tmp_path):
    db = AnalyticsDB(tmp_path / "audit.db")
    await db.initialize()
    live = MagicMock()
    live.name = "LiveOne"
    sm = MagicMock()
    sm.data_dir = tmp_path
    sm._active_sessions = {"live": live}
    _archive(tmp_path, _SID, "20260101_000000_000000", state={"name": "Gone-Builder"})
    now = time.time()
    for sid, turn in ((_SID, "t1"), ("live", "t2"), ("nope", "t3")):
        await db.execute_write(
            "INSERT INTO audit_events (timestamp, source_ts, session_id, project_id, legion_id,"
            " turn_id, event_type, tool_name, status, summary, message_id, extra_json)"
            " VALUES (?, NULL, ?, 'p', NULL, ?, 'tool_call', 'Edit', 'ok', 's', NULL, NULL)",
            (now, sid, turn),
        )
    qs = AuditQueryService(db, sm)
    ev = {e["session_id"]: e for e in (await qs.query_events(since=now - 60))["events"]}
    assert ev[_SID]["session_name"] == "Gone-Builder" and ev[_SID]["session_deleted"] is True
    assert ev["live"]["session_name"] == "LiveOne" and ev["live"]["session_deleted"] is False
    assert ev["nope"]["session_name"] is None and ev["nope"]["session_deleted"] is False
    turns = {t["session_id"]: t for t in (await qs.query_turns(since=now - 60))["turns"]}
    assert turns[_SID]["session_name"] == "Gone-Builder" and turns[_SID]["session_deleted"] is True
    await db.close()


def test_incomplete_newest_archive_is_not_cached(tmp_path):
    _archive(tmp_path, _SID, "20260101_000000_000000", state={"name": "Older"})
    newest = _archive(tmp_path, _SID, "20260201_000000_000000")  # files not copied yet
    idx = _index(tmp_path)
    assert idx.lookup_many([_SID])[_SID].name == "Older"
    (newest / "state.json").write_text(json.dumps({"name": "Newest"}))
    assert idx.lookup_many([_SID])[_SID].name == "Newest"
