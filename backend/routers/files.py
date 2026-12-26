"""File upload and resource endpoints for sessions."""

import logging
import os
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, File, HTTPException, Request, UploadFile

from shared.event_emitter import emit
from shared.event_envelope import QUEUE_SESSION
from shared.exception_handlers import handle_exceptions

from ..file_upload import FileUploadError, FileUploadManager
from ..http_range import build_resource_response

logger = logging.getLogger(__name__)


def build_router(webui) -> APIRouter:
    router = APIRouter()

    # ==================== FILE UPLOAD ENDPOINTS ====================

    @router.post("/api/sessions/{session_id}/files")
    @handle_exceptions("upload file")
    async def upload_file(session_id: str, file: Annotated[UploadFile, File(...)]):
        """
        Upload a file for a session.

        Files are stored in data/sessions/{session_id}/attachments/
        and paths are passed to Claude for reading via the Read tool.
        """
        # Verify session exists
        if not await webui.service.get_session_exists(session_id):
            raise HTTPException(status_code=404, detail="Session not found")

        # Initialize file upload manager if not already done
        file_manager = FileUploadManager(webui.service.get_data_dir() / "sessions")

        # Read file content
        file_content = await file.read()

        # Upload file
        try:
            file_info = await file_manager.upload_file(
                session_id=session_id,
                filename=file.filename,
                file_data=file_content,
            )
        except FileUploadError as e:
            logger.warning(f"File upload validation failed: {e.message}")
            raise HTTPException(status_code=400, detail=e.message) from e

        # Register path for auto-approve (via session coordinator)
        await webui.service.register_uploaded_file(session_id, file_info.stored_path)

        # Issue #404: Auto-register all uploaded files to resource gallery
        resource_meta = None
        try:
            resource_meta = await webui.service.register_uploaded_resource(
                session_id=session_id,
                file_path=file_info.stored_path,
                title=file_info.original_name,
                description="Uploaded by user"
            )
            logger.info(
                f"Auto-registered uploaded file to gallery: "
                f"{file_info.original_name}"
            )
        except Exception as e:
            # Don't fail the upload if resource registration fails
            logger.warning(
                f"Failed to register uploaded file to gallery: {e}"
            )

        response = {
            "success": True,
            "file": file_info.to_dict()
        }
        # Issue #774: Include resource metadata for attachment summaries
        if resource_meta:
            response["file"]["resource_id"] = resource_meta["resource_id"]
            response["file"]["markdown"] = resource_meta["markdown"]
        return response

    @router.get("/api/sessions/{session_id}/files")
    @handle_exceptions("list session files")
    async def list_session_files(session_id: str, limit: int = 100, offset: int = 0):
        """List uploaded files for a session, paginated"""
        # Verify session exists
        if not await webui.service.get_session_exists(session_id):
            raise HTTPException(status_code=404, detail="Session not found")

        file_manager = FileUploadManager(webui.service.get_data_dir() / "sessions")
        all_files = await file_manager.list_files(session_id)
        all_dicts = [f.to_dict() for f in all_files]
        total = len(all_dicts)
        sliced = all_dicts[offset : offset + limit]
        return {
            "files": sliced,
            "total": total,
            "limit": limit,
            "offset": offset,
            "has_more": offset + len(sliced) < total,
        }

    @router.delete("/api/sessions/{session_id}/files/{file_id}")
    @handle_exceptions("delete file")
    async def delete_file(session_id: str, file_id: str):
        """Delete an uploaded file"""
        # Verify session exists
        if not await webui.service.get_session_exists(session_id):
            raise HTTPException(status_code=404, detail="Session not found")

        file_manager = FileUploadManager(webui.service.get_data_dir() / "sessions")

        # Get file info before deleting (to unregister path)
        file_info = await file_manager.get_file_info(session_id, file_id)
        if file_info:
            # Unregister from auto-approve
            await webui.service.unregister_uploaded_file(session_id, file_info.stored_path)

        success = await file_manager.delete_file(session_id, file_id)
        if not success:
            raise HTTPException(status_code=404, detail="File not found")

        return {"success": True}

    # Issue #404: Resource gallery endpoints
    @router.get("/api/sessions/{session_id}/resources")
    @handle_exceptions("get session resources")
    async def get_session_resources(
        session_id: str,
        limit: int = 50,
        offset: int = 0,
        search: str | None = None,
        format_filter: str | None = None,
        sort: str = "newest",
    ):
        """Get resource metadata for a session, paginated with optional filter/sort"""
        limit = max(1, min(limit, 500))
        offset = max(0, offset)
        if not await webui.service.get_session_exists(session_id):
            raise HTTPException(status_code=404, detail="Session not found")
        return await webui.service.get_session_resources(
            session_id,
            limit=limit,
            offset=offset,
            search=search,
            format_filter=format_filter,
            sort=sort,
        )

    @router.get("/api/sessions/{session_id}/resources/{resource_id}")
    @handle_exceptions("get session resource")
    async def get_session_resource(session_id: str, resource_id: str, request: Request):
        """Get raw file data for a specific resource"""
        # Get resource metadata to determine content type
        resource_meta = await webui.service.get_session_resource_by_id(session_id, resource_id)

        if not resource_meta:
            raise HTTPException(status_code=404, detail="Resource not found")

        # Get resource bytes
        resource_bytes = await webui.service.get_session_resource_file(session_id, resource_id)
        if not resource_bytes:
            raise HTTPException(status_code=404, detail="Resource file not found")

        # Use mime_type from metadata, fallback to octet-stream
        content_type = resource_meta.get("mime_type", "application/octet-stream")
        original_name = resource_meta.get("original_name", f"{resource_id}.bin")

        return build_resource_response(
            request,
            content=resource_bytes,
            media_type=content_type,
            filename=original_name,
            disposition="inline",
        )

    @router.get("/api/sessions/{session_id}/resources/{resource_id}/download")
    @handle_exceptions("download session resource")
    async def download_session_resource(session_id: str, resource_id: str, request: Request):
        """Download a resource file"""
        # Get resource metadata
        resource_meta = await webui.service.get_session_resource_by_id(session_id, resource_id)

        if not resource_meta:
            raise HTTPException(status_code=404, detail="Resource not found")

        # Get resource bytes
        resource_bytes = await webui.service.get_session_resource_file(session_id, resource_id)
        if not resource_bytes:
            raise HTTPException(status_code=404, detail="Resource file not found")

        content_type = resource_meta.get("mime_type", "application/octet-stream")
        original_name = resource_meta.get("original_name", f"{resource_id}.bin")

        return build_resource_response(
            request,
            content=resource_bytes,
            media_type=content_type,
            filename=original_name,
            disposition="attachment",
        )

    # Issue #820: Serve session /tmp files directly (for containerized agents)
    @router.get("/api/sessions/{session_id}/tmp/{path:path}")
    @handle_exceptions("get session tmp file")
    async def get_session_tmp_file(session_id: str, path: str):
        """Serve a file from the session's /tmp directory (for containerized agents)."""
        import mimetypes

        from fastapi.responses import FileResponse

        # Validate session exists
        if not await webui.service.get_session_exists(session_id):
            raise HTTPException(status_code=404, detail="Session not found")

        tmp_dir = os.path.realpath(webui.service.get_data_dir() / "sessions" / session_id / "tmp")
        requested = os.path.realpath(os.path.join(tmp_dir, path))

        # Security: canonical path must remain within session tmp dir
        if not requested.startswith(tmp_dir + os.sep) and requested != tmp_dir:
            raise HTTPException(status_code=403, detail="Access denied")

        requested_path = Path(requested)
        if not requested_path.exists() or not requested_path.is_file():
            raise HTTPException(status_code=404, detail="File not found")

        media_type, _ = mimetypes.guess_type(str(requested_path))
        # filename= makes FileResponse an attachment; nosniff blocks type sniffing (#2536)
        return FileResponse(
            path=str(requested_path),
            media_type=media_type or "application/octet-stream",
            filename=requested_path.name,
            headers={"X-Content-Type-Options": "nosniff"},
        )

    # Issue #1530: Agent-registered persistent links
    @router.get("/api/sessions/{session_id}/links")
    @handle_exceptions("get session links")
    async def get_session_links(session_id: str):
        """Return all agent-registered links for a session."""
        if not await webui.service.get_session_exists(session_id):
            raise HTTPException(status_code=404, detail="Session not found")
        return {"links": await webui.service.get_session_links(session_id)}

    @router.delete("/api/sessions/{session_id}/links")
    @handle_exceptions("remove session link")
    async def remove_session_link(session_id: str, label: str):
        """Remove a registered link by exact label (query param: labels are free text)."""
        if not await webui.service.get_session_exists(session_id):
            raise HTTPException(status_code=404, detail="Session not found")
        if not await webui.service.remove_session_link(session_id, label):
            raise HTTPException(status_code=404, detail="Link not found")
        queue = webui.service.get_session_queue(session_id)
        if queue is not None:
            emit(
                queue, QUEUE_SESSION, "link_removed",
                {"label": label},
                scope=session_id, backend_id=webui.tenant_context.backend_id,
            )
        return {"status": "ok", "label": label}

    # Issue #423: Remove resource from session display (soft-remove)
    @router.delete("/api/sessions/{session_id}/resources/{resource_id}")
    @handle_exceptions("remove session resource")
    async def remove_session_resource(session_id: str, resource_id: str):
        """Soft-remove a resource from the session display (file is preserved)"""
        success = await webui.service.remove_session_resource(session_id, resource_id)
        if not success:
            raise HTTPException(status_code=404, detail="Resource not found or removal failed")

        # Append removal to session poll queue
        queue = webui.service.get_session_queue(session_id)
        if queue is not None:
            emit(
                queue, QUEUE_SESSION, "resource_removed",
                {"resource_id": resource_id},
                scope=session_id, backend_id=webui.tenant_context.backend_id,
            )

        return {"status": "ok", "resource_id": resource_id}

    return router
