"""Global group endpoints: /api/global-groups* (issue #2550)"""

from fastapi import APIRouter, HTTPException

from shared.exception_handlers import handle_exceptions

from ..global_group_manager import DuplicateGroupNameError, GroupIdsMismatchError
from ._models import (
    GlobalGroupMembersRequest,
    GlobalGroupNameRequest,
    GlobalGroupReorderRequest,
)

NOT_FOUND = "Global group not found"


def build_router(webui) -> APIRouter:
    router = APIRouter()

    @router.get("/api/global-groups")
    @handle_exceptions("list global groups")
    async def list_global_groups():
        return {"groups": await webui.service.list_global_groups()}

    @router.post("/api/global-groups")
    @handle_exceptions("create global group")
    async def create_global_group(request: GlobalGroupNameRequest):
        try:
            group, groups = await webui.service.create_global_group(request.name)
        except DuplicateGroupNameError as e:
            raise HTTPException(status_code=409, detail=str(e)) from e
        return {"success": True, "group": group, "groups": groups}

    # Registered before "/{group_id}" (and "/members" with it): same FastAPI ordering rule as
    # kanban-groups/reorder, otherwise "reorder"/"members" would be read as a group_id.
    @router.put("/api/global-groups/reorder")
    @handle_exceptions("reorder global groups")
    async def reorder_global_groups(request: GlobalGroupReorderRequest):
        try:
            groups = await webui.service.reorder_global_groups(request.group_ids)
        except GroupIdsMismatchError as e:
            raise HTTPException(status_code=400, detail=str(e)) from e
        return {"success": True, "groups": groups}

    @router.put("/api/global-groups/members")
    @handle_exceptions("assign global group members")
    async def assign_global_group_members(request: GlobalGroupMembersRequest):
        result = await webui.service.assign_global_group_members(
            request.session_ids, request.group_id
        )
        if result is None:
            raise HTTPException(status_code=404, detail=NOT_FOUND)
        return result

    @router.put("/api/global-groups/{group_id}")
    @handle_exceptions("rename global group")
    async def rename_global_group(group_id: str, request: GlobalGroupNameRequest):
        try:
            group = await webui.service.rename_global_group(group_id, request.name)
        except DuplicateGroupNameError as e:
            raise HTTPException(status_code=409, detail=str(e)) from e
        if group is None:
            raise HTTPException(status_code=404, detail=NOT_FOUND)
        return {"success": True, "group": group}

    @router.delete("/api/global-groups/{group_id}")
    @handle_exceptions("delete global group")
    async def delete_global_group(group_id: str):
        """Delete the group and clear its members; sessions are never deleted."""
        cleared = await webui.service.delete_global_group(group_id)
        if cleared is None:
            raise HTTPException(status_code=404, detail=NOT_FOUND)
        return {"success": True, "cleared": cleared}

    return router
