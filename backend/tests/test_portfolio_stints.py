"""Tests for GET /api/portfolio/stints (issue #2430)."""
import json
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from backend.analytics import stints_query
from backend.analytics.database import AnalyticsDB
from backend.analytics.stints_query import LifecycleRow, build_session_stints
from backend.routers.portfolio import build_router
from backend.session_lifecycle import SessionState

INSERT = (
    "INSERT INTO audit_events (timestamp, source_ts, session_id, project_id, legion_id, "
    "turn_id, event_type, tool_name, status, summary, message_id, extra_json) "
    "VALUES (?, NULL, ?, ?, NULL, NULL, ?, NULL, ?, NULL, NULL, ?)"
)
T0 = 1_766_000_000.0


def lc(sid, ts, state, proc=False, project="p1"):
    return (ts, sid, project, "lifecycle", state,
            json.dumps({"state": state, "is_processing": proc}, separators=(",", ":")))


def make_session(sid, project="p1", state=SessionState.ACTIVE, proc=False, created=T0 - 1000,
                 updated=None, last_activity=None):
    ts = lambda v: None if v is None else datetime.fromtimestamp(v, UTC)  # noqa: E731
    return SimpleNamespace(
        session_id=sid, project_id=project, state=state, is_processing=proc,
        created_at=ts(created), updated_at=ts(updated if updated is not None else created),
        last_activity_at=ts(last_activity),
    )


@pytest.fixture
async def env(tmp_path):
    db = AnalyticsDB(tmp_path / "a.db")
    await db.initialize()
    sm = MagicMock()
    sm._active_sessions = {}
    webui = MagicMock()
    webui.analytics_db = db
    webui.service.get_session_manager = MagicMock(return_value=sm)
    app = FastAPI()
    app.include_router(build_router(webui))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as client:
        yield SimpleNamespace(db=db, sm=sm, webui=webui, client=client)
    await db.close()


async def seed(db, rows):
    await db.execute_write_many(INSERT, rows)


def add(env, *sessions):
    for s in sessions:
        env.sm._active_sessions[s.session_id] = s


async def get(env, since, until, **kw):
    return await env.client.get(
        "/api/portfolio/stints", params={"since": since, "until": until, **kw}
    )


def stints(resp, sid="s1"):
    return next(s for s in resp.json()["sessions"] if s["session_id"] == sid)["stints"]


@pytest.mark.asyncio
async def test_t1_basic_boundaries_merge_and_terminated_gap(env):
    add(env, make_session("s1", state=SessionState.TERMINATED))
    await seed(env.db, [
        lc("s1", T0 + 10, "active", True),
        lc("s1", T0 + 20, "active", True),   # repeat after restart: merged
        lc("s1", T0 + 30, "active", False),  # idle: no stint
        lc("s1", T0 + 40, "paused"),
        lc("s1", T0 + 50, "paused", True),   # same type: merged
        lc("s1", T0 + 60, "active", True),
        lc("s1", T0 + 70, "error"),
        lc("s1", T0 + 80, "terminated"),
        lc("s1", T0 + 90, "created"),
        lc("s1", T0 + 100, "starting"),
    ])
    r = await get(env, T0, T0 + 200)
    assert r.status_code == 200
    assert stints(r) == [
        {"type": "processing", "start": T0 + 10, "end": T0 + 30},
        {"type": "paused", "start": T0 + 40, "end": T0 + 60},
        {"type": "processing", "start": T0 + 60, "end": T0 + 70},
        {"type": "error", "start": T0 + 70, "end": T0 + 80},
    ]
    body = r.json()
    assert body["limits"]["max_window_days"] == 90


@pytest.mark.asyncio
async def test_t2_open_and_stale(env):
    add(env,
        make_session("live", state=SessionState.ACTIVE, proc=True),
        make_session("stale", state=SessionState.TERMINATED, updated=T0 + 500))
    await seed(env.db, [
        lc("live", T0 + 10, "active", True),
        lc("stale", T0 + 10, "active", True),
    ])
    r = await get(env, T0, T0 + 1000)
    body = r.json()
    assert body["server_time"] > T0
    assert stints(r, "live") == [{"type": "processing", "start": T0 + 10, "end": None}]
    assert stints(r, "stale") == [
        {"type": "processing", "start": T0 + 10, "end": T0 + 500, "end_inferred": True}
    ]


@pytest.mark.asyncio
async def test_t3_edges_returned_whole(env):
    add(env, make_session("s1", state=SessionState.TERMINATED))
    await seed(env.db, [
        lc("s1", T0 - 500, "active", True),   # crosses since
        lc("s1", T0 + 100, "active", False),
        lc("s1", T0 + 400, "paused"),         # crosses until
        lc("s1", T0 + 900, "active", False),
        lc("s1", T0 - 900, "error"),          # ends at T0-500: wholly outside
    ])
    r = await get(env, T0, T0 + 500)
    assert stints(r) == [
        {"type": "processing", "start": T0 - 500, "end": T0 + 100},
        {"type": "paused", "start": T0 + 400, "end": T0 + 900},
    ]


@pytest.mark.asyncio
async def test_t3_stint_ending_exactly_at_since_excluded(env):
    add(env, make_session("s1", state=SessionState.TERMINATED))
    await seed(env.db, [lc("s1", T0 - 100, "paused"), lc("s1", T0, "active", False)])
    assert stints(await get(env, T0, T0 + 10)) == []


@pytest.mark.asyncio
async def test_t4_no_rows_and_history_before_window(env):
    add(env,
        make_session("none", created=T0 - 50),
        make_session("old", state=SessionState.TERMINATED, created=T0 - 5000))
    await seed(env.db, [lc("old", T0 - 4000, "created"), lc("old", T0 - 3000, "terminated")])
    r = await get(env, T0, T0 + 10)
    none = next(s for s in r.json()["sessions"] if s["session_id"] == "none")
    assert none["has_lifecycle_rows"] is False
    assert none["first_seen_at"] == none["created_at"] == T0 - 50
    assert none["stints"] == []
    old = next(s for s in r.json()["sessions"] if s["session_id"] == "old")
    assert old["has_lifecycle_rows"] is True
    assert old["first_seen_at"] == T0 - 4000
    assert old["stints"] == []
    assert [s["session_id"] for s in r.json()["sessions"]] == ["old", "none"]  # by created_at


@pytest.mark.asyncio
@pytest.mark.parametrize("since,until,code,status", [
    (T0, T0 + 91 * 86400, "window_too_large", 400),
    (T0 + 10, T0, "invalid_window", 400),
    (T0, T0, "invalid_window", 400),
    ("abc", T0, "invalid_time", 400),
    (T0, "2026-12-01T00:00:00", "invalid_time", 400),
    ("nan", T0, "invalid_time", 400),
    (T0, "inf", "invalid_time", 400),
])
async def test_t5_validation(env, since, until, code, status):
    r = await get(env, since, until)
    assert r.status_code == status
    assert r.json()["detail"]["code"] == code


@pytest.mark.asyncio
async def test_t5_missing_params_and_boundary_ok(env):
    r = await env.client.get("/api/portfolio/stints", params={"since": T0})
    assert r.status_code == 400 and r.json()["detail"]["code"] == "invalid_time"
    assert (await get(env, T0, T0 + 90 * 86400)).status_code == 200
    r = await get(env, "2026-12-01T00:00:00Z", "2026-12-02T00:00:00+02:00")
    assert r.status_code == 200


@pytest.mark.asyncio
async def test_t6_project_filter(env):
    add(env, make_session("a", project="p1"), make_session("b", project="p2"))
    r = await get(env, T0, T0 + 10, project_id="p2")
    assert [s["session_id"] for s in r.json()["sessions"]] == ["b"]
    r = await get(env, T0, T0 + 10, project_id="nope")
    assert r.status_code == 200 and r.json()["sessions"] == []


@pytest.mark.asyncio
async def test_t7_deleted_session_not_returned_and_no_writes(env):
    add(env, make_session("s1"))
    await seed(env.db, [lc("gone", T0 + 1, "active", True), lc("s1", T0 + 1, "paused")])
    before = await env.db.execute_scalar("SELECT COUNT(*) FROM audit_events")
    r = await get(env, T0, T0 + 10)
    assert [s["session_id"] for s in r.json()["sessions"]] == ["s1"]
    assert await env.db.execute_scalar("SELECT COUNT(*) FROM audit_events") == before


@pytest.mark.asyncio
async def test_t8_unavailable(env, monkeypatch):
    env.webui.analytics_db = None
    r = await get(env, T0, T0 + 10)
    assert r.status_code == 503 and r.json()["detail"]["code"] == "audit_unavailable"
    env.webui.analytics_db = env.db
    env.db._initialized = False
    assert (await get(env, T0, T0 + 10)).status_code == 503
    env.db._initialized = True

    import sqlite3

    async def boom(*a, **k):
        raise sqlite3.OperationalError("disk I/O error")

    monkeypatch.setattr(env.db, "execute_read", boom)
    add(env, make_session("s1"))
    r = await get(env, T0, T0 + 10)
    assert r.status_code == 503 and "sessions" not in r.json()


@pytest.mark.asyncio
async def test_duplicate_timestamps_use_later_id(env):
    add(env, make_session("s1", state=SessionState.TERMINATED))
    await seed(env.db, [
        lc("s1", T0 + 10, "paused"),
        lc("s1", T0 + 10, "active", True),   # later id wins
        lc("s1", T0 + 20, "active", False),
    ])
    assert stints(await get(env, T0, T0 + 100)) == [
        {"type": "processing", "start": T0 + 10, "end": T0 + 20}
    ]


@pytest.mark.asyncio
async def test_duplicate_timestamp_at_prior_edge(env):
    add(env, make_session("s1", state=SessionState.TERMINATED))
    await seed(env.db, [
        lc("s1", T0 - 10, "active", False),
        lc("s1", T0 - 10, "paused"),   # later id wins at the edge
        lc("s1", T0 + 10, "active", False),
    ])
    assert stints(await get(env, T0, T0 + 100)) == [
        {"type": "paused", "start": T0 - 10, "end": T0 + 10}
    ]


@pytest.mark.asyncio
async def test_out_of_order_ids_and_malformed_extra(env):
    add(env, make_session("s1", state=SessionState.TERMINATED))
    bad = (T0 + 5, "s1", "p1", "lifecycle", "active", "{not json")
    await seed(env.db, [
        lc("s1", T0 + 30, "active", False),
        lc("s1", T0 + 10, "paused"),
        bad,
    ])
    assert stints(await get(env, T0, T0 + 100)) == [
        {"type": "paused", "start": T0 + 10, "end": T0 + 30}
    ]


@pytest.mark.asyncio
async def test_rapid_restarts_all_returned(env):
    add(env, make_session("s1", state=SessionState.TERMINATED))
    rows = []
    for i in range(200):
        rows.append(lc("s1", T0 + i * 2, "error"))
        rows.append(lc("s1", T0 + i * 2 + 1, "terminated"))
    await seed(env.db, rows)
    assert len(stints(await get(env, T0, T0 + 1000))) == 200


@pytest.mark.asyncio
async def test_non_lifecycle_rows_ignored(env):
    add(env, make_session("s1", state=SessionState.TERMINATED))
    await seed(env.db, [
        (T0 + 5, "s1", "p1", "tool_call", "paused", None),
        lc("s1", T0 + 10, "paused"),
        lc("s1", T0 + 20, "terminated"),
    ])
    assert stints(await get(env, T0, T0 + 100)) == [
        {"type": "paused", "start": T0 + 10, "end": T0 + 20}
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("const,seed_n,limit", [
    ("MAX_ROWS", 5, "rows"), ("MAX_STINTS", 5, "stints"), ("MAX_SESSIONS", 0, "sessions"),
])
async def test_size_caps_reject_never_truncate(env, monkeypatch, const, seed_n, limit):
    monkeypatch.setattr(stints_query, const, 3)
    add(env, make_session("s1", state=SessionState.TERMINATED),
        make_session("s2", state=SessionState.TERMINATED),
        make_session("s3", state=SessionState.TERMINATED),
        make_session("s4", state=SessionState.TERMINATED))
    rows = []
    for i in range(seed_n):
        rows.append(lc("s1", T0 + i * 2 + 1, "paused"))
        rows.append(lc("s1", T0 + i * 2 + 2, "terminated"))
    await seed(env.db, rows)
    r = await get(env, T0, T0 + 100)
    assert r.status_code == 413
    d = r.json()["detail"]
    assert d["code"] == "response_too_large" and d["limit"] == limit and d["max"] == 3
    assert "sessions" not in r.json()


@pytest.mark.asyncio
async def test_query_plan_uses_indexes(env):
    plans = []
    for sql, params in [
        ("SELECT id FROM audit_events WHERE event_type='lifecycle' AND session_id IN (?,?) "
         "AND timestamp >= ? AND timestamp <= ?", ["a", "b", 0, 1]),
        ("SELECT id FROM audit_events WHERE session_id=? AND event_type='lifecycle' AND "
         "timestamp = (SELECT MAX(timestamp) FROM audit_events WHERE session_id=? AND "
         "event_type='lifecycle' AND timestamp < ?)", ["a", "a", 1]),
        ("SELECT MIN(timestamp) FROM audit_events WHERE session_id=? AND "
         "event_type='lifecycle'", ["a"]),
    ]:
        rows = await env.db.execute_read("EXPLAIN QUERY PLAN " + sql, params)
        plans.append(" | ".join(r["detail"] for r in rows))
    assert "idx_audit_session_type_ts" in plans[1] and "idx_audit_session_type_ts" in plans[2]
    for plan in plans:
        assert "USING" in plan and "idx_audit" in plan
        assert "SCAN audit_events" not in plan.replace("USING", "")
        assert not any(
            seg.strip().startswith("SCAN audit_events") and "USING" not in seg
            for seg in plan.split("|")
        )


def _r(ts, state, proc=False, i=None):
    return LifecycleRow(ts, i if i is not None else int(ts * 10), state, proc)


def test_builder_pure_clock_step_never_negative():
    rows = [_r(100, "paused", i=1), _r(50, "active", True, i=2), _r(200, "active", False, i=3)]
    out = build_session_stints(rows, 0, 1000, None, None)
    assert all(s["end"] is None or s["end"] > s["start"] for s in out)


def test_builder_stale_inferred_never_before_start():
    out = build_session_stints([_r(100, "paused")], 0, 1000, None, 50)
    assert out == []


@pytest.mark.asyncio
async def test_live_state_without_matching_row_is_open_stint(env):
    # processing began before processing flips were audited: last row is active/idle
    add(env,
        make_session("a", state=SessionState.ACTIVE, proc=True, updated=T0 + 50),
        make_session("b", state=SessionState.PAUSED, updated=T0 + 70))
    await seed(env.db, [lc("a", T0 + 10, "active", False)])
    r = await get(env, T0, T0 + 1000)
    assert stints(r, "a") == [{"type": "processing", "start": T0 + 50, "end": None}]
    assert stints(r, "b") == [{"type": "paused", "start": T0 + 70, "end": None}]


@pytest.mark.asyncio
async def test_live_mismatch_closes_old_stint_and_opens_new(env):
    add(env, make_session("a", state=SessionState.PAUSED, updated=T0 + 50))
    await seed(env.db, [lc("a", T0 + 10, "active", True)])
    assert stints(await get(env, T0, T0 + 1000), "a") == [
        {"type": "processing", "start": T0 + 10, "end": T0 + 50, "end_inferred": True},
        {"type": "paused", "start": T0 + 50, "end": None},
    ]


@pytest.mark.asyncio
async def test_live_stint_not_invented_before_next_row(env):
    # a row after `until` exists: the window is historical, no live synthesis
    add(env, make_session("a", state=SessionState.PAUSED, updated=T0 + 500))
    await seed(env.db, [lc("a", T0 + 10, "active", False), lc("a", T0 + 200, "paused")])
    assert stints(await get(env, T0, T0 + 100), "a") == []
