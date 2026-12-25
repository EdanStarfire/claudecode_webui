"""Stints API: resets, runs and run numbers (issue #2537)."""
import json
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from backend.analytics import stints_query
from backend.analytics.database import AnalyticsDB
from backend.routers.portfolio import build_router
from backend.session_lifecycle import SessionState

INSERT = (
    "INSERT INTO audit_events (timestamp, source_ts, session_id, project_id, legion_id, "
    "turn_id, event_type, tool_name, status, summary, message_id, extra_json) "
    "VALUES (?, NULL, ?, 'p1', NULL, NULL, ?, NULL, ?, NULL, NULL, ?)"
)
T0 = 1_766_000_000.0
H = 3600.0


def lc(sid, ts, state, proc=False):
    return (ts, sid, "lifecycle", state,
            json.dumps({"state": state, "is_processing": proc}, separators=(",", ":")))


def rs(sid, ts, source="owner", kind="reset"):
    extra = None if source is None else json.dumps({"kind": kind, "source": source})
    return (ts, sid, "reset", kind, extra)


def session(sid, project="p1", state=SessionState.TERMINATED):
    dt = datetime.fromtimestamp(T0 - 1000, UTC)
    return SimpleNamespace(session_id=sid, project_id=project, state=state, is_processing=False,
                           created_at=dt, updated_at=dt, last_activity_at=None)


@pytest.fixture
async def env(tmp_path):
    db = AnalyticsDB(tmp_path / "a.db")
    await db.initialize()
    sm = MagicMock()
    sm._active_sessions = {"s1": session("s1")}
    webui = MagicMock()
    webui.analytics_db = db
    webui.service.get_session_manager = MagicMock(return_value=sm)
    app = FastAPI()
    app.include_router(build_router(webui))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as client:
        yield SimpleNamespace(db=db, sm=sm, client=client)
    await db.close()


async def fetch(env, since=T0, until=T0 + 100 * H, **kw):
    r = await env.client.get("/api/portfolio/stints", params={"since": since, "until": until, **kw})
    assert r.status_code == 200, r.text
    return r.json()


def sess(body, sid="s1"):
    return next(s for s in body["sessions"] if s["session_id"] == sid)


async def seed(env, rows):
    await env.db.execute_write_many(INSERT, rows)


@pytest.mark.asyncio
async def test_never_reset_session_is_run_one(env):
    await seed(env, [lc("s1", T0 + 10, "active", True), lc("s1", T0 + 20, "active")])
    s = sess(await fetch(env))
    assert s["resets"] == [] and s["reset_count"] == 0 and s["run"] == 1
    assert s["resets_truncated"] is False
    assert s["run_started_at"] == s["first_seen_at"] == T0 + 10


@pytest.mark.asyncio
async def test_owner_reset_is_a_boundary_with_its_run_number(env):
    await seed(env, [lc("s1", T0 + 10, "active", True), rs("s1", T0 + 50)])
    s = sess(await fetch(env))
    assert s["resets"] == [
        {"at": T0 + 50, "kind": "reset", "source": "owner", "boundary": True, "run": 2}]
    assert (s["reset_count"], s["run"], s["run_started_at"]) == (1, 2, T0 + 50)


@pytest.mark.asyncio
async def test_automated_resets_are_ticks_only_never_runs(env):
    await seed(env, [rs("s1", T0 + 10, "queue"), rs("s1", T0 + 20, "owner"),
                     rs("s1", T0 + 30, "clear", "clear"), rs("s1", T0 + 40, "owner"),
                     rs("s1", T0 + 50, "queue")])
    s = sess(await fetch(env))
    assert [(r["source"], r["boundary"], r["run"]) for r in s["resets"]] == [
        ("queue", False, None), ("owner", True, 2), ("clear", False, None),
        ("owner", True, 3), ("queue", False, None)]
    assert (s["reset_count"], s["run"], s["run_started_at"]) == (2, 3, T0 + 40)


@pytest.mark.asyncio
async def test_a_scheduled_session_with_only_automated_resets_has_no_runs(env):
    await seed(env, [rs("s1", T0 + k * H, "queue") for k in range(1, 30)])
    s = sess(await fetch(env))
    assert s["reset_count"] == 0 and s["run"] == 1
    assert len(s["resets"]) == 29 and not any(r["boundary"] for r in s["resets"])
    assert s["run_started_at"] == s["created_at"]  # nothing seen: falls back to created_at


@pytest.mark.asyncio
async def test_the_boundary_rule_is_one_constant(env, monkeypatch):
    await seed(env, [rs("s1", T0 + 10, "queue"), rs("s1", T0 + 20, "owner")])
    monkeypatch.setattr(stints_query, "AUTOMATED_RESET_SOURCES", frozenset())  # D1-A
    s = sess(await fetch(env))
    assert [r["run"] for r in s["resets"]] == [2, 3] and s["reset_count"] == 2


@pytest.mark.asyncio
async def test_a_row_without_a_source_counts_as_owner(env):
    await seed(env, [rs("s1", T0 + 10, None)])
    s = sess(await fetch(env))
    assert s["resets"][0]["source"] == "owner" and s["resets"][0]["boundary"] is True


@pytest.mark.asyncio
async def test_window_lists_only_in_window_resets_but_numbers_stay_exact(env):
    await seed(env, [rs("s1", T0 - 5 * H), rs("s1", T0 + 2 * H), rs("s1", T0 + 4 * H),
                     rs("s1", T0 + 50 * H)])
    s = sess(await fetch(env, since=T0, until=T0 + 10 * H))
    assert [(r["at"], r["run"]) for r in s["resets"]] == [(T0 + 2 * H, 3), (T0 + 4 * H, 4)]
    assert (s["reset_count"], s["run"], s["run_started_at"]) == (4, 5, T0 + 50 * H)


@pytest.mark.asyncio
async def test_resets_are_capped_to_the_newest_with_a_truncation_flag(env, monkeypatch):
    monkeypatch.setattr(stints_query, "MAX_RESETS_PER_SESSION", 3)
    await seed(env, [rs("s1", T0 + k * H) for k in range(1, 6)])
    body = await fetch(env)
    s = sess(body)
    assert s["resets_truncated"] is True
    assert [(r["at"], r["run"]) for r in s["resets"]] == [
        (T0 + 3 * H, 4), (T0 + 4 * H, 5), (T0 + 5 * H, 6)]
    assert s["reset_count"] == 5
    assert body["limits"]["max_resets_per_session"] == 3


def test_default_cap_is_200():
    assert stints_query.MAX_RESETS_PER_SESSION == 200


@pytest.mark.asyncio
async def test_runs_current_clips_stints_and_skips_earlier_rows(env):
    await seed(env, [
        lc("s1", T0 + 1 * H, "active", True), lc("s1", T0 + 2 * H, "terminated"),
        rs("s1", T0 + 3 * H),
        lc("s1", T0 + 4 * H, "active", True), lc("s1", T0 + 5 * H, "terminated"),
    ])
    allruns = sess(await fetch(env))
    assert len(allruns["stints"]) == 2
    cur = sess(await fetch(env, runs="current"))
    assert [(x["start"], x["end"]) for x in cur["stints"]] == [(T0 + 4 * H, T0 + 5 * H)]
    assert cur["run"] == 2 and cur["resets"][0]["run"] == 2  # resets come back whatever `runs` is


@pytest.mark.asyncio
async def test_runs_current_reads_no_row_before_the_boundary(env, monkeypatch):
    await seed(env, [lc("s1", T0 + 1 * H, "active", True), rs("s1", T0 + 3 * H),
                     lc("s1", T0 + 4 * H, "active", True)])
    seen = []
    orig = stints_query.StintsQueryService._window_pages

    async def spy(self, sid, since, until):
        seen.append(since)
        async for page in orig(self, sid, since, until):
            yield page
    monkeypatch.setattr(stints_query.StintsQueryService, "_window_pages", spy)
    await fetch(env, runs="current")
    assert seen == [T0 + 3 * H]


@pytest.mark.asyncio
async def test_runs_current_without_a_boundary_equals_all(env):
    await seed(env, [lc("s1", T0 + H, "active", True), lc("s1", T0 + 2 * H, "active"),
                     rs("s1", T0 + 3 * H, "queue")])
    assert sess(await fetch(env, runs="current"))["stints"] == sess(await fetch(env))["stints"]


@pytest.mark.asyncio
async def test_runs_current_combines_with_resolution(env):
    rows = [rs("s1", T0 + 100)]
    for k in range(10):
        rows += [lc("s1", T0 + 200 + 30 * k, "active", True), lc("s1", T0 + 210 + 30 * k, "active")]
    await seed(env, rows)
    s = sess(await fetch(env, runs="current", resolution_ms=30_000))
    assert len(s["stints"]) == 1 and s["stints"][0]["count"] == 10


@pytest.mark.asyncio
async def test_session_id_filter_and_invalid_runs(env):
    env.sm._active_sessions["s2"] = session("s2")
    body = await fetch(env, session_id="s2")
    assert [s["session_id"] for s in body["sessions"]] == ["s2"]
    assert (await fetch(env, session_id="nope"))["sessions"] == []
    r = await env.client.get("/api/portfolio/stints",
                             params={"since": T0, "until": T0 + 1, "runs": "bogus"})
    assert r.status_code == 400 and r.json()["detail"]["code"] == "invalid_runs"
    assert (await fetch(env))["runs"] == "all"


@pytest.mark.asyncio
async def test_reset_rows_are_not_lifecycle_rows(env, monkeypatch):
    monkeypatch.setattr(stints_query, "MAX_ROWS", 3)
    await seed(env, [lc("s1", T0 + 10, "active", True), lc("s1", T0 + 15, "active")]
                     + [rs("s1", T0 + 20 + k) for k in range(10)])
    assert len(sess(await fetch(env))["stints"]) == 1  # 10 reset rows do not count toward max_rows
