"""Agent reach endpoints (issue #2745): who a session can message and who can message it."""

from fastapi import APIRouter, HTTPException

from shared.exception_handlers import handle_exceptions


def build_router(webui) -> APIRouter:
    router = APIRouter()

    def _reach():
        legion_system = webui.service.coordinator.legion_system
        if legion_system is None:
            raise HTTPException(status_code=503, detail="Agent reach is not available")
        return legion_system.reach

    @router.get("/api/sessions/{session_id}/reach")
    @handle_exceptions("get session reach")
    async def get_session_reach(session_id: str):
        """Read-only result of the Reach and Reachable by settings, resolved live."""
        reach = _reach()
        summary = await reach.summary(session_id)
        if summary is None:
            raise HTTPException(status_code=404, detail="Session not found")
        selected = await reach.selected_entries(session_id)
        groups = {g["group_id"]: g["name"] for g in webui.service.coordinator.global_group_manager.list_groups()}
        selected["global_groups"] = [
            {"id": g["id"], "label": groups.get(g["id"], g["id"]), "missing": g["id"] not in groups}
            for g in selected["global_groups"]
        ]
        summary["selected"] = selected
        return summary

    @router.delete("/api/sessions/{session_id}/reach/limit")
    @handle_exceptions("lift session reach limit")
    async def lift_session_reach_limit(session_id: str):
        """Owner only (no MCP tool): lift the limits inherited from the creating agents."""
        _reach()
        if not await webui.service.get_session_exists(session_id):
            raise HTTPException(status_code=404, detail="Session not found")
        ok = await webui.service.coordinator.session_manager.set_reach_ceilings(session_id, [])
        if not ok:
            raise HTTPException(status_code=404, detail="Session not found")
        return {"success": True}

    return router
