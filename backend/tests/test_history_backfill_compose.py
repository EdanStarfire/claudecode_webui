"""Gap-fill composition against existing lifecycle rows (issue #2437, A3)."""
import itertools
import json
import sqlite3
from types import SimpleNamespace

import pytest
import pytest_asyncio

from backend.analytics.database import AnalyticsDB
from backend.analytics.history_backfill import store
from backend.analytics.history_backfill.compose import apply_chunk, plan_rows
from backend.analytics.history_backfill.derive import Deriver, Stint, iter_units
from backend.analytics.stints_query import LifecycleRow, build_session_stints
from backend.message_history_reader import FileMessageHistoryReader
from backend.tests import history_backfill_support as hb

T = 1_770_000_000.0
_n = itertools.count()
INSERT = (
    "INSERT INTO audit_events (timestamp, source_ts, session_id, project_id, legion_id, "
    "turn_id, event_type, tool_name, status, summary, message_id, extra_json) "
    "VALUES (?, NULL, ?, 'p1', NULL, NULL, 'lifecycle', NULL, ?, NULL, NULL, ?)"
)


def live(sid, ts, state, proc=False):
    return (ts, sid, state, json.dumps({"state": state, "is_processing": proc},
                                       separators=(",", ":")))


def derived(tmp_path, records):
    path = hb.write_history(tmp_path / "m.jsonl", records)
    return [s for u in iter_units(FileMessageHistoryReader(path), Deriver()) for s in u.stints]


pytestmark = pytest.mark.asyncio(loop_scope="module")


@pytest_asyncio.fixture(scope="module", loop_scope="module")
async def shared_db(tmp_path_factory):
    d = AnalyticsDB(tmp_path_factory.mktemp("hb") / "a.db")
    await d.initialize()
    yield d
    await d.close()


@pytest.fixture
def env(shared_db):
    """The shared DB plus a session id private to the test."""
    return SimpleNamespace(db=shared_db, sid=f"s{next(_n)}")


async def run_chunk(env, stints, region_end=T + 1e6):
    cov = store.Coverage(env.sid, store.RUNNING)
    inserted, _ = await env.db.locked_write(
        lambda conn: apply_chunk(conn, env.sid, "p1", stints, region_end, cov)
    )
    return inserted


async def rows(env):
    return await env.db.execute_read(
        "SELECT id, timestamp, status, extra_json, message_id FROM audit_events "
        "WHERE session_id=? AND event_type='lifecycle' ORDER BY timestamp, id", (env.sid,))


async def api_stints(env):
    return build_session_stints(
        [LifecycleRow.from_db(r) for r in await rows(env)], float("-inf"), float("inf"), None, None
    )


def spans(stints):
    return [(s["type"], round(s["start"] - T, 3), round(s["end"] - T, 3)) for s in stints]


async def test_empty_db_rows_reproduce_the_derived_stints(env, tmp_path):
    st = derived(tmp_path, [hb.user(T), hb.awaiting(T + 2, "a"),
                            hb.tool_call(T + 6, "a", "running"), hb.result(T + 10),
                            hb.session_failed(T + 50), hb.client_launched(T + 70)])
    assert await run_chunk(env, st) > 0
    assert spans(await api_stints(env)) == [
        ("processing", 0, 2), ("paused", 2, 6), ("processing", 6, 10), ("error", 50, 70)]
    r = (await rows(env))[0]
    extra = json.loads(r["extra_json"])
    assert r["message_id"].startswith("bf:") and extra["backfilled"] is True


async def test_second_run_writes_nothing(env, tmp_path):
    st = derived(tmp_path, [hb.user(T), hb.result(T + 10), hb.user(T + 20), hb.result(T + 30)])
    assert await run_chunk(env, st) > 0
    before = await rows(env)
    assert await run_chunk(env, st) == 0
    assert await rows(env) == before


async def test_pre_2430_shapes_interleave_without_overlap_and_live_rows_unchanged(env, tmp_path):
    # live: a `paused` row at T+4, an active/true resume fragment at T+8 and a `completed` row at
    # the very timestamp of the result (T+12): the pre-#2430 shapes
    await env.db.execute_write_many(INSERT, [
        live(env.sid, T + 4, "paused", True), live(env.sid, T + 8, "active", True), live(env.sid, T + 12, "completed"),
    ])
    live_before = await rows(env)
    st = derived(tmp_path, [hb.user(T), hb.awaiting(T + 4, "a"),
                            hb.tool_call(T + 8, "a", "running"), hb.result(T + 12)])
    await run_chunk(env, st)
    out = await api_stints(env)
    assert all(a["end"] <= b["start"] for a, b in zip(out, out[1:], strict=False))
    live_after = [r for r in await rows(env) if r["message_id"] is None]
    assert live_after == live_before
    assert spans(out)[0] == ("processing", 0, 4)
    assert ("paused", 4, 8) in spans(out)
    assert out[-1]["end"] == pytest.approx(T + 12, abs=1e-3)
    assert await run_chunk(env, st) == 0


async def test_row_never_shares_a_timestamp_with_a_live_row(env, tmp_path):
    await env.db.execute_write_many(INSERT, [live(env.sid, T + 20, "completed")])
    st = [Stint("processing", T + 20, T + 30, "a", "b")]
    await run_chunk(env, st)
    stamps = [r["timestamp"] for r in await rows(env)]
    assert len(stamps) == len(set(stamps)) == 3


async def test_same_type_live_start_nearby_is_not_duplicated(env):
    await env.db.execute_write_many(INSERT, [live(env.sid, T + 1, "active", True), live(env.sid, T + 9, "active")])
    await run_chunk(env, [Stint("processing", T, T + 9.5, "a", "b")])
    out = await api_stints(env)
    assert len([s for s in out if s["type"] == "processing"]) == 1


async def test_region_end_clips_and_skips_later_derived_time(env):
    inserted = await run_chunk(env, [Stint("processing", T + 100, T + 200, "a", "b")],
                               region_end=T + 50)
    assert inserted == 0


async def test_unique_index_rejects_duplicate_keys_and_ignores_via_insert_or_ignore(env):
    ins = ("INSERT INTO audit_events (timestamp, session_id, event_type, status, message_id) "
           "VALUES (?, ?, 'lifecycle', 'active', ?)")
    key = f"bf:k{env.sid}"
    await env.db.execute_write(ins, (T, env.sid, key))
    with pytest.raises(sqlite3.IntegrityError):
        await env.db.execute_write(ins, (T + 1, env.sid, key))
    await env.db.execute_write(ins.replace("INSERT", "INSERT OR IGNORE"), (T + 2, env.sid, key))
    assert len(await rows(env)) == 1
    # live rows (NULL message_id) are never constrained
    await env.db.execute_write(ins, (T + 3, env.sid, None))
    await env.db.execute_write(ins, (T + 4, env.sid, None))


async def test_chunk_and_checkpoint_commit_together_or_not_at_all(env):
    cov = store.Coverage(env.sid, store.RUNNING, scan_offset=77)
    bad = cov.with_(status=None)  # NOT NULL violation in the checkpoint upsert
    with pytest.raises(sqlite3.IntegrityError):
        await env.db.locked_write(lambda conn: apply_chunk(
            conn, env.sid, "p1", [Stint("processing", T, T + 9, "a", "b")], T + 99, bad))
    assert await rows(env) == []
    assert await store.load_many(env.db, [env.sid]) == {}


async def test_plan_rows_is_pure_and_deterministic():
    st = [Stint("processing", T, T + 9, "a", "b")]
    assert plan_rows("sx", "p1", st, [], T + 99) == plan_rows("sx", "p1", st, [], T + 99)
