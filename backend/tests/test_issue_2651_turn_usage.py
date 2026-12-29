"""Issue #2651: per-turn usage must be recorded from the canonical record's nested metadata.

The live path is driven with the REAL canonical shape (backend/tests/fixtures/raw/primary, a
recorded SDK capture), through the real message callback into a real AnalyticsStore: the
condition that went unnoticed for months (every row recorded with zero tokens) fails here.
"""
import json
import tempfile
import uuid
from pathlib import Path

import pytest

from backend.analytics.database import AnalyticsDB
from backend.analytics.usage import compute_turn_usage
from backend.analytics_store import AnalyticsStore
from backend.session_config import SessionConfig
from backend.session_coordinator import SessionCoordinator

FIXTURE = Path(__file__).parent / "fixtures" / "raw" / "primary" / "messages.jsonl"
TOKEN_KEYS = ("input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens")


def _records() -> list[dict]:
    return [json.loads(line) for line in FIXTURE.read_text().splitlines() if line.strip()]


def _expected_turns(records: list[dict]) -> list[dict]:
    """Independent oracle: per result, `usage` + this turn's subagent usage; cost as the
    difference of the per-process running total. Issue #2658: a fresh process is one whose
    model_usage totals equal the turn's own usage (+ subagents): its total is the turn's cost; a
    continued process whose total went down has no derivable cost (None)."""
    out, sub, prev_cost, prev_mu = [], dict.fromkeys(TOKEN_KEYS, 0), None, {}
    camel = dict(zip(TOKEN_KEYS, ("inputTokens", "outputTokens", "cacheCreationInputTokens",
                                  "cacheReadInputTokens"), strict=True))
    for rec in records:
        meta = rec.get("metadata") or {}
        if rec["type"] == "assistant" and meta.get("parent_tool_use_id") and meta.get("usage"):
            u = meta["usage"]
            for k in TOKEN_KEYS:
                sub[k] += int(u.get(k) or 0)
        elif rec["type"] == "result":
            u = meta.get("usage") or {}
            total = meta["total_cost_usd"]
            mu = {m: dict(e) for m, e in (meta.get("model_usage") or {}).items()}
            has_usage = any(u.get(k) for k in TOKEN_KEYS)
            running = sum(e.get(camel[k]) or 0 for e in mu.values() for k in TOKEN_KEYS)
            own = sum(int(u.get(k) or 0) + sub[k] for k in TOKEN_KEYS)
            fresh = has_usage and bool(mu) and running <= own
            continued = has_usage and bool(mu) and not fresh
            if fresh:
                cost, prev_mu = total, {}
            elif continued and prev_cost is not None and total < prev_cost:
                cost = None
            else:
                cost = total if prev_cost is None or total < prev_cost else total - prev_cost
            prev_cost = total
            tokens = {}
            for k in TOKEN_KEYS:  # `usage` when it reports tokens, else the model_usage difference
                tokens[k] = int(u.get(k) or 0) if has_usage else sum(
                    e[camel[k]] - prev_mu.get(m, {}).get(camel[k], 0) for m, e in mu.items())
                tokens[k] += sub[k]
            prev_mu = {**prev_mu, **mu}
            out.append({"tokens": tokens, "cost": cost, "has_usage": has_usage})
            sub = dict.fromkeys(TOKEN_KEYS, 0)
    return out


@pytest.fixture
async def coordinator_with_db():
    with tempfile.TemporaryDirectory() as tmp:
        coordinator = SessionCoordinator(Path(tmp))
        await coordinator.initialize()
        db = AnalyticsDB(Path(tmp) / "analytics.db")
        await db.initialize()
        store = AnalyticsStore(db)
        coordinator.analytics_store = store
        yield coordinator, store, db
        await db.close()
        await coordinator.cleanup()


async def _session(coordinator) -> str:
    project = await coordinator.project_manager.create_project(
        name="P", working_directory="/test/project"
    )
    sid = str(uuid.uuid4())
    await coordinator.create_session(session_id=sid, project_id=project.project_id, config=SessionConfig())
    return sid


async def _rows(db, sid):
    return await db.execute_read(
        "SELECT * FROM turn_usage WHERE session_id = ? AND is_subagent = 0 ORDER BY turn_seq", (sid,)
    )


class TestIssue2651LivePath:
    @pytest.mark.asyncio
    async def test_issue_2651_real_canonical_records_record_real_usage(self, coordinator_with_db):
        """AC1/AC2/AC5/AC10: no recorded turn is zero when the SDK reported usage."""
        coordinator, _store, db = coordinator_with_db
        sid = await _session(coordinator)
        records = _records()
        callback = coordinator._create_message_callback(sid)
        for rec in records:
            await callback(rec)

        rows = await _rows(db, sid)
        expected = _expected_turns(records)
        assert len(rows) == len(expected)
        assert sum(r["output_tokens"] for r in rows) > 0, "usage recorded as zero (issue #2651)"
        for row, exp in zip(rows, expected, strict=True):
            if exp["has_usage"]:
                assert row["output_tokens"] + row["input_tokens"] > 0
            assert row["input_tokens"] == exp["tokens"]["input_tokens"]
            assert row["output_tokens"] == exp["tokens"]["output_tokens"]
            assert row["cache_read_tokens"] == exp["tokens"]["cache_read_input_tokens"]
            assert row["cache_write_tokens"] == exp["tokens"]["cache_creation_input_tokens"]
            if exp["cost"] is None:
                assert row["sdk_total_cost_usd"] is None
            else:
                assert row["sdk_total_cost_usd"] == pytest.approx(exp["cost"])
                assert row["sdk_total_cost_usd"] >= 0
            assert row["model"]  # the SDK-reported model (AC6), never empty

    @pytest.mark.asyncio
    async def test_issue_2651_guard_fails_when_usage_read_from_wrong_place(
        self, coordinator_with_db, monkeypatch
    ):
        """T7: the regression guard is real - reading the flat (parsed) metadata, which the
        canonical record does not populate, makes the recorded usage zero and the guard fire."""
        import backend.message_pipeline as mp

        def flat_only(message_data, parsed_message):
            return parsed_message.metadata or {}

        coordinator, _store, db = coordinator_with_db
        monkeypatch.setattr("backend.session_coordinator._nested_metadata", flat_only)
        sid = await _session(coordinator)
        callback = coordinator._create_message_callback(sid)
        for rec in _records():
            await callback(rec)
        rows = await _rows(db, sid)
        assert mp is not None
        assert sum(r["output_tokens"] + r["input_tokens"] for r in rows) == 0

    @pytest.mark.asyncio
    async def test_issue_2651_restart_resets_baseline_no_negative_or_total(self, coordinator_with_db):
        """Issue #2658: running totals continue across a resumed process and restart on a fresh
        one; neither ever yields a negative or a whole-session value."""
        coordinator, _store, db = coordinator_with_db
        sid = await _session(coordinator)
        callback = coordinator._create_message_callback(sid)

        def result(cost, out, running_in, running_out):
            return {"type": "result", "timestamp": 1.0, "session_id": sid, "metadata": {
                "usage": {"input_tokens": 1, "output_tokens": out},
                "model_usage": {"m": {"inputTokens": running_in, "outputTokens": running_out,
                                      "costUSD": cost}},
                "total_cost_usd": cost}}

        await callback(result(10.0, 100, 1, 100))  # fresh process
        await callback(result(25.0, 50, 2, 150))  # same process: totals grow
        await callback(result(26.0, 5, 3, 155))  # resumed after a restart: totals carried on
        coordinator._usage_baseline_by_session.pop(sid, None)  # Backend restart: baseline lost
        await callback(result(27.0, 5, 4, 160))  # continued, no baseline: cost unknown
        await callback(result(2.0, 7, 1, 7))  # reset: a fresh process restarts the totals
        await callback(result(1.0, 3, 1, 3))  # fresh again although the total fell
        rows = await _rows(db, sid)
        assert [r["sdk_total_cost_usd"] for r in rows] == [
            pytest.approx(10.0), pytest.approx(15.0), pytest.approx(1.0), None,
            pytest.approx(2.0), pytest.approx(1.0)]
        assert [r["output_tokens"] for r in rows] == [100, 50, 5, 5, 7, 3]

    @pytest.mark.asyncio
    async def test_issue_2651_sdk_model_used_and_configured_label_only_as_fallback(
        self, coordinator_with_db
    ):
        coordinator, _store, db = coordinator_with_db
        sid = await _session(coordinator)
        callback = coordinator._create_message_callback(sid)
        await callback({"type": "assistant", "session_id": sid, "metadata": {"model": "claude-x-1"}})
        await callback({"type": "result", "timestamp": 1.0, "session_id": sid, "metadata": {
            "usage": {"input_tokens": 1}, "total_cost_usd": 1.0}})
        # no assistant message this turn: the result's own model_usage names the model
        await callback({"type": "result", "timestamp": 2.0, "session_id": sid, "metadata": {
            "usage": {"input_tokens": 1}, "total_cost_usd": 2.0,
            "model_usage": {"claude-y-2": {"outputTokens": 1, "costUSD": 1.0}}}})
        rows = await _rows(db, sid)
        assert [r["model"] for r in rows] == ["claude-x-1", "claude-y-2"]


class TestComputeTurnUsage:
    def test_usage_is_per_turn_and_not_diffed(self):
        base = compute_turn_usage({"usage": {"cache_read_input_tokens": 1226263}}, None).baseline
        second = compute_turn_usage({"usage": {"cache_read_input_tokens": 1228165}}, base)
        third = compute_turn_usage({"usage": {"cache_read_input_tokens": 615588}}, second.baseline)
        assert second.usage["cache_read_input_tokens"] == 1228165
        assert third.usage["cache_read_input_tokens"] == 615588

    def test_model_usage_diff_used_when_usage_has_no_tokens(self):
        mu = lambda n: {"m": {"inputTokens": n, "outputTokens": 2 * n, "costUSD": n * 1.0}}  # noqa: E731
        first = compute_turn_usage({"model_usage": mu(5)}, None)
        second = compute_turn_usage({"model_usage": mu(8)}, first.baseline)
        # Issue #2658: with no baseline the running totals may span earlier turns: unknown.
        assert first.usage["input_tokens"] == 0 and first.cost is None
        assert second.usage["input_tokens"] == 3
        assert second.usage["output_tokens"] == 6
        assert second.cost == pytest.approx(3.0)

    def test_restored_lower_totals_never_yield_a_whole_session_value(self):
        """Issue #2658: a resumed process may report running totals LOWER than the previous
        result (restored from the transcript); without per-turn usage the turn is unknown."""
        mu = lambda n: {"m": {"inputTokens": n, "outputTokens": 2 * n, "costUSD": n * 1.0}}  # noqa: E731
        base = compute_turn_usage({"usage": {"input_tokens": 1}, "model_usage": mu(100),
                                   "total_cost_usd": 100.0}, None).baseline
        restored = compute_turn_usage({"usage": {"input_tokens": 0}, "model_usage": mu(90),
                                       "total_cost_usd": 90.0}, base)
        assert restored.cost is None and restored.per_model == {}
        assert restored.usage["input_tokens"] == 0
        after = compute_turn_usage({"usage": {"input_tokens": 2}, "model_usage": mu(92),
                                    "total_cost_usd": 92.0}, restored.baseline)
        assert after.cost == pytest.approx(2.0)

    def test_cache_write_split_and_subagent_folded_once(self):
        usage = {"cache_creation_input_tokens": 10,
                 "cache_creation": {"ephemeral_5m_input_tokens": 4, "ephemeral_1h_input_tokens": 6}}
        sub = {"input_tokens": 3, "cache_write_tokens_5m": 2, "cache_write_tokens": 2}
        turn = compute_turn_usage({"usage": usage}, None, sub)
        assert turn.usage["cache_creation_input_tokens"] == 12
        assert turn.usage["cache_write_tokens_5m"] == 6
        assert turn.usage["cache_write_tokens_1h"] == 6
        assert turn.usage["input_tokens"] == 3

    def test_missing_usage_and_cost_leave_baseline_untouched(self):
        base = compute_turn_usage({"total_cost_usd": 5.0, "usage": {"input_tokens": 1}}, None).baseline
        empty = compute_turn_usage({"is_error": True}, base)
        assert empty.cost is None and empty.baseline["cost"] == 5.0
        assert compute_turn_usage({"total_cost_usd": 7.0}, empty.baseline).cost == pytest.approx(2.0)
