"""Core cross-cutting endpoints: /, /health, /api/auth/check.

Interrupt and permission-response moved to backend/routers/session_runtime.py
(issue #498) — they act on backend-owned state (SessionCoordinator,
PermissionService) and are now plain relayed routes, not special-cased here.
"""

from datetime import UTC, datetime
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.responses import FileResponse, HTMLResponse, Response

from shared.exception_handlers import handle_exceptions


def build_router(webui) -> APIRouter:
    router = APIRouter()

    @router.get("/", response_class=HTMLResponse)
    @handle_exceptions("serve root")
    async def read_root():
        """Serve the main HTML page"""
        html_file = Path(__file__).parent.parent.parent / "frontend" / "dist" / "index.html"
        if html_file.exists():
            return HTMLResponse(
                content=html_file.read_text(encoding='utf-8'),
                status_code=200,
                headers={"Cache-Control": "no-cache, no-store, must-revalidate"}
            )
        return HTMLResponse(content=webui._default_html(), status_code=200)

    @router.get("/sw.js")
    @handle_exceptions("serve service worker")
    async def service_worker():
        """Notification service worker: root scope, JS MIME type, never cached."""
        sw_file = Path(__file__).parent.parent.parent / "frontend" / "dist" / "sw.js"
        if not sw_file.exists():
            return Response(status_code=404)
        return FileResponse(
            sw_file,
            media_type="text/javascript",
            headers={
                "Cache-Control": "no-cache, no-store, must-revalidate",
                "Service-Worker-Allowed": "/",
            },
        )

    @router.get("/health")
    @handle_exceptions("health check")
    async def health_check():
        """Liveness — always true once the process is up (doesn't need Backend)."""
        return {"status": "healthy", "timestamp": datetime.now(UTC).isoformat()}

    @router.get("/ready")
    @handle_exceptions("readiness check")
    async def ready_check():
        """Readiness — true once Frontend's own startup finished AND Backend
        currently reports itself ready. Backend's status is checked LIVE on every
        call (cheap — backend_client.ready() has its own 2s timeout) rather than
        cached from a one-time startup snapshot: a Backend that's merely slow to
        start (not crashed) used to leave this permanently false even after it
        caught up, since nothing ever re-checked (issue #498 review finding).
        Flips false if the supervised Backend crash-loops past its restart budget
        (degraded) — surfaced here for a browser banner.
        """
        if not webui._ready:
            return {"ready": False, "degraded": False, "timestamp": datetime.now(UTC).isoformat()}
        degraded = webui.backend_binding.degraded
        backend_ready = await webui.backend_client.ready()
        return {
            "ready": backend_ready and not degraded,
            "degraded": degraded,
            "timestamp": datetime.now(UTC).isoformat(),
        }

    @router.get("/oauth/client-metadata.json")
    @handle_exceptions("serve oauth client metadata document")
    async def oauth_client_metadata(request: Request):
        """draft-ietf-oauth-client-id-metadata-document: self-describing client identity,
        fetched directly by MCP authorization servers that don't support RFC 7591 DCR.
        client_id is computed from this request's own URL — whatever hostname/scheme
        the fetching server actually used to reach us is definitionally the one correct
        value (unlike redirect_uri, which must be browser-computed because Backend can't
        see the browser's address, this document is fetched directly from the public
        internet-facing tier, so request.url is authoritative)."""
        origin = f"{request.url.scheme}://{request.url.netloc}"
        return {
            "client_id": f"{origin}/oauth/client-metadata.json",
            "client_name": "Claude Code WebUI",
            "redirect_uris": [f"{origin}/oauth/callback"],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": "none",
        }

    @router.get("/api/auth/check")
    @handle_exceptions("check auth")
    async def auth_check(request: Request):
        """Check authentication status (issue #728). Exempt from auth middleware."""
        authenticated = False
        if webui.auth_enabled and webui.auth_token:
            # Check Authorization header
            auth_header = request.headers.get('authorization', '')
            if auth_header.startswith('Bearer ') and auth_header[7:] == webui.auth_token:
                authenticated = True
            # Check query param
            if not authenticated and request.query_params.get('token') == webui.auth_token:
                authenticated = True
        elif not webui.auth_enabled:
            authenticated = True
        return {"auth_required": webui.auth_enabled, "authenticated": authenticated}

    return router
