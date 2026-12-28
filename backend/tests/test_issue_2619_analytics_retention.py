"""Issue #2619: analytics retention (prune, totals, backfill window, config, turn_seq)."""
import time
from types import SimpleNamespace

import pytest

from backend.analytics.database import AnalyticsDB
from backend.analytics.history_backfill.service import HistoryBackfillService
from backend.analytics.retention import AnalyticsRetentionService
from backend.analytics_store import AnalyticsStore
from backend.config_manager import AppConfig, normalize_retention_days
from backend.tests import history_backfill_support as hb

DAY = 86400.0
NOW = time.time()


@pytest.fixture
async def db(tmp_path):
    d = AnalyticsDB(tmp_path / "a.db")
    await d.initialize()
    yield d
    await d.close()


async def _audit(db, ts, sid="s1"):
    await db.execute_write(
        "INSERT INTO audit_events (timestamp, session_id, event_type) VALUES (?,?,?)",
        (ts, sid, "lifecycle"))


async def _turn(db, seq, ts, sid="s1"):
    await db.execute_write(
        "INSERT INTO turn_usage (session_id, turn_seq, ts) VALUES (?,?,?)", (sid, seq, ts))


async def _count(db, table):
    return await db.execute_scalar(f"SELECT COUNT(*) FROM {table}")


async def test_issue_2619_prunes_old_rows_in_batches_and_keeps_totals(db):
    for i in range(25):
        await _audit(db, NOW - 400 * DAY - i)
        await _turn(db, i + 1, NOW - 400 * DAY - i)
    for i in range(5):
        await _audit(db, NOW - 10 * DAY - i)
        await _turn(db, 100 + i, NOW - 10 * DAY - i)
    await db.execute_write(
        "INSERT INTO session_usage (session_id, turn_count, input_tokens, last_updated) "
        "VALUES ('s1', 30, 999, ?)", (NOW,))
    svc = AnalyticsRetentionService(db, lambda: 365, batch_rows=10, pause=0)
    assert await svc.run_once() == 50
    assert await _count(db, "audit_events") == 5
    assert await _count(db, "turn_usage") == 5
    row = (await db.execute_read("SELECT turn_count, input_tokens FROM session_usage"))[0]
    assert (row["turn_count"], row["input_tokens"]) == (30, 999)


async def test_issue_2619_shorter_setting_takes_effect_next_cycle(db):
    await _audit(db, NOW - 60 * DAY)
    await _audit(db, NOW - 1)
    days = {"v": 365}
    svc = AnalyticsRetentionService(db, lambda: days["v"], pause=0)
    assert await svc.run_once() == 0
    days["v"] = 30
    assert await svc.run_once() == 1
    assert await _count(db, "audit_events") == 1


async def test_issue_2619_forward_clock_jump_cannot_wipe_data(db):
    await _audit(db, NOW - 2 * DAY)
    svc = AnalyticsRetentionService(db, lambda: 30, clock=lambda: NOW + 900 * DAY, pause=0)
    assert await svc.run_once() == 0
    assert await _count(db, "audit_events") == 1


async def test_issue_2619_turn_seq_stays_collision_free_after_prune(db):
    await _turn(db, 1, NOW - 400 * DAY)
    await _turn(db, 2, NOW - 400 * DAY)
    await _turn(db, 3, NOW - 1)
    await AnalyticsRetentionService(db, lambda: 365, pause=0).run_once()
    assert await AnalyticsStore(db).get_turn_count("s1") == 3


async def test_issue_2619_backfill_does_not_recreate_pruned_rows(db, tmp_path):
    sm = SimpleNamespace(sessions_dir=tmp_path / "sessions", _active_sessions={})
    sm.sessions_dir.mkdir()
    sid = "sessold"
    old, new = NOW - 400 * DAY, NOW - 5 * DAY
    recs = []
    for base in (old, new):
        recs += [hb.user(base), hb.assistant(base + 1), hb.result(base + 30)]
    hb.write_history(sm.sessions_dir / sid / "messages.jsonl", recs)
    sm._active_sessions[sid] = SimpleNamespace(
        session_id=sid, project_id="p", state=SimpleNamespace(value="active"),
        is_processing=False)

    async def nosleep(_s):
        return None

    svc = HistoryBackfillService(
        db, sm, None, sleep=nosleep, throttle=0.0, retention_days=lambda: 365)
    svc._todo.append(sid)
    await svc._process_next()
    rows = await db.execute_read(
        "SELECT MIN(timestamp) AS lo, COUNT(*) AS n FROM audit_events WHERE session_id=?", (sid,))
    assert rows[0]["n"] > 0
    assert rows[0]["lo"] >= NOW - 365 * DAY


def test_issue_2619_config_default_min_and_persistence():
    assert AppConfig().analytics.retention_days == 365
    assert normalize_retention_days(10) == 30
    assert normalize_retention_days("x") == 365
    assert normalize_retention_days(True) == 365
    cfg = AppConfig.from_dict({"analytics": {"retention_days": 90}})
    assert AppConfig.from_dict(cfg.to_dict()).analytics.retention_days == 90
