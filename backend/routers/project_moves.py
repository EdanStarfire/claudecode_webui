"""Move sessions to another project: POST /api/sessions/move (issue #2744).

Owner-only REST; there is deliberately no MCP tool for it."""

from fastapi import APIRouter, HTTPException

from shared.exception_handlers import handle_exceptions

from ..project_move import MoveError
from ._models import SessionMoveRequest


def build_router(webui) -> APIRouter:
    router = APIRouter()

    @router.post("/api/sessions/move")
    @handle_exceptions("move sessions")
    async def move_sessions(request: SessionMoveRequest):
        """Dry run (``dry_run``) or move; the body reports every session as ok/moved/refused."""
        mover = webui.coordinator.project_mover
        try:
            run = mover.check if request.dry_run else mover.move
            return await run(
                request.session_ids, request.target_project_id,
                request.include_children, request.renames,
            )
        except MoveError as e:
            raise HTTPException(status_code=e.status, detail={"code": e.code, "message": e.message}) from e

    return router
