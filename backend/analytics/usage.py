"""Pure usage/cost-normalization helpers for turn-level analytics.

Per-turn usage is defined once here (issue #2651): the live recorder and the usage recovery
both call ``compute_turn_usage``.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any


def _accumulate_subagent_usage(
    accum: dict[str, float] | None,
    usage: dict,
) -> dict[str, float]:
    """Sum one subagent AssistantMessage's usage into a running per-session accumulator.

    Unlike the main thread's cumulative-since-subprocess-start snapshots (see
    `_delta_from_baseline`), each subagent `AssistantMessage.usage` is already a
    per-call delta for that individual API call — it must be summed directly,
    never baseline-diffed (diffing would silently zero out everything after the
    first call, since there's no shared cumulative counter to diff against).
    """
    accum = dict(accum or {})
    cache_creation = usage.get("cache_creation") or {}
    cache_5m = int(cache_creation.get("ephemeral_5m_input_tokens") or 0)
    cache_1h = int(cache_creation.get("ephemeral_1h_input_tokens") or 0)
    accum["input_tokens"] = accum.get("input_tokens", 0) + int(usage.get("input_tokens") or 0)
    accum["output_tokens"] = accum.get("output_tokens", 0) + int(usage.get("output_tokens") or 0)
    accum["cache_read_input_tokens"] = accum.get("cache_read_input_tokens", 0) + int(
        usage.get("cache_read_input_tokens") or 0
    )
    accum["cache_write_tokens_5m"] = accum.get("cache_write_tokens_5m", 0) + cache_5m
    accum["cache_write_tokens_1h"] = accum.get("cache_write_tokens_1h", 0) + cache_1h
    # Flat total, kept in sync with the two TTL tiers above so callers never need
    # to re-derive it — AnalyticsStore.record_turn()/compute_cost() key off of this
    # flat name (or "cache_creation_input_tokens"), not the TTL-tier split.
    accum["cache_write_tokens"] = accum.get("cache_write_tokens", 0) + cache_5m + cache_1h
    return accum


_TOKEN_FIELDS = (
    "input_tokens", "output_tokens",
    "cache_creation_input_tokens", "cache_read_input_tokens",
)
_MODEL_USAGE_KEYS = {
    "input_tokens": "inputTokens",
    "output_tokens": "outputTokens",
    "cache_creation_input_tokens": "cacheCreationInputTokens",
    "cache_read_input_tokens": "cacheReadInputTokens",
}


@dataclass
class TurnUsage:
    """One finished turn's own usage, as the live recorder and the recovery both record it.

    ``per_model`` maps each SDK-reported model id to that turn's own token counts and cost
    (running-total difference of its ``model_usage`` entry); ``model`` is the model to label the
    row with when no configured label applies.
    """

    usage: dict
    cost: float | None
    model: str | None
    per_model: dict[str, dict] = field(default_factory=dict)
    baseline: dict[str, Any] = field(default_factory=dict)


def _nonneg_int(value: Any) -> int:
    try:
        return max(0, int(value or 0))
    except (TypeError, ValueError):
        return 0


def _model_usage_totals(model_usage: Any) -> dict[str, dict[str, float]]:
    """``model_usage`` (camelCase, per model, running totals) as snake_case totals + cost."""
    out: dict[str, dict[str, float]] = {}
    if not isinstance(model_usage, Mapping):
        return out
    for name, entry in model_usage.items():
        if not isinstance(entry, Mapping):
            continue
        row: dict[str, float] = {k: _nonneg_int(entry.get(c)) for k, c in _MODEL_USAGE_KEYS.items()}
        cost = entry.get("costUSD")
        row["cost"] = float(cost) if isinstance(cost, (int, float)) else 0.0
        row["has_cost"] = 1.0 if isinstance(cost, (int, float)) else 0.0
        out[str(name)] = row
    return out


def _running_delta(current: float, previous: float) -> float:
    """Per-turn value of a per-process running total. A total that went DOWN means a new CLI
    process started: the current value is then that process's first-turn value (never negative,
    never the previous process's total subtracted)."""
    return current - previous if current >= previous else current


def _split_cache_write(usage: Mapping) -> dict[str, int]:
    detail = usage.get("cache_creation")
    if not isinstance(detail, Mapping):
        return {}
    five, hour = _nonneg_int(detail.get("ephemeral_5m_input_tokens")), _nonneg_int(
        detail.get("ephemeral_1h_input_tokens")
    )
    return {"cache_write_tokens_5m": five, "cache_write_tokens_1h": hour} if five or hour else {}


def _dominant_model(per_model: dict[str, dict]) -> str | None:
    best, best_out = None, -1
    for name, row in per_model.items():
        out = row.get("output_tokens", 0)
        if out > best_out:
            best, best_out = name, out
    return best


def _process_state(new_models: dict, usage_in: Mapping | None, sub_accum: dict | None) -> str | None:
    """Whether this result opens a FRESH CLI process or CONTINUES one, from the result itself.

    A resumed process (restart, Backend restart, resume) carries the previous process's running
    totals on, a fresh one (new session, reset, crash without resume) starts them at this turn, and
    the launch record does not say which. On a fresh process's first turn the ``model_usage``
    running totals equal the turn's own ``usage`` plus its subagent usage; a continued process has
    more. ``None`` when the result carries no per-turn ``usage`` or no ``model_usage``.
    """
    if not new_models or usage_in is None:
        return None
    running = sum(row[k] for row in new_models.values() for k in _TOKEN_FIELDS)
    own = sum(_nonneg_int(usage_in.get(k)) for k in _TOKEN_FIELDS)
    if sub_accum:
        own += sum(int(sub_accum.get(k, 0)) for k in (
            "input_tokens", "output_tokens", "cache_read_input_tokens", "cache_write_tokens"))
    return "fresh" if running <= own else "continued"


def compute_turn_usage(
    meta: Mapping | None,
    baseline: dict[str, Any] | None,
    sub_accum: dict[str, float] | None = None,
    sdk_model: str | None = None,
) -> TurnUsage:
    """The single definition of a turn's usage, shared by the live recorder and the recovery.

    ``meta`` is the result record's own (nested) ``metadata``. Current SDK output: ``usage`` holds
    THIS turn's own values (recorded as they are); only ``model_usage`` and ``total_cost_usd`` are
    running totals per CLI process, converted here against ``baseline`` (the previous result's
    totals, kept across process launches; ``None`` when unknown). A resumed process continues the
    previous totals, a fresh one restarts them (``_process_state``): a fresh process's turn takes
    the totals as they are; any other turn that reports ``model_usage`` is differenced against the
    baseline, and with no baseline (or totals that went down: a resumed process restores older
    totals) its cost and per-model split are unknown (``None`` / empty, never a whole-session
    total). When ``usage`` has no tokens (older/partial results) the tokens
    come from the ``model_usage`` difference instead. Subagent usage (``sub_accum``, the sum of the
    turn's subagent assistant messages) is added exactly once.
    """
    meta = meta if isinstance(meta, Mapping) else {}
    base = baseline or {}
    new_models = _model_usage_totals(meta.get("model_usage"))
    usage_in = meta.get("usage")
    has_usage = isinstance(usage_in, Mapping) and any(
        _nonneg_int(usage_in.get(k)) for k in _TOKEN_FIELDS)
    state = _process_state(new_models, usage_in if has_usage else None, sub_accum)
    # Cost: total_cost_usd (else the model_usage cost sum) is a running total per process.
    total = meta.get("total_cost_usd")
    if not isinstance(total, (int, float)) or isinstance(total, bool):
        total = (
            sum(c["cost"] for c in new_models.values())
            if any(c["has_cost"] for c in new_models.values()) else None
        )
    if state == "fresh":
        base = {}  # this turn's running totals are its own values
        known = True
    elif not new_models:
        known = True  # nothing to judge the process by: the running-total rules alone apply
    else:
        # A continued (or undeterminable) process needs the previous totals; totals that went
        # DOWN were restored by a resumed process, not started from zero: unknown either way.
        has_base = "cost" in base or bool(base.get("models"))
        prev_cost = base.get("cost")
        went_down = prev_cost is not None and total is not None and total < prev_cost
        known = has_base and not went_down
    prev_models: dict = base.get("models") or {}

    per_model: dict[str, dict] = {}
    if known:
        for name, cur in new_models.items():
            prev = prev_models.get(name) or {}
            row = {k: int(_running_delta(cur[k], prev.get(k, 0))) for k in _TOKEN_FIELDS}
            row["cost"] = _running_delta(cur["cost"], prev.get("cost", 0.0)) if cur["has_cost"] else None
            per_model[name] = row

    usage: dict[str, Any]
    if has_usage:
        usage = {k: _nonneg_int(usage_in.get(k)) for k in _TOKEN_FIELDS}
        usage.update(_split_cache_write(usage_in))
    else:
        usage = {k: sum(r[k] for r in per_model.values()) for k in _TOKEN_FIELDS}

    cost: float | None = None
    new_base: dict[str, Any] = dict(base)
    if total is not None:
        if known:
            cost = _running_delta(float(total), float(base.get("cost") or 0.0))
        new_base["cost"] = float(total)
    if new_models:
        # Only models reported this turn move; a model absent from this turn keeps its total.
        new_base["models"] = {**prev_models, **new_models}
    if sub_accum:
        for k, v in sub_accum.items():
            usage[k] = usage.get(k, 0) + v
        # record_turn()/compute_cost() key off cache_creation_input_tokens first: the subagent's
        # flat cache-write total must fold into it or it would be dropped from cost estimation.
        sub_cache_write = sub_accum.get("cache_write_tokens", 0)
        if sub_cache_write:
            usage["cache_creation_input_tokens"] = (
                usage.get("cache_creation_input_tokens", 0) + sub_cache_write
            )
    model = sdk_model or _dominant_model(per_model) or (next(iter(new_models), None))
    return TurnUsage(usage, cost, model, per_model, new_base)
