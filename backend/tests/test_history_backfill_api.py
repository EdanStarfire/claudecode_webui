"""Portfolio API additions of the history backfill (issue #2437, A7)."""
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from backend.analytics.database import AnalyticsDB
from backend.analytics.history_backfill import store
from backend.analytics.history_backfill.service import HistoryBackfillService
from backend.routers.portfolio import build_router
from backend.tests import history_backfill_support as hb
from backend.tests.test_portfolio_stints import T0, make_session

PRE_CHANGE_SESSION_KEYS = {
    "session_id", "project_id", "created_at", "first_seen_at", "has_lifecycle_rows",
    "last_activity_at", "current_state", "current_is_processing", "stints",
}
PRE_CHANGE_TOP_KEYS = {"server_time", "since", "until", "limits", "sessions"}


async def _nosleep(_s):
    return None


@pytest.fixture
async def env(tmp_path):
    db = AnalyticsDB(tmp_path / "a.db")
    await db.initialize()
    sm = MagicMock()
    sm.sessions_dir = tmp_path / "sessions"
    sm._active_sessions = {}
    webui = MagicMock()
    webui.analytics_db = db
    webui.history_backfill = None
    webui.service.get_session_manager = MagicMock(return_value=sm)
    app = FastAPI()
    app.include_router(build_router(webui))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as client:
        yield SimpleNamespace(db=db, sm=sm, webui=webui, client=client, tmp=tmp_path)
    await db.close()


def stints_req(env):
    return env.client.get("/api/portfolio/stints", params={"since": T0 - 100, "until": T0 + 100})


async def test_additive_fields_and_unchanged_existing_keys_when_backfill_off(env):
    env.sm._active_sessions["s1"] = make_session("s1")
    body = (await stints_req(env)).json()
    assert PRE_CHANGE_TOP_KEYS <= set(body)
    # issue #2546 adds the resolution_ms echo (0 when the request has none), #2537 the runs echo
    assert set(body) - PRE_CHANGE_TOP_KEYS == {"history_rebuild", "resolution_ms", "runs"}
    assert body["resolution_ms"] == 0
    s = body["sessions"][0]
    assert set(s) - PRE_CHANGE_SESSION_KEYS == {
        "history", "resets", "reset_count", "run", "run_started_at", "resets_truncated",
    }  # the last five: issue #2537
    assert s["history"] == {"coverage": "unknown", "covered_from": None}
    assert body["history_rebuild"] == {
        "state": "idle", "sessions_total": 0, "sessions_done": 0, "sessions_unrebuildable": 0,
        "generation": 0,
    }


async def test_light_endpoint_degrades_to_idle(env):
    r = await env.client.get("/api/portfolio/history-rebuild")
    assert r.status_code == 200 and r.json()["history_rebuild"]["state"] == "idle"


async def test_missing_table_degrades_to_unknown_never_503(env):
    env.webui.history_backfill = HistoryBackfillService(env.db, env.sm, sleep=_nosleep)
    env.sm._active_sessions["s1"] = make_session("s1")
    await env.db.execute_write("DROP TABLE history_backfill")
    r = await stints_req(env)
    assert r.status_code == 200
    assert r.json()["sessions"][0]["history"]["coverage"] == "unknown"


async def test_coverage_states_and_progress_with_a_live_service(env):
    svc = HistoryBackfillService(env.db, env.sm, sleep=_nosleep, throttle=0.0)
    env.webui.history_backfill = svc
    env.sm.sessions_dir.mkdir()
    for sid in ("done", "bad", "todo"):
        env.sm._active_sessions[sid] = make_session(sid)
    hb.write_history(env.sm.sessions_dir / "done" / "messages.jsonl",
                     [hb.user(T0), hb.result(T0 + 5)])
    hb.write_history(env.sm.sessions_dir / "bad" / "messages.jsonl",
                     ['{"_type": "user", "type": "user", "timestamp": 1}'])
    hb.write_history(env.sm.sessions_dir / "todo" / "messages.jsonl", [hb.user(T0)])
    await svc._reconcile(initial=True)
    await svc._process_next()
    await svc._process_next()
    body = (await stints_req(env)).json()
    by = {s["session_id"]: s["history"] for s in body["sessions"]}
    assert by["done"] == {"coverage": "complete", "covered_from": pytest.approx(T0)}
    assert by["bad"] == {"coverage": "unrebuildable", "covered_from": None,
                         "reason": "legacy_format"}
    assert by["todo"]["coverage"] == "pending"
    rb = body["history_rebuild"]
    assert rb["state"] == "running" and rb["sessions_total"] == 3 and rb["sessions_done"] == 2
    assert rb["sessions_unrebuildable"] == 1 and rb["generation"] >= 2
    assert (await env.client.get("/api/portfolio/history-rebuild")).json()[
        "history_rebuild"] == body["history_rebuild"]
    # the stints request prioritised the still-pending session (non-blocking)
    assert svc._todo[0] == "todo"


async def test_rebuilding_and_partial_mapping():
    cov = store.Coverage("a", store.RUNNING, scan_offset=10, first_ts=5.0)
    assert store.api_coverage(cov, "a")["coverage"] == "rebuilding"
    assert store.api_coverage(cov, None)["coverage"] == "partial"
    assert store.api_coverage(None, None) == {"coverage": "pending", "covered_from": None}


async def test_force_endpoint_validation_and_errors(env):
    r = await env.client.post("/api/portfolio/history-rebuild", json={"session_id": "x"})
    assert r.status_code == 503
    svc = HistoryBackfillService(env.db, env.sm, sleep=_nosleep)
    env.webui.history_backfill = svc
    assert (await env.client.post(
        "/api/portfolio/history-rebuild", json={"mode": "full"})).status_code == 422
    assert (await env.client.post(
        "/api/portfolio/history-rebuild", json={"session_id": "x", "mode": "bogus"})
    ).status_code == 422
    assert (await env.client.post(
        "/api/portfolio/history-rebuild", json={"session_id": "x", "mode": "full"})
    ).status_code == 404
    env.sm._active_sessions["s1"] = make_session("s1")
    r = await env.client.post("/api/portfolio/history-rebuild",
                              json={"session_id": "s1", "mode": "resume"})
    assert r.status_code == 200 and r.json()["queued"] is True and "s1" in svc._todo
