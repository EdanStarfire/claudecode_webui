"""Performance of GET /api/portfolio/stints (issue #2430, T9)."""
import json
import random
import statistics
import time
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
PERF_BUDGET_SECONDS = 0.8
DAY = 86400.0
NOW = 1_766_000_000.0


def _session(sid):
    dt = datetime.fromtimestamp(NOW - 20 * DAY, UTC)
    return SimpleNamespace(
        session_id=sid, project_id="p1", state=SessionState.TERMINATED, is_processing=False,
        created_at=dt, updated_at=dt, last_activity_at=None,
    )


async def _client(db, sessions):
    sm = MagicMock()
    sm._active_sessions = {s.session_id: s for s in sessions}
    webui = MagicMock()
    webui.analytics_db = db
    webui.service.get_session_manager = MagicMock(return_value=sm)
    app = FastAPI()
    app.include_router(build_router(webui))
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://t")


@pytest.mark.asyncio
async def test_perf_100_sessions_14_days(tmp_path, capsys, monkeypatch):
    # 40 lifecycle rows/session/day alternating idle/processing is 28k stints, above the
    # 20k response cap; lift the cap so the read/build cost of the worst case is measured.
    monkeypatch.setattr(stints_query, "MAX_STINTS", 10**6)
    rng = random.Random(7)
    db = AnalyticsDB(tmp_path / "perf.db")
    await db.initialize()
    sessions = [_session(f"s{i:03d}") for i in range(100)]
    rows = []
    for s in sessions:
        for d in range(14):
            base = NOW - (14 - d) * DAY
            for k in range(40):
                proc = k % 2 == 0
                st = "active"
                rows.append((base + k * 2000 + rng.random(), s.session_id, "lifecycle", st,
                             json.dumps({"state": st, "is_processing": proc},
                                        separators=(",", ":"))))
            for k in range(100):
                rows.append((base + k * 800 + rng.random(), s.session_id, "tool_call",
                             "started", None))
    await db.execute_write_many(INSERT, rows)
    await db.execute_write("ANALYZE")
    total = await db.execute_scalar("SELECT COUNT(*) FROM audit_events")
    lifecycle = await db.execute_scalar(
        "SELECT COUNT(*) FROM audit_events WHERE event_type='lifecycle'")

    client = await _client(db, sessions)
    times = []
    async with client:
        for _ in range(7):
            t = time.perf_counter()
            r = await client.get("/api/portfolio/stints",
                                 params={"since": NOW - 14 * DAY, "until": NOW})
            times.append(time.perf_counter() - t)
            assert r.status_code == 200, r.text
    n_stints = sum(len(s["stints"]) for s in r.json()["sessions"])
    with capsys.disabled():
        print(f"\nPERF 100x14d rows={total} lifecycle={lifecycle} stints={n_stints} "
              f"min={min(times):.3f}s median={statistics.median(times):.3f}s "
              f"max={max(times):.3f}s")
    # Load-tolerant (issue #2455): the fastest of 7 runs is the least disturbed by a busy host.
    # Unloaded min is ~0.3 s, so 0.8 s leaves ~2.5x headroom for load while a real 3x
    # regression (~0.95 s min) still fails; a median under load reached 1.06 s once.
    assert min(times) < PERF_BUDGET_SECONDS
    await db.close()


@pytest.mark.asyncio
async def test_perf_pathological_session_without_lifecycle_rows(tmp_path, capsys):
    db = AnalyticsDB(tmp_path / "patho.db")
    await db.initialize()
    s = _session("big")
    await db.execute_write_many(INSERT, [
        (NOW - 30 * DAY + i, "big", "tool_call", "started", None) for i in range(50_000)
    ])
    # other sessions' lifecycle rows, newer than anything of "big" (the walk an index on
    # event_type alone would have to make for each edge lookup)
    await db.execute_write_many(INSERT, [
        (NOW - 29 * DAY + i, f"o{i % 50}", "lifecycle", "paused",
         '{"state":"paused","is_processing":false}') for i in range(100_000)
    ])
    await db.execute_write("ANALYZE")
    client = await _client(db, [s])
    async with client:
        t = time.perf_counter()
        r = await client.get("/api/portfolio/stints",
                             params={"since": NOW - DAY, "until": NOW})
        elapsed = time.perf_counter() - t
    assert r.status_code == 200
    with capsys.disabled():
        print(f"\nPERF pathological 1 session x 50k non-lifecycle rows, 100k foreign lifecycle rows: {elapsed * 1000:.1f} ms")
    assert elapsed < 1.0
    await db.close()
