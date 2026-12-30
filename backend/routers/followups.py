"""Follow-up endpoints (issue #2631): thin layer over ``FollowUpService``."""

from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from shared.exception_handlers import handle_exceptions

from .. import followup_report as report
from ..followups import DIRECTIONS, FollowUpError

_STATUS = {
    "validation": 422,
    "not_found": 404,
    "session_not_found": 404,
    "ephemeral_session": 409,
    "invalid_transition": 409,
    "revision_conflict": 409,
    "session_error": 409,
    "closed": 409,
    "reply_in_flight": 409,
    "session_deleted": 409,
    "reply_not_queued": 409,
    "unavailable": 503,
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


class FollowUpReplyRequest(BaseModel):
    text: str
    mark_done: bool = False
    send_anyway: bool = False
    expected_revision: int | None = None


class FollowUpDismissRequest(BaseModel):
    expected_revision: int | None = None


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
        with the server's local `today` and `utc_offset_minutes`, and the running sessions that were
        started without the follow-up tools (`no_tools_sessions`)."""
        return {
            "followups": svc.list_fleet(), **svc.clock(),
            "no_tools_sessions": svc.sessions_without_tools(),
        }

    def _invalid(field: str, message: str) -> HTTPException:
        return HTTPException(
            status_code=422, detail={"code": "validation", "message": message, "field": field}
        )

    def _page(limit: int, offset: int) -> tuple[int, int]:
        if limit < 1 or limit > report.MAX_PAGE or offset < 0:
            raise _invalid("limit", f"limit must be 1..{report.MAX_PAGE} and offset >= 0")
        return limit, offset

    def _period(days: int) -> report.Period:
        if days not in report.PERIOD_DAYS:
            raise _invalid("days", "days must be 7, 14 or 30")
        return report.Period(svc.today(), days)

    def _keep_days(webui_cfg) -> int:
        return webui_cfg.followups.completed_keep_days

    @router.get("/api/followups/closed")
    @handle_exceptions("recently closed follow-ups")
    async def recently_closed(days: int | None = None, limit: int = 50, offset: int = 0):
        """Done and ignored follow-ups of the whole fleet (deleted sessions included, read-only)
        closed within the last `days` whole local days (default: the "keep completed items for"
        setting), newest close first. Memory only, no history reads."""
        limit, offset = _page(limit, offset)
        keep = _keep_days(webui.tenant_context.load_config())
        days = keep if days is None else days
        if days < 1 or days > 14:
            raise _invalid("days", "days must be 1..14")
        since = report.keep_since(svc.today(), days)
        body = report.recently_closed(svc.iter_records(), since, limit, offset)
        return JSONResponse(
            {**body, "days": days, "keep_days": keep, "since": since, **svc.clock()},
            headers={"Cache-Control": "no-store"},
        )

    @router.get("/api/followups/actions")
    @handle_exceptions("follow-up actions")
    async def actions(
        days: int = report.DEFAULT_PERIOD_DAYS,
        q: str | None = None,
        person: str | None = None,
        session: str | None = None,
        project: str | None = None,
        status: str | None = None,
        direction: str | None = None,
        order: str = "actions",
        limit: int = report.DEFAULT_PAGE,
        offset: int = 0,
    ):
        """Follow-ups with at least one action in the period (7, 14 or 30 whole local days),
        most actions first (`order=latest`: latest action first), paged and filtered; each row
        carries `action_count` for the period."""
        period = _period(days)
        limit, offset = _page(limit, offset)
        try:
            statuses = report.parse_statuses(status)
        except ValueError as e:
            raise _invalid("status", str(e)) from e
        if direction is not None and direction not in DIRECTIONS:
            raise _invalid("direction", "direction must be 'you' or 'others'")
        if order not in report.ORDERS:
            raise _invalid("order", "order must be 'actions' or 'latest'")
        for field, value in (("q", q), ("person", person), ("session", session), ("project", project)):
            if value is not None and len(value) > report.MAX_QUERY:
                raise _invalid(field, f"{field} is limited to {report.MAX_QUERY} characters")
        body = report.actions_list(
            svc.iter_records(), period, q=q, person=person, session=session, project=project,
            statuses=statuses, direction=direction, order=order, limit=limit, offset=offset,
        )
        return JSONResponse(
            {
                **body, "days": days, "start_ts": period.lo, "end_ts": period.hi,
                "start": period.dates[0].isoformat(), "end": period.dates[-1].isoformat(),
                **svc.clock(),
            },
            headers={"Cache-Control": "no-store"},
        )

    @router.get("/api/followups/report")
    @handle_exceptions("follow-up report")
    async def followup_report(days: int = report.DEFAULT_PERIOD_DAYS):
        """One aggregate for 7, 14 or 30 whole local days: completed / new / median close time,
        follow-up responses, prompts answered, turns started and "agent asked first", the same
        totals for the period before (when the data covers it), per-day and per-session counts,
        the items with actions and the open items without. 503 when analytics is unavailable."""
        from ..analytics.owner_actions import owner_actions_status

        period = _period(days)
        db = getattr(webui, "analytics_db", None)
        if db is None or not db._initialized:
            return JSONResponse(
                status_code=503, content={"detail": "Analytics subsystem not available"}
            )
        cfg = webui.tenant_context.load_config()
        status = await owner_actions_status(db, cfg.analytics.retention_days, svc.now_ts())
        owner_per_day, owner_per_session = await report.owner_action_counts(db, period)
        side = report.followup_side(svc.iter_records(), period)
        body = report.build_report(
            side, owner_per_day, owner_per_session, period, status["complete_from"], svc.names_for
        )
        body["recording_since"] = status["recording_since"]
        body.update(svc.clock())
        return JSONResponse(body, headers={"Cache-Control": "no-store"})

    @router.get("/api/sessions/{session_id}/followups/closed")
    @handle_exceptions("list closed follow-ups")
    async def list_closed(session_id: str, limit: int = 100, offset: int = 0):
        return await svc.list_closed(session_id, limit, offset)

    @router.get("/api/sessions/{session_id}/followups/with-actions")
    @handle_exceptions("list follow-ups with actions")
    async def list_with_actions(session_id: str):
        """Every follow-up of the session with its actions (history), bounded; for the turn
        panel tray."""
        return svc.list_with_actions(session_id)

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

    @router.post("/api/sessions/{session_id}/followups/{followup_id}/reply", name="followup_reply")
    @handle_exceptions("reply to follow-up")
    async def reply(session_id: str, followup_id: str, request: FollowUpReplyRequest):
        """Send the owner's reply to the session as one when-idle message (never resets the
        session). `mark_done` closes the item at once; `send_anyway` sends for a closed item."""
        try:
            item = await svc.reply(session_id, followup_id, **request.model_dump())
        except FollowUpError as e:
            raise _refuse(e) from e
        return {"success": True, "followup": item, "changed": True}

    @router.post(
        "/api/sessions/{session_id}/followups/{followup_id}/reply/dismiss",
        name="followup_reply_dismiss",
    )
    @handle_exceptions("dismiss undelivered reply")
    async def dismiss(session_id: str, followup_id: str, request: FollowUpDismissRequest):
        try:
            item, changed = await svc.dismiss_undelivered(
                session_id, followup_id, expected_revision=request.expected_revision
            )
        except FollowUpError as e:
            raise _refuse(e) from e
        return {"success": True, "followup": item, "changed": changed}

    _action("done", "complete", FollowUpActionRequest)
    _action("ignore", "ignore", FollowUpActionRequest)
    _action("snooze", "snooze", FollowUpSnoozeRequest)
    _action("reopen", "reopen", FollowUpActionRequest)
    return router
