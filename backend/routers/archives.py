"""Archive endpoints: /api/projects/{id}/archives/*, /api/projects/{id}/deleted-agents,
/api/sessions/{id}/archives, /api/sessions/{id}/history-archives-status"""

from typing import Literal

from fastapi import APIRouter, HTTPException, Request

from shared.exception_handlers import handle_exceptions

from ..history_index import HistoryIndexBuildingError
from ..http_range import build_resource_response
from ..message_history_reader import ArchiveNotFoundError, is_plain_id
from ..models.messages import LegacyMessageFormatError
from ..response_offload import offload_large_json, offload_no_store
from ..session_query import ToolCallNotFoundError, TurnsBusyError
from ._search import run_search
from ._windows import map_window_errors, validate_window_params


def build_router(webui) -> APIRouter:
    router = APIRouter()

    # ==================== ARCHIVE ENDPOINTS ====================

    @router.get("/api/projects/{project_id}/archives/{session_id}")
    @handle_exceptions("list session archives")
    async def list_session_archives(project_id: str, session_id: str, limit: int = 50, offset: int = 0):
        """List archives for a session within a project, paginated."""
        if not await webui.service.validate_project_exists(project_id):
            raise HTTPException(status_code=404, detail="Project not found")
        return await webui.service.get_archives(session_id, limit=limit, offset=offset)

    @router.get("/api/projects/{project_id}/archives/{session_id}/{archive_id}/messages")
    @handle_exceptions("get archive messages")
    async def get_archive_messages(
        project_id: str, session_id: str, archive_id: str,
        limit: int | None = 50, offset: int = 0,
        window: str | None = None, before: str | None = None,
        min_turns: int | None = None, max_records: int | None = None,
        max_bytes: int | None = None,
        around: str | None = None, around_id: str | None = None,
        before_bytes: int | None = None, after_bytes: int | None = None,
        after: str | None = None, until: str | None = None,
    ):
        """Get paginated messages from an archive (issue #2030: ``window=tail`` /
        ``before=<cursor>`` use the same byte-cursor reader as live sessions; stage 3:
        ``around=`` / ``around_id=`` / ``after=`` with the live-session contract)."""
        validate_window_params(
            window=window, before=before, around=around, around_id=around_id, after=after,
            until=until, before_bytes=before_bytes, after_bytes=after_bytes,
        )
        if not await webui.service.validate_project_exists(project_id):
            raise HTTPException(status_code=404, detail="Project not found")
        # (the stage-3 params are passed only when present: the legacy call shape is unchanged)
        stage3 = {
            k: v for k, v in (
                ("around", around), ("around_id", around_id), ("before_bytes", before_bytes),
                ("after_bytes", after_bytes), ("after", after), ("until", until),
            ) if v is not None
        }
        return await offload_large_json(await map_window_errors(
            webui.service.get_archive_messages(
                session_id, archive_id, offset=offset, limit=limit, window=window,
                before=before, min_turns=min_turns, max_records=max_records,
                max_bytes=max_bytes, **stage3,
            )
        ))

    @router.get("/api/projects/{project_id}/archives/{session_id}/{archive_id}/history_index")
    @handle_exceptions("get archive history index")
    async def get_archive_history_index(project_id: str, session_id: str, archive_id: str):
        """Turn + compaction index of an archive's history (issue #2030 stage 2)."""
        if not await webui.service.validate_project_exists(project_id):
            raise HTTPException(status_code=404, detail="Project not found")
        try:
            return await offload_large_json(
                await webui.service.get_archive_history_index(session_id, archive_id)
            )
        except HistoryIndexBuildingError as e:
            raise HTTPException(
                status_code=503, detail="index_building", headers={"Retry-After": "5"}
            ) from e
        except ValueError as e:
            raise HTTPException(status_code=404, detail="Archive not found") from e

    @router.get("/api/projects/{project_id}/archives/{session_id}/{archive_id}/turns")
    @handle_exceptions("get archive turns")
    async def get_archive_turns(
        project_id: str, session_id: str, archive_id: str, before: int | None = None,
        after: int | None = None, limit: int | None = None,
        view: Literal["full", "headlines"] = "full",
    ):
        """Turns of an archived run (issue #2548): the same page shape, numbering and headline rules
        as ``GET /api/sessions/{id}/turns`` over the archive's ``messages.jsonl``, read-only: nothing is
        live (a last turn without a terminal record reads ``interrupted`` / ``ended_by: archive``, no
        pending prompts, ``resources`` empty). 404 unknown project / archive, 400 ``before`` + ``after``,
        422 ``legacy_format``, 503 ``index_building`` / ``turns_busy`` (with ``Retry-After``)."""
        if before is not None and after is not None:
            raise HTTPException(status_code=400, detail="before and after are exclusive")
        if not await webui.service.validate_project_exists(project_id):
            raise HTTPException(status_code=404, detail="Project not found")
        try:
            payload = await webui.service.get_archive_turns(
                session_id, archive_id, before=before, after=after, limit=limit, view=view
            )
        except ArchiveNotFoundError as e:
            raise HTTPException(status_code=404, detail="Archive not found") from e
        except HistoryIndexBuildingError as e:
            raise HTTPException(
                status_code=503, detail="index_building", headers={"Retry-After": "5"}
            ) from e
        except TurnsBusyError as e:
            raise HTTPException(
                status_code=503, detail="turns_busy", headers={"Retry-After": "2"}
            ) from e
        except LegacyMessageFormatError as e:
            raise HTTPException(status_code=422, detail={"code": "legacy_format"}) from e
        return await offload_large_json(payload)

    @router.get(
        "/api/projects/{project_id}/archives/{session_id}/{archive_id}/turns/{number}/tool-calls/{tool_use_id}"
    )
    @handle_exceptions("get archive tool call detail")
    async def get_archive_tool_call_detail(
        project_id: str, session_id: str, archive_id: str, number: int, tool_use_id: str
    ):
        """Archive twin of ``GET /api/sessions/{id}/turns/{n}/tool-calls/{tool_use_id}`` (issue #2563):
        same payload plus ``archived`` / ``archive_id``, read-only. 404 unknown project / archive,
        ``turn_not_found`` / ``tool_call_not_found``; 422 / 503 as the live route."""
        if not is_plain_id(tool_use_id):
            raise HTTPException(status_code=422, detail={"code": "invalid_tool_use_id"})
        if not await webui.service.validate_project_exists(project_id):
            raise HTTPException(status_code=404, detail="Project not found")
        try:
            payload = await webui.service.get_archive_tool_call_detail(
                session_id, archive_id, number, tool_use_id
            )
        except ArchiveNotFoundError as e:
            raise HTTPException(status_code=404, detail="Archive not found") from e
        except ToolCallNotFoundError as e:
            raise HTTPException(status_code=404, detail={"code": e.code}) from e
        except HistoryIndexBuildingError as e:
            raise HTTPException(
                status_code=503, detail="index_building", headers={"Retry-After": "5"}
            ) from e
        except TurnsBusyError as e:
            raise HTTPException(
                status_code=503, detail="turns_busy", headers={"Retry-After": "2"}
            ) from e
        except LegacyMessageFormatError as e:
            raise HTTPException(status_code=422, detail={"code": "legacy_format"}) from e
        return await offload_no_store(payload)

    @router.get("/api/projects/{project_id}/archives/{session_id}/{archive_id}/search")
    @handle_exceptions("search archive history")
    async def search_archive_history(
        project_id: str, session_id: str, archive_id: str, request: Request, q: str,
        cursor: str | None = None, limit: int | None = None, client_id: str | None = None,
    ):
        """Whole-history search of an archive (same contract as the live-session route)."""
        if not await webui.service.validate_project_exists(project_id):
            raise HTTPException(status_code=404, detail="Project not found")
        try:
            return await run_search(
                request,
                lambda gone: webui.service.search_archive_history(
                    session_id, archive_id, q, cursor, limit, client_id, gone
                ),
            )
        except ValueError as e:
            raise HTTPException(status_code=404, detail="Archive not found") from e

    @router.get("/api/projects/{project_id}/archives/{session_id}/{archive_id}/state")
    @handle_exceptions("get archive state")
    async def get_archive_state(project_id: str, session_id: str, archive_id: str):
        """Get archive state and disposal metadata."""
        if not await webui.service.validate_project_exists(project_id):
            raise HTTPException(status_code=404, detail="Project not found")
        result = await webui.service.get_archive_state(session_id, archive_id)
        if result is None:
            raise HTTPException(status_code=404, detail="Archive not found")
        return result

    @router.get(
        "/api/projects/{project_id}/archives/{session_id}/{archive_id}/resources"
    )
    @handle_exceptions("get archive resources")
    async def get_archive_resources(
        project_id: str,
        session_id: str,
        archive_id: str,
        limit: int = 50,
        offset: int = 0,
        search: str | None = None,
        format_filter: str | None = None,
        sort: str = "newest",
    ):
        """List resource metadata from an archive, paginated with optional filter/sort."""
        limit = max(1, min(limit, 500))
        offset = max(0, offset)
        if not await webui.service.validate_project_exists(project_id):
            raise HTTPException(status_code=404, detail="Project not found")
        return await webui.service.get_archive_resources(
            session_id,
            archive_id,
            limit=limit,
            offset=offset,
            search=search,
            format_filter=format_filter,
            sort=sort,
        )

    @router.get(
        "/api/projects/{project_id}/archives/{session_id}/{archive_id}"
        "/resources/{resource_id}"
    )
    @handle_exceptions("get archive resource file")
    async def get_archive_resource_file(
        project_id: str, session_id: str, archive_id: str, resource_id: str, request: Request
    ):
        """Get raw file data for a resource in an archive."""
        if not await webui.service.validate_project_exists(project_id):
            raise HTTPException(status_code=404, detail="Project not found")

        resource_meta = await webui.service.get_archive_resource_by_id(
            session_id, archive_id, resource_id
        )
        if not resource_meta:
            raise HTTPException(status_code=404, detail="Resource not found")

        resource_bytes = await webui.service.get_archive_resource_file(
            session_id, archive_id, resource_id
        )
        if not resource_bytes:
            raise HTTPException(
                status_code=404, detail="Resource file not found"
            )

        content_type = resource_meta.get(
            "mime_type", "application/octet-stream"
        )
        original_name = resource_meta.get(
            "original_name", f"{resource_id}.bin"
        )

        return build_resource_response(
            request,
            content=resource_bytes,
            media_type=content_type,
            filename=original_name,
            disposition="inline",
        )

    @router.get("/api/projects/{project_id}/archives/{session_id}/{archive_id}/proxy-logs")
    @handle_exceptions("get archive proxy logs")
    async def get_archive_proxy_logs(project_id: str, session_id: str, archive_id: str):
        """List archived proxy log files with size and line count."""
        if not await webui.service.validate_project_exists(project_id):
            raise HTTPException(status_code=404, detail="Project not found")
        if not await webui.service.archive_exists(session_id, archive_id):
            raise HTTPException(status_code=404, detail="Archive not found")
        return await webui.service.get_archive_proxy_logs(session_id, archive_id)

    @router.get(
        "/api/projects/{project_id}/archives/{session_id}/{archive_id}/proxy-logs/{log_name}"
    )
    @handle_exceptions("get archive proxy log content", value_error_status=400)
    async def get_archive_proxy_log_content(
        project_id: str,
        session_id: str,
        archive_id: str,
        log_name: str,
        offset: int = 0,
        limit: int = 100,
        from_end: bool = False,
    ):
        """Get a chunk of lines from an archived proxy log file."""
        if not await webui.service.validate_project_exists(project_id):
            raise HTTPException(status_code=404, detail="Project not found")
        if not await webui.service.archive_exists(session_id, archive_id):
            raise HTTPException(status_code=404, detail="Archive not found")
        return await webui.service.get_archive_proxy_log_content(
            session_id, archive_id, log_name, offset=offset, limit=limit, from_end=from_end
        )

    @router.get("/api/projects/{project_id}/archives/{session_id}/{archive_id}/queue")
    @handle_exceptions("get archive queue")
    async def get_archive_queue(project_id: str, session_id: str, archive_id: str):
        """Get archived message queue entries."""
        if not await webui.service.validate_project_exists(project_id):
            raise HTTPException(status_code=404, detail="Project not found")
        if not await webui.service.archive_exists(session_id, archive_id):
            raise HTTPException(status_code=404, detail="Archive not found")
        return await webui.service.get_archive_queue(session_id, archive_id)

    @router.get("/api/projects/{project_id}/archives/{session_id}/{archive_id}/attachments")
    @handle_exceptions("get archive attachments")
    async def get_archive_attachments(project_id: str, session_id: str, archive_id: str):
        """List files in an archive's attachments/ directory."""
        if not await webui.service.validate_project_exists(project_id):
            raise HTTPException(status_code=404, detail="Project not found")
        if not await webui.service.archive_exists(session_id, archive_id):
            raise HTTPException(status_code=404, detail="Archive not found")
        return await webui.service.get_archive_attachments(session_id, archive_id)

    @router.get(
        "/api/projects/{project_id}/archives/{session_id}/{archive_id}/attachments/{filename}"
    )
    @handle_exceptions("get archive attachment file")
    async def get_archive_attachment_file(
        project_id: str, session_id: str, archive_id: str, filename: str, request: Request
    ):
        """Get raw file bytes for an archived attachment."""
        if not await webui.service.validate_project_exists(project_id):
            raise HTTPException(status_code=404, detail="Project not found")
        if not await webui.service.archive_exists(session_id, archive_id):
            raise HTTPException(status_code=404, detail="Archive not found")

        result = await webui.service.get_archive_attachment_file(session_id, archive_id, filename)
        if result is None:
            raise HTTPException(status_code=404, detail="Attachment not found")
        content, content_type = result

        return build_resource_response(
            request,
            content=content,
            media_type=content_type,
            filename=filename,
            disposition="attachment",
        )

    @router.get("/api/projects/{project_id}/archives/{session_id}/{archive_id}/history")
    @handle_exceptions("get archive history listing")
    async def get_archive_history(project_id: str, session_id: str, archive_id: str):
        """List distilled history .md files in an archive."""
        if not await webui.service.validate_project_exists(project_id):
            raise HTTPException(status_code=404, detail="Project not found")
        if not await webui.service.archive_exists(session_id, archive_id):
            raise HTTPException(status_code=404, detail="Archive not found")
        return await webui.service.get_archive_history(session_id, archive_id)

    @router.get(
        "/api/projects/{project_id}/archives/{session_id}/{archive_id}/history/{filename}"
    )
    @handle_exceptions("get archive history content")
    async def get_archive_history_content(
        project_id: str, session_id: str, archive_id: str, filename: str
    ):
        """Get raw markdown text for an archived history file."""
        if not await webui.service.validate_project_exists(project_id):
            raise HTTPException(status_code=404, detail="Project not found")
        if not await webui.service.archive_exists(session_id, archive_id):
            raise HTTPException(status_code=404, detail="Archive not found")

        content = await webui.service.get_archive_history_content(session_id, archive_id, filename)
        if content is None:
            raise HTTPException(status_code=404, detail="History file not found")
        return {"content": content}

    @router.get("/api/projects/{project_id}/archives/{session_id}/{archive_id}/schedules")
    @handle_exceptions("get archive schedules")
    async def get_archive_schedules(project_id: str, session_id: str, archive_id: str):
        """Get archived schedule config and execution history."""
        if not await webui.service.validate_project_exists(project_id):
            raise HTTPException(status_code=404, detail="Project not found")
        if not await webui.service.archive_exists(session_id, archive_id):
            raise HTTPException(status_code=404, detail="Archive not found")
        return await webui.service.get_archive_schedules(session_id, archive_id)

    @router.get("/api/projects/{project_id}/deleted-agents")
    @handle_exceptions("list deleted agents")
    async def list_deleted_agents(project_id: str, limit: int = 50, offset: int = 0):
        """List deleted agents with archives for a project, paginated."""
        if not await webui.service.validate_project_exists(project_id):
            raise HTTPException(status_code=404, detail="Project not found")
        return await webui.service.list_project_deleted_agents(project_id, limit=limit, offset=offset)

    @router.delete("/api/sessions/{session_id}/archives")
    @handle_exceptions("erase session archives")
    async def erase_session_archives(session_id: str):
        """Erase archive data for a session."""
        success = await webui.service.erase_archives(session_id)
        return {"success": success}

    @router.get("/api/sessions/{session_id}/history-archives-status")
    @handle_exceptions("get history archives status")
    async def get_history_archives_status(session_id: str):
        """Check if history and/or archives exist for a session."""
        return await webui.service.check_history_archives(session_id)

    return router
