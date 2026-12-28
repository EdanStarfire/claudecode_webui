"""At a Glance digest endpoint: GET /api/digest (issue #2639). Counts and sums only."""

import time

from fastapi import APIRouter
from fastapi.responses import JSONResponse

from shared.exception_handlers import handle_exceptions

from ..analytics.digest_query import WINDOW_SECONDS, compute_digest
from ..config_manager import PricingConfig


def build_router(webui) -> APIRouter:
    router = APIRouter()

    @router.get("/api/digest")
    @handle_exceptions("get digest")
    async def get_digest():
        """Last-24-hours summary across all sessions; 503 when analytics is unavailable."""
        db = getattr(webui, "analytics_db", None)
        if db is None or not db._initialized:
            return JSONResponse(
                status_code=503, content={"detail": "Analytics subsystem not available"}
            )
        try:
            cfg = webui.tenant_context.load_config()
            pricing = cfg.pricing if cfg.pricing else PricingConfig()
        except Exception:
            pricing = PricingConfig()
        counts = webui.service.followups.digest_counts(WINDOW_SECONDS)
        digest = await compute_digest(db, pricing, counts, time.time())
        return JSONResponse(digest, headers={"Cache-Control": "no-store"})

    return router
