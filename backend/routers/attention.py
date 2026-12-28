"""Fleet attention endpoint: GET /api/attention (issue #2630). Memory only, no history reads."""

from fastapi import APIRouter
from fastapi.responses import JSONResponse

from shared.exception_handlers import handle_exceptions


def build_router(webui) -> APIRouter:
    router = APIRouter()

    @router.get("/api/attention")
    @handle_exceptions("get attention")
    async def get_attention():
        """Open prompts, errors and unread headlines of every non-ephemeral session that has any."""
        return JSONResponse(
            webui.service.get_attention(), headers={"Cache-Control": "no-store"}
        )

    return router
