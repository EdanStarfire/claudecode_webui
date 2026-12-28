"""Issue #2639: At a Glance digest (window edges, quiet turns, ephemeral, spend, follow-ups)."""
import json
import time
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from backend.analytics.aggregator import aggregate_by_session, compute_session_totals
from backend.analytics.audit_writer import AuditWriter
from backend.analytics.database import AnalyticsDB
from backend.analytics.digest_query import WINDOW_SECONDS, compute_digest
from backend.config_manager import ModelRates, PricingConfig
from backend.followups import FollowUpService
from backend.session_config import SessionConfig
from backend.session_manager import SessionManager

NOW = 2_000_000_000.0
SINCE = NOW - WINDOW_SECONDS
NO_FOLLOWUPS = {"came_due": 0, "new_asks": 0}


@pytest.fixture
async def db(tmp_path):
    d = AnalyticsDB(tmp_path / "a.db")
    await d.initialize()
    yield d
    await d.close()


async def _event(db, ts, sid, etype, status, extra=None):
    await db.execute_write(
        "INSERT INTO audit_events (timestamp, session_id, event_type, status, extra_json) "
        "VALUES (?,?,?,?,?)", (ts, sid, etype, status, json.dumps(extra) if extra else None))


async def _unread(db, ts, sid="s1"):
    await db.execute_write("INSERT INTO unread_turns (ts, session_id) VALUES (?,?)", (ts, sid))


async def _turn(db, seq, ts, model="claude-sonnet-4-6", sid="s1", tokens=1000):
    await db.execute_write(
        "INSERT INTO turn_usage (session_id, turn_seq, model, input_tokens, output_tokens, ts) "
        "VALUES (?,?,?,?,?,?)", (sid, seq, model, tokens, tokens, ts))


async def test_definitions_window_edges_and_dedupe(db):
    # unread turns: inside, exactly on both edges, outside on both sides
    for ts in (SINCE - 1, SINCE, NOW - 5, NOW, NOW + 1):
        await _unread(db, ts)
    # waited: one session twice (counts once), another once, one outside, one ephemeral
    await _event(db, NOW - 100, "a", "permission", "requested")
    await _event(db, NOW - 50, "a", "permission", "requested")
    await _event(db, NOW - 50, "b", "permission", "requested")
    await _event(db, SINCE - 1, "c", "permission", "requested")
    await _event(db, NOW - 50, "e", "permission", "requested", {"eph": 1})
    await _event(db, NOW - 50, "a", "permission", "allowed")  # not a wait
    # errors: entered ERROR twice (one session), once inside edge, one outside, one ephemeral
    await _event(db, NOW - 10, "a", "lifecycle", "error")
    await _event(db, NOW - 9, "a", "lifecycle", "active")
    await _event(db, SINCE, "b", "lifecycle", "error")
    await _event(db, SINCE - 1, "b", "lifecycle", "error")
    await _event(db, NOW - 10, "e", "lifecycle", "error", {"eph": 1})
    await _event(db, NOW - 10, "a", "lifecycle", "errored")  # a turn result, not an ERROR entry
    d = await compute_digest(db, PricingConfig(), {"came_due": 2, "new_asks": 3}, NOW)
    assert d["turns_to_review"] == 3
    assert d["sessions_waited"] == 2
    assert d["errors"] == 2
    assert d["followups_due"] == 2 and d["new_asks"] == 3
    assert set(d) == {
        "schema_version", "generated_at", "window_seconds", "since", "turns_to_review",
        "turns_to_review_complete", "sessions_waited", "errors", "followups_due", "new_asks",
        "spend"}


async def test_first_day_marks_unread_count_incomplete_then_complete(db):
    d = await compute_digest(db, PricingConfig(), NO_FOLLOWUPS, time.time())
    assert d["turns_to_review_complete"] is False  # tracking began just now
    d = await compute_digest(db, PricingConfig(), NO_FOLLOWUPS, time.time() + WINDOW_SECONDS + 5)
    assert d["turns_to_review_complete"] is True


async def test_spend_matches_analytics_totals_and_unknown_is_not_zero(db):
    await _turn(db, 1, NOW - 10)
    await _turn(db, 2, NOW - 20, model="claude-opus-4-7", sid="s2", tokens=5000)
    await _turn(db, 3, SINCE - 1, sid="s2")  # outside
    pricing = PricingConfig()
    d = await compute_digest(db, pricing, NO_FOLLOWUPS, NOW)
    rows = await aggregate_by_session(db, pricing, SINCE, NOW)
    page = compute_session_totals(rows)["estimated_cost_usd"]
    assert d["spend"]["usd"] == pytest.approx(page)
    assert d["spend"]["turns"] == 2 and d["spend"]["turns_without_cost"] == 0
    # No rates at all: the cost of every turn is unknown, never $0
    bare = PricingConfig(rates={}, default_model="none")
    d = await compute_digest(db, bare, NO_FOLLOWUPS, NOW)
    assert d["spend"] == {"usd": None, "turns": 2, "turns_without_cost": 2}
    # Partly known
    partial = PricingConfig(
        rates={"claude-sonnet-4-6": ModelRates(3.0, 15.0, 3.75, 0.3)}, default_model="none")
    d = await compute_digest(db, partial, NO_FOLLOWUPS, NOW)
    assert d["spend"]["turns_without_cost"] == 1 and d["spend"]["usd"] > 0
    # No turns at all: zero spend, not "unavailable"
    empty = await compute_digest(db, pricing, NO_FOLLOWUPS, 1.0e9)
    assert empty["spend"] == {"usd": 0.0, "turns": 0, "turns_without_cost": 0}


async def test_writer_records_only_unread_non_ephemeral_turns_and_tags_ephemeral(db):
    w = AuditWriter(db)
    w.set_ephemeral_lookup(lambda sid: sid == "eph")
    await w.on_turn_completion("a", True, False)
    await w.on_turn_completion("a", False, False)  # quiet scheduled turn
    await w.on_turn_completion("eph", True, True)
    assert await db.execute_scalar("SELECT COUNT(*) FROM unread_turns") == 1
    w.start()
    await w.on_session_state_change("eph", type("S", (), {"value": "error"})())
    await w.on_session_state_change("a", type("S", (), {"value": "error"})())
    await w.stop()
    d = await compute_digest(db, PricingConfig(), NO_FOLLOWUPS, time.time() + 5)
    assert d["errors"] == 1 and d["turns_to_review"] == 1


async def test_session_manager_reports_quiet_turns(tmp_path: Path):
    mgr = SessionManager(tmp_path)
    await mgr.initialize()
    sid = str(uuid.uuid4())
    await mgr.create_session(sid, config=SessionConfig(working_directory="/p"))
    seen = []

    async def cb(session_id, marked_unread, is_ephemeral):
        seen.append((session_id, marked_unread, is_ephemeral))

    mgr.add_completion_callback(cb)
    await mgr.mark_completion(sid, datetime.now(UTC), result_id="r1")
    await mgr.mark_read(sid)
    mgr.note_turn_origin(sid, True)
    await mgr.mark_completion(sid, datetime.now(UTC), result_id="r2")
    await mgr.mark_completion(sid, datetime.now(UTC), result_id="r2")  # repeat: no callback
    assert seen == [(sid, True, False), (sid, False, False)]


def test_followup_digest_counts(tmp_path):
    now = datetime(2026, 12, 28, 12, 0).astimezone()
    svc = FollowUpService(tmp_path, now_fn=lambda: now)

    def item(due, created, status="open", source="agent", direction="you", closed_at=None):
        return {
            "followup_id": str(uuid.uuid4()), "session_id": "s", "direction": direction,
            "source": source, "status": status, "due": due, "created_at": created,
            "closed_at": closed_at,
        }

    ago = lambda h: (now - timedelta(hours=h)).astimezone(UTC).isoformat()  # noqa: E731
    svc._items["s"] = [
        item("2026-12-28", ago(48)),                       # came due at 00:00 today
        item("2026-12-27", ago(72)),                       # due yesterday 00:00: before window
        item("2026-12-28", ago(1)),                        # created after its due moment
        item("2026-12-28", ago(48), status="ignored"),
        item("2026-12-28", ago(48), status="done", closed_at=ago(30)),  # closed before due
        item("2026-12-28", ago(48), status="done", closed_at=ago(2)),   # closed after it came due
        item("2026-12-29", ago(48)),                       # not yet due
        item(None, ago(23)),                               # agent ask for the owner, inside
        item(None, ago(5), direction="others"),             # agent item, but not for the owner
        item(None, ago(25)),                               # created before the window
        item(None, ago(2), source="owner"),                 # the owner's own
    ]
    assert svc.digest_counts() == {"came_due": 2, "new_asks": 2}
