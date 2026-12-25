"""Server-side stint merging by resolution (issue #2546)."""
import json
import random
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from backend.analytics import stints_query
from backend.analytics.database import AnalyticsDB
from backend.analytics.stints_query import (
    LifecycleRow,
    ResolutionMerger,
    StintStreamBuilder,
    build_session_stints,
    row_type,
)
from backend.routers.portfolio import build_router
from backend.session_lifecycle import SessionState

INSERT = (
    "INSERT INTO audit_events (timestamp, source_ts, session_id, project_id, legion_id, "
    "turn_id, event_type, tool_name, status, summary, message_id, extra_json) "
    "VALUES (?, NULL, ?, ?, NULL, NULL, ?, NULL, ?, NULL, NULL, ?)"
)
T0 = 1_766_000_000.0


def lc(sid, ts, state, proc=False):
    return (ts, sid, "p1", "lifecycle", state,
            json.dumps({"state": state, "is_processing": proc}, separators=(",", ":")))


def session(sid, state=SessionState.TERMINATED, proc=False, updated=None):
    ts = lambda v: datetime.fromtimestamp(v, UTC)  # noqa: E731
    return SimpleNamespace(
        session_id=sid, project_id="p1", state=state, is_processing=proc,
        created_at=ts(T0 - 1000), updated_at=ts(updated if updated is not None else T0 - 1000),
        last_activity_at=None,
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
        yield SimpleNamespace(db=db, sm=sm, client=client)
    await db.close()


async def fetch(env, since=T0, until=T0 + 100_000, **kw):
    return await env.client.get(
        "/api/portfolio/stints", params={"since": since, "until": until, **kw})


def sess_stints(resp, sid="s1"):
    return next(s for s in resp.json()["sessions"] if s["session_id"] == sid)["stints"]


def stint(t, a, b, inferred=False):
    d = {"type": t, "start": a, "end": b}
    if inferred:
        d["end_inferred"] = True
    return d


# ---- ResolutionMerger (pure) ---------------------------------------------------------------

def merge(stints, res):
    m = ResolutionMerger(res)
    for s in stints:
        m.push(s)
    return m.flush()


def test_gap_below_resolution_merges_equal_does_not():
    out = merge([stint("processing", 0, 10), stint("processing", 20, 30)], 11)
    assert out == [{"type": "processing", "start": 0, "end": 30, "merged": True,
                    "count": 2, "total_s": 20}]
    assert merge([stint("processing", 0, 10), stint("processing", 20, 30)], 10) == [
        stint("processing", 0, 10), stint("processing", 20, 30)]


def test_unmerged_stints_pass_through_unchanged():
    src = [stint("processing", 0, 1), stint("paused", 100, 101, inferred=True)]
    out = merge(src, 5)
    assert out == src and out[0] is src[0]


def test_chain_is_single_linkage_and_types_are_independent():
    stints = [
        stint("processing", 0, 10), stint("paused", 12, 14), stint("processing", 15, 20),
        stint("processing", 25, 30),
    ]
    out = merge(stints, 6)
    assert [s["type"] for s in out] == ["processing", "paused"]
    assert out[0]["count"] == 3 and out[0]["total_s"] == 10 + 5 + 5
    assert out[1] == stint("paused", 12, 14)


def test_open_last_member_and_inferred_or():
    out = merge([stint("processing", 0, 10, inferred=True), stint("processing", 12, None)], 5)
    assert out == [{"type": "processing", "start": 0, "end": None, "end_inferred": True,
                    "merged": True, "count": 2, "total_s": 10, "open_start": 12}]


def test_nothing_merges_after_an_open_stint():
    out = merge([stint("processing", 0, None), stint("processing", 1, 2)], 100)
    assert len(out) == 2


def test_zero_resolution_is_exact():
    src = [stint("processing", 0, 10), stint("processing", 10.5, 12)]
    assert merge(src, 0) == src


# ---- builder ---------------------------------------------------------------------------------

def legacy_build(rows, since, until, live_type, inferred_end, live_since=None):
    """Verbatim copy of the pre-#2546 list builder (equivalence oracle)."""
    if not rows and live_type is None:
        return []
    ordered = sorted(rows, key=lambda r: (r.timestamp, r.id))
    rows_u = []
    for r in ordered:
        if rows_u and rows_u[-1].timestamp == r.timestamp:
            rows_u[-1] = r
        else:
            rows_u.append(r)
    last_type = row_type(rows_u[-1].state, rows_u[-1].is_processing) if rows_u else None
    segments = []
    for i, r in enumerate(rows_u):
        t = row_type(r.state, r.is_processing)
        if t is None:
            continue
        seg = {"type": t, "start": r.timestamp}
        if i + 1 < len(rows_u):
            seg["end"] = rows_u[i + 1].timestamp
        elif live_type == t:
            seg["end"] = None
        else:
            end = max(r.timestamp, inferred_end) if inferred_end is not None else r.timestamp
            if end <= r.timestamp:
                continue
            seg["end"] = end
            seg["end_inferred"] = True
        prev = segments[-1] if segments else None
        if prev and prev["type"] == t and prev["end"] == seg["start"]:
            prev["end"] = seg["end"]
            if seg.get("end_inferred"):
                prev["end_inferred"] = True
            continue
        segments.append(seg)
    last_ts = rows_u[-1].timestamp if rows_u else 0.0
    if live_type is not None and live_type != last_type and last_ts <= until:
        start = max(last_ts, live_since) if live_since is not None else last_ts
        if start > 0:
            segments.append({"type": live_type, "start": start, "end": None})
    return [s for s in segments if s["start"] < until and (s["end"] is None or s["end"] > since)]


def random_rows(rng, n):
    states = [("active", True), ("active", False), ("paused", False), ("error", False),
              ("terminated", False), ("created", False)]
    t = T0
    rows = []
    for i in range(n):
        t += rng.choice([0, 0, 1, 5, 30, 600])
        st, proc = rng.choice(states)
        rows.append(LifecycleRow(t, i + 1, st, proc))
    return rows


def test_builder_matches_legacy_on_random_input():
    rng = random.Random(2546)
    for _ in range(400):
        rows = random_rows(rng, rng.randint(0, 25))
        since = T0 + rng.choice([-10, 0, 20, 100])
        until = since + rng.choice([50, 400, 5000])
        live = rng.choice([None, "processing", "paused", "error"])
        inferred = rng.choice([None, T0 + 10, T0 + 9000])
        live_since = rng.choice([None, T0 + 3, T0 + 700])
        shuffled = rows[:]
        rng.shuffle(shuffled)
        want = legacy_build(shuffled, since, until, live, inferred, live_since)
        assert build_session_stints(shuffled, since, until, live, inferred, live_since) == want
        b = StintStreamBuilder(since, until, live, inferred, live_since)
        got = []
        for r in sorted(rows, key=lambda r: (r.timestamp, r.id)):
            got.extend(b.feed(r))
        got.extend(b.finish())
        assert got == want


def client_merge(stints, res):
    """Re-implementation of the frontend ``mergeStints`` rule (gap < res, same type, closed prev)."""
    out, last = [], {}
    for s in sorted(stints, key=lambda s: s["start"]):
        i = last.get(s["type"])
        prev = out[i] if i is not None else None
        if prev is not None and prev["end"] is not None and s["start"] - prev["end"] < res:
            prev["end"] = s["end"]
            prev["count"] += 1
        else:
            last[s["type"]] = len(out)
            out.append({"type": s["type"], "start": s["start"], "end": s["end"], "count": 1})
    return out


def test_merger_equals_client_algorithm_and_is_nested():
    rng = random.Random(7)
    for _ in range(200):
        rows = random_rows(rng, rng.randint(1, 40))
        stints = legacy_build(rows, T0 - 10, T0 + 10**6, rng.choice([None, "processing"]), T0 + 5)
        for res in (3, 30, 700):
            got = [{"type": s["type"], "start": s["start"], "end": s["end"],
                    "count": s.get("count", 1)} for s in merge(stints, res)]
            assert got == sorted(client_merge(stints, res), key=lambda s: s["start"])
        # merging at a then at b >= a equals merging at b
        twice = merge(merge(stints, 30), 700)
        once = merge(stints, 700)
        assert [(s["type"], s["start"], s["end"]) for s in twice] == [
            (s["type"], s["start"], s["end"]) for s in once]


# ---- endpoint ----------------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_endpoint_resolution_merges_and_echoes(env):
    env.sm._active_sessions["s1"] = session("s1")
    rows = []
    for k in range(10):  # 10 s processing, 20 s idle
        rows += [lc("s1", T0 + 30 * k, "active", True), lc("s1", T0 + 30 * k + 10, "active")]
    await env.db.execute_write_many(INSERT, rows)
    exact = await fetch(env)
    assert exact.json()["resolution_ms"] == 0
    assert len(sess_stints(exact)) == 10
    merged = await fetch(env, resolution_ms=30_000)
    body = merged.json()
    assert body["resolution_ms"] == 30_000
    assert body["limits"]["max_rows_merged"] == stints_query.MAX_ROWS_MERGED
    assert sess_stints(merged) == [{
        "type": "processing", "start": T0, "end": T0 + 280, "merged": True,
        "count": 10, "total_s": 100.0}]
    # gap (20 s) == resolution: not merged
    assert len(sess_stints(await fetch(env, resolution_ms=20_000))) == 10


@pytest.mark.asyncio
async def test_resolution_zero_equals_absent_byte_for_byte(env):
    env.sm._active_sessions["s1"] = session("s1")
    await env.db.execute_write_many(INSERT, [
        lc("s1", T0 + 10, "active", True), lc("s1", T0 + 20, "paused"),
        lc("s1", T0 + 30, "active", True), lc("s1", T0 + 40, "active")])
    a = (await fetch(env)).json()
    b = (await fetch(env, resolution_ms=0)).json()
    for body in (a, b):
        body.pop("server_time")
    assert json.dumps(a["sessions"]) == json.dumps(b["sessions"])


@pytest.mark.asyncio
@pytest.mark.parametrize("bad", ["-1", "abc", "1.5", "86400001"])
async def test_invalid_resolution_is_400(env, bad):
    r = await fetch(env, resolution_ms=bad)
    assert r.status_code == 400
    assert r.json()["detail"]["code"] == "invalid_resolution"
    assert r.json()["detail"]["param"] == "resolution_ms"


@pytest.mark.asyncio
async def test_open_live_stint_merges_with_previous(env):
    env.sm._active_sessions["s1"] = session("s1", SessionState.ACTIVE, proc=True)
    await env.db.execute_write_many(INSERT, [
        lc("s1", T0 + 10, "active", True), lc("s1", T0 + 20, "active"),
        lc("s1", T0 + 25, "active", True)])
    st = sess_stints(await fetch(env, resolution_ms=10_000))
    assert st == [{"type": "processing", "start": T0 + 10, "end": None, "merged": True,
                   "count": 2, "total_s": 10.0, "open_start": T0 + 25}]


@pytest.mark.asyncio
async def test_caps_apply_after_merging(env, monkeypatch):
    monkeypatch.setattr(stints_query, "MAX_STINTS", 5)
    env.sm._active_sessions["s1"] = session("s1")
    rows = []
    for k in range(20):
        rows += [lc("s1", T0 + 30 * k, "active", True), lc("s1", T0 + 30 * k + 10, "active")]
    await env.db.execute_write_many(INSERT, rows)
    r = await fetch(env)
    assert r.status_code == 413 and r.json()["detail"]["limit"] == "stints"
    assert (await fetch(env, resolution_ms=60_000)).status_code == 200


@pytest.mark.asyncio
async def test_merged_row_cap_is_413_rows(env, monkeypatch):
    monkeypatch.setattr(stints_query, "MAX_ROWS_MERGED", 10)
    monkeypatch.setattr(stints_query, "ROW_PAGE", 4)  # also exercises keyset paging
    env.sm._active_sessions["s1"] = session("s1")
    await env.db.execute_write_many(
        INSERT, [lc("s1", T0 + k, "active", k % 2 == 0) for k in range(30)])
    r = await fetch(env, resolution_ms=1000)
    assert r.status_code == 413 and r.json()["detail"]["limit"] == "rows"
    assert r.json()["detail"]["max"] == 10


@pytest.mark.asyncio
async def test_paging_with_ties_matches_unpaged(env, monkeypatch):
    env.sm._active_sessions["s1"] = session("s1")
    rows = []
    for k in range(40):  # identical timestamps in pairs: the later id wins across page borders
        ts = T0 + 10 * (k // 2)
        rows.append(lc("s1", ts, "active", k % 4 in (1, 2)))
    await env.db.execute_write_many(INSERT, rows)
    want = sess_stints(await fetch(env))
    for page in (1, 2, 3, 7):
        monkeypatch.setattr(stints_query, "ROW_PAGE", page)
        assert sess_stints(await fetch(env)) == want


@pytest.mark.parametrize("text", [
    None, "", "{", "[]", "null", '{"state":"active","is_processing":true}',
    '{"state":"active","is_processing":false}', '{"is_processing":true,"state":"x"}',
    '{"is_processing":"true"}', '{"is_processing":1}', '{"a":{"is_processing":true}}',
    '{"state":"{\\"is_processing\\":true}"}', '{"state":"a", "is_processing": true}',
    '{"state":"active","is_processing":true,"backfilled":true,"backfill_v":1}',
])
def test_is_processing_fast_path_equals_json_decoder(text):
    def slow(t):
        if not t:
            return False
        try:
            d = json.loads(t)
        except (ValueError, TypeError):
            return False
        return isinstance(d, dict) and d.get("is_processing") is True
    assert stints_query._is_processing(text) == slow(text)
