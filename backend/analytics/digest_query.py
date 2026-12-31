"""At a Glance digest (issue #2639): counts and one spend sum over a trailing window.

One bounded set of aggregate queries (index range scans over the window, plus a memory scan of
follow-up items); no per-session work and no history reads. Only counts and sums leave the server.
Ephemeral sessions are left out of every count except spend (their cost is real).
"""
from __future__ import annotations

import time
from typing import Any

from ..config_manager import PricingConfig
from .aggregator import _cost_for_row
from .database import AnalyticsDB

WINDOW_SECONDS = 86400.0
_NOT_EPHEMERAL = "COALESCE(json_extract(extra_json, '$.eph'), 0) = 0"


async def _scalar(db: AnalyticsDB, sql: str, params: tuple) -> int:
    return int(await db.execute_scalar(sql, params) or 0)


async def compute_spend(
    db: AnalyticsDB, pricing: PricingConfig, since: float, until: float
) -> dict[str, Any]:
    """Spend over the window with the Analytics page's calculation (per-model token sums priced
    with the same rates). A model with no rates at all is "unknown", never $0."""
    rows = await db.execute_read(
        "SELECT model, COUNT(*) AS turns, SUM(input_tokens) AS input_tokens, "
        "SUM(output_tokens) AS output_tokens, SUM(cache_write_tokens) AS cache_write_tokens, "
        "SUM(cache_read_tokens) AS cache_read_tokens, "
        "SUM(cache_write_tokens_1h) AS cache_write_tokens_1h FROM turn_usage "
        "WHERE ts >= ? AND ts <= ? GROUP BY model",
        (since, until),
    )
    total = 0.0
    turns = unknown = 0
    for row in rows:
        n = int(row["turns"] or 0)
        turns += n
        counts = {k: row[k] or 0 for k in (
            "input_tokens", "output_tokens", "cache_write_tokens", "cache_read_tokens",
            "cache_write_tokens_1h")}
        cost, _known = _cost_for_row(pricing, row["model"], counts)
        if cost is None:
            unknown += n
        else:
            total += cost
    return {
        "usd": total if turns - unknown > 0 or turns == 0 else None,
        "turns": turns,
        "turns_without_cost": unknown,
    }


async def compute_digest(
    db: AnalyticsDB, pricing: PricingConfig, followup_counts: dict[str, int],
    now: float | None = None,
) -> dict[str, Any]:
    now = time.time() if now is None else now
    since = now - WINDOW_SECONDS
    window = (since, now)
    unread = await _scalar(
        db, "SELECT COUNT(*) FROM unread_turns WHERE ts >= ? AND ts <= ?", window
    )
    waited = await _scalar(
        db,
        "SELECT COUNT(DISTINCT session_id) FROM audit_events WHERE event_type='permission' "
        f"AND status='requested' AND timestamp >= ? AND timestamp <= ? AND {_NOT_EPHEMERAL}",
        window,
    )
    errors = await _scalar(
        db,
        "SELECT COUNT(*) FROM audit_events WHERE event_type='lifecycle' AND status='error' "
        f"AND timestamp >= ? AND timestamp <= ? AND {_NOT_EPHEMERAL}",
        window,
    )
    tracking_since = await db.execute_scalar(
        "SELECT value FROM digest_meta WHERE key='unread_tracking_since'", ()
    )
    return {
        "schema_version": 1,
        "generated_at": now,
        "window_seconds": WINDOW_SECONDS,
        "since": since,
        "turns_to_review": unread,
        "turns_to_review_complete": tracking_since is not None and float(tracking_since) <= since,
        "sessions_waited": waited,
        "errors": errors,
        "followups_due": int(followup_counts.get("came_due", 0)),
        "new_asks": int(followup_counts.get("new_asks", 0)),
        "spend": await compute_spend(db, pricing, since, now),
    }
