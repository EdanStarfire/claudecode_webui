"""Analytics usage endpoints: GET /api/analytics/usage (issue #1132), usage recovery report (#2651)."""
from __future__ import annotations

import asyncio
import time

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import JSONResponse

from shared.exception_handlers import handle_exceptions

from ..analytics.aggregator import (
    aggregate_by_session,
    aggregate_by_time,
    compute_bucket_totals,
    compute_session_totals,
)
from ..analytics.archive_names import get_archive_name_index
from ..config_manager import PricingConfig

_VALID_GROUP_BY = {"session", "hour", "day"}


def build_router(webui) -> APIRouter:
    router = APIRouter()

    def _get_pricing() -> PricingConfig:
        try:
            cfg = webui.tenant_context.load_config()
            return cfg.pricing if cfg.pricing else PricingConfig()
        except Exception:
            return PricingConfig()

    def _db():
        db = getattr(webui, "analytics_db", None)
        if db is None or not db._initialized:
            return None
        return db

    def _unavailable():
        return JSONResponse(
            status_code=503,
            content={"detail": "Analytics subsystem not available"},
        )

    async def _enrich_session_rows(rows: list[dict], webui) -> None:
        """Fill session_name, is_minion, parent_session_id from SessionManager."""
        try:
            sm = webui.service.get_session_manager()
        except AttributeError:
            return
        gone: list[dict] = []
        for row in rows:
            sid = row["session_id"]
            # Issue #1941: source the deleted signal from the row's own
            # deleted_at field rather than session-manager absence — analytics
            # rows now outlive session deletion, and a session directory being
            # gone is not itself proof the row is flagged deleted (nor is
            # session-manager presence proof it isn't, for edge cases like
            # archived-but-not-deleted sessions), so deleted_at is the single
            # source of truth.
            if row.get("deleted_at") is not None:
                gone.append(row)
                continue
            info = await sm.get_session_info(sid)
            if info is None:
                gone.append(row)
            else:
                row["session_name"] = getattr(info, "name", None) or sid[:8]
                row["is_minion"] = getattr(info, "is_minion", False) or False
                row["parent_session_id"] = getattr(info, "parent_overseer_id", None)
                row["system_kind"] = getattr(info, "system_kind", None)  # issue #2723
        if not gone:
            return
        # Issue #2660: a deleted session keeps its last archived name.
        try:
            archived = await get_archive_name_index(sm.data_dir).alookup_many(
                r["session_id"] for r in gone
            )
        except Exception:
            archived = {}
        for row in gone:
            row["deleted"] = True
            identity = archived.get(row["session_id"])
            if identity is None:
                row["session_name"] = "(deleted)"
                continue
            row["session_name"] = identity.name
            row["is_minion"] = identity.parent_session_id is not None
            row["parent_session_id"] = identity.parent_session_id

    @router.get("/api/analytics/usage")
    @handle_exceptions("analytics usage")
    async def get_analytics_usage(
        since: int | None = Query(default=None, description="Start of range (Unix seconds)"),
        until: int | None = Query(default=None, description="End of range (Unix seconds)"),
        session_ids: str | None = Query(default=None, description="Comma-separated session IDs"),
        models: str | None = Query(default=None, description="Comma-separated model names"),
        group_by: str = Query(..., description="Aggregation mode: session | hour | day"),
        include_deleted: bool = Query(
            default=True, description="Include usage/cost from deleted sessions"
        ),
    ):
        if group_by not in _VALID_GROUP_BY:
            raise HTTPException(
                status_code=422,
                detail=f"group_by must be one of: {', '.join(sorted(_VALID_GROUP_BY))}",
            )

        db = _db()
        if db is None:
            return _unavailable()

        now = time.time()
        effective_since = float(since) if since is not None else now - 86400.0
        effective_until = float(until) if until is not None else now

        sid_list = [s.strip() for s in session_ids.split(",")] if session_ids else None
        model_list = [m.strip() for m in models.split(",")] if models else None

        pricing = _get_pricing()

        if group_by == "session":
            rows = await aggregate_by_session(
                db, pricing, effective_since, effective_until, sid_list, model_list,
                include_deleted=include_deleted,
            )
            await _enrich_session_rows(rows, webui)
            totals = compute_session_totals(rows)
            totals["default_model"] = pricing.default_model
            return {
                "group_by": "session",
                "since": effective_since,
                "until": effective_until,
                "rows": rows,
                "totals": totals,
            }
        else:
            buckets = await aggregate_by_time(
                db, pricing, group_by, effective_since, effective_until, sid_list, model_list,
                include_deleted=include_deleted,
            )
            totals = compute_bucket_totals(buckets)
            totals["default_model"] = pricing.default_model
            return {
                "group_by": group_by,
                "since": effective_since,
                "until": effective_until,
                "buckets": buckets,
                "totals": totals,
            }

    @router.get("/api/analytics/usage-recovery")
    @handle_exceptions("analytics usage recovery")
    async def get_usage_recovery_report(session_id: str | None = Query(default=None)):
        """Issue #2651: read-only dry run of the usage recovery (per-model discovery + totals).

        Same report as ``python -m backend.analytics.usage_recovery --discover --json``; writes
        nothing. The scan runs in a worker thread and can take minutes on large data directories.
        """
        from ..analytics.usage_recovery import build_report

        if _db() is None:
            return _unavailable()
        config = webui.tenant_context.load_config()
        return await asyncio.to_thread(
            build_report, webui.tenant_context.data_dir, config, session=session_id
        )

    @router.get("/api/analytics/owner-actions/status")
    @handle_exceptions("owner actions status")
    async def get_owner_actions_status():
        """Issue #2671: from when the owner-action data is complete, and the backfill coverage."""
        from ..analytics.owner_actions import owner_actions_status

        db = _db()
        if db is None:
            return _unavailable()
        days = webui.tenant_context.load_config().analytics.retention_days
        return JSONResponse(
            await owner_actions_status(db, days), headers={"Cache-Control": "no-store"}
        )

    return router
