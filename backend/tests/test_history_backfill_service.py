"""HistoryBackfillService: triggers, resume, isolation, limits (issue #2437, A4-A6)."""
import itertools
import json
import time
from types import SimpleNamespace

import pytest
import pytest_asyncio

from backend.analytics.database import AnalyticsDB
from backend.analytics.history_backfill import service as svc_mod
from backend.analytics.history_backfill import store
from backend.analytics.history_backfill.service import HistoryBackfillService
from backend.analytics.stints_query import LifecycleRow, build_session_stints
from backend.tests import history_backfill_support as hb

pytestmark = pytest.mark.asyncio(loop_scope="module")
T = time.time() - 86400 * 5
_n = itertools.count()


async def _nosleep(_s):
    return None


@pytest_asyncio.fixture(scope="module", loop_scope="module")
async def shared_db(tmp_path_factory):
    d = AnalyticsDB(tmp_path_factory.mktemp("hbsvc") / "a.db")
    await d.initialize()
    yield d
    await d.close()


@pytest.fixture
def env(shared_db, tmp_path):
    sm = SimpleNamespace(sessions_dir=tmp_path / "sessions", _active_sessions={})
    sm.sessions_dir.mkdir()

    def add(records=None, *, state="active", processing=False, raw=None, write=True):
        sid = f"sess{next(_n)}"
        if write:
            hb.write_history(sm.sessions_dir / sid / "messages.jsonl",
                             records if raw is None else raw)
        sm._active_sessions[sid] = SimpleNamespace(
            session_id=sid, project_id="p1", state=SimpleNamespace(value=state),
            is_processing=processing)
        return sid

    def make(**kw):
        kw.setdefault("sleep", _nosleep)
        kw.setdefault("throttle", 0.0)
        return HistoryBackfillService(shared_db, sm, None, **kw)

    return SimpleNamespace(db=shared_db, sm=sm, add=add, make=make, path=lambda s: (
        sm.sessions_dir / s / "messages.jsonl"))


async def drain(svc, limit=50):
    for _ in range(limit):
        if not svc._todo:
            return
        await svc._process_next()
    raise AssertionError("queue did not drain")


def turns(n=3, base=T):
    out = []
    for i in range(n):
        s = base + i * 100
        out += [hb.user(s), hb.assistant(s + 1), hb.result(s + 30)]
    return out


async def lifecycle(env, sid):
    return await env.db.execute_read(
        "SELECT timestamp, status, message_id, extra_json FROM audit_events "
        "WHERE session_id=? AND event_type='lifecycle' ORDER BY timestamp, id", (sid,))


async def cov(env, sid):
    return (await store.load_many(env.db, [sid])).get(sid)


async def test_startup_scan_completes_sessions_and_writes_marked_rows(env):
    sid = env.add(turns(3))
    svc = env.make()
    await svc._reconcile(initial=True)
    assert list(svc._todo) == [sid]
    await drain(svc)
    c = await cov(env, sid)
    assert c.status == "complete" and c.turns == 3 and c.rows_written == 6
    assert c.first_ts == pytest.approx(T)
    rows = await lifecycle(env, sid)
    assert len(rows) == 6 and all(r["message_id"].startswith("bf:") for r in rows)
    assert svc.history_rebuild()["sessions_done"] == svc.history_rebuild()["sessions_total"]


async def test_complete_session_is_not_rescanned_and_empty_new_session_is_complete(env):
    sid = env.add(turns(1))
    empty = env.add([], write=False, state="created")
    svc = env.make()
    await svc._reconcile(initial=True)
    await drain(svc)
    assert (await cov(env, empty)).status == "complete"
    svc2 = env.make()
    await svc2._reconcile()
    assert sid not in svc2._todo and empty not in svc2._todo


async def test_appended_content_is_not_rescanned_but_replaced_file_is(env, monkeypatch):
    sid = env.add(turns(2))
    svc = env.make()
    await svc._reconcile(initial=True)
    await drain(svc)
    with open(env.path(sid), "a") as f:  # live writer appends
        f.write(json.dumps(hb.user(T + 9000)) + "\n")
    svc = env.make()
    await svc._reconcile()
    assert sid not in svc._todo
    hb.write_history(env.path(sid), turns(1, T + 50000))  # reset: new first message
    svc = env.make()
    await svc._reconcile()
    assert sid in svc._todo
    await drain(svc)
    assert (await cov(env, sid)).turns == 1


async def test_shrunk_file_and_bumped_algo_version_rescan(env, monkeypatch):
    sid = env.add(turns(4))
    svc = env.make()
    await svc._reconcile(initial=True)
    await drain(svc)
    monkeypatch.setattr(store, "ALGO_VERSION", 2)
    svc = env.make()
    await svc._reconcile()
    assert sid in svc._todo
    monkeypatch.setattr(store, "ALGO_VERSION", 1)
    first = turns(4)
    lines = [json.dumps(r) for r in first[:3]]
    env.path(sid).write_text("\n".join(lines) + "\n")  # same first record, smaller file
    svc = env.make()
    await svc._reconcile()
    assert sid in svc._todo


async def test_new_session_found_on_the_reconcile_tick(env):
    svc = env.make()
    await svc._reconcile(initial=True)
    later = env.add(turns(1))
    await svc._reconcile()
    assert later in svc._todo


async def test_prioritize_moves_incomplete_sessions_to_the_front_only(env):
    a, b, c = env.add(turns(1)), env.add(turns(1)), env.add(turns(1))
    svc = env.make()
    await svc._reconcile(initial=True)
    await drain(svc)
    d = env.add(turns(1))
    e = env.add(turns(1))
    await svc._reconcile()
    assert list(svc._todo) == [d, e]
    svc.prioritize([a, b, c, e, "unknown-id"])
    assert list(svc._todo) == [e, d]
    svc.prioritize([e])
    assert list(svc._todo) == [e, d]


async def test_failure_isolation_one_corrupt_one_legacy_one_missing(env):
    good = env.add(turns(2))
    corrupt = env.add(raw=[json.dumps(hb.user(T)), *['{"type": "user", "x'] * 120])
    legacy = env.add(raw=['{"_type": "user", "type": "user", "timestamp": 1}'])
    missing = env.add(write=False)
    empty_file = env.add(raw=[])
    svc = env.make()
    await svc._reconcile(initial=True)
    await drain(svc)
    assert (await cov(env, good)).status == "complete"
    assert (await cov(env, corrupt)).reason == "corrupt_history"
    assert (await cov(env, legacy)).reason == "legacy_format"
    assert (await cov(env, missing)).reason == "history_missing"
    assert (await cov(env, empty_file)).status == "complete"
    assert svc.history_rebuild()["sessions_unrebuildable"] == 3
    again = env.make()
    await again._reconcile()  # unrebuildable sessions are not retried while the file is unchanged
    assert not {corrupt, legacy, missing} & set(again._todo)


async def test_open_turn_of_a_processing_session_is_skipped(env):
    recs = [*turns(1), hb.user(T + 500), hb.assistant(T + 505)]
    live = env.add(recs, processing=True)
    stopped = env.add(recs)
    svc = env.make()
    await svc._reconcile(initial=True)
    await drain(svc)
    assert len(await lifecycle(env, live)) == 2
    assert len(await lifecycle(env, stopped)) == 4


async def test_force_full_deletes_only_backfilled_rows_and_rebuilds(env):
    sid = env.add(turns(2))
    liverow = (T - 5000, sid, "p1", "active", json.dumps({"state": "active",
                                                        "is_processing": False}))
    await env.db.execute_write(
        "INSERT INTO audit_events (timestamp, session_id, project_id, event_type, status, "
        "extra_json) VALUES (?, ?, ?, 'lifecycle', ?, ?)", liverow)
    svc = env.make()
    await svc._reconcile(initial=True)
    await drain(svc)
    assert len(await lifecycle(env, sid)) == 5
    await svc.force(sid, "full")
    rows = await lifecycle(env, sid)
    assert [r["message_id"] for r in rows] == [None]  # only the live row survived
    assert list(svc._todo) == [sid]
    await drain(svc)
    assert len(await lifecycle(env, sid)) == 5
    with pytest.raises(KeyError):
        await svc.force("nope", "full")


async def test_slices_checkpoint_requeue_and_resume_without_duplicates(env, monkeypatch):
    monkeypatch.setattr(svc_mod, "MAX_CHUNK_STINTS", 2)
    records = turns(8)
    ref = env.add(records)
    sliced = env.add(records)
    clock = iter(itertools.count(0, 100))
    svc = env.make(monotonic=lambda: next(clock), slice_seconds=1.0)
    await svc._reconcile(initial=True)
    await svc._process_next()  # first slice of `ref`
    await svc._process_next()  # first slice of `sliced`
    mid = await cov(env, sliced)
    assert mid.status == "running" and 0 < mid.scan_offset < env.path(sliced).stat().st_size
    assert svc._todo[-1] == sliced  # requeued at the tail
    rows_mid = await lifecycle(env, sliced)
    # "kill": a fresh service resumes from the checkpoint
    fresh = env.make()
    await fresh._reconcile(initial=True)
    await drain(fresh)
    done = await lifecycle(env, sliced)
    other = await lifecycle(env, ref)
    key = lambda rs: [(round(r["timestamp"], 6), r["status"]) for r in rs]  # noqa: E731
    assert key(done) == key(other) and len(done) == 16
    assert {r["message_id"] for r in rows_mid} <= {r["message_id"] for r in done}
    assert (await cov(env, sliced)).status == "complete"


async def test_live_row_inserted_between_chunks_causes_no_duplicate_or_loss(env, monkeypatch):
    monkeypatch.setattr(svc_mod, "MAX_CHUNK_STINTS", 1)
    sid = env.add(turns(3))
    real = svc_mod.apply_chunk
    calls = []

    def hooked(conn, *a, **kw):
        out = real(conn, *a, **kw)
        calls.append(1)
        if len(calls) == 1:  # a live flip lands for the middle turn between the chunks
            for ts, st, proc in ((T + 100, "active", True), (T + 130, "active", False)):
                conn.execute(
                    "INSERT INTO audit_events (timestamp, session_id, event_type, status, "
                    "extra_json) VALUES (?, ?, 'lifecycle', ?, ?)",
                    (ts, sid, st, json.dumps({"state": st, "is_processing": proc})))
            conn.commit()
        return out

    monkeypatch.setattr(svc_mod, "apply_chunk", hooked)
    svc = env.make()
    await svc._reconcile(initial=True)
    await drain(svc)
    rows = [LifecycleRow.from_db({"id": i, **r}) for i, r in enumerate(await lifecycle(env, sid))]
    out = build_session_stints(rows, float("-inf"), float("inf"), None, None)
    procs = [(round(s["start"] - T), round(s["end"] - T)) for s in out]
    assert procs == [(0, 30), (100, 130), (200, 230)]
    assert len({r["message_id"] for r in await lifecycle(env, sid) if r["message_id"]}) == len(
        [r for r in await lifecycle(env, sid) if r["message_id"]])


async def test_limits_throttle_and_sleeps_are_applied_with_fake_time(env, monkeypatch):
    seen = {}
    real = svc_mod.iter_units

    def spy(reader, deriver, **kw):
        seen.update(kw)
        return real(reader, deriver, **kw)

    monkeypatch.setattr(svc_mod, "iter_units", spy)
    slept = []

    async def fake_sleep(s):
        slept.append(s)

    sid = env.add(turns(2))
    svc = HistoryBackfillService(env.db, env.sm, None, sleep=fake_sleep)
    t0 = time.perf_counter()
    await svc._reconcile(initial=True)
    await svc._process_next()
    assert time.perf_counter() - t0 < 5  # nothing really waited
    assert seen["throttle"] == 2.0  # 33% duty cycle
    assert svc_mod.POST_COMMIT_SLEEP in slept
    assert (await cov(env, sid)).status == "complete"


async def test_progress_and_generation_counters(env):
    a, b = env.add(turns(1)), env.add(turns(1))
    svc = env.make()
    assert svc.history_rebuild()["state"] == "idle"
    await svc._reconcile(initial=True)
    state = svc.history_rebuild()
    assert state["state"] == "running" and state["sessions_done"] == state["sessions_total"] - 2
    g0 = svc.generation
    await svc._process_next()
    assert svc.generation > g0
    await drain(svc)
    svc._end_run()
    final = svc.history_rebuild()
    assert final["state"] == "idle" and final["sessions_done"] == final["sessions_total"]
    assert {a, b} <= set(svc._status)


async def test_stop_cancels_the_worker_task(env):
    svc = env.make()
    svc.start()
    await svc.stop()
    assert svc._task is None


@pytest.mark.slow
async def test_scale_20k_turns_bounded_memory_and_sliced(env, tmp_path):
    import resource

    pad = "p" * 1200
    lines = []
    for i in range(20_000):
        s = T + i * 10
        lines += [
            json.dumps(hb.user(s)), json.dumps(hb.assistant(s + 1, pad)),
            json.dumps(hb.tool_call(s + 2, f"t{i}", "pending")),
            json.dumps(hb.tool_call(s + 3, f"t{i}", "completed")),
            json.dumps(hb.carrier(s + 4)), json.dumps(hb.result(s + 5)),
        ]
    sid = env.add(raw=lines)
    assert env.path(sid).stat().st_size > 30 * 1024 * 1024
    clock = itertools.count(0, 1)
    svc = env.make(slice_seconds=0.5, monotonic=lambda: next(clock) * 0.01)
    rss0 = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    await svc._reconcile(initial=True)
    slices = 0
    while svc._todo:
        await svc._process_next()
        slices += 1
    growth_mib = (resource.getrusage(resource.RUSAGE_SELF).ru_maxrss - rss0) / 1024
    c = await cov(env, sid)
    assert c.status == "complete" and c.turns == 20_000 and c.rows_written == 40_000
    assert slices > 1
    assert growth_mib < 128
