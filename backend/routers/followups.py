"""Follow-up endpoints (issue #2631): thin layer over ``FollowUpService``."""

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from shared.exception_handlers import handle_exceptions

from ..followups import FollowUpError

_STATUS = {
    "validation": 422,
    "not_found": 404,
    "session_not_found": 404,
    "ephemeral_session": 409,
    "invalid_transition": 409,
    "revision_conflict": 409,
}


class FollowUpCreateRequest(BaseModel):
    what: str
    direction: str = "you"
    who: str | None = None
    why: str | None = None
    due: str | None = None


class FollowUpEditRequest(BaseModel):
    """Only fields present in the body change; null clears who/why/due."""
    what: str | None = None
    direction: str | None = None
    who: str | None = None
    why: str | None = None
    due: str | None = None
    expected_revision: int | None = None


class FollowUpActionRequest(BaseModel):
    reason: str | None = None
    expected_revision: int | None = None


class FollowUpSnoozeRequest(FollowUpActionRequest):
    until: str


def _refuse(e: FollowUpError) -> HTTPException:
    detail = {"code": e.code, "message": str(e), **e.extra}
    if e.field:
        detail["field"] = e.field
    return HTTPException(status_code=_STATUS.get(e.code, 400), detail=detail)


def build_router(webui) -> APIRouter:
    router = APIRouter()
    svc = webui.service.followups

    @router.get("/api/followups")
    @handle_exceptions("list follow-ups")
    async def list_followups():
        """Fleet request: open/snoozed/replied plus ignored-but-agent-updated, no history,
        with the server's local `today` and `utc_offset_minutes`."""
        return {"followups": svc.list_fleet(), **svc.clock()}

    @router.get("/api/sessions/{session_id}/followups/closed")
    @handle_exceptions("list closed follow-ups")
    async def list_closed(session_id: str, limit: int = 100, offset: int = 0):
        return await svc.list_closed(session_id, limit, offset)

    @router.get("/api/sessions/{session_id}/followups/{followup_id}/history")
    @handle_exceptions("follow-up history")
    async def history(session_id: str, followup_id: str):
        try:
            return {"history": await svc.history(session_id, followup_id)}
        except FollowUpError as e:
            raise _refuse(e) from e

    @router.post("/api/sessions/{session_id}/followups")
    @handle_exceptions("create follow-up")
    async def create(session_id: str, request: FollowUpCreateRequest):
        try:
            item = await svc.create(session_id, actor="owner", **request.model_dump())
        except FollowUpError as e:
            raise _refuse(e) from e
        return {"success": True, "followup": item}

    @router.patch("/api/sessions/{session_id}/followups/{followup_id}")
    @handle_exceptions("edit follow-up")
    async def edit(session_id: str, followup_id: str, request: FollowUpEditRequest):
        body = request.model_dump(exclude_unset=True)
        expected = body.pop("expected_revision", None)
        try:
            item, changed = await svc.edit(
                session_id, followup_id, actor="owner", changes=body, expected_revision=expected
            )
        except FollowUpError as e:
            raise _refuse(e) from e
        return {"success": True, "followup": item, "changed": changed}

    def _action(name: str, method: str, request_model):
        @router.post(
            "/api/sessions/{session_id}/followups/{followup_id}/" + name,
            name=f"followup_{name}",
        )
        @handle_exceptions(f"{name} follow-up")
        async def handler(session_id: str, followup_id: str, request: request_model):  # type: ignore[valid-type]
            try:
                item, changed = await getattr(svc, method)(
                    session_id, followup_id, actor="owner", **request.model_dump()
                )
            except FollowUpError as e:
                raise _refuse(e) from e
            return {"success": True, "followup": item, "changed": changed}

        return handler

    _action("done", "complete", FollowUpActionRequest)
    _action("ignore", "ignore", FollowUpActionRequest)
    _action("snooze", "snooze", FollowUpSnoozeRequest)
    _action("reopen", "reopen", FollowUpActionRequest)
    return router
