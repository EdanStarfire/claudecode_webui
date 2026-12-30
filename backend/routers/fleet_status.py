"""Fleet activity endpoint: GET /api/fleet-status (issue #2681). Memory only, no message content."""

from fastapi import APIRouter
from fastapi.responses import JSONResponse

from shared.exception_handlers import handle_exceptions

from ..config_manager import DEFAULT_QUIET_MINUTES


def build_router(webui) -> APIRouter:
    router = APIRouter()

    @router.get("/api/fleet-status")
    @handle_exceptions("get fleet status")
    async def get_fleet_status():
        """Last activity and turn start of every non-ephemeral session that has one, plus the quiet threshold."""
        try:
            minutes = webui.tenant_context.load_config().at_a_glance.quiet_threshold_minutes
        except Exception:
            minutes = DEFAULT_QUIET_MINUTES
        return JSONResponse(
            webui.service.get_fleet_status(minutes), headers={"Cache-Control": "no-store"}
        )

    return router
