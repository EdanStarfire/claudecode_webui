"""Unit tests for src/analytics/aggregator.py (issue #1132)."""
from __future__ import annotations

import pytest

from backend.analytics.aggregator import (
    aggregate_by_session,
    aggregate_by_time,
    compute_bucket_totals,
    compute_session_totals,
)
from backend.analytics.database import AnalyticsDB
from backend.config_manager import ModelRates, PricingConfig

_SONNET = "claude-sonnet-4-6"
_HAIKU = "claude-haiku-4-5"
_UNKNOWN = "future-model-xyz"

# Deterministic pricing for tests (input=2.0, output=10.0 USD/M tokens)
_PRICING = PricingConfig(
    rates={
        _SONNET: ModelRates(input=2.0, output=10.0, cache_write=0.0, cache_read=0.0),
        _HAIKU: ModelRates(input=1.0, output=5.0, cache_write=0.0, cache_read=0.0),
    },
    default_model=_SONNET,
)

# Reference timestamp: 2024-01-15 12:00:00 UTC
_BASE_TS = 1705320000.0
_HOUR = 3600.0
_DAY = 86400.0


@pytest.fixture
async def db(tmp_path):
    d = AnalyticsDB(tmp_path / "analytics.db")
    await d.initialize()
    yield d
    await d.close()


async def _mark_deleted(db: AnalyticsDB, session_id: str, deleted_at: float = _BASE_TS + 1) -> None:
    """Insert/update a session_usage row with deleted_at set (issue #1941),
    without going through AnalyticsStore/record_turn — lets aggregator tests
    exercise the include_deleted join independently of turn_usage seeding."""
    await db.execute_write(
        """
        INSERT INTO session_usage (session_id, turn_count, last_updated, deleted_at)
        VALUES (?, 0, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET deleted_at = excluded.deleted_at
        """,
        (session_id, deleted_at, deleted_at),
    )


async def _seed(db: AnalyticsDB, rows: list[dict]) -> None:
    """Insert rows into turn_usage for testing."""
    sql = """
        INSERT INTO turn_usage
            (session_id, turn_seq, model, input_tokens, output_tokens,
             cache_write_tokens, cache_read_tokens, sdk_total_cost_usd, ts,
             cache_write_tokens_1h)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id, turn_seq) DO NOTHING
    """
    for r in rows:
        await db.execute_write(sql, (
            r["session_id"],
            r["turn_seq"],
            r.get("model", _SONNET),
            r.get("input_tokens", 0),
            r.get("output_tokens", 0),
            r.get("cache_write_tokens", 0),
            r.get("cache_read_tokens", 0),
            r.get("sdk_total_cost_usd"),
            r.get("ts", _BASE_TS),
            r.get("cache_write_tokens_1h", 0),
        ))


# ---------------------------------------------------------------------------
# aggregate_by_session
# ---------------------------------------------------------------------------


async def test_session_empty_range(db):
    rows = await aggregate_by_session(db, _PRICING, _BASE_TS, _BASE_TS + _DAY)
    assert rows == []


async def test_session_one_session(db):
    await _seed(db, [
        {"session_id": "s1", "turn_seq": 1, "input_tokens": 1000, "output_tokens": 500, "ts": _BASE_TS},
        {"session_id": "s1", "turn_seq": 2, "input_tokens": 2000, "output_tokens": 300, "ts": _BASE_TS + 60},
    ])
    rows = await aggregate_by_session(db, _PRICING, _BASE_TS - 1, _BASE_TS + _DAY)
    assert len(rows) == 1
    row = rows[0]
    assert row["session_id"] == "s1"
    assert row["turn_count"] == 2
    assert row["input_tokens"] == 3000
    assert row["output_tokens"] == 800
    # cost = (3000 * 2.0 + 800 * 10.0) / 1_000_000 = 0.006 + 0.008 = 0.014
    assert abs(row["estimated_cost_usd"] - 0.014) < 1e-9
    assert row["rates_known"] is True
    assert row["session_name"] is None  # not enriched at aggregator level
    assert row["is_minion"] is False


async def test_session_two_sessions(db):
    await _seed(db, [
        {"session_id": "s1", "turn_seq": 1, "input_tokens": 1000, "ts": _BASE_TS},
        {"session_id": "s2", "turn_seq": 1, "input_tokens": 2000, "ts": _BASE_TS + 60},
    ])
    rows = await aggregate_by_session(db, _PRICING, _BASE_TS - 1, _BASE_TS + _DAY)
    sids = {r["session_id"] for r in rows}
    assert sids == {"s1", "s2"}


async def test_session_since_until_filter(db):
    await _seed(db, [
        {"session_id": "s1", "turn_seq": 1, "input_tokens": 100, "ts": _BASE_TS - 100},  # before range
        {"session_id": "s2", "turn_seq": 1, "input_tokens": 200, "ts": _BASE_TS + 60},   # inside range
        {"session_id": "s3", "turn_seq": 1, "input_tokens": 300, "ts": _BASE_TS + _DAY + 100},  # after range
    ])
    rows = await aggregate_by_session(db, _PRICING, _BASE_TS, _BASE_TS + _DAY)
    assert len(rows) == 1
    assert rows[0]["session_id"] == "s2"


async def test_session_id_filter(db):
    await _seed(db, [
        {"session_id": "s1", "turn_seq": 1, "input_tokens": 100, "ts": _BASE_TS},
        {"session_id": "s2", "turn_seq": 1, "input_tokens": 200, "ts": _BASE_TS},
    ])
    rows = await aggregate_by_session(db, _PRICING, _BASE_TS - 1, _BASE_TS + _DAY, session_ids=["s1"])
    assert len(rows) == 1
    assert rows[0]["session_id"] == "s1"


async def test_model_filter(db):
    await _seed(db, [
        {"session_id": "s1", "turn_seq": 1, "model": _SONNET, "input_tokens": 100, "ts": _BASE_TS},
        {"session_id": "s2", "turn_seq": 1, "model": _HAIKU, "input_tokens": 200, "ts": _BASE_TS},
    ])
    rows = await aggregate_by_session(db, _PRICING, _BASE_TS - 1, _BASE_TS + _DAY, models=[_HAIKU])
    assert len(rows) == 1
    assert rows[0]["session_id"] == "s2"


async def test_unknown_model_no_rates(db):
    await _seed(db, [
        {"session_id": "s1", "turn_seq": 1, "model": _UNKNOWN, "input_tokens": 1000, "ts": _BASE_TS},
    ])
    # Use a pricing config with no default fallback match
    pricing_no_default = PricingConfig(rates={}, default_model=_UNKNOWN)
    rows = await aggregate_by_session(db, pricing_no_default, _BASE_TS - 1, _BASE_TS + _DAY)
    assert len(rows) == 1
    assert rows[0]["estimated_cost_usd"] is None
    assert rows[0]["rates_known"] is False


async def test_cache_tokens_included(db):
    await _seed(db, [
        {
            "session_id": "s1", "turn_seq": 1,
            "input_tokens": 0, "output_tokens": 0,
            "cache_write_tokens": 1000, "cache_read_tokens": 2000,
            "ts": _BASE_TS,
        },
    ])
    rows = await aggregate_by_session(db, _PRICING, _BASE_TS - 1, _BASE_TS + _DAY)
    assert rows[0]["cache_write_tokens"] == 1000
    assert rows[0]["cache_read_tokens"] == 2000


# ---------------------------------------------------------------------------
# compute_session_totals
# ---------------------------------------------------------------------------


def test_session_totals_empty():
    totals = compute_session_totals([])
    assert totals["session_count"] == 0
    assert totals["top_session"] is None
    assert totals["estimated_cost_usd"] == 0.0


def test_session_totals_top_session():
    rows = [
        {"session_id": "s1", "session_name": "A", "input_tokens": 100, "output_tokens": 0,
         "cache_write_tokens": 0, "cache_read_tokens": 0, "estimated_cost_usd": 0.5},
        {"session_id": "s2", "session_name": "B", "input_tokens": 200, "output_tokens": 0,
         "cache_write_tokens": 0, "cache_read_tokens": 0, "estimated_cost_usd": 1.2},
    ]
    totals = compute_session_totals(rows)
    assert totals["session_count"] == 2
    assert totals["input_tokens"] == 300
    assert abs(totals["estimated_cost_usd"] - 1.7) < 1e-9
    assert totals["top_session"]["session_id"] == "s2"


# ---------------------------------------------------------------------------
# aggregate_by_time (hour)
# ---------------------------------------------------------------------------


async def test_hourly_empty_range(db):
    buckets = await aggregate_by_time(db, _PRICING, "hour", _BASE_TS, _BASE_TS + _DAY)
    assert buckets == []


async def test_hourly_single_bucket(db):
    # Two turns in the same hour
    await _seed(db, [
        {"session_id": "s1", "turn_seq": 1, "input_tokens": 1000, "ts": _BASE_TS},
        {"session_id": "s1", "turn_seq": 2, "input_tokens": 500, "ts": _BASE_TS + 30},
    ])
    buckets = await aggregate_by_time(db, _PRICING, "hour", _BASE_TS - 1, _BASE_TS + _DAY)
    assert len(buckets) == 1
    bucket = buckets[0]
    assert bucket["by_token_type"]["input_tokens"] == 1500
    assert bucket["bucket_ts"] is not None


async def test_hourly_two_buckets(db):
    await _seed(db, [
        {"session_id": "s1", "turn_seq": 1, "input_tokens": 1000, "ts": _BASE_TS},
        {"session_id": "s1", "turn_seq": 2, "input_tokens": 500, "ts": _BASE_TS + _HOUR + 10},
    ])
    buckets = await aggregate_by_time(db, _PRICING, "hour", _BASE_TS - 1, _BASE_TS + _DAY)
    assert len(buckets) == 2
    total_input = sum(b["by_token_type"]["input_tokens"] for b in buckets)
    assert total_input == 1500


async def test_daily_grouping(db):
    await _seed(db, [
        {"session_id": "s1", "turn_seq": 1, "input_tokens": 100, "ts": _BASE_TS},
        {"session_id": "s1", "turn_seq": 2, "input_tokens": 200, "ts": _BASE_TS + _DAY + 10},
    ])
    buckets = await aggregate_by_time(db, _PRICING, "day", _BASE_TS - 1, _BASE_TS + 2 * _DAY)
    assert len(buckets) == 2


async def test_time_by_model_breakdown(db):
    await _seed(db, [
        {"session_id": "s1", "turn_seq": 1, "model": _SONNET, "input_tokens": 1000, "ts": _BASE_TS},
        {"session_id": "s2", "turn_seq": 1, "model": _HAIKU, "input_tokens": 500, "ts": _BASE_TS + 60},
    ])
    buckets = await aggregate_by_time(db, _PRICING, "hour", _BASE_TS - 1, _BASE_TS + _DAY)
    assert len(buckets) == 1
    by_model = buckets[0]["by_model"]
    models = {m["model"] for m in by_model}
    assert models == {_SONNET, _HAIKU}


async def test_time_by_model_rates_known(db):
    """rates_known must be exposed per by_model entry, correct for priced vs. unpriced models (issue #1830)."""
    pricing_no_default = PricingConfig(rates={_SONNET: _PRICING.rates[_SONNET]}, default_model=_UNKNOWN)
    await _seed(db, [
        {"session_id": "s1", "turn_seq": 1, "model": _SONNET, "input_tokens": 1000, "ts": _BASE_TS},
        {"session_id": "s2", "turn_seq": 1, "model": _UNKNOWN, "input_tokens": 500, "ts": _BASE_TS + 60},
    ])
    buckets = await aggregate_by_time(db, pricing_no_default, "hour", _BASE_TS - 1, _BASE_TS + _DAY)
    assert len(buckets) == 1
    by_model = {m["model"]: m for m in buckets[0]["by_model"]}
    assert by_model[_SONNET]["rates_known"] is True
    assert by_model[_UNKNOWN]["rates_known"] is False


async def test_time_token_type_matches_model_sum(db):
    """Per-token-type total must equal the sum of per-model totals for the same bucket."""
    await _seed(db, [
        {"session_id": "s1", "turn_seq": 1, "model": _SONNET, "input_tokens": 1000, "output_tokens": 200, "ts": _BASE_TS},
        {"session_id": "s2", "turn_seq": 1, "model": _HAIKU, "input_tokens": 500, "output_tokens": 100, "ts": _BASE_TS + 60},
    ])
    buckets = await aggregate_by_time(db, _PRICING, "hour", _BASE_TS - 1, _BASE_TS + _DAY)
    assert len(buckets) == 1
    bucket = buckets[0]
    by_model_input = sum(m["input_tokens"] for m in bucket["by_model"])
    by_model_output = sum(m["output_tokens"] for m in bucket["by_model"])
    assert bucket["by_token_type"]["input_tokens"] == by_model_input
    assert bucket["by_token_type"]["output_tokens"] == by_model_output


# ---------------------------------------------------------------------------
# compute_bucket_totals
# ---------------------------------------------------------------------------


def test_bucket_totals_empty():
    totals = compute_bucket_totals([])
    assert totals["input_tokens"] == 0
    assert totals["estimated_cost_usd"] == 0.0
    assert totals["session_count"] is None


def test_bucket_totals_sums():
    buckets = [
        {"by_token_type": {"input_tokens": 100, "output_tokens": 50, "cache_write_tokens": 0, "cache_read_tokens": 0, "estimated_cost_usd": 0.5}},
        {"by_token_type": {"input_tokens": 200, "output_tokens": 80, "cache_write_tokens": 10, "cache_read_tokens": 20, "estimated_cost_usd": 0.7}},
    ]
    totals = compute_bucket_totals(buckets)
    assert totals["input_tokens"] == 300
    assert totals["output_tokens"] == 130
    assert totals["cache_write_tokens"] == 10
    assert totals["cache_read_tokens"] == 20
    assert abs(totals["estimated_cost_usd"] - 1.2) < 1e-9


# ---------------------------------------------------------------------------
# by_token_type per-type cost fields (issue #1424)
# ---------------------------------------------------------------------------

# Pricing with non-zero cache rates to exercise all four breakdown fields
_PRICING_CACHE = PricingConfig(
    rates={
        _SONNET: ModelRates(input=2.0, output=10.0, cache_write=4.0, cache_read=1.0),
        _HAIKU: ModelRates(input=1.0, output=5.0, cache_write=2.0, cache_read=0.5),
    },
    default_model=_SONNET,
)


async def test_by_token_type_per_type_cost_fields_present(db):
    """Four *_cost_usd keys must be present in by_token_type."""
    await _seed(db, [
        {"session_id": "s1", "turn_seq": 1, "model": _SONNET, "input_tokens": 1000, "ts": _BASE_TS},
    ])
    buckets = await aggregate_by_time(db, _PRICING_CACHE, "hour", _BASE_TS - 1, _BASE_TS + _DAY)
    assert len(buckets) == 1
    tt = buckets[0]["by_token_type"]
    for key in ("input_cost_usd", "output_cost_usd", "cache_write_cost_usd", "cache_read_cost_usd"):
        assert key in tt, f"missing key: {key}"


async def test_by_token_type_per_type_cost_sum_equals_aggregate(db):
    """Sum of the four per-type costs must equal estimated_cost_usd (within float tolerance)."""
    await _seed(db, [
        {
            "session_id": "s1", "turn_seq": 1, "model": _SONNET,
            "input_tokens": 1000, "output_tokens": 500,
            "cache_write_tokens": 200, "cache_read_tokens": 400,
            "ts": _BASE_TS,
        },
        {
            "session_id": "s2", "turn_seq": 1, "model": _HAIKU,
            "input_tokens": 800, "output_tokens": 300,
            "cache_write_tokens": 100, "cache_read_tokens": 150,
            "ts": _BASE_TS + 60,
        },
    ])
    buckets = await aggregate_by_time(db, _PRICING_CACHE, "hour", _BASE_TS - 1, _BASE_TS + _DAY)
    assert len(buckets) == 1
    tt = buckets[0]["by_token_type"]
    breakdown_sum = (
        tt["input_cost_usd"]
        + tt["output_cost_usd"]
        + tt["cache_write_cost_usd"]
        + tt["cache_read_cost_usd"]
    )
    assert abs(breakdown_sum - tt["estimated_cost_usd"]) < 1e-9


async def test_by_token_type_per_type_cost_values_correct(db):
    """Verify numerical correctness of per-type costs for a single known-model bucket."""
    # Sonnet: input=2.0, output=10.0, cache_write=4.0, cache_read=1.0 USD/M
    await _seed(db, [
        {
            "session_id": "s1", "turn_seq": 1, "model": _SONNET,
            "input_tokens": 1_000_000, "output_tokens": 500_000,
            "cache_write_tokens": 250_000, "cache_read_tokens": 100_000,
            "ts": _BASE_TS,
        },
    ])
    buckets = await aggregate_by_time(db, _PRICING_CACHE, "hour", _BASE_TS - 1, _BASE_TS + _DAY)
    tt = buckets[0]["by_token_type"]
    assert abs(tt["input_cost_usd"] - 2.0) < 1e-9
    assert abs(tt["output_cost_usd"] - 5.0) < 1e-9
    assert abs(tt["cache_write_cost_usd"] - 1.0) < 1e-9
    assert abs(tt["cache_read_cost_usd"] - 0.1) < 1e-9


# ---------------------------------------------------------------------------
# include_deleted (issue #1941: deleted sessions' rows are preserved, only
# flagged via session_usage.deleted_at — never removed from turn_usage)
# ---------------------------------------------------------------------------


async def test_session_include_deleted_default_true(db):
    await _seed(db, [
        {"session_id": "s1", "turn_seq": 1, "input_tokens": 100, "ts": _BASE_TS},
        {"session_id": "s2", "turn_seq": 1, "input_tokens": 200, "ts": _BASE_TS},
    ])
    await _mark_deleted(db, "s2")
    rows = await aggregate_by_session(db, _PRICING, _BASE_TS - 1, _BASE_TS + _DAY)
    assert {r["session_id"] for r in rows} == {"s1", "s2"}


async def test_session_include_deleted_false_excludes_deleted(db):
    await _seed(db, [
        {"session_id": "s1", "turn_seq": 1, "input_tokens": 100, "ts": _BASE_TS},
        {"session_id": "s2", "turn_seq": 1, "input_tokens": 200, "ts": _BASE_TS},
    ])
    await _mark_deleted(db, "s2")
    rows = await aggregate_by_session(
        db, _PRICING, _BASE_TS - 1, _BASE_TS + _DAY, include_deleted=False
    )
    assert len(rows) == 1
    assert rows[0]["session_id"] == "s1"


async def test_session_deleted_at_field_exposed(db):
    await _seed(db, [{"session_id": "s1", "turn_seq": 1, "input_tokens": 100, "ts": _BASE_TS}])
    assert (await aggregate_by_session(db, _PRICING, _BASE_TS - 1, _BASE_TS + _DAY))[0]["deleted_at"] is None
    await _mark_deleted(db, "s1", deleted_at=1234.0)
    rows = await aggregate_by_session(db, _PRICING, _BASE_TS - 1, _BASE_TS + _DAY)
    assert rows[0]["deleted_at"] == 1234.0


async def test_time_include_deleted_default_true(db):
    await _seed(db, [
        {"session_id": "s1", "turn_seq": 1, "input_tokens": 100, "ts": _BASE_TS},
        {"session_id": "s2", "turn_seq": 1, "input_tokens": 200, "ts": _BASE_TS + 60},
    ])
    await _mark_deleted(db, "s2")
    buckets = await aggregate_by_time(db, _PRICING, "hour", _BASE_TS - 1, _BASE_TS + _DAY)
    assert len(buckets) == 1
    assert buckets[0]["by_token_type"]["input_tokens"] == 300


async def test_time_include_deleted_false_excludes_deleted(db):
    await _seed(db, [
        {"session_id": "s1", "turn_seq": 1, "input_tokens": 100, "ts": _BASE_TS},
        {"session_id": "s2", "turn_seq": 1, "input_tokens": 200, "ts": _BASE_TS + 60},
    ])
    await _mark_deleted(db, "s2")
    buckets = await aggregate_by_time(
        db, _PRICING, "hour", _BASE_TS - 1, _BASE_TS + _DAY, include_deleted=False
    )
    assert len(buckets) == 1
    assert buckets[0]["by_token_type"]["input_tokens"] == 100


async def test_by_token_type_unknown_model_zero_contribution(db):
    """Unknown-model rows contribute zero to per-type costs; known-model rows are unaffected."""
    pricing_no_default = PricingConfig(
        rates={_SONNET: ModelRates(input=2.0, output=10.0, cache_write=0.0, cache_read=0.0)},
        default_model=_UNKNOWN,  # unknown default so _UNKNOWN model has no rates
    )
    await _seed(db, [
        {"session_id": "s1", "turn_seq": 1, "model": _SONNET, "input_tokens": 1000, "ts": _BASE_TS},
        {"session_id": "s2", "turn_seq": 1, "model": _UNKNOWN, "input_tokens": 9999, "ts": _BASE_TS + 30},
    ])
    buckets = await aggregate_by_time(db, pricing_no_default, "hour", _BASE_TS - 1, _BASE_TS + _DAY)
    assert len(buckets) == 1
    tt = buckets[0]["by_token_type"]
    # Only the Sonnet row contributes: 1000 * 2.0 / 1_000_000 = 0.002
    assert abs(tt["input_cost_usd"] - 0.002) < 1e-9
    # The aggregate cost (estimated_cost_usd) is also only from Sonnet
    assert abs(tt["estimated_cost_usd"] - 0.002) < 1e-9


# ---------------------------------------------------------------------------
# Issue #2725: unpriced models, per-model pricing, 1-hour cache writes
# ---------------------------------------------------------------------------

async def test_issue_2725_unknown_model_priced_at_default_and_flagged(db):
    await _seed(db, [
        {"session_id": "s1", "turn_seq": 1, "model": _UNKNOWN, "input_tokens": 1_000_000},
    ])
    rows = await aggregate_by_session(db, _PRICING, _BASE_TS - 1, _BASE_TS + _DAY)
    assert rows[0]["estimated_cost_usd"] == pytest.approx(2.0)  # the default (sonnet) rate
    assert rows[0]["rates_known"] is False
    assert rows[0]["default_rate_models"] == [_UNKNOWN]
    totals = compute_session_totals(rows)
    assert totals["default_rate_models"] == [_UNKNOWN]
    assert totals["estimated_cost_usd"] == pytest.approx(2.0)
    assert "cost_incomplete" not in totals


async def test_issue_2725_session_priced_per_model(db):
    await _seed(db, [
        {"session_id": "s1", "turn_seq": 1, "model": _SONNET, "input_tokens": 1_000_000, "output_tokens": 10},
        {"session_id": "s1", "turn_seq": 2, "model": _HAIKU, "input_tokens": 1_000_000},
    ])
    rows = await aggregate_by_session(db, _PRICING, _BASE_TS - 1, _BASE_TS + _DAY)
    assert len(rows) == 1
    assert rows[0]["turn_count"] == 2
    assert rows[0]["estimated_cost_usd"] == pytest.approx(2.0 + 1.0 + 10 * 10 / 1e6)
    assert rows[0]["rates_known"] is True


async def test_issue_2725_time_totals_name_default_rate_and_tiered(db):
    pricing = PricingConfig()
    await _seed(db, [
        {"session_id": "s1", "turn_seq": 1, "model": "claude-haiku-5-5", "input_tokens": 1_000_000},
        {"session_id": "s1", "turn_seq": 2, "model": _UNKNOWN, "input_tokens": 5},
    ])
    buckets = await aggregate_by_time(db, pricing, "day", _BASE_TS - 1, _BASE_TS + _DAY)
    totals = compute_bucket_totals(buckets)
    assert totals["default_rate_models"] == [_UNKNOWN]
    assert totals["prompt_tier_models"] == ["claude-haiku-5-5"]
    assert totals["estimated_cost_usd"] == pytest.approx(0.10 + 5 * 3.0 / 1e6)


async def test_issue_2725_one_hour_cache_write_priced(db):
    pricing = PricingConfig()
    await _seed(db, [{
        "session_id": "s1", "turn_seq": 1, "model": "claude-haiku-4-5",
        "cache_write_tokens": 1_000_000, "cache_write_tokens_1h": 1_000_000,
    }])
    rows = await aggregate_by_session(db, pricing, _BASE_TS - 1, _BASE_TS + _DAY)
    assert rows[0]["estimated_cost_usd"] == pytest.approx(2.0)
    buckets = await aggregate_by_time(db, pricing, "day", _BASE_TS - 1, _BASE_TS + _DAY)
    assert buckets[0]["by_token_type"]["cache_write_cost_usd"] == pytest.approx(2.0)
