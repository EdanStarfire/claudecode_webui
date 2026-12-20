"""Portfolio endpoints: /api/portfolio/* (issue #2430)."""

import logging
import sqlite3

from fastapi import APIRouter, Query
from fastapi.responses import JSONResponse

from shared.exception_handlers import handle_exceptions

from ..analytics.stints_query import StintsError, StintsQueryService, parse_window

logger = logging.getLogger(__name__)


def build_router(webui) -> APIRouter:
    router = APIRouter()

    def _unavailable() -> JSONResponse:
        return JSONResponse(
            status_code=503,
            content={"detail": {
                "code": "audit_unavailable",
                "message": "Audit subsystem not available",
            }},
        )

    @router.get("/api/portfolio/stints")
    @handle_exceptions("portfolio stints")
    async def get_portfolio_stints(
        since: str | None = Query(default=None),
        until: str | None = Query(default=None),
        project_id: str | None = Query(default=None),
    ):
        """Session stints (processing / paused / error) for a time window."""
        try:
            window = parse_window(since, until)
        except StintsError as e:
            return JSONResponse(status_code=e.status, content={"detail": e.detail})

        db = getattr(webui, "analytics_db", None)
        if db is None or not db._initialized or db._read_conn is None:
            return _unavailable()
        service = StintsQueryService(db, webui.service.get_session_manager())
        try:
            return await service.query(window[0], window[1], project_id or None)
        except StintsError as e:
            return JSONResponse(status_code=e.status, content={"detail": e.detail})
        except (sqlite3.Error, RuntimeError):
            logger.exception("Portfolio stints read failed")
            return _unavailable()

    return router
