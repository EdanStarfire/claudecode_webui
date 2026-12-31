"""Pure SQL aggregation helpers for the analytics usage endpoint (issue #1132).

All functions are stateless — they receive an AnalyticsDB and a PricingConfig so
they can be unit-tested with in-memory databases and custom pricing.
"""
from __future__ import annotations

from typing import Any

from ..config_manager import (
    PricingConfig,
    compute_cost,
    compute_cost_breakdown,
    is_prompt_tiered,
)
from .database import AnalyticsDB

_TOKEN_FIELDS = ("input_tokens", "output_tokens", "cache_write_tokens", "cache_read_tokens")

# Priced like the four token kinds, but not reported: the 1-hour part of the cache writes.
_PRICE_FIELDS = (*_TOKEN_FIELDS, "cache_write_tokens_1h")
UNKNOWN_MODEL_LABEL = "(unknown model)"

_BUCKET_FMT = {
    "hour": "%Y-%m-%dT%H:00:00",
    "day": "%Y-%m-%d",
}


def _cost_for_row(
    pricing: PricingConfig, model: str | None, counts: dict[str, Any]
) -> tuple[float | None, bool]:
    """Return (estimated_cost_usd, rates_known) for a token-count dict."""
    rates, rates_known = pricing.get_rates(model)
    if rates is None:
        return None, False
    return compute_cost(rates, counts), rates_known


async def aggregate_by_session(
    db: AnalyticsDB,
    pricing: PricingConfig,
    since: float,
    until: float,
    session_ids: list[str] | None = None,
    models: list[str] | None = None,
    include_deleted: bool = True,
) -> list[dict[str, Any]]:
    """Return one row per session with summed token counts and estimated cost.

    Enrichment fields (session_name, is_minion, parent_session_id) are left as
    their defaults and filled in by the router layer.
    """
    wheres = ["turn_usage.ts >= ?", "turn_usage.ts <= ?"]
    params: list[Any] = [since, until]

    if session_ids:
        placeholders = ",".join("?" * len(session_ids))
        wheres.append(f"turn_usage.session_id IN ({placeholders})")
        params.extend(session_ids)
    if models:
        placeholders = ",".join("?" * len(models))
        wheres.append(f"turn_usage.model IN ({placeholders})")
        params.extend(models)
    if not include_deleted:
        wheres.append("session_usage.deleted_at IS NULL")

    where_clause = " AND ".join(wheres)
    sql = f"""
        SELECT
            turn_usage.session_id                AS session_id,
            turn_usage.model                      AS model,
            COUNT(*)                              AS turn_count,
            SUM(turn_usage.input_tokens)          AS input_tokens,
            SUM(turn_usage.output_tokens)         AS output_tokens,
            SUM(turn_usage.cache_write_tokens)    AS cache_write_tokens,
            SUM(turn_usage.cache_read_tokens)     AS cache_read_tokens,
            SUM(turn_usage.cache_write_tokens_1h) AS cache_write_tokens_1h,
            SUM(turn_usage.sdk_total_cost_usd)    AS sdk_reported_cost_usd,
            MAX(turn_usage.ts)                    AS last_active,
            MAX(session_usage.deleted_at)         AS deleted_at
        FROM turn_usage
        LEFT JOIN session_usage ON session_usage.session_id = turn_usage.session_id
        WHERE {where_clause}
        GROUP BY turn_usage.session_id, turn_usage.model
    """
    raw = await db.execute_read(sql, params)

    # One row per (session, model) from SQL; a session that ran several models is priced per
    # model and merged into one row labelled with the model that produced the most output.
    per_session: dict[str, list[dict[str, Any]]] = {}
    for row in raw:
        per_session.setdefault(row["session_id"], []).append(row)

    result: list[dict[str, Any]] = []
    for session_id, parts in per_session.items():
        counts = {f: sum(p.get(f) or 0 for p in parts) for f in _TOKEN_FIELDS}
        cost: float | None = None
        default_rate: list[str] = []
        for part in parts:
            part_counts = {f: part.get(f) or 0 for f in _PRICE_FIELDS}
            part_cost, known = _cost_for_row(pricing, part["model"], part_counts)
            if part_cost is not None:
                cost = (cost or 0.0) + part_cost
            if not known:
                default_rate.append(part["model"] or UNKNOWN_MODEL_LABEL)
        lead = max(parts, key=lambda p: p.get("output_tokens") or 0)
        sdk_costs = [p["sdk_reported_cost_usd"] for p in parts if p["sdk_reported_cost_usd"] is not None]
        result.append(
            {
                "session_id": session_id,
                "session_name": None,
                "is_minion": False,
                "parent_session_id": None,
                "model": lead["model"],
                "turn_count": sum(p["turn_count"] or 0 for p in parts),
                **counts,
                "estimated_cost_usd": cost,
                "sdk_reported_cost_usd": sum(sdk_costs) if sdk_costs else None,
                "rates_known": not default_rate,
                "default_rate_models": sorted(set(default_rate)),
                "prompt_tier_assumed": any(
                    is_prompt_tiered(p["model"]) and pricing.get_rates(p["model"])[1]
                    for p in parts
                ),
                "last_active": max(p["last_active"] for p in parts),
                "deleted_at": max((p["deleted_at"] for p in parts if p["deleted_at"] is not None), default=None),
            }
        )
    result.sort(key=lambda r: r["last_active"], reverse=True)
    return result


async def aggregate_by_time(
    db: AnalyticsDB,
    pricing: PricingConfig,
    group_by: str,
    since: float,
    until: float,
    session_ids: list[str] | None = None,
    models: list[str] | None = None,
    include_deleted: bool = True,
) -> list[dict[str, Any]]:
    """Return time-bucketed rows with by_token_type and by_model breakdowns.

    group_by must be 'hour' or 'day'.  Both breakdowns are computed in a single
    pass so the caller can toggle between them client-side without re-querying.
    """
    fmt = _BUCKET_FMT[group_by]
    wheres = ["turn_usage.ts >= ?", "turn_usage.ts <= ?"]
    params: list[Any] = [since, until]

    if session_ids:
        placeholders = ",".join("?" * len(session_ids))
        wheres.append(f"turn_usage.session_id IN ({placeholders})")
        params.extend(session_ids)
    if models:
        placeholders = ",".join("?" * len(models))
        wheres.append(f"turn_usage.model IN ({placeholders})")
        params.extend(models)
    if not include_deleted:
        wheres.append("session_usage.deleted_at IS NULL")

    where_clause = " AND ".join(wheres)
    # Unlike aggregate_by_session, this function never returns deleted_at, so the
    # join only earns its keep when actually filtering (include_deleted=False) —
    # skip it on the default include_deleted=True path.
    join_clause = (
        "LEFT JOIN session_usage ON session_usage.session_id = turn_usage.session_id"
        if not include_deleted
        else ""
    )
    # Group by bucket+model so we can build the per-model breakdown directly.
    sql = f"""
        SELECT
            strftime('{fmt}', turn_usage.ts, 'unixepoch')                               AS bucket_label,
            CAST(strftime('%s', strftime('{fmt}', turn_usage.ts, 'unixepoch')) AS INTEGER) AS bucket_ts,
            turn_usage.model               AS model,
            SUM(turn_usage.input_tokens)       AS input_tokens,
            SUM(turn_usage.output_tokens)      AS output_tokens,
            SUM(turn_usage.cache_write_tokens) AS cache_write_tokens,
            SUM(turn_usage.cache_read_tokens)  AS cache_read_tokens,
            SUM(turn_usage.cache_write_tokens_1h) AS cache_write_tokens_1h
        FROM turn_usage
        {join_clause}
        WHERE {where_clause}
        GROUP BY bucket_label, turn_usage.model
        ORDER BY bucket_label, turn_usage.model
    """
    raw = await db.execute_read(sql, params)

    # Aggregate per bucket
    bucket_map: dict[str, dict[str, Any]] = {}
    for row in raw:
        label = row["bucket_label"]
        if label not in bucket_map:
            bucket_map[label] = {
                "bucket_ts": row["bucket_ts"],
                "by_token_type": {
                    **{f: 0 for f in _TOKEN_FIELDS},
                    "input_cost_usd": 0.0,
                    "output_cost_usd": 0.0,
                    "cache_write_cost_usd": 0.0,
                    "cache_read_cost_usd": 0.0,
                },
                "by_model": [],
            }
        bucket = bucket_map[label]
        counts = {f: row.get(f) or 0 for f in _TOKEN_FIELDS}
        for f in _TOKEN_FIELDS:
            bucket["by_token_type"][f] += counts[f]
        rates, rates_known = pricing.get_rates(row["model"])
        if rates is not None:
            priced = {**counts, "cache_write_tokens_1h": row.get("cache_write_tokens_1h") or 0}
            breakdown = compute_cost_breakdown(rates, priced)
            for k, v in breakdown.items():
                bucket["by_token_type"][k] += v
            estimated_cost = sum(breakdown.values())
        else:
            estimated_cost = None
        bucket["by_model"].append(
            {
                "model": row["model"],
                **counts,
                "estimated_cost_usd": estimated_cost,
                "rates_known": rates_known,
                "prompt_tier_assumed": rates_known and is_prompt_tiered(row["model"]),
            }
        )

    # Add aggregate cost to by_token_type (sum of per-model costs)
    result: list[dict[str, Any]] = []
    for bucket in bucket_map.values():
        agg_cost = sum(
            m["estimated_cost_usd"] for m in bucket["by_model"] if m["estimated_cost_usd"] is not None
        )
        bucket["by_token_type"]["estimated_cost_usd"] = agg_cost
        result.append(bucket)

    return result


def _pricing_notes(rows: list[dict[str, Any]]) -> dict[str, Any]:
    """Models priced at the default model's rate (named) and models priced at their lower tier."""
    default_rate: set[str] = set()
    for r in rows:
        if r.get("default_rate_models"):
            default_rate.update(r["default_rate_models"])
        elif r.get("rates_known") is False:
            default_rate.add(r.get("model") or UNKNOWN_MODEL_LABEL)
    tiered = {r["model"] for r in rows if r.get("prompt_tier_assumed") and r.get("model")}
    return {
        "default_rate_models": sorted(default_rate),
        "prompt_tier_models": sorted(tiered),
            }


def compute_session_totals(rows: list[dict[str, Any]]) -> dict[str, Any]:
    """Compute fleet-level totals across a list of session rows."""
    totals: dict[str, Any] = {
        "input_tokens": 0,
        "output_tokens": 0,
        "cache_write_tokens": 0,
        "cache_read_tokens": 0,
        "estimated_cost_usd": 0.0,
        "session_count": len(rows),
        "top_session": None,
        **_pricing_notes(rows),
    }
    top: dict[str, Any] | None = None
    for row in rows:
        for f in _TOKEN_FIELDS:
            totals[f] += row.get(f) or 0
        cost = row.get("estimated_cost_usd") or 0.0
        totals["estimated_cost_usd"] += cost
        if top is None or cost > (top.get("estimated_cost_usd") or 0.0):
            top = row

    if top:
        totals["top_session"] = {
            "session_id": top["session_id"],
            "session_name": top.get("session_name"),
            "deleted": bool(top.get("deleted")),
            "estimated_cost_usd": top.get("estimated_cost_usd"),
        }

    return totals


def compute_bucket_totals(buckets: list[dict[str, Any]]) -> dict[str, Any]:
    """Compute fleet-level totals across a list of time buckets."""
    totals: dict[str, Any] = {
        "input_tokens": 0,
        "output_tokens": 0,
        "cache_write_tokens": 0,
        "cache_read_tokens": 0,
        "estimated_cost_usd": 0.0,
        "session_count": None,
        "top_session": None,
        **_pricing_notes([m for b in buckets for m in b.get("by_model", [])]),
    }
    for bucket in buckets:
        tt = bucket["by_token_type"]
        for f in _TOKEN_FIELDS:
            totals[f] += tt.get(f) or 0
        totals["estimated_cost_usd"] += tt.get("estimated_cost_usd") or 0.0

    return totals
