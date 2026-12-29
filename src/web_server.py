"""
FastAPI Frontend API shell for Claude Code WebUI (issue #498).

Serves the Vue SPA, authenticates the browser, and relays every domain request
to the Backend control-plane process. Holds zero session-execution code and
zero domain state — every session/project/legion read or write is a live
relay (generic reverse-proxy for most routes, poll-relay for the two
long-poll streams, split-ownership merge for /api/config).
"""

import asyncio
import logging
import re
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
from fastapi import (
    FastAPI,
    Request,
)
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.middleware.gzip import DEFAULT_EXCLUDED_CONTENT_TYPES, GZipMiddleware
from starlette.routing import Route

from shared.event_queue import EventQueue
from shared.gzip_request_middleware import GZipRequestMiddleware

from .backend_binding import BackendBinding
from .backend_client import BackendClient
from .backend_reachability import BackendUnreachableError, is_backend_degraded, to_http_exception
from .backend_supervisor import BackendSupervisor
from .poll_relay import PollRelay

logger = logging.getLogger(__name__)

# Self-healing periodic resync of dynamic OAuth callback paths (issue #498) —
# catches the case where startup's retry window and every subsequent
# mcp-configs-mutation trigger all missed (e.g. Backend was down the whole time).
_OAUTH_RESYNC_INTERVAL_SECONDS = 60


def _find_middleware_instance(asgi_app: Any, middleware_cls: type) -> Any | None:
    """Walk the built middleware chain to find the live instance of `middleware_cls`.

    Starlette's add_middleware() only records the class + kwargs; the actual
    instance is constructed when the stack is built. Each middleware wraps the
    next one inward via `.app`, so walking that chain locates the instance
    (issue #2268 AC2 — needed to mutate the now instance-scoped exempt_paths).
    """
    node = asgi_app
    while node is not None:
        if isinstance(node, middleware_cls):
            return node
        node = getattr(node, "app", None)
    return None


# Issue #2268 AC2: seed value for each AuthMiddleware instance's own exempt_paths —
# no longer a shared class-level mutable set.
DEFAULT_EXEMPT_PATHS = frozenset({
    '/', '/health', '/ready', '/api/auth/check', '/oauth/callback',
    '/oauth/client-metadata.json',
    # Public static assets from frontend/public/ — served at root without hashing,
    # must be accessible without a token (browsers fetch favicons unauthenticated).
    '/favicon.ico', '/favicon-16x16.png', '/favicon-32x32.png',
    '/apple-touch-icon.png', '/android-chrome-192x192.png', '/android-chrome-512x512.png',
    '/site.webmanifest', '/robots.txt',
    # Notification service worker script: the browser fetches it without the Authorization
    # header (and it holds no secrets), so it must load without the token.
    '/sw.js',
})


class AuthMiddleware(BaseHTTPMiddleware):
    """Authentication middleware for the browser-facing token (issue #728).

    Exempts static assets, root HTML, health check, and auth check endpoint.
    Never validates the backend-scoped token — that's a separate trust boundary
    Backend's own AuthMiddleware enforces (backend/web_server.py).
    """

    EXEMPT_PREFIXES = ('/assets/',)
    # Issue #827: The per-session secrets resolve endpoint uses its own Bearer token
    # auth, not the global operator token. Exempt it from global AuthMiddleware.
    # Issue #498: these endpoints are consumed directly by Docker/LiteLLM sidecars
    # against Backend's own bind address — never actually relayed through Frontend
    # in practice, but exempted here too for defense in depth.
    EXEMPT_SUFFIXES = ('/secrets/resolve', '/routing')
    # Issue #1134: Session-scoped proxy write-back endpoints (per-session Bearer token auth).
    _PROXY_WRITE_BACK_PATTERN = re.compile(r'^/api/sessions/[^/]+/(secrets/[^/]+|events)$')

    def __init__(self, app, auth_token: str):
        super().__init__(app)
        self.auth_token = auth_token
        # Issue #2268 AC2: instance-scoped, not a shared class attribute — dynamic
        # OAuth callback paths registered on one ClaudeWebUI instance no longer leak
        # into every other instance's exemptions (e.g. across test apps).
        self.exempt_paths = set(DEFAULT_EXEMPT_PATHS)

    async def dispatch(self, request: Request, call_next):
        path = request.url.path

        if path in self.exempt_paths:
            return await call_next(request)
        for prefix in self.EXEMPT_PREFIXES:
            if path.startswith(prefix):
                return await call_next(request)
        for suffix in self.EXEMPT_SUFFIXES:
            if path.endswith(suffix):
                return await call_next(request)
        if self._PROXY_WRITE_BACK_PATTERN.match(path):
            return await call_next(request)

        token = None
        auth_header = request.headers.get('authorization', '')
        if auth_header.startswith('Bearer '):
            token = auth_header[7:]
        if not token:
            token = request.query_params.get('token')

        if token != self.auth_token:
            return JSONResponse(
                status_code=401,
                content={"detail": "Authentication required", "auth_required": True}
            )

        return await call_next(request)


class ClaudeWebUI:
    """Frontend API application: static serving, browser auth, Backend relay."""

    def __init__(
        self,
        backend_url: str | None = None,
        backend_token: str | None = None,
        backend_supervisor: BackendSupervisor | None = None,
        config_file: Path | None = None,
        auth_token: str | None = None,
        auth_enabled: bool = False,
        host: str = "127.0.0.1",
        port: int = 8000,
    ):
        self.app = FastAPI(title="Claude Code WebUI", version="1.0.0")
        self.host = host
        self.port = port
        self.config_file = config_file

        # Authentication (issue #728) — the browser-facing token. Never forwarded
        # to Backend; a separate backend-scoped credential is used for that hop.
        self.auth_token = auth_token
        self.auth_enabled = auth_enabled

        # Either a supervisor that owns an auto-started local Backend (single-user
        # self-hosted default, issue #498 Phase 3), or a manually-configured
        # remote Backend URL/token — exactly one of the two is provided.
        if backend_supervisor is not None:
            backend_url = backend_supervisor.base_url
            backend_token = backend_supervisor.token
        if not backend_url or not backend_token:
            raise ValueError("Either backend_supervisor or backend_url+backend_token is required")
        # Issue #2268 AC5: BackendBinding composes everything that distinguishes
        # embedded-with-supervisor mode from remote mode — the one binary
        # distinction every backend_supervisor-is-None-style check collapses to.
        self.backend_binding = BackendBinding(
            client=BackendClient(backend_url, backend_token),
            token=backend_token,
            supervisor=backend_supervisor,
            config_file=config_file,
        )

        # Local fan-out queues for the poll-relay — multiple browser tabs share
        # these instead of each opening their own upstream connection to Backend.
        self.ui_queue = EventQueue()
        self.session_queues: dict[str, EventQueue] = {}
        self.poll_relay = PollRelay(self.backend_client, self.ui_queue, self.session_queues)

        # Issue #1789 (via #498): custom OAuth callback paths for shared MCP servers
        # are registered dynamically on Backend, but only Frontend is typically
        # publicly reachable — mirror Backend's registry as dynamic relay routes here.
        self._oauth_resync_task: asyncio.Task | None = None

        self._ready = False

        # Issue #498: rate-limits Frontend's own /api/system/restart (mirrors
        # Backend's identical field on BackendApp).
        self._last_restart_time: float = 0

        # Setup routes
        self._setup_routes()

        # Issue #1989: flatten BackendUnreachableError's error_code alongside
        # detail at the top level of the response body — a plain HTTPException
        # can't do this without nesting under "detail".
        @self.app.exception_handler(BackendUnreachableError)
        async def _backend_unreachable_handler(request: Request, exc: BackendUnreachableError):
            return JSONResponse(
                status_code=exc.status_code,
                content={"detail": exc.detail, "error_code": exc.error_code},
            )

        # Issue #2029: add_middleware() inserts at index 0, so the LAST call here ends
        # up outermost (closest to the client) once reversed() builds the stack.
        # Registration order (first to last call) must therefore be: GZipRequestMiddleware
        # (innermost — only concerns request bodies), AuthMiddleware, GZipMiddleware
        # (outermost — response compression).
        #
        # decompress_paths is restricted to Frontend's own body-consuming local routes
        # (review finding): everything else is generic-relayed to Backend by
        # src/routers/relay.py unparsed, and Backend has its own GZipRequestMiddleware
        # (registered with no restriction, see backend/web_server.py) to decode it
        # there — decompressing here first and re-compressing in
        # BackendClient.relay() would silently defeat AC6's "browser compresses once,
        # no intermediate decompress+recompress" goal.
        self.app.add_middleware(
            GZipRequestMiddleware,
            decompress_paths=frozenset({"/api/config", "/api/system/restart"}),
        )

        # Register auth middleware if enabled (issue #728)
        if self.auth_enabled and self.auth_token:
            self.app.add_middleware(AuthMiddleware, auth_token=self.auth_token)
            logger.info("Authentication middleware enabled")

        self.app.add_middleware(
            GZipMiddleware,
            minimum_size=500,
            exclude_content_types=(*DEFAULT_EXCLUDED_CONTENT_TYPES, "application/octet-stream"),
        )

        # Issue #2268 AC2: build the middleware stack now (instead of lazily on the
        # first request) so the live AuthMiddleware instance is available immediately
        # for dynamic OAuth exempt-path mutation (_add_oauth_callback_relay_route etc.)
        # — EXEMPT_PATHS is instance-scoped now, so mutation must go through this
        # specific instance rather than the AuthMiddleware class. None if auth is
        # disabled (no AuthMiddleware registered at all in that case).
        self.app.middleware_stack = self.app.build_middleware_stack()
        self.auth_middleware = _find_middleware_instance(self.app.middleware_stack, AuthMiddleware)

        # Setup static files (Vue 3 production build)
        static_dir = Path(__file__).parent.parent / "frontend" / "dist"
        if not static_dir.exists():
            raise RuntimeError(
                f"Frontend build not found at {static_dir}. "
                "Run 'cd frontend && npm run build' to create production build."
            )
        self.app.mount("/assets", StaticFiles(directory=str(static_dir / "assets")), name="assets")
        # Serve root-level public files (favicons, robots.txt, etc.) from dist/ root.
        # Registered after all API routes so it only handles paths that don't match any route.
        self.app.mount("/", StaticFiles(directory=str(static_dir)), name="static-root")

        # Issue #498 review finding: the OAuth custom-callback-path collision guard
        # (backend/web_server.py's oauth_callback_path_conflicts_with_app_route) only
        # ever checked Backend's own route table — correct pre-split (one process, one
        # table), wrong now that the path is actually served here on Frontend via
        # _add_oauth_callback_relay_route. Snapshot Frontend's own literal routes too,
        # taken once here (mirrors Backend's own snapshot timing/rationale) so a custom
        # path colliding with e.g. "/", "/health", "/ready" can be refused instead of
        # silently shadowing a real Frontend route.
        self._reserved_route_paths: frozenset[str] = frozenset(
            r.path for r in self.app.router.routes if getattr(r, "path", None)
        )

    # Issue #2268 AC5: backend_client/backend_supervisor/_oauth_callback_paths are no
    # longer independently stored — self.backend_binding is the single source of
    # truth. These stay as read-only passthroughs so the many existing call sites
    # elsewhere (routers, PollRelay construction above) don't all need touching for
    # this stage's single-binding scope.
    @property
    def backend_client(self) -> BackendClient:
        return self.backend_binding.client

    @property
    def backend_supervisor(self) -> BackendSupervisor | None:
        return self.backend_binding.supervisor

    @property
    def _oauth_callback_paths(self) -> set[str]:
        return self.backend_binding.oauth_callback_paths

    def _setup_routes(self):
        """Setup FastAPI routes"""
        from .routers import register_all
        register_all(self.app, self)

    # ── Issue #1789 (via #498): dynamic OAuth callback path relay ──────────────

    def _add_oauth_callback_relay_route(self, path: str) -> bool:
        """Register a relay route for a Backend-side custom OAuth callback path.

        Mirrors Backend's own _add_dynamic_oauth_route (backend/web_server.py) —
        same race-safety argument applies (single event loop, single uvicorn worker).
        Inserted at the front of the route list so it's checked before the catch-all
        static mount at "/" (registered last, in __init__).

        Returns False (and refuses to register) if `path` collides with one of
        Frontend's own reserved routes — Backend's own collision check
        (oauth_callback_path_conflicts_with_app_route) only validates against its
        own route table, which no longer covers the namespace this path actually
        gets registered into (issue #498 review finding).
        """
        if path in self._reserved_route_paths:
            logger.error(
                "Refusing to register OAuth callback relay route %s: collides with "
                "a reserved Frontend route",
                path,
            )
            return False

        async def _handler(request: Request):
            # Not wrapped by @handle_exceptions (this is a raw Starlette Route, not
            # a FastAPI route handler) — must pre-empt a Backend-unreachable failure
            # itself, same as the default /oauth/callback path in src/routers/relay.py,
            # or it falls straight through to Starlette's default unhandled-exception
            # traceback logging on every hit (issue #1844 review finding).
            try:
                return await self.backend_client.relay(request, path)
            except httpx.RequestError as e:
                raise to_http_exception(e, degraded=is_backend_degraded(self)) from e

        self.app.router.routes.insert(0, Route(path, _handler, methods=["GET"]))
        if self.auth_middleware is not None:
            self.auth_middleware.exempt_paths.add(path)
        self._oauth_callback_paths.add(path)
        logger.info("Registered OAuth callback relay route: %s", path)
        return True

    def _remove_oauth_callback_relay_route(self, path: str) -> None:
        self.app.router.routes[:] = [
            r for r in self.app.router.routes if getattr(r, "path", None) != path
        ]
        if self.auth_middleware is not None:
            self.auth_middleware.exempt_paths.discard(path)
        self._oauth_callback_paths.discard(path)
        logger.info("Removed OAuth callback relay route: %s", path)

    async def resync_oauth_callback_paths(self) -> None:
        """Mirror Backend's currently-registered custom OAuth callback paths as
        dynamic relay routes here. Backend is typically 127.0.0.1-only and not
        independently reachable by an external OAuth provider — only Frontend has
        a public bind address in the common case, so a custom callback path can
        only ever complete by being relayed through Frontend. The default
        /oauth/callback path is always relayed regardless (src/routers/relay.py);
        this only handles non-default, explicitly-configured paths.
        """
        try:
            body = await self.backend_client.get_json("/api/internal/oauth-callback-paths")
        except httpx.RequestError:
            # No local log here — BackendClient.get_json() already recorded this
            # failure via its shared reachability tracker (issue #1844); this runs
            # every _OAUTH_RESYNC_INTERVAL_SECONDS, so logging it again here too
            # would re-flood error.log with a full traceback for the whole outage.
            return
        except httpx.HTTPStatusError:
            logger.exception("Failed to resync OAuth callback paths from Backend")
            return
        desired = set(body.get("paths", [])) - {"/oauth/callback"}
        current = set(self._oauth_callback_paths)
        for path in desired - current:
            self._add_oauth_callback_relay_route(path)
        for path in current - desired:
            self._remove_oauth_callback_relay_route(path)

    async def _resync_oauth_callback_paths_with_retry(self, attempts: int = 3, delay: float = 1.0) -> None:
        """Startup helper: a transient failure right as Backend becomes ready
        shouldn't leave pre-existing custom OAuth callback configs unmirrored
        until the next unrelated MCP-config mutation happens to trigger a resync.
        Retries a few times before falling back to the periodic background task.
        """
        for attempt in range(1, attempts + 1):
            before = set(self._oauth_callback_paths)
            await self.resync_oauth_callback_paths()
            # resync_oauth_callback_paths() swallows httpx errors internally (logs
            # and returns) rather than raising, so "no visible change and Backend
            # was unreachable" is inferred, not caught — best-effort, not exact.
            try:
                reachable = await self.backend_client.health()
            except httpx.HTTPError:
                reachable = False
            if reachable:
                return
            logger.warning(
                "OAuth callback path resync attempt %d/%d: Backend unreachable, retrying",
                attempt, attempts,
            )
            if before != self._oauth_callback_paths:
                return
            await asyncio.sleep(delay)

    async def _periodic_oauth_resync_loop(self) -> None:
        """Self-healing background resync — catches the case where every retry at
        startup failed (Backend was down/unreachable for the whole retry window)
        and no MCP-config mutation happens afterward to trigger a resync otherwise.
        """
        while True:
            await asyncio.sleep(_OAUTH_RESYNC_INTERVAL_SECONDS)
            await self.resync_oauth_callback_paths()

    async def initialize(self):
        """Initialize the Frontend application.

        A slow-but-not-crashed Backend taking longer than the startup wait
        window used to leave self._ready permanently False (or, on the manual
        remote-Backend path, never actually gated on the health check at all —
        both issue #498 review findings). Fixed by never letting a failed
        initial wait skip the rest of startup (poll_relay, OAuth resync, the
        periodic self-healing task all still need to start regardless), and by
        making /ready's actual backend-health signal a LIVE check
        (core.py's ready_check calls backend_client.ready() on every request)
        instead of a one-time cached snapshot — so it naturally self-heals
        once Backend catches up, with no separate recovery path to maintain.
        """
        if self.backend_binding.is_embedded:
            await self.backend_binding.supervisor.start()
            ready = await self.backend_binding.supervisor.wait_ready(self.backend_client)
            if not ready:
                logger.warning(
                    "Backend did not become ready within the startup window — "
                    "continuing startup anyway; /ready checks Backend live on "
                    "every request, so this recovers automatically once Backend "
                    "catches up or the supervisor's crash-monitor restarts it"
                )
        else:
            # Manually-configured remote Backend — best-effort connectivity log,
            # no local process to wait on.
            if await self.backend_client.health():
                logger.info("Backend reachable at %s", self.backend_client.base_url)
            else:
                logger.warning(
                    "Backend not reachable at %s during Frontend startup — "
                    "requests will fail until it's available",
                    self.backend_client.base_url,
                )

        self.poll_relay.warm_ui_relay()
        await self._resync_oauth_callback_paths_with_retry()
        self._oauth_resync_task = asyncio.create_task(
            self._periodic_oauth_resync_loop(), name="oauth_callback_resync"
        )
        # Means "Frontend's own startup sequence finished", not "Backend is
        # ready" — core.py's /ready checks Backend's live status separately.
        self._ready = True
        logger.info("Claude Code WebUI (Frontend) initialized")

    def _default_html(self) -> str:
        """Default HTML content when no index.html exists"""
        return """
        <!DOCTYPE html>
        <html>
        <head>
            <title>Claude Code WebUI</title>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1">
        </head>
        <body>
            <h1>Claude Code WebUI</h1>
            <p>Welcome to Claude Code WebUI. The frontend interface is being loaded.</p>
            <p>Please check that the static files are properly configured.</p>
        </body>
        </html>
        """

    async def cleanup(self):
        """Cleanup resources"""
        if self._oauth_resync_task is not None:
            self._oauth_resync_task.cancel()
            try:
                await self._oauth_resync_task
            except asyncio.CancelledError:
                pass
        await self.poll_relay.stop()
        await self.backend_client.aclose()
        # Frontend does not exit before Backend has had a chance to shut down
        # cleanly — SIGTERM, wait with timeout, then SIGKILL (backend_supervisor.stop).
        await self.backend_binding.stop_supervisor()
        logger.info("Frontend cleanup completed")


def create_app(
    backend_url: str | None = None,
    backend_token: str | None = None,
    backend_supervisor: BackendSupervisor | None = None,
    config_file: Path | None = None,
    auth_token: str | None = None,
    auth_enabled: bool = False,
    host: str = "127.0.0.1",
    port: int = 8000,
) -> FastAPI:
    """Create and configure the Frontend FastAPI application"""
    app_instance = ClaudeWebUI(
        backend_url=backend_url,
        backend_token=backend_token,
        backend_supervisor=backend_supervisor,
        config_file=config_file,
        auth_token=auth_token,
        auth_enabled=auth_enabled,
        host=host,
        port=port,
    )

    @asynccontextmanager
    async def _lifespan(_app: FastAPI):
        await app_instance.initialize()
        yield
        await app_instance.cleanup()

    app_instance.app.router.lifespan_context = _lifespan
    return app_instance.app
