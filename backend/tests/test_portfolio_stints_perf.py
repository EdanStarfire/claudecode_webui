"""Performance of GET /api/portfolio/stints (issue #2430, T9)."""
import json
import random
import statistics
import time
import tracemalloc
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


# ---- Issue #2546: server-side merge by resolution, streaming build -------------------------

HOUR = 3600.0
RES_2H = 7_200_000
RES_30M = 1_800_000
S1_BUDGET_SECONDS = 0.1
S2_BUDGET_SECONDS = 1.5
S3_BUDGET_SECONDS = 5.0


def _hourly_rows(sid, days=90, offset=0.0):
    rows = []
    end = NOW - 60
    t = end - days * DAY + offset
    while t < end - HOUR:
        rows.append((t, sid, "lifecycle", "active",
                     '{"state":"active","is_processing":true}'))
        rows.append((t + 600, sid, "lifecycle", "active",
                     '{"state":"active","is_processing":false}'))
        t += HOUR
    return rows


async def _seed(db, rows):
    await db.execute_write_many(INSERT, rows)
    await db.execute_write("ANALYZE")


async def _timed_get(client, runs, **params):
    times = []
    r = None
    for _ in range(runs):
        t = time.perf_counter()
        r = await client.get("/api/portfolio/stints", params=params)
        times.append(time.perf_counter() - t)
    return r, times


async def _legacy_query(db, ids, since, until):
    """The pre-#2546 shape: every window row of an id chunk held in lists, then built."""
    window = {}
    for i in range(0, len(ids), 400):
        chunk = ids[i:i + 400]
        marks = ",".join("?" for _ in chunk)
        got = await db.execute_read(
            "SELECT id, session_id, timestamp, status, extra_json FROM audit_events "
            f"WHERE event_type='lifecycle' AND session_id IN ({marks}) "
            "AND timestamp >= ? AND timestamp <= ?", [*chunk, since, until])
        for row in got:
            window.setdefault(row["session_id"], []).append(
                stints_query.LifecycleRow.from_db(row))
    return {sid: stints_query.build_session_stints(rows, since, until, None, None)
            for sid, rows in window.items()}


@pytest.mark.asyncio
async def test_perf_s1_one_session_90_days_hourly(tmp_path, capsys):
    db = AnalyticsDB(tmp_path / "s1.db")
    await db.initialize()
    s = _session("s1")
    await _seed(db, _hourly_rows("s1"))
    client = await _client(db, [s])
    since, until = NOW - 90 * DAY, NOW
    async with client:
        exact, t_exact = await _timed_get(client, 5, since=since, until=until)
        merged, t_merged = await _timed_get(
            client, 5, since=since, until=until, resolution_ms=RES_2H)
        zoom, _ = await _timed_get(client, 1, since=since, until=until, resolution_ms=RES_30M)
    n_exact = len(exact.json()["sessions"][0]["stints"])
    assert n_exact > 2100
    assert len(merged.json()["sessions"][0]["stints"]) == 1
    assert zoom.status_code == 200
    ratio = len(merged.content) / len(exact.content)
    with capsys.disabled():
        print(f"\nPERF S1 90d hourly rows={2 * n_exact} stints exact={n_exact} merged=1 "
              f"bytes exact={len(exact.content)} merged={len(merged.content)} "
              f"median exact={statistics.median(t_exact) * 1000:.1f}ms "
              f"merged={statistics.median(t_merged) * 1000:.1f}ms")
    assert ratio < 0.1
    assert min(t_merged) < S1_BUDGET_SECONDS * 5  # load tolerant; the printed median is the figure
    await db.close()


@pytest.mark.asyncio
async def test_perf_s1_zoom_keeps_gaps_larger_than_resolution(tmp_path):
    db = AnalyticsDB(tmp_path / "s1z.db")
    await db.initialize()
    await _seed(db, _hourly_rows("s1", days=14))
    client = await _client(db, [_session("s1")])
    async with client:
        # stints start every 60 min and last 10 min: the gap is 50 min
        r = await client.get("/api/portfolio/stints", params={
            "since": NOW - 14 * DAY, "until": NOW, "resolution_ms": RES_30M})
    stints = r.json()["sessions"][0]["stints"]
    assert 330 <= len(stints) <= 340
    assert all("merged" not in s for s in stints)
    await db.close()


@pytest.mark.asyncio
async def test_perf_s2_fleet_exact_413_merged_ok_and_memory(tmp_path, capsys):
    db = AnalyticsDB(tmp_path / "s2.db")
    await db.initialize()
    sessions = [_session(f"s{i:02d}") for i in range(40)]
    rows = []
    for i, s in enumerate(sessions):
        rows.extend(_hourly_rows(s.session_id, offset=i * 13.0))
    await _seed(db, rows)
    client = await _client(db, sessions)
    since, until = NOW - 90 * DAY, NOW
    async with client:
        r413 = await client.get("/api/portfolio/stints", params={"since": since, "until": until})
        assert r413.status_code == 413 and r413.json()["detail"]["limit"] == "stints"
        merged, times = await _timed_get(
            client, 5, since=since, until=until, resolution_ms=RES_2H)
        assert merged.status_code == 200
        tracemalloc.start()
        await client.get("/api/portfolio/stints",
                         params={"since": since, "until": until, "resolution_ms": RES_2H})
        peak_stream = tracemalloc.get_traced_memory()[1]
        tracemalloc.stop()
    tracemalloc.start()
    await _legacy_query(db, [s.session_id for s in sessions], since, until)
    peak_legacy = tracemalloc.get_traced_memory()[1]
    tracemalloc.stop()
    with capsys.disabled():
        print(f"\nPERF S2 40 sessions x 90d hourly rows={len(rows)} exact=413 "
              f"merged bytes={len(merged.content)} median={statistics.median(times):.3f}s "
              f"min={min(times):.3f}s tracemalloc peak streaming={peak_stream / 1e6:.1f}MB "
              f"legacy-materialising={peak_legacy / 1e6:.1f}MB")
    assert peak_stream * 3 <= peak_legacy
    assert min(times) < S2_BUDGET_SECONDS * 2.5  # load tolerant; the printed median is the figure
    await db.close()


@pytest.mark.asyncio
async def test_row_pages_use_the_session_index_without_a_full_sort(tmp_path):
    db = AnalyticsDB(tmp_path / "plan.db")
    await db.initialize()
    await _seed(db, _hourly_rows("s1", days=10))
    for sql, params in (
        (stints_query._PAGE_SQL, ["s1", 0.0, NOW, 5000]),
        (stints_query._PAGE_SQL_AFTER, ["s1", 0.0, NOW, 1.0, 1, 5000]),
    ):
        plan = " | ".join(
            str(r["detail"]) for r in await db.execute_read("EXPLAIN QUERY PLAN " + sql, params))
        assert "idx_audit_session_type_ts" in plan, plan
        # only the identical-timestamp tie-break is sorted ("LAST TERM"), never the whole range
        assert "TEMP B-TREE FOR ORDER BY" not in plan, plan
        assert "LAST 2 TERMS" not in plan, plan
    await db.close()


@pytest.mark.slow
@pytest.mark.timeout(300)  # seeding 1M rows + 3 requests exceed the global 30 s
@pytest.mark.asyncio
async def test_soak_one_million_rows_merged(tmp_path, capsys):
    db = AnalyticsDB(tmp_path / "s3.db")
    await db.initialize()
    rng = random.Random(3)
    sessions = [_session(f"k{i:02d}") for i in range(20)]
    rows = []
    for s in sessions:
        t = NOW - 90 * DAY
        for _ in range(50_000):
            t += 20 + rng.random() * 130
            rows.append((t, s.session_id, "lifecycle", "active",
                         '{"state":"active","is_processing":%s}' % (
                             "true" if rng.random() < 0.5 else "false")))
    assert len(rows) == 1_000_000
    await _seed(db, rows)
    client = await _client(db, sessions)
    async with client:
        r, times = await _timed_get(
            client, 3, since=NOW - 90 * DAY, until=NOW, resolution_ms=RES_2H)
    assert r.status_code == 200, r.text
    n = sum(len(s["stints"]) for s in r.json()["sessions"])
    with capsys.disabled():
        print(f"\nPERF S3 rows={len(rows)} merged stints={n} bytes={len(r.content)} "
              f"median={statistics.median(times):.2f}s min={min(times):.2f}s")
    assert statistics.median(times) <= S3_BUDGET_SECONDS * 2  # load tolerant; figure printed
    await db.close()
