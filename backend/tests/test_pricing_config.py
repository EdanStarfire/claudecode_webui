"""Unit tests for PricingConfig, ModelRates, and compute_cost (issue #1125)."""


from backend.config_manager import (
    ModelRates,
    PricingConfig,
    compute_cost,
    normalize_model_id,
)

_SONNET = "claude-sonnet-4-6"
_OPUS = "claude-opus-4-7"
_HAIKU = "claude-haiku-4-5"


# ---------------------------------------------------------------------------
# ModelRates
# ---------------------------------------------------------------------------

def test_model_rates_defaults():
    r = ModelRates()
    assert r.input == 0.0
    assert r.output == 0.0
    assert r.cache_write == 0.0
    assert r.cache_read == 0.0


def test_model_rates_round_trip():
    r = ModelRates(input=3.0, output=15.0, cache_write=3.75, cache_read=0.30)
    d = r.to_dict()
    r2 = ModelRates.from_dict(d)
    assert r2.input == r.input
    assert r2.output == r.output
    assert r2.cache_write == r.cache_write
    assert r2.cache_read == r.cache_read


# ---------------------------------------------------------------------------
# PricingConfig defaults
# ---------------------------------------------------------------------------

def test_pricing_config_default_rates_exist():
    p = PricingConfig()
    assert _SONNET in p.rates
    assert _OPUS in p.rates
    assert _HAIKU in p.rates


def test_pricing_config_default_model():
    p = PricingConfig()
    assert p.default_model == _SONNET


def test_pricing_config_sonnet_rates_positive():
    p = PricingConfig()
    r = p.rates[_SONNET]
    assert r.input > 0
    assert r.output > 0
    assert r.cache_write > 0
    assert r.cache_read > 0


# ---------------------------------------------------------------------------
# PricingConfig round-trip serialisation
# ---------------------------------------------------------------------------

def test_pricing_config_round_trip():
    p = PricingConfig()
    d = p.to_dict()
    p2 = PricingConfig.from_dict(d)

    assert p2.default_model == p.default_model
    for model_id, rates in p.rates.items():
        assert model_id in p2.rates
        r2 = p2.rates[model_id]
        assert r2.input == rates.input
        assert r2.output == rates.output


def test_pricing_config_from_dict_merges_with_defaults():
    """Custom rates in config must not erase built-in defaults for other models."""
    data = {
        "default_model": _SONNET,
        "rates": {
            "my-model": {"input": 1.0, "output": 5.0, "cache_write": 1.25, "cache_read": 0.10},
        },
    }
    p = PricingConfig.from_dict(data)
    assert "my-model" in p.rates
    assert _SONNET in p.rates  # built-in default retained


# ---------------------------------------------------------------------------
# get_rates
# ---------------------------------------------------------------------------

def test_get_rates_known_model():
    p = PricingConfig()
    rates, known = p.get_rates(_SONNET)
    assert rates is not None
    assert known is True


def test_get_rates_alias():
    p = PricingConfig()
    rates, known = p.get_rates("sonnet")
    assert rates is not None
    assert known is True


def test_get_rates_unknown_model_uses_default_rate_flagged():
    p = PricingConfig()
    rates, known = p.get_rates("some-future-model-xyz")
    assert known is False
    assert rates is p.rates[p.default_model]


def test_get_rates_none_model_uses_default_rate_flagged():
    p = PricingConfig()
    rates, known = p.get_rates(None)
    assert known is False
    assert rates is p.rates[p.default_model]


def test_get_rates_without_default_rates_is_none():
    assert PricingConfig(rates={}, default_model="none").get_rates("x") == (None, False)


# ---------------------------------------------------------------------------
# compute_cost
# ---------------------------------------------------------------------------

def test_compute_cost_simple():
    rates = ModelRates(input=3.0, output=15.0, cache_write=0.0, cache_read=0.0)
    counts = {"input_tokens": 1_000_000, "output_tokens": 1_000_000}
    cost = compute_cost(rates, counts)
    assert abs(cost - 18.0) < 1e-9


def test_compute_cost_cache_tokens():
    rates = ModelRates(input=0.0, output=0.0, cache_write=3.75, cache_read=0.30)
    counts = {"cache_write_tokens": 1_000_000, "cache_read_tokens": 1_000_000}
    cost = compute_cost(rates, counts)
    assert abs(cost - 4.05) < 1e-9


def test_compute_cost_zero_tokens():
    rates = ModelRates(input=3.0, output=15.0, cache_write=3.75, cache_read=0.30)
    cost = compute_cost(rates, {})
    assert cost == 0.0


def test_compute_cost_partial_tokens():
    rates = ModelRates(input=3.0, output=15.0, cache_write=0.0, cache_read=0.0)
    counts = {"input_tokens": 500_000}
    cost = compute_cost(rates, counts)
    assert abs(cost - 1.5) < 1e-9


# ---------------------------------------------------------------------------
# normalize_model_id
# ---------------------------------------------------------------------------

def test_normalize_alias_sonnet():
    assert normalize_model_id("sonnet") == "claude-sonnet-5-6"


def test_normalize_alias_opus():
    assert normalize_model_id("opus") == "claude-opus-5-6"


def test_normalize_alias_haiku():
    assert normalize_model_id("haiku") == "claude-haiku-5-5"


def test_normalize_opusplan_alias():
    assert normalize_model_id("opusplan") == "claude-opus-5-6"


def test_normalize_unknown_returns_as_is():
    assert normalize_model_id("some-custom-model") == "some-custom-model"


def test_normalize_none_returns_none():
    assert normalize_model_id(None) is None


# ---------------------------------------------------------------------------
# Issue #2725: current prices, stored model IDs, saved copies of old defaults
# ---------------------------------------------------------------------------

import pytest  # noqa: E402


@pytest.mark.parametrize("stored,canonical", [
    ("claude-haiku-4-5-20251001", "claude-haiku-4-5"),
    ("claude-opus-4-7[1m]", "claude-opus-4-7"),
    ("claude-sonnet-4-20250514", "claude-sonnet-4"),
    ("Claude-Opus-4.8", "claude-opus-4-8"),
    ("haiku-4-5", "claude-haiku-4-5"),
    ("claude-opus-4-0", "claude-opus-4"),
])
def test_issue_2725_stored_ids_resolve(stored, canonical):
    assert normalize_model_id(stored) == canonical
    assert PricingConfig().get_rates(stored)[1] is True


def test_issue_2725_current_family_priced():
    p = PricingConfig()
    for model in ("claude-fable-5-2", "claude-opus-5-6", "claude-sonnet-5-6", "claude-opus-5-5",
                  "claude-sonnet-5-5", "claude-haiku-5-5"):
        assert p.get_rates(model)[1] is True
    haiku = p.rates["claude-haiku-5-5"]
    assert (haiku.input, haiku.output, haiku.cache_write, haiku.cache_read) == (0.10, 0.50, 0.125, 0.01)
    assert haiku.cache_write_1h == 0.20
    assert p.rates["claude-haiku-4-5"].input == 1.0


def test_issue_2725_unlisted_model_priced_at_default_and_flagged():
    p = PricingConfig()
    rates, known = p.get_rates("claude-3-5-sonnet-20241022")
    assert known is False and rates is p.rates[p.default_model]


def test_issue_2725_zero_rate_local_model_is_known():
    p = PricingConfig.from_dict(_saved(**{"evo-x2--qwen": {"input": 0, "output": 0}}))
    rates, known = p.get_rates("evo-x2--qwen")
    assert known is True and rates.input == 0.0


def test_issue_2725_cache_write_split_priced():
    r = ModelRates(input=1.0, output=0.0, cache_write=1.25, cache_write_1h=2.0)
    only_total = compute_cost(r, {"cache_write_tokens": 1_000_000})
    assert only_total == pytest.approx(1.25)  # no split stored: 5-minute rate
    split = compute_cost(r, {"cache_write_tokens": 1_000_000, "cache_write_tokens_1h": 400_000})
    assert split == pytest.approx(0.6 * 1.25 + 0.4 * 2.0)


def test_issue_2725_single_owner_cache_write_applies_to_both_durations():
    r = ModelRates(input=3.0, cache_write=4.0)
    assert r.effective_cache_write_1h == 4.0
    cost = compute_cost(r, {"cache_write_tokens": 1_000_000, "cache_write_tokens_1h": 250_000})
    assert cost == pytest.approx(4.0)


def _saved(**rates):
    return {"default_model": _SONNET, "rates": rates}


def test_issue_2725_saved_old_defaults_replaced():
    old = {
        _OPUS: {"input": 15.0, "output": 75.0, "cache_write": 18.75, "cache_read": 1.5},
        _HAIKU: {"input": 0.8, "output": 4.0, "cache_write": 1.0, "cache_read": 0.08},
    }
    p = PricingConfig.from_dict(_saved(**old))
    assert p.rates[_OPUS].input == 5.0
    assert p.rates[_HAIKU].input == 1.0 and p.rates[_HAIKU].cache_write == 1.25


def test_issue_2725_owner_edits_kept():
    edited = {_OPUS: {"input": 15.0, "output": 70.0, "cache_write": 18.75, "cache_read": 1.5}}
    p = PricingConfig.from_dict(_saved(**edited))
    assert p.rates[_OPUS].output == 70.0
    # A saved copy that carries the 1-hour rate was written by this version: always kept.
    again = PricingConfig.from_dict(PricingConfig.from_dict(_saved(**{
        _OPUS: {"input": 15.0, "output": 75.0, "cache_write": 18.75, "cache_read": 1.5,
                "cache_write_1h": 30.0}})).to_dict())
    assert again.rates[_OPUS].input == 15.0
    # Custom model ids are never touched.
    custom = PricingConfig.from_dict(_saved(**{"my-model": {"input": 1.0}}))
    assert custom.rates["my-model"].input == 1.0


# The owner's real saved price table (issue #2725): one cache-write column, no 1-hour key.
_OWNER = {
    "claude-sonnet-4-6": (3, 15, 3.75, 0.3), "claude-opus-4-7": (15, 75, 18.75, 1.5),
    "claude-haiku-4-5": (0.8, 4, 1, 0.08), "claude-sonnet-5": (2, 10, 4, 0.2),
    "sonnet": (2, 10, 4, 0.1), "opus": (4, 20, 8, 0.2), "claude-opus-5-6": (4, 20, 8, 0.2),
    "claude-sonnet-5-5": (2, 10, 4, 0.1), "claude-opus-5-5": (4, 20, 8, 0.2),
    "claude-fable-5-1": (10, 50, 20, 0.25), "claude-haiku-4-5-20251001": (1, 5, 2, 0.1),
    "evo-x2--qwen/qwen3.8-27b": (0, 0, 0, 0), "evo-x2--google/gemma-4-12b-qat": (0, 0, 0, 0),
    "evo-x2--prism-ml/bonsai-27b": (0, 0, 0, 0), "claude-opus-5": (5, 25, 10, 0.5),
    "claude-haiku-5-5": (0.1, 0.5, 0.2, 0.01),
}


def _owner_config():
    rates = {
        m: {"input": i, "output": o, "cache_write": w, "cache_read": r}
        for m, (i, o, w, r) in _OWNER.items()
    }
    return PricingConfig.from_dict({"default_model": "sonnet", "rates": rates})


def test_issue_2725_owner_table_values_preserved():
    p = _owner_config()
    for model, (i, o, w, r) in _OWNER.items():
        if model in ("claude-opus-4-7", "claude-haiku-4-5", "claude-sonnet-4-6"):
            continue
        got = p.rates[model]
        assert (got.input, got.output, got.cache_write, got.cache_read) == (i, o, w, r), model
        assert got.effective_cache_write_1h == w, model  # one owner value for both durations


def test_issue_2725_owner_table_old_defaults_refreshed():
    p = _owner_config()
    haiku = p.rates["claude-haiku-4-5"]
    assert (haiku.input, haiku.output, haiku.cache_write, haiku.cache_read) == (1.0, 5.0, 1.25, 0.10)
    opus = p.rates["claude-opus-4-7"]
    assert (opus.input, opus.output, opus.cache_read) == (5.0, 25.0, 0.50)
    assert p.rates["claude-sonnet-4-6"].input == 3.0


def test_issue_2725_owner_table_resolution():
    p = _owner_config()
    for model in ("evo-x2--qwen/qwen3.8-27b", "evo-x2--google/gemma-4-12b-qat"):
        rates, known = p.get_rates(model)
        assert known is True and rates.input == rates.output == 0.0
    assert p.get_rates("sonnet")[0].cache_read == 0.1      # owner's alias entry applies
    assert p.get_rates("opus")[0].input == 4.0
    rates, known = p.get_rates("claude-haiku-4-5-20251001")
    assert known is True and rates.cache_write == 2
    rates, known = p.get_rates("some-new-model")
    assert known is False and rates is p.rates["sonnet"]   # default model "sonnet"
    # Survives a save and reload unchanged
    again = PricingConfig.from_dict(p.to_dict())
    assert again.rates["claude-opus-5-5"].cache_write == 8
    assert again.rates["claude-haiku-4-5"].input == 1.0
