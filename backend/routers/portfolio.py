"""Portfolio endpoints: /api/portfolio/* (issue #2430)."""

import logging
import sqlite3

from fastapi import APIRouter, Query
from fastapi.responses import JSONResponse

from shared.exception_handlers import handle_exceptions

from ..analytics.session_runs_query import load_session_runs
from ..analytics.stints_query import (
    IDLE_REBUILD,
    StintsError,
    StintsQueryService,
    parse_resolution,
    parse_runs,
    parse_window,
)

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
        resolution_ms: str | None = Query(default=None),
        runs: str | None = Query(default=None),
        session_id: str | None = Query(default=None),
    ):
        """Session stints (processing / paused / error) for a time window."""
        try:
            window = parse_window(since, until)
            resolution = parse_resolution(resolution_ms)
            runs_mode = parse_runs(runs)
        except StintsError as e:
            return JSONResponse(status_code=e.status, content={"detail": e.detail})

        db = getattr(webui, "analytics_db", None)
        if db is None or not db._initialized or db._read_conn is None:
            return _unavailable()
        backfill = getattr(webui, "history_backfill", None)
        service = StintsQueryService(db, webui.service.get_session_manager(), backfill)
        try:
            result = await service.query(
                window[0], window[1], project_id or None, resolution,
                runs_mode, session_id or None,
            )
            if backfill is not None:  # non-blocking: incomplete sessions jump the queue
                backfill.prioritize([s["session_id"] for s in result["sessions"]])
            return result
        except StintsError as e:
            return JSONResponse(status_code=e.status, content={"detail": e.detail})
        except (sqlite3.Error, RuntimeError):
            logger.exception("Portfolio stints read failed")
            return _unavailable()

    @router.get("/api/portfolio/sessions/{session_id}/runs")
    @handle_exceptions("portfolio session runs")
    async def get_session_runs(session_id: str):
        """Earlier runs of a session (issue #2548), newest first: the owner-reset boundaries of #2537 joined
        with the session's reset archives by time. Reads only audit rows and a directory listing, never an
        archive's content. 404 unknown session, 503 audit unavailable."""
        manager = webui.service.get_session_manager()
        info = await manager.get_session_info(session_id)
        if info is None:
            return JSONResponse(status_code=404, content={"detail": {
                "code": "session_not_found", "message": "Session not found"}})
        db = getattr(webui, "analytics_db", None)
        if db is None or not db._initialized or db._read_conn is None:
            return _unavailable()
        try:
            return await load_session_runs(db, webui.service.coordinator, info)
        except (sqlite3.Error, RuntimeError):
            logger.exception("Portfolio session runs read failed")
            return _unavailable()

    @router.get("/api/portfolio/history-rebuild")
    @handle_exceptions("portfolio history rebuild")
    async def get_history_rebuild():
        """Progress of the automatic history backfill (issue #2437); never a 503."""
        backfill = getattr(webui, "history_backfill", None)
        return {
            "history_rebuild": (
                backfill.history_rebuild() if backfill is not None else dict(IDLE_REBUILD)
            )
        }

    @router.post("/api/portfolio/history-rebuild")
    @handle_exceptions("portfolio history rebuild force")
    async def force_history_rebuild(body: dict):
        """Force a rebuild of one session: ``{session_id, mode: "resume"|"full"}``."""
        session_id = body.get("session_id")
        mode = body.get("mode", "resume")
        if not isinstance(session_id, str) or not session_id or mode not in ("resume", "full"):
            return JSONResponse(status_code=422, content={"detail": {
                "code": "invalid_request",
                "message": "session_id (string) and mode ('resume' or 'full') are required",
            }})
        backfill = getattr(webui, "history_backfill", None)
        if backfill is None:
            return JSONResponse(status_code=503, content={"detail": {
                "code": "history_backfill_unavailable",
                "message": "History backfill is not running",
            }})
        try:
            await backfill.force(session_id, mode)
        except KeyError:
            return JSONResponse(status_code=404, content={"detail": {
                "code": "session_not_found", "message": "Unknown session",
            }})
        return {"queued": True, "history_rebuild": backfill.history_rebuild()}

    return router
