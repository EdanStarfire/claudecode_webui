"""Global group endpoints: /api/global-groups* (issue #2550)"""

from fastapi import APIRouter, HTTPException

from shared.exception_handlers import handle_exceptions

from ..global_group_manager import DuplicateGroupNameError, GroupIdsMismatchError, PromoteError
from ._models import (
    GlobalGroupMembersRequest,
    GlobalGroupNameRequest,
    GlobalGroupPromoteRequest,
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

    async def _promote(request: GlobalGroupPromoteRequest, group_id: str | None):
        try:
            return await webui.service.promote_project_group(
                request.project_id,
                request.project_group_id,
                request.mode,
                group_id=group_id,
                name=request.name,
            )
        except PromoteError as e:
            status = 409 if e.code == "name_taken" else 404
            raise HTTPException(
                status_code=status, detail={"code": e.code, "message": str(e), **e.extra}
            ) from e

    # Create variant: reuses the group promoted from this project group, else creates one.
    @router.post("/api/global-groups/promote")
    @handle_exceptions("promote project group (create)")
    async def promote_create(request: GlobalGroupPromoteRequest):
        if request.mode != "create":
            raise HTTPException(status_code=400, detail="mode must be 'create'")
        return await _promote(request, None)

    # Merge variant: adds the project group's members to the existing group.
    @router.post("/api/global-groups/{group_id}/promote")
    @handle_exceptions("promote project group (merge)")
    async def promote_merge(group_id: str, request: GlobalGroupPromoteRequest):
        if request.mode != "merge":
            raise HTTPException(status_code=400, detail="mode must be 'merge'")
        return await _promote(request, group_id)

    return router
