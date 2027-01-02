"""
FastAPI application for the Backend control plane (issue #498).

Adapted from the pre-split ClaudeWebUI (src/web_server.py): owns SessionCoordinator,
Legion, permissions, watchdog, analytics, OAuth, and all other session-execution
state. Unlike the Frontend API, this process serves no static assets and has its
own bearer-token AuthMiddleware validating the backend-scoped credential (never the
browser's own token — two trust boundaries, never bridged).
"""

import asyncio
import logging
import re
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from fastapi import (
    FastAPI,
    Request,
)
from fastapi.responses import JSONResponse
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.middleware.gzip import DEFAULT_EXCLUDED_CONTENT_TYPES, GZipMiddleware

from shared.event_emitter import emit
from shared.event_envelope import DEFAULT_BACKEND_ID, QUEUE_AUDIT, QUEUE_SESSION, QUEUE_UI
from shared.event_queue import EventQueue
from shared.gzip_request_middleware import GZipRequestMiddleware

from . import docker_sidecar
from .analytics.audit_writer import AuditWriter
from .analytics.database import AnalyticsDB
from .analytics_store import AnalyticsStore
from .application_service import ApplicationService
from .config_manager import default_config_file
from .gc_tuning import freeze_startup_heap
from .message_parser import MessageParser, MessageProcessor
from .models.messages import MessageRecord, PermissionInfo, ToolCall, ToolState
from .permission_service import PermissionService
from .principal import Principal, set_current_principal
from .session_coordinator import SessionCoordinator
from .skill_manager import SkillManager
from .summarizer import SystemReadOnlyMiddleware
from .task_utils import task_done_log_exception
from .tenant_context import TenantContext

logger = logging.getLogger(__name__)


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


def _read_litellm_port_sync(data_dir: Path, home_dir: Path) -> int | None:
    """Read litellm_port from providers.json or legacy config.json without async I/O.

    Returns None if no explicit value has ever been persisted — callers fall back to
    a dynamically-allocated port in that case (issue #1825).
    """
    import json as _json
    try:
        providers = data_dir / "providers.json"
        if providers.exists():
            return _json.loads(providers.read_text(encoding="utf-8")).get("litellm_port")
        legacy = home_dir / ".config" / "cc_webui" / "config.json"
        if legacy.exists():
            data = _json.loads(legacy.read_text(encoding="utf-8"))
            return data.get("provider_catalog", {}).get("litellm_port")
    except Exception:
        pass
    return None


# Issue #2268 AC2: seed value for each AuthMiddleware instance's own exempt_paths —
# no longer a shared class-level mutable set.
DEFAULT_EXEMPT_PATHS = frozenset({'/health', '/ready'})


class AuthMiddleware(BaseHTTPMiddleware):
    """Bearer-token auth for the Backend-scoped credential (issue #498).

    Frontend never forwards the browser's own auth token here — this validates a
    separate, backend-scoped credential (generated at Frontend startup for
    auto-start, or supplied via --remote-backend-token for a manual remote Backend).
    Exempts liveness/readiness (both must be reachable before/without a valid token
    so Frontend's supervisor can poll them) and the per-session Bearer-token
    endpoints consumed directly by Docker/LiteLLM sidecars, which use their own auth.
    """

    # Issue #827: the per-session secrets resolve endpoint uses its own Bearer token
    # auth, not the backend-scoped operator token. Exempt it from global AuthMiddleware.
    EXEMPT_SUFFIXES = ('/secrets/resolve', '/routing')
    # Issue #1134: session-scoped proxy write-back endpoints (per-session Bearer token auth).
    _PROXY_WRITE_BACK_PATTERN = re.compile(r'^/api/sessions/[^/]+/(secrets/[^/]+|events)$')

    def __init__(self, app, auth_token: str, backend_id: str = DEFAULT_BACKEND_ID):
        super().__init__(app)
        self.auth_token = auth_token
        # Issue #2268 AC2: instance-scoped, not a shared class attribute — dynamic
        # OAuth callback paths registered on one BackendApp instance no longer leak
        # into every other instance's exemptions (e.g. across test apps).
        self.exempt_paths = set(DEFAULT_EXEMPT_PATHS)
        # Issue #2268 AC3: seeds the implicit singleton Principal set below once the
        # token validates — always this process's own TenantContext.backend_id.
        self.backend_id = backend_id

    async def dispatch(self, request: Request, call_next):
        path = request.url.path

        if path in self.exempt_paths:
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

        # Issue #2268 AC3: set once per request, after the token validates — read
        # on demand via ApplicationService.current_principal(). Always the same
        # implicit singleton in single-user mode; a seam for #1818, not consumed
        # by any existing logic this stage.
        set_current_principal(Principal(id="local", backend_id=self.backend_id))
        return await call_next(request)


class BackendApp:
    """Backend control-plane application: sessions, projects, Legion, MCP tooling."""

    def __init__(self, data_dir: Path = None, experimental: bool = False,
                 mock_sdk: bool = False, fixtures_dir: Path | None = None,
                 available_fixtures: list[str] | None = None,
                 config_file: Path | None = None,
                 auth_token: str | None = None,
                 host: str = "127.0.0.1", port: int = 8000,
                 litellm_port: int | None = None,
                 session_recording_enabled: bool = False,
                 tenant_context: TenantContext | None = None):
        self.app = FastAPI(title="Claude Code WebUI Backend", version="1.0.0")
        self.host = host
        self.port = port
        # Issue #2268 AC1: single source of truth for this process's data_dir/
        # config_file/host/home_dir/backend_id — constructed here if the caller
        # (main.py's create_app() in production; many tests directly) didn't
        # already build and pass one. Collapses the data_dir/config_file fallback
        # expressions this constructor used to re-derive independently below.
        self.tenant_context = tenant_context or TenantContext(
            data_dir=data_dir or Path("data"),
            config_file=config_file or default_config_file(),
            host=host,
        )
        # Issue #2184: construct SessionManager/TemplateManager BEFORE the coordinator
        # (same data_dir resolution SessionCoordinator itself uses) so SessionWatchdogService
        # can be built from them below and all three passed into the SessionCoordinator(...)
        # constructor directly — no more post-construction set_watchdog() reassignment.
        from .session_manager import SessionManager
        from .template_manager import TemplateManager
        _data_dir = self.tenant_context.data_dir
        session_manager = SessionManager(_data_dir)
        template_manager = TemplateManager(_data_dir)

        # Issue #1130/#1131: Session watchdog service (created here, started in initialize())
        from .session_watchdog import SessionWatchdogService
        _cfg = self.tenant_context.load_config()
        # Issue #2189 (router-boundary PR A): ui_queue's single source of truth lives on
        # coordinator (self.ui_queue below is a property forwarding to it) — constructed
        # as a plain local here since self.coordinator doesn't exist yet at this point.
        _ui_queue = EventQueue()
        self._watchdog = SessionWatchdogService(
            session_manager=session_manager,
            template_manager=template_manager,
            app_config=_cfg,
            ui_queue=_ui_queue,
            backend_id=self.tenant_context.backend_id,
        )

        # Issue #1998: dev-only raw SDK traffic capture, structurally unavailable unless the
        # Backend was started with --enable-session-recording. Single source of truth is
        # self.coordinator.session_recording_enabled — every consumer (routers, this class)
        # reads it from there, not from a second copy on BackendApp.
        self.coordinator = SessionCoordinator(
            data_dir, experimental=experimental, host=host, port=port,
            session_recording_enabled=session_recording_enabled,
            watchdog=self._watchdog,
            session_manager=session_manager,
            template_manager=template_manager,
            tenant_context=self.tenant_context,
        )
        self.coordinator.ui_queue = _ui_queue
        self.service = ApplicationService(self.coordinator)
        self.config_file = config_file
        # Issue #1789: track config_id -> path for dynamic (path-only, no custom port) OAuth
        # callback routes registered directly on the main app's router.
        self._dynamic_oauth_routes: dict[str, str] = {}

        self.auth_token = auth_token

        # Wire mock SDK factory if mock mode active (issue #561)
        if mock_sdk and fixtures_dir:
            from .mock_sdk import MockClaudeSDK
            self.coordinator.set_sdk_factory(
                _mock_factory_for_fixtures(
                    MockClaudeSDK, fixtures_dir, set(available_fixtures or []),
                    coordinator=self.coordinator,
                )
            )
        self.skill_manager = SkillManager(home_dir=self.tenant_context.home_dir)
        self.coordinator.skill_manager = self.skill_manager
        self.session_queues: dict[str, EventQueue] = {}
        # Issue #2189 (router-boundary PR A): dual-home the same dict/queue object onto
        # coordinator so ApplicationService can reach them — mutations from either name
        # stay in sync, exactly like the existing litellm_proxy_manager back-reference.
        self.coordinator.session_queues = self.session_queues

        # Inject ui_queue into LegionSystem so legion components can append events directly
        self.coordinator.legion_system.ui_queue = self.ui_queue

        from .config_manager import AppConfigManager
        from .litellm_proxy_manager import LiteLLMProxyManager
        from .provider_catalog import ProviderCatalogManager
        # Issue #2268: AppConfigManager.__init__ now resolves a None config_file to
        # the same default() internally, so this ternary is no longer needed.
        self.app_config_manager = AppConfigManager(config_file=config_file)
        self.provider_catalog_manager = ProviderCatalogManager(self.coordinator.provider_catalog_store)
        # Resolve the LiteLLM proxy port: explicit CLI flag > explicit persisted value
        # (providers.json may not exist yet — store.load() runs in coordinator.initialize(),
        # so read synchronously here — or migrated legacy config.json) > OS-assigned dynamic
        # port. The dynamic port is never persisted (issue #1825).
        from shared.net_utils import allocate_free_port
        _persisted_litellm_port = _read_litellm_port_sync(
            self.tenant_context.data_dir, home_dir=self.tenant_context.home_dir
        )
        if litellm_port is not None:
            _litellm_port = litellm_port
        elif _persisted_litellm_port is not None:
            _litellm_port = _persisted_litellm_port
        else:
            _litellm_port = allocate_free_port()
        self.coordinator.provider_catalog_manager = self.provider_catalog_manager
        self.litellm_proxy_manager = LiteLLMProxyManager(
            self.provider_catalog_manager,
            self.coordinator.credential_vault,
            port=_litellm_port,
            config_file=self.config_file,
            backend_id=self.tenant_context.backend_id,
            sessions_dir=self.tenant_context.data_dir / "sessions",
        )
        self.coordinator.litellm_proxy_manager = self.litellm_proxy_manager

        # Issue #1127: Audit subsystem — analytics DB + AuditWriter
        _analytics_db_path = self.tenant_context.data_dir / "analytics.db"
        self._analytics_db = AnalyticsDB(_analytics_db_path)
        self._audit_writer = AuditWriter(self._analytics_db)
        # Issue #1125: Per-session token usage store (shares AnalyticsDB connection)
        self.analytics_store = AnalyticsStore(self._analytics_db)
        # Expose for router access
        self.analytics_db = self._analytics_db

        async def _summary_run(session_id: str) -> int | None:  # issue #2724: run + turn are stored together
            from .analytics.session_runs_query import current_run

            return await current_run(self._analytics_db, session_id)

        self.coordinator.summarizer.dispatcher.run_resolver = _summary_run
        self.coordinator.broadcast_summary_headline = self._broadcast_summary_headline
        self.coordinator.broadcast_summary_headlines_changed = self._broadcast_summary_headlines_changed
        self.audit_writer = self._audit_writer
        self.history_backfill = None  # issue #2437: set in initialize() when enabled
        self.analytics_retention = None  # issue #2619: set in initialize()
        self.owner_action_backfill = None  # issue #2671: set in initialize()
        # EventQueue to wake long-poll on new audit events
        self.audit_queue = EventQueue()

        # Initialize MessageProcessor for unified message formatting
        self._message_parser = MessageParser()
        self._message_processor = MessageProcessor(self._message_parser)

        # Permission lifecycle management (session_queues must be initialized first)
        self.permission_service = PermissionService(self.coordinator, self.session_queues)
        # Issue #2159: give the coordinator the other half of this back-reference pair
        # so interrupt_session() can deny/resolve a PAUSED session's own pending
        # permission(s) directly, regardless of which caller (REST router, comm_router)
        # invoked it.
        self.coordinator.set_permission_service(self.permission_service)

        # Issue #2189 (router-boundary PR A): expose plain-method clusters as bound-method
        # attributes on coordinator — same shape as the callback wiring below (e.g.
        # set_rate_limit_broadcast_callback) — so ApplicationService has one place to reach
        # each from, without coordinator needing to understand what's inside them.
        self.coordinator.broadcast_project_updated = self._broadcast_project_updated
        self.coordinator.broadcast_project_deleted = self._broadcast_project_deleted
        self.coordinator.broadcast_session_deleted = self._broadcast_session_deleted
        self.coordinator.broadcast_global_groups_updated = self._broadcast_global_groups_updated
        self.coordinator.broadcast_global_group_assignment = self._broadcast_global_group_assignment
        self.coordinator.broadcast_sessions_moved = self._broadcast_sessions_moved  # issue #2744
        self.coordinator.followups.emit = self._broadcast_followup_updated  # issue #2631
        self.coordinator.broadcast_queue_update = self._broadcast_queue_update
        self.coordinator.broadcast_state_change = self._broadcast_state_change
        self.coordinator.broadcast_server_restarting = self._broadcast_server_restarting
        self.coordinator.queue_append_hook = self._queue_append_hook
        self.coordinator.create_message_callback = self._create_message_callback
        # OAuth-callback-route-sync cluster — app-routing state, not session domain state;
        # coordinator holds these as opaque callables, same as it already holds
        # permission_service as an opaque object (see Risks in the approved plan).
        self.coordinator.oauth_callback_path_conflicts_with_app_route = (
            self.oauth_callback_path_conflicts_with_app_route
        )
        self.coordinator.sync_standalone_oauth_callback = self.sync_standalone_oauth_callback
        self.coordinator._sync_oauth_callback_for_config = self._sync_oauth_callback_for_config
        self.coordinator.remove_standalone_oauth_callback = self.remove_standalone_oauth_callback
        self.coordinator._remove_oauth_callback_for_config = self._remove_oauth_callback_for_config

        # Setup routes
        self._setup_routes()

        # Issue #2029: add_middleware() inserts at index 0, so the LAST call here ends
        # up outermost (closest to the client) once reversed() builds the stack.
        # Registration order (first to last call) must therefore be: GZipRequestMiddleware
        # (innermost — only concerns request bodies), AuthMiddleware, GZipMiddleware
        # (outermost — response compression).
        self.app.add_middleware(GZipRequestMiddleware)

        # Issue #2723: the debug view is read-only apart from stop, reset and restart.
        self.app.add_middleware(SystemReadOnlyMiddleware, service=self.coordinator.summarizer)

        # Backend AuthMiddleware always validates the backend-scoped token — unlike the
        # Frontend's browser-facing auth, there's no "auth disabled" mode here: the token
        # is generated (or supplied) at process start regardless of deployment shape.
        if self.auth_token:
            self.app.add_middleware(
                AuthMiddleware,
                auth_token=self.auth_token,
                backend_id=self.tenant_context.backend_id,
            )
            logger.info("Backend authentication middleware enabled")

        self.app.add_middleware(
            GZipMiddleware,
            minimum_size=500,
            exclude_content_types=(*DEFAULT_EXCLUDED_CONTENT_TYPES, "application/octet-stream"),
        )

        # Issue #2268 AC2: build the middleware stack now (instead of lazily on the
        # first request) so the live AuthMiddleware instance is available immediately
        # for dynamic OAuth exempt-path mutation (_add_dynamic_oauth_route etc.) —
        # EXEMPT_PATHS is instance-scoped now, so mutation must go through this
        # specific instance rather than the AuthMiddleware class.
        self.app.middleware_stack = self.app.build_middleware_stack()
        self.auth_middleware = _find_middleware_instance(self.app.middleware_stack, AuthMiddleware)

        @self.app.get("/health")
        async def health_check():
            """Liveness — always true once the process is up."""
            return {"status": "healthy", "timestamp": datetime.now(UTC).isoformat()}

        self._ready = False

        @self.app.get("/ready")
        async def ready_check():
            """Readiness — true once SessionCoordinator and its managers finish constructing."""
            return {"ready": self._ready, "timestamp": datetime.now(UTC).isoformat()}

        @self.app.get("/api/internal/oauth-callback-paths")
        async def oauth_callback_paths():
            """Frontend-internal (issue #498): currently-registered custom OAuth callback
            paths for shared MCP servers (path-only case, no dedicated listener port).

            Backend is typically bound to 127.0.0.1 only and isn't independently
            reachable by an external OAuth provider — only Frontend has a public bind
            address in the common case, so any custom callback path must be relayed
            through Frontend. Frontend polls this to mirror the registry as dynamic
            relay routes on its own app (src/web_server.py.resync_oauth_callback_paths).
            """
            return {"paths": list(self._dynamic_oauth_routes.values())}

        # Issue #699: Wire UI notification callback for comm sounds
        self.coordinator.legion_system.comm_router.set_ui_notification_callback(
            self._broadcast_comm_notification_to_ui
        )
        self.coordinator.legion_system.scheduler_service.set_schedule_broadcast_callback(
            self._broadcast_schedule_event
        )

        # Inject permission callback factory into SessionCoordinator
        # This allows legion components (overseer_controller, comm_router) to create
        # permission callbacks for spawned minions without direct access to web_server
        self.coordinator.set_permission_callback_factory(self._get_permission_callback_factory())
        logger.info("Permission callback factory injected into SessionCoordinator")

        # Inject message callback registrar into SessionCoordinator
        # This allows legion components to register message callbacks
        self.coordinator.set_message_callback_registrar(self._get_message_callback_registrar())
        logger.info("Message callback registrar injected into SessionCoordinator")

        # Issue #404: Inject resource broadcast callback into SessionCoordinator
        self.coordinator.set_resource_broadcast_callback(self._broadcast_resource_registered)
        logger.info("Resource broadcast callback injected into SessionCoordinator")

        # Issue #1530: Inject link broadcast callback into SessionCoordinator
        self.coordinator.set_link_broadcast_callback(self._broadcast_link_registered)
        logger.info("Link broadcast callback injected into SessionCoordinator")

        # Issue #976/#989: Inject OAuth refresh broadcast callback into OAuthRefreshManager
        self.coordinator.oauth_refresh_manager.add_broadcast_subscriber(self._broadcast_mcp_oauth_refreshed)
        logger.info("OAuth refresh broadcast callback injected into OAuthRefreshManager")

        # Issue #1789: Inject OAuth completion broadcast callback into OAuthCallbackListenerManager
        self.coordinator.oauth_callback_listener_manager.set_broadcast_callback(
            self._broadcast_mcp_oauth_complete
        )
        logger.info("OAuth completion broadcast callback injected into OAuthCallbackListenerManager")

        # Issue #1871: Inject standalone (vault-secret) guided-authorization completion/
        # denial handlers into OAuthCallbackListenerManager, alongside the MCP ones above.
        self.coordinator.oauth_callback_listener_manager.set_standalone_callbacks(
            self._standalone_oauth_complete, self._standalone_oauth_denied
        )
        logger.info("Standalone OAuth callbacks injected into OAuthCallbackListenerManager")

        # Issue #1387: Wire vault refresh manager service + broadcast callback
        self.coordinator.vault_refresh_manager.set_service(self.service)
        self.coordinator.vault_refresh_manager.set_broadcast_callback(self._broadcast_vault_secret_event)
        logger.info("VaultRefreshManager wired")

        # Issue #1789: snapshot every literal path this app already owns, taken once here
        # (before any dynamic OAuth callback route is ever registered).
        self._reserved_route_paths: frozenset[str] = frozenset(
            r.path for r in self.app.router.routes if getattr(r, "path", None)
        )

    @property
    def ui_queue(self) -> EventQueue:
        """Issue #2189 (router-boundary PR A): coordinator.ui_queue is the single
        source of truth — this property keeps self.ui_queue (used throughout this
        class's own broadcast helpers) in sync even if the queue instance itself
        is ever replaced wholesale, not just mutated."""
        return self.coordinator.ui_queue

    @ui_queue.setter
    def ui_queue(self, value: EventQueue) -> None:
        self.coordinator.ui_queue = value

    def _queue_append_hook(self, session_id: str):
        """Issue #1998: EventQueue.on_append hook for a session's queue.

        Looks up the recorder lazily at append-time (not bind-time) so the hook
        works regardless of whether the queue or the recorder was constructed
        first — start_session() creates recorders lazily, while a session's
        EventQueue can be constructed at several different points (session
        create, poll, coordinator init sync). A cheap dict lookup that's None
        on every non-recording session (AC7).
        """
        def hook(event: dict) -> None:
            recorder = self.coordinator.get_session_recorder(session_id)
            if recorder is not None:
                recorder.record_queue_event(event)
        return hook

    def _get_permission_callback_factory(self):
        def factory(session_id: str):
            return self.permission_service.create_permission_callback(session_id)
        return factory

    def _get_message_callback_registrar(self):
        def registrar(session_id: str):
            # Clear any existing callbacks to prevent duplicates
            self.coordinator.clear_message_callbacks(session_id)

            self.coordinator.add_message_callback(
                session_id,
                self._create_message_callback(session_id)
            )
            logger.info(f"Registered message callback for session {session_id}")

            if session_id not in self.session_queues:
                self.session_queues[session_id] = EventQueue(on_append=self._queue_append_hook(session_id))

            async def _broadcast_session_added():
                try:
                    session = await self.service.get_session_object(session_id)
                    if session and session.project_id:
                        project_dict = await self.service.get_project(session.project_id)
                        if project_dict:
                            self._broadcast_project_updated(
                                {k: v for k, v in project_dict.items() if k != "sessions"}
                            )
                            logger.debug(f"Appended project_updated for internally spawned session {session_id}")
                except Exception:
                    logger.exception(f"Error broadcasting project_updated for session {session_id}")

            task = asyncio.create_task(_broadcast_session_added(), name="broadcast_session_added")
            task.add_done_callback(task_done_log_exception)

        return registrar

    async def _on_watchdog_alert_audit(self, alert: dict) -> None:
        """Forward watchdog alerts to AuditWriter and wake audit long-poll."""
        try:
            await self._audit_writer.on_watchdog_alert(alert)
            emit(self.audit_queue, QUEUE_AUDIT, "audit_event", {"data": alert}, backend_id=self.tenant_context.backend_id)
        except Exception:
            logger.exception("_on_watchdog_alert_audit error (non-fatal)")

    async def _wake_audit_queue(self) -> None:
        """Signal audit long-poll that new rows are available after a flush."""
        try:
            emit(self.audit_queue, QUEUE_AUDIT, "audit_event_flush", {}, backend_id=self.tenant_context.backend_id)
        except Exception:
            logger.exception("_wake_audit_queue error (non-fatal)")

    async def _broadcast_comm_notification_to_ui(self, comm):
        """Issue #699: Push comm notification event to UI poll queue for audio alerts."""
        try:
            emit(self.ui_queue, QUEUE_UI, "notification", {
                "data": {
                    "event_type": "minion_comm",
                    "comm_type": comm.comm_type.value if hasattr(comm.comm_type, 'value') else str(comm.comm_type),
                    "from_minion_name": comm.from_minion_name or "Minion",
                    "comm_id": comm.comm_id,
                    "session_id": comm.from_minion_id,
                }
            }, backend_id=self.tenant_context.backend_id)
            logger.debug(f"Appended UI notification for comm {comm.comm_id}")
        except Exception:
            logger.exception("Error appending comm notification to UI queue")

    async def _broadcast_schedule_event(self, legion_id: str, event: dict):
        """Broadcast schedule event to UI poll queue."""
        try:
            event["legion_id"] = legion_id
            emit(self.ui_queue, QUEUE_UI, event["type"], {k: v for k, v in event.items() if k != "type"}, backend_id=self.tenant_context.backend_id)
        except Exception:
            logger.exception("Error appending schedule event")

    def _hidden_from_ui(self, payload: dict | None) -> bool:
        """Issue #2723: a summarizer project / session is not sent to the browser unless the
        debug view (summarizer.show_project) is on."""
        return self.coordinator.summarizer.hidden(payload)

    def _broadcast_project_updated(self, project: dict) -> None:
        """Emit project_updated to the global UI poll queue."""
        if self._hidden_from_ui(project):
            return
        try:
            emit(
                self.ui_queue, QUEUE_UI, "project_updated", {"data": {"project": project}},
                scope=project.get("project_id"), backend_id=self.tenant_context.backend_id,
            )
            logger.debug("Appended project_updated for project %s", project.get("project_id"))
        except Exception:
            logger.exception("Error appending project_updated")

    def _broadcast_followup_updated(self, data: dict) -> None:
        """Emit followup_updated (issue #2631): ``{followup}``, one event per change."""
        emit(
            self.ui_queue, QUEUE_UI, "followup_updated", {"data": data},
            backend_id=self.tenant_context.backend_id,
        )

    def _broadcast_global_groups_updated(self, groups: list[dict]) -> None:
        """Emit global_groups_updated (issue #2550): the full definition list."""
        try:
            emit(
                self.ui_queue, QUEUE_UI, "global_groups_updated", {"data": {"groups": groups}},
                backend_id=self.tenant_context.backend_id,
            )
        except Exception:
            logger.exception("Error appending global_groups_updated")

    def _broadcast_global_group_assignment(self, changes: list[dict]) -> None:
        """Emit global_group_assignment (issue #2550): one event per batch."""
        try:
            emit(
                self.ui_queue, QUEUE_UI, "global_group_assignment", {"data": {"changes": changes}},
                backend_id=self.tenant_context.backend_id,
            )
        except Exception:
            logger.exception("Error appending global_group_assignment")

    def _broadcast_sessions_moved(self, data: dict) -> None:
        """Emit sessions_moved (issue #2744): one event per moved group, ``{moves, projects, schedule_ids}``."""
        try:
            emit(
                self.ui_queue, QUEUE_UI, "sessions_moved", {"data": data},
                backend_id=self.tenant_context.backend_id,
            )
        except Exception:
            logger.exception("Error appending sessions_moved")

    def _broadcast_project_deleted(self, project_id: str) -> None:
        """Emit project_deleted to the global UI poll queue."""
        try:
            emit(
                self.ui_queue, QUEUE_UI, "project_deleted", {"data": {"project_id": project_id}},
                scope=project_id, backend_id=self.tenant_context.backend_id,
            )
            logger.debug("Appended project_deleted for project %s", project_id)
        except Exception:
            logger.exception("Error appending project_deleted")

    def _broadcast_session_deleted(self, session_id: str) -> None:
        """Emit session_deleted to the global UI poll queue (Issue #1986)."""
        try:
            emit(
                self.ui_queue, QUEUE_UI, "session_deleted", {"data": {"session_id": session_id}},
                scope=session_id, backend_id=self.tenant_context.backend_id,
            )
            logger.debug("Appended session_deleted for session %s", session_id)
        except Exception:
            logger.exception("Error appending session_deleted")

    def _broadcast_state_change(self, session_id: str, session_dict: dict, timestamp: str | None = None) -> None:
        """Emit state_change to the global UI poll queue."""
        if self._hidden_from_ui(session_dict):
            return
        try:
            emit(
                self.ui_queue, QUEUE_UI, "state_change", {
                    "data": {"session_id": session_id, "session": session_dict, "timestamp": timestamp}
                },
                scope=session_id, backend_id=self.tenant_context.backend_id,
            )
            logger.info("Appended state_change for session %s", session_id)
        except Exception:
            logger.exception("Error appending state_change")

    def _broadcast_metadata_change(self, session_id: str, session_dict: dict) -> None:
        """Emit session_metadata_updated to the global UI poll queue (issue #2159).

        Same payload shape as _broadcast_state_change's state_change event, minus a
        timestamp (metadata updates don't track one the way state transitions do) —
        deliberately not wired into the frontend yet (6a+6b is backend-only; see
        shared/event_registry.py's session_metadata_updated entry).
        """
        if self._hidden_from_ui(session_dict):
            return
        try:
            emit(
                self.ui_queue, QUEUE_UI, "session_metadata_updated", {
                    "data": {"session_id": session_id, "session": session_dict}
                },
                scope=session_id, backend_id=self.tenant_context.backend_id,
            )
            logger.info("Appended session_metadata_updated for session %s", session_id)
        except Exception:
            logger.exception("Error appending session_metadata_updated")

    def _broadcast_processing_change(self, session_id: str, session_dict: dict) -> None:
        """Emit processing_change to the global UI poll queue (issue #2184).

        Same payload shape as _broadcast_metadata_change's session_metadata_updated
        event — the frontend's processing_change handler applies the same
        updateSession() merge, plus the task-complete notify check relocated from
        state_change (AC1's regression fix: most turn completions never change
        SessionState, so that notify logic can no longer live solely in
        state_change's handler).
        """
        if self._hidden_from_ui(session_dict):
            return
        try:
            emit(
                self.ui_queue, QUEUE_UI, "processing_change", {
                    "data": {"session_id": session_id, "session": session_dict}
                },
                scope=session_id, backend_id=self.tenant_context.backend_id,
            )
            logger.info("Appended processing_change for session %s", session_id)
        except Exception:
            logger.exception("Error appending processing_change")

    def _broadcast_server_restarting(self, pull_output: str, sync_output: str) -> None:
        """Emit server_restarting to the global UI poll queue."""
        try:
            emit(self.ui_queue, QUEUE_UI, "server_restarting", {
                "message": "Server is restarting...",
                "pull_output": pull_output,
                "sync_output": sync_output,
            }, backend_id=self.tenant_context.backend_id)
        except Exception:
            logger.warning("Failed to append restart notice")

    def _broadcast_mcp_oauth_complete(self, server_id: str) -> None:
        """Emit mcp_oauth_complete to the global UI poll queue."""
        try:
            emit(self.ui_queue, QUEUE_UI, "mcp_oauth_complete", {"server_id": server_id}, backend_id=self.tenant_context.backend_id)
        except Exception:
            logger.exception("Error appending mcp_oauth_complete")

    # ── Issue #1871: standalone (vault-secret) guided-authorization flow completion ────

    def _broadcast_secret_oauth_complete(
        self,
        flow_id: str,
        *,
        success: bool,
        secret_name: str | None = None,
        error: str | None = None,
        error_code: str | None = None,
    ) -> None:
        """Emit secret_oauth_complete to the global UI poll queue — mirrors
        mcp_oauth_complete, but (unlike it) fires on failure too, since the settings
        panel has no other way to learn the outcome of a flow completed in a
        cross-origin popup (see render_oauth_callback()'s on_denied docstring)."""
        try:
            emit(self.ui_queue, QUEUE_UI, "secret_oauth_complete", {
                "flow_id": flow_id,
                "success": success,
                "secret_name": secret_name,
                "error": error,
                "error_code": error_code,
            }, backend_id=self.tenant_context.backend_id)
        except Exception:
            logger.exception("Error appending secret_oauth_complete")

    async def _standalone_oauth_complete(self, state: str, code: str) -> str:
        """Complete a standalone guided-authorization flow and broadcast the outcome.

        Injected into OAuthCallbackListenerManager as the standalone completion
        handler (see set_standalone_callbacks() above) — invoked instead of the MCP
        complete_flow() path whenever the pending flow's context marks it standalone.
        """
        from .application_service import NoRefreshTokenError

        try:
            result = await self.service.standalone_oauth_complete(state, code)
        except NoRefreshTokenError as e:
            self._broadcast_secret_oauth_complete(
                state, success=False, error=str(e), error_code="no_refresh_token"
            )
            await self.remove_standalone_oauth_callback(state)
            raise
        except Exception as e:
            self._broadcast_secret_oauth_complete(state, success=False, error=str(e))
            await self.remove_standalone_oauth_callback(state)
            raise
        self._broadcast_secret_oauth_complete(state, success=True, secret_name=result["base_name"])
        await self.remove_standalone_oauth_callback(state)
        return result["base_name"]

    async def _standalone_oauth_denied(self, state: str, error: str, error_description: str) -> None:
        """Handle a provider-side denial/error for a standalone flow: broadcast the
        specific reason to the settings panel and clean up — the pending flow will
        never reach _standalone_oauth_complete() since render_oauth_callback() returns
        early on the `error` query param without ever calling complete_flow()."""
        await self.coordinator.oauth_manager.cancel_pending(state)
        self._broadcast_secret_oauth_complete(
            state, success=False, error=error_description or error, error_code=error
        )
        await self.remove_standalone_oauth_callback(state)

    # ── Issue #1789: custom OAuth callback path/port for Shared MCP servers ────────────

    def oauth_callback_path_conflicts_with_app_route(self, path: str) -> bool:
        """True if `path` collides with a real, pre-existing application route."""
        return path in self._reserved_route_paths

    def _add_dynamic_oauth_route(self, path: str) -> None:
        """Register a dynamic OAuth callback route directly on the main app (path-only
        custom callback case — no dedicated listener/port involved).

        See src/web_server.py's pre-split version for the full race-safety argument
        (verified against fastapi==0.124.4/starlette==0.50.0, single event loop only).
        """
        from starlette.routing import Route

        complete_flow = self.coordinator.oauth_callback_listener_manager.complete_and_broadcast
        denied = self.coordinator.oauth_callback_listener_manager.denied_and_broadcast

        async def _handler(request):
            from .oauth_callback_listener_manager import render_oauth_callback
            return await render_oauth_callback(request, complete_flow, denied)

        self.app.router.routes.insert(0, Route(path, _handler, methods=["GET"]))
        if self.auth_middleware is not None:
            self.auth_middleware.exempt_paths.add(path)
        logger.info(f"Registered dynamic OAuth callback route: {path}")

    def _remove_dynamic_oauth_route(self, path: str) -> None:
        """Remove a dynamic OAuth callback route + its exempt_paths entry (paired teardown)."""
        self.app.router.routes[:] = [
            r for r in self.app.router.routes if getattr(r, "path", None) != path
        ]
        if self.auth_middleware is not None:
            self.auth_middleware.exempt_paths.discard(path)
        logger.info(f"Removed dynamic OAuth callback route: {path}")

    async def _sync_oauth_callback_for_config(self, config) -> None:
        """Reconcile custom OAuth callback routing/listener state for one MCP config."""
        config_id = config.id
        wants_custom = bool(
            config.enabled
            and config.shared_connection
            and (config.oauth_custom_callback_path or config.oauth_custom_callback_port)
        )
        wants_listener = wants_custom and (
            config.oauth_custom_callback_port is not None
            and config.oauth_custom_callback_port != self.port
        )
        wants_dynamic_route = wants_custom and not wants_listener
        desired_path = (config.oauth_custom_callback_path or "/oauth/callback") if wants_custom else None

        current_path = self._dynamic_oauth_routes.get(config_id)
        if wants_dynamic_route:
            if current_path != desired_path:
                if current_path is not None:
                    self._remove_dynamic_oauth_route(current_path)
                self._add_dynamic_oauth_route(desired_path)
                self._dynamic_oauth_routes[config_id] = desired_path
        elif current_path is not None:
            self._remove_dynamic_oauth_route(current_path)
            del self._dynamic_oauth_routes[config_id]

        if wants_listener:
            await self.coordinator.oauth_callback_listener_manager.apply_config(config)
        else:
            await self.coordinator.oauth_callback_listener_manager.remove_config(config_id)

    async def _remove_oauth_callback_for_config(self, config_id: str) -> None:
        """Tear down any dynamic route / listener registration for a deleted config."""
        path = self._dynamic_oauth_routes.pop(config_id, None)
        if path is not None:
            self._remove_dynamic_oauth_route(path)
        await self.coordinator.oauth_callback_listener_manager.remove_config(config_id)

    # ── Issue #1871: transient OAuth callback routing for standalone vault-secret flows ──

    async def sync_standalone_oauth_callback(
        self, flow_id: str, custom_callback_path: str | None, custom_callback_port: int | None
    ) -> None:
        """Wire a transient (flow_id-keyed) callback route/listener for one standalone
        guided-authorization flow, mirroring _sync_oauth_callback_for_config()'s dynamic-
        route-vs-dedicated-listener decision but keyed by an ephemeral flow_id instead of
        a persisted MCP config_id. No-ops when the flow uses the default callback (no
        custom path/port) — the shared static /oauth/callback route already handles that
        case with zero extra wiring, exactly like MCP flows without a custom callback.
        """
        if not (custom_callback_path or custom_callback_port):
            return
        wants_listener = (
            custom_callback_port is not None and custom_callback_port != self.port
        )
        path = custom_callback_path or "/oauth/callback"
        if wants_listener:
            await self.coordinator.oauth_callback_listener_manager.register_transient(
                flow_id, custom_callback_port, path
            )
        elif self._dynamic_oauth_routes.get(flow_id) != path:
            self._add_dynamic_oauth_route(path)
            self._dynamic_oauth_routes[flow_id] = path

    async def remove_standalone_oauth_callback(self, flow_id: str) -> None:
        """Tear down any transient route/listener for a completed/cancelled/denied
        standalone flow. Idempotent — safe to call even when no custom callback was
        ever registered for this flow_id."""
        path = self._dynamic_oauth_routes.pop(flow_id, None)
        if path is not None:
            self._remove_dynamic_oauth_route(path)
        await self.coordinator.oauth_callback_listener_manager.unregister_transient(flow_id)

    def _broadcast_vault_secret_event(self, secret_name: str, error: str | None) -> None:
        """Issue #1387: Emit secret_refreshed or secret_refresh_failed to the UI poll queue."""
        try:
            if error is None:
                emit(self.ui_queue, QUEUE_UI, "secret_refreshed", {"secret_name": secret_name}, backend_id=self.tenant_context.backend_id)
            else:
                emit(self.ui_queue, QUEUE_UI, "secret_refresh_failed", {
                    "secret_name": secret_name,
                    "error": error,
                }, backend_id=self.tenant_context.backend_id)
        except Exception:
            logger.exception("Error appending vault secret event for %s", secret_name)

    def _broadcast_mcp_oauth_refreshed(self, server_id: str) -> None:
        """Issue #976: Emit mcp_oauth_refreshed to the global UI poll queue."""
        try:
            emit(self.ui_queue, QUEUE_UI, "mcp_oauth_refreshed", {"server_id": server_id}, backend_id=self.tenant_context.backend_id)
        except Exception:
            logger.exception("Error appending mcp_oauth_refreshed")

    def _broadcast_rate_limits_update(self, data: dict) -> None:
        """Issue #899: Emit rate_limits_update to the global UI poll queue."""
        try:
            emit(self.ui_queue, QUEUE_UI, "rate_limits_update", {"data": data}, backend_id=self.tenant_context.backend_id)
        except Exception:
            logger.exception("Error appending rate_limits_update")

    async def _broadcast_resource_registered(self, session_id: str, resource_metadata: dict):
        """Issue #404: Called by ResourceMCPTools when a resource is registered."""
        try:
            if session_id in self.session_queues:
                emit(
                    self.session_queues[session_id], QUEUE_SESSION, "resource_registered",
                    {"resource": resource_metadata},
                    scope=session_id, backend_id=self.tenant_context.backend_id,
                )
                logger.debug(f"Appended resource_registered for {resource_metadata.get('resource_id')} to session {session_id}")
        except Exception:
            logger.exception("Error appending resource_registered")

    async def _broadcast_link_registered(self, session_id: str, link: dict):
        """Issue #1530: Called by LinksMCPTools when a link is registered or updated."""
        try:
            if session_id in self.session_queues:
                emit(
                    self.session_queues[session_id], QUEUE_SESSION, "link_registered",
                    {"link": link},
                    scope=session_id, backend_id=self.tenant_context.backend_id,
                )
                logger.debug(f"Appended link_registered for '{link.get('label')}' to session {session_id}")
        except Exception:
            logger.exception("Error appending link_registered")

    async def _broadcast_queue_update(self, session_id: str, action: str, item: dict):
        """Issue #500: Real-time queue status updates."""
        try:
            if session_id in self.session_queues:
                emit(
                    self.session_queues[session_id], QUEUE_SESSION, "queue_update",
                    {
                        "action": action,
                        "item": item,
                        "pending_count": self.coordinator.queue_manager.get_pending_count(session_id),
                    },
                    scope=session_id, backend_id=self.tenant_context.backend_id,
                )
        except Exception:
            logger.exception("Error appending queue_update")

    async def _broadcast_usage_update(self, session_id: str, usage: dict):
        """Append usage_updated event to session poll queue (issue #1125)."""
        try:
            if session_id in self.session_queues:
                emit(
                    self.session_queues[session_id], QUEUE_SESSION, "usage_updated",
                    {"session_id": session_id, "usage": usage},
                    scope=session_id, backend_id=self.tenant_context.backend_id,
                )
        except Exception:
            logger.exception("Error appending usage_updated")

    def _cleanup_pending_permissions_for_session(self, session_id: str):
        """Clean up pending permissions for a specific session by auto-denying them"""
        self.permission_service.cleanup_pending_for_session(session_id)

    async def initialize(self):
        """Initialize the Backend application."""
        await self.coordinator.initialize()

        try:
            await self.litellm_proxy_manager.start()
        except Exception:
            logger.exception(
                "LiteLLM proxy failed to start — catalog-selected sessions will be unavailable; "
                "native sessions continue normally"
            )

        # Issue #1789: start custom OAuth callback routes/listeners for already-configured
        # MCP servers (path-only dynamic routes + dedicated custom-port listeners).
        existing_mcp_configs = await self.coordinator.mcp_config_manager.list_configs()
        for mcp_cfg in existing_mcp_configs:
            try:
                await self._sync_oauth_callback_for_config(mcp_cfg)
            except Exception:
                logger.exception(
                    f"Failed to start OAuth callback routing for MCP config {mcp_cfg.id} — "
                    "custom-callback OAuth will be unavailable for it until fixed"
                )

        config = self.tenant_context.load_config()
        if config.features.skill_sync_enabled:
            await self.skill_manager.sync()
        else:
            logger.info("Skill syncing disabled by config")

        # Create event queues for all existing sessions
        sessions_result = await self.coordinator.list_sessions()
        for s in sessions_result.get("sessions", []):
            sid = s.get('session_id') or (s.get('session') or {}).get('session_id')
            if sid:
                self.session_queues[sid] = EventQueue(on_append=self._queue_append_hook(sid))

        # Register callbacks
        self.coordinator.add_state_change_callback(self._on_state_change)
        self.coordinator.add_metadata_change_callback(self._on_metadata_change)
        # Issue #2184: is_processing-only updates — separate event stream from both.
        self.coordinator.add_processing_change_callback(self._on_processing_change)
        self.coordinator.add_session_reset_callback(self._on_session_reset)
        self.coordinator.add_session_deleted_callback(self._on_session_deleted)
        # Issue #2630: fleet attention stream (prompts, errors, unread headlines)
        attention = self.coordinator.attention
        attention.emitter = self._broadcast_attention_changed
        self.coordinator.add_state_change_callback(self._on_attention_state_change)
        self.coordinator.add_metadata_change_callback(self._on_attention_metadata_change)
        attention.start_catch_up()
        self.coordinator.add_tool_call_broadcast_callback(self._on_tool_call_broadcast)
        self.coordinator.set_rate_limit_broadcast_callback(self._broadcast_rate_limits_update)

        # Issue #500: Wire queue processor broadcast callback
        self.coordinator.queue_processor.set_broadcast_callback(self._broadcast_queue_update)
        self.coordinator.set_enqueue_broadcast_callback(self._broadcast_queue_update)

        # Issue #1125: Wire analytics usage broadcast callback
        self.coordinator._usage_broadcast_callback = self._broadcast_usage_update

        # Issue #2723: the summarizer sessions start in the background (never delays startup)
        _summarizer_boot = asyncio.create_task(
            self.coordinator.summarizer.start_at_boot(), name="summarizer-start-at-boot"
        )
        _summarizer_boot.add_done_callback(task_done_log_exception)

        # Issue #1050: Best-effort proxy image check on startup (informational only)
        from shared.logging_config import get_logger as _get_logger
        _startup_logger = _get_logger('coordinator', category='PROXY')
        startup_config = self.tenant_context.load_config()
        if startup_config.proxy.proxy_image:
            from .docker_utils import check_proxy_image_available
            image_ok = await check_proxy_image_available(startup_config.proxy.proxy_image)
            if image_ok:
                _startup_logger.info(f"Default proxy image '{startup_config.proxy.proxy_image}' available.")
            else:
                _startup_logger.info(
                    f"Default proxy image '{startup_config.proxy.proxy_image}' not found locally. "
                    f"It will be auto-built on first proxy-enabled session start."
                )

        # Issue #1387: Start vault OAuth2 background refresh manager
        await self.coordinator.vault_refresh_manager.start()
        logger.info("VaultRefreshManager started")

        # Issue #1130: Start session watchdog service
        await self._watchdog.start()

        # Issue #1127: Initialize audit subsystem
        try:
            await self._analytics_db.initialize()
            await self.coordinator.set_audit_writer(self._audit_writer)
            self.coordinator.set_analytics_store(self.analytics_store)
            self.coordinator.session_manager.add_state_change_callback(
                self._audit_writer.on_session_state_change
            )
            # Issue #2430: processing flips (start_turn/end_turn) fire only the
            # processing-change callback, so audit them too.
            _sm = self.coordinator.session_manager

            def _audit_session_lookup(session_id: str):
                s = _sm._active_sessions.get(session_id)
                if s is None:
                    return None
                return (s.state.value, s.project_id)

            self._audit_writer.set_session_lookup(_audit_session_lookup)
            self._audit_writer.set_ephemeral_lookup(
                lambda sid: bool(getattr(_sm._active_sessions.get(sid), "is_ephemeral", False))
            )
            _sm.add_completion_callback(self._audit_writer.on_turn_completion)  # issue #2639
            _oa = self._audit_writer.owner_actions  # issue #2671
            if _oa is not None:
                _oa.set_project_lookup(
                    lambda sid: getattr(_sm._active_sessions.get(sid), "project_id", None)
                )
                _oa.finished_turns = lambda sid: getattr(
                    _sm._active_sessions.get(sid), "finished_turn_count", None
                )
                _oa.open_followups = self.coordinator.followups.open_ids
                self.coordinator.followups.owner_observer = _oa.on_followup_event
            _sm.add_processing_change_callback(self._audit_writer.on_session_processing_change)
            self._watchdog.on_alert.append(self._on_watchdog_alert_audit)
            self.coordinator.legion_system.comm_router.audit_writer = self._audit_writer
            self._audit_writer.start()
            self._audit_writer.on_flush = self._wake_audit_queue
            logger.info("Audit subsystem initialized")
            # Issue #2619: age-based pruning (startup + every 6 h); the setting is read live.
            try:
                from .analytics.retention import AnalyticsRetentionService

                self.analytics_retention = AnalyticsRetentionService(
                    self._analytics_db,
                    lambda: self.tenant_context.load_config().analytics.retention_days,
                )
                self.analytics_retention.start()
            except Exception:
                logger.exception("Analytics retention failed to start (non-fatal)")
                self.analytics_retention = None
            # Issue #2437: automatic Portfolio history backfill (config analytics.history_backfill)
            try:
                if self.tenant_context.load_config().analytics.history_backfill:
                    from .analytics.history_backfill.service import HistoryBackfillService

                    self.history_backfill = HistoryBackfillService(
                        self._analytics_db, self.coordinator.session_manager, self._audit_writer,
                        retention_days=lambda: (
                            self.tenant_context.load_config().analytics.retention_days
                        ),
                    )
                    self.history_backfill.start()
            except Exception:
                logger.exception("History backfill failed to start (non-fatal)")
                self.history_backfill = None
            # Issue #2671: owner actions backfill (certain classes only; same switch)
            try:
                if self.tenant_context.load_config().analytics.history_backfill:
                    from .analytics.owner_actions_backfill import OwnerActionBackfill

                    self.owner_action_backfill = OwnerActionBackfill(
                        self._analytics_db, self.coordinator.session_manager,
                        lambda: self.tenant_context.load_config().analytics.retention_days,
                    )
                    self.owner_action_backfill.start()
            except Exception:
                logger.exception("Owner action backfill failed to start (non-fatal)")
                self.owner_action_backfill = None
        except Exception:
            logger.exception("Audit subsystem failed to initialize — audit will be unavailable")
            self._audit_writer = AuditWriter(None)
            self.audit_writer = self._audit_writer

        # Issue #2391: reconcile orphaned claude-proxy sidecars (startup + every 30 min).
        # Background task, never awaited: startup must not wait on Docker.
        def _known_proxy_images() -> set[str]:
            images = {self.tenant_context.load_config().proxy.proxy_image}
            for info in self.coordinator.session_manager._active_sessions.values():
                images.add(info.config.get("docker_proxy_image"))
            return {i for i in images if i}

        self._sidecar_sweeper = docker_sidecar.SidecarSweeper(
            live_session_ids=lambda: set(self.coordinator._active_sdks),
            known_images=_known_proxy_images,
        )
        self._sidecar_sweeper.start()

        # Issue #2631: return due snoozed follow-ups (also those that came due while down)
        # Issue #2670: closed follow-ups follow the analytics retention setting (read live)
        self.coordinator.followups.retention_days = (
            lambda: self.tenant_context.load_config().analytics.retention_days
        )
        self.coordinator.followups.start()

        self._ready = True
        logger.info("Backend initialized")

    def _setup_routes(self):
        """Setup FastAPI routes"""
        from .routers import register_all
        register_all(self.app, self)

    def _create_message_callback(self, session_id: str):
        """Create message callback for poll queue broadcasting using unified MessageProcessor"""
        async def callback(session_id: str, message_data: Any):
            # Issue #2084 (stage 3-B): message_data is always a dict now (the
            # canonical MessageRecord shape), never a ParsedMessage object.
            logger.info(f"Message callback triggered for session {session_id}, message type: {message_data.get('type', 'unknown')}")
            try:
                # Issue #1486: assistant_delta — lightweight envelope, no MessageProcessor
                if isinstance(message_data, dict) and message_data.get("type") == "assistant_delta":
                    if message_data.get("parent_tool_use_id") is not None:
                        # Out of scope for v1: subagent streaming deltas are dropped
                        logger.debug(
                            f"Dropped subagent assistant_delta for session {session_id} "
                            f"(parent_tool_use_id={message_data['parent_tool_use_id']})"
                        )
                        return

                    # Issue #2109 (AC2): create a pending ToolCall as soon as the SDK tells
                    # us a tool_use block has started, instead of waiting for the full
                    # assembled assistant message (closing the gap the frontend's own
                    # early-card synthesis currently papers over).
                    tool_use_pending = message_data.get("tool_use_pending")
                    if tool_use_pending and tool_use_pending.get("tool_use_id") and tool_use_pending.get("name"):
                        tool_call = self.coordinator.create_tool_call(
                            session_id=session_id,
                            tool_use_id=tool_use_pending["tool_use_id"],
                            name=tool_use_pending["name"],
                            input_params={},
                            turn_id=message_data.get("turn_id"),
                        )
                        if session_id in self.session_queues:
                            tool_call_data = MessageRecord.from_tool_call(tool_call).to_dict()
                            emit(
                                self.session_queues[session_id], QUEUE_SESSION, "tool_call",
                                {
                                    "session_id": session_id,
                                    "data": tool_call_data,
                                    "timestamp": datetime.now(UTC).isoformat(),
                                },
                                scope=session_id, backend_id=self.tenant_context.backend_id,
                            )

                    if session_id in self.session_queues:
                        emit(
                            self.session_queues[session_id], QUEUE_SESSION, "assistant_delta",
                            {
                                "session_id": session_id,
                                "data": {
                                    "uuid": message_data["uuid"],
                                    "event": message_data["event"],
                                    "turn_id": message_data.get("turn_id"),
                                    "tool_use_id": message_data.get("tool_use_id"),
                                },
                                "timestamp": datetime.now(UTC).isoformat(),
                            },
                            scope=session_id, backend_id=self.tenant_context.backend_id,
                        )
                    return

                # Issue #2132: thinking_tokens — live-only progress updates, never
                # persisted, dedicated event type (same pattern as assistant_delta above).
                if isinstance(message_data, dict) and message_data.get("type") == "thinking_tokens_delta":
                    if session_id in self.session_queues:
                        emit(
                            self.session_queues[session_id], QUEUE_SESSION, "thinking_tokens_update",
                            {
                                "session_id": session_id,
                                "data": message_data["data"],
                                "timestamp": datetime.now(UTC).isoformat(),
                            },
                            scope=session_id, backend_id=self.tenant_context.backend_id,
                        )
                    return

                # Issue #2084 (stage 3-B, §4, AC2): message_data is already the canonical
                # MessageRecord.to_dict() built once upstream (claude_sdk.py /
                # session_coordinator.py) — no second derivation via process_message()/
                # prepare_for_websocket() here. websocket_data IS message_data.
                websocket_data = message_data
                msg_type_str = websocket_data.get("type", "")

                # Issue #1958: message_id is the per-record identity, minted centrally by
                # MessageRecord's factories for every message on every path (live, replay,
                # storage-read) — the same top-level `message_id` field storage has always
                # used. websocket_data already carries it; no separate record_id lookup or
                # fallback-to-turn-id substitution needed (the direct cause of
                # #1955/#1957/#1957-followup).
                if not websocket_data.get('message_id'):
                    logger.error(
                        f"Live message for session {session_id} (type={msg_type_str}) has no "
                        f"message_id — frontend dedup identity unresolved"
                    )

                # Issue #1694: Append the assistant envelope — and mark it on the message-
                # emitted barrier — BEFORE emitting tool_call updates below.
                if session_id in self.session_queues:
                    emit(
                        self.session_queues[session_id], QUEUE_SESSION, "message",
                        {
                            "session_id": session_id,
                            "data": websocket_data,
                            "timestamp": datetime.now(UTC).isoformat(),
                        },
                        scope=session_id, backend_id=self.tenant_context.backend_id,
                    )
                    logger.info(f"Appended message to session queue for {session_id}")

                # Issue #1957/#1958: the barrier keys on the TURN-level Anthropic id — the
                # first-class `turn_id` field, minted centrally by MessageRecord's factories
                # — NOT websocket_data['message_id'] above, which is the PER-RECORD id
                # #1955's frontend dedup needs. Reusing that value here would key the
                # barrier on an identity tool_call.turn_id never matches, making every wait
                # fail open (harmless but pointless — see #1694).
                turn_id_for_barrier = websocket_data.get('turn_id')
                if turn_id_for_barrier:
                    self.coordinator.mark_assistant_message_emitted(session_id, turn_id_for_barrier)

                # Issue #324: Emit tool_call messages for tool lifecycle events
                await self._emit_tool_call_updates(session_id, websocket_data)

                # Issue #952: Emit context_update after result messages using SDK API
                if msg_type_str == "result" and session_id in self.session_queues:
                    ctx = await self.coordinator.get_context_usage(session_id)
                    if ctx and ctx.get("totalTokens"):
                        emit(
                            self.session_queues[session_id], QUEUE_SESSION, "context_update",
                            {
                                "session_id": session_id,
                                "input_tokens": ctx["totalTokens"],
                                "context_window": ctx["maxTokens"],
                                "context_pct": round(ctx["percentage"], 1),
                                "timestamp": datetime.now(UTC).isoformat(),
                            },
                            scope=session_id, backend_id=self.tenant_context.backend_id,
                        )

            except Exception:
                logger.exception("Error in message callback")

        return callback

    async def _emit_tool_call_updates(self, session_id: str, message_data: dict[str, Any]):
        """Issue #324: Emit unified tool_call messages for tool lifecycle events.

        Issue #2084 (stage 3-B, §4): reads the same fields it always has
        (metadata.tool_uses/tool_results/etc.) directly off the canonical dict instead
        of a ParsedMessage object's attributes — a mechanical signature change
        (ParsedMessage -> dict), not a logic change.
        """
        try:
            msg_type = message_data.get('type')
            metadata = message_data.get('metadata') or {}

            # Handle tool_use in assistant messages
            if msg_type == 'assistant':
                tool_uses = metadata.get('tool_uses', [])
                # Issue #195: Propagate parent_tool_use_id from message to child tool_calls
                parent_tool_use_id = metadata.get('parent_tool_use_id')
                # Issue #1958: read the first-class field, not the raw metadata dict a second
                # time — turn_id IS metadata.get('turn_id'), already resolved once by
                # MessageRecord.from_sdk_message().
                turn_id = message_data.get('turn_id')
                for tool_use in tool_uses:
                    tool_id = tool_use.get('id')
                    tool_name = tool_use.get('name')
                    input_params = tool_use.get('input', {})

                    if tool_id and tool_name:
                        # Issue #2109 (AC2): a pending record may already exist from
                        # content_block_start — fill in its input rather than
                        # double-creating. Fixture replay / non-streaming paths never
                        # see a pending record, so they fall back to create_tool_call
                        # exactly as before.
                        existing = self.coordinator._get_active_tool_call(session_id, tool_id)
                        if (
                            existing is not None
                            and existing.status != ToolState.PENDING
                            and existing.input == input_params
                        ):
                            # Issue #2355: the permission request already carried this input
                            # and wrote the record; re-emitting would repeat the same status.
                            continue
                        if existing is not None:
                            tool_call = self.coordinator.update_tool_call_input(
                                session_id, tool_id, input_params
                            )
                        else:
                            tool_call = self.coordinator.create_tool_call(
                                session_id=session_id,
                                tool_use_id=tool_id,
                                name=tool_name,
                                input_params=input_params,
                                requires_permission=False,  # Will be updated if permission is requested
                                parent_tool_use_id=parent_tool_use_id,
                                turn_id=turn_id,
                            )

                        tool_call_data = MessageRecord.from_tool_call(tool_call).to_dict()

                        if session_id in self.session_queues:
                            emit(
                                self.session_queues[session_id], QUEUE_SESSION, "tool_call",
                                {
                                    "session_id": session_id,
                                    "data": tool_call_data,
                                    "timestamp": datetime.now(UTC).isoformat(),
                                },
                                scope=session_id, backend_id=self.tenant_context.backend_id,
                            )
                        logger.debug(f"Emitted tool_call pending for {tool_name} ({tool_id}) in session {session_id}")

            # Handle tool_results in user messages
            elif msg_type == 'user':
                tool_results = metadata.get('tool_results', [])
                for tool_result in tool_results:
                    tool_use_id = tool_result.get('tool_use_id')
                    result_content = tool_result.get('content')
                    is_error = tool_result.get('is_error', False)

                    if tool_use_id:
                        # Issue #1593/#1730: resolve sender attachment resource IDs for send_comm
                        sender_attachments = None
                        if not is_error:
                            active_tc = self.coordinator._get_active_tool_call(session_id, tool_use_id)
                            if active_tc and active_tc.name == "mcp__legion__send_comm":
                                sender_attachments = self.coordinator._parse_send_comm_sender_attachments(
                                    result_content
                                )

                        updated_tool_call = self.coordinator.update_tool_call_result(
                            session_id=session_id,
                            tool_use_id=tool_use_id,
                            result=result_content,
                            is_error=is_error,
                            triggering_message=tool_result,  # Issue #494: embed ToolResultBlock
                            sender_attachments=sender_attachments,
                        )

                        if updated_tool_call:
                            tool_call_data = MessageRecord.from_tool_call(
                                updated_tool_call, triggering_message=tool_result
                            ).to_dict()
                            # Issue #2084 AC2 follow-up: _triggering_message is a
                            # storage-only embedding — never previously reached the
                            # frontend live; keep that contract instead of leaking the
                            # raw triggering payload onto the wire now that storage and
                            # live share one constructor.
                            tool_call_data.pop("_triggering_message", None)

                            if session_id in self.session_queues:
                                emit(
                                    self.session_queues[session_id], QUEUE_SESSION, "tool_call",
                                    {
                                        "session_id": session_id,
                                        "data": tool_call_data,
                                        "timestamp": datetime.now(UTC).isoformat(),
                                    },
                                    scope=session_id, backend_id=self.tenant_context.backend_id,
                                )
                            logger.debug(
                                f"Emitted tool_call {'failed' if is_error else 'completed'} "
                                f"for {tool_use_id} in session {session_id}"
                            )

            # Issue #2109 (AC11): permission_flow's regenerated fixture replaces the old
            # permission_request/permission_response mirror shapes below with real,
            # already-complete ToolCall snapshots (pending/awaiting_permission/
            # running|denied), each built via MessageRecord.from_tool_call() like every
            # other tool_call envelope — mock-SDK fixture replay is still the only
            # producer of this shape as a top-level replayed *message* (a live session's
            # tool_call envelopes reach the queue directly via permission_service.py's
            # own emit() calls, never through this per-message dispatch). Applying each
            # snapshot directly (not re-deriving a transition from partial fields) keeps
            # replay byte-faithful to the stored record. The tracked state is always
            # updated (apply_tool_call_snapshot is a cheap, idempotent overwrite); only
            # the live *emit* is skipped when the status is unchanged — the "pending"
            # snapshot is a faithful echo of what create_tool_call() already derived from
            # the preceding AssistantMessage's tool_use block (not a second distinct
            # transition), so replay doesn't double-emit "pending" — but a later snapshot
            # with the same status and different fields (e.g. updated display/permission
            # info) still gets its state change applied, just silently (no duplicate
            # notification for an already-announced status).
            elif msg_type == 'tool_call':
                tool_use_id = message_data.get('tool_use_id')
                if tool_use_id:
                    existing = self.coordinator._get_active_tool_call(session_id, tool_use_id)
                    status_changed = existing is None or existing.status.value != message_data.get('status')
                    new_tool_call = ToolCall.from_dict(message_data)
                    self.coordinator.apply_tool_call_snapshot(session_id, new_tool_call)

                    if status_changed:
                        tool_call_data = MessageRecord.from_tool_call(new_tool_call).to_dict()

                        if session_id in self.session_queues:
                            emit(
                                self.session_queues[session_id], QUEUE_SESSION, "tool_call",
                                {
                                    "session_id": session_id,
                                    "data": tool_call_data,
                                    "timestamp": datetime.now(UTC).isoformat(),
                                },
                                scope=session_id, backend_id=self.tenant_context.backend_id,
                            )
                        logger.debug(
                            f"Mirrored replayed tool_call snapshot ({message_data.get('status')}) "
                            f"for {tool_use_id} in session {session_id}"
                        )

            # Issue #1964: mock-SDK fixture replay is the only remaining producer of these
            # legacy message types — live sessions broadcast permission lifecycle updates
            # directly from permission_service.py and never emit these. Mirror that same
            # coordinator update + broadcast here so replayed fixtures reach the same
            # unified tool_call states (awaiting_permission / running / denied) the
            # frontend actually renders.
            #
            # Issue #2084 (stage 3-B, §4): these fixture dicts carry their business
            # fields (tool_use_id, tool_name, request_id, decision, ...) at the TOP
            # level, not nested under "metadata" (confirmed against
            # fixtures/permission_flow/messages.jsonl) — the old ParsedMessage-based
            # signature got this data from the *parser's* enriched `.metadata`, not
            # from the raw dict directly. Reading message_data's own top level first,
            # falling back to metadata, covers both that raw-fixture shape and any
            # already-parsed/nested-metadata caller (e.g. this function's own unit
            # tests) without re-introducing a second parse pass.
            elif msg_type == 'permission_request':
                tool_use_id = message_data.get('tool_use_id') or metadata.get('tool_use_id')
                tool_name = message_data.get('tool_name') or metadata.get('tool_name', 'unknown')
                request_id = message_data.get('request_id') or metadata.get('request_id')

                if tool_use_id:
                    permission_info = PermissionInfo(
                        message=f"Allow {tool_name}?",
                        suggestions=message_data.get('suggestions') or metadata.get('suggestions', []),
                        decision_reason=message_data.get('decision_reason') or metadata.get('decision_reason'),
                        blocked_path=message_data.get('blocked_path') or metadata.get('blocked_path'),
                        title=message_data.get('title') or metadata.get('title'),
                        display_name=message_data.get('display_name') or metadata.get('display_name'),
                        description=message_data.get('description') or metadata.get('description'),
                    )
                    updated_tool_call = self.coordinator.update_tool_call_permission_request(
                        session_id, tool_use_id, permission_info, request_id=request_id
                    )
                    if updated_tool_call:
                        # Issue #2109 (AC9): same constructor every other tool_call envelope
                        # uses — carries message_id; request_id now comes from
                        # ToolCall.request_id via to_dict(), not a manual stamp.
                        tool_call_data = MessageRecord.from_tool_call(updated_tool_call).to_dict()

                        if session_id in self.session_queues:
                            emit(
                                self.session_queues[session_id], QUEUE_SESSION, "tool_call",
                                {
                                    "session_id": session_id,
                                    "data": tool_call_data,
                                    "timestamp": datetime.now(UTC).isoformat(),
                                },
                                scope=session_id, backend_id=self.tenant_context.backend_id,
                            )
                        logger.debug(
                            f"Emitted tool_call awaiting_permission for {tool_name} "
                            f"({tool_use_id}) in session {session_id}"
                        )

            elif msg_type == 'permission_response':
                tool_use_id = message_data.get('tool_use_id') or metadata.get('tool_use_id')
                if not tool_use_id:
                    request_id = message_data.get('request_id') or metadata.get('request_id')
                    if request_id:
                        tool_call = self.coordinator.get_tool_call_by_request_id(session_id, request_id)
                        tool_use_id = tool_call.tool_use_id if tool_call else None

                if tool_use_id:
                    decision = message_data.get('decision') or metadata.get('decision')
                    granted = decision == 'allow'
                    applied_updates = message_data.get('applied_updates') or metadata.get('applied_updates')
                    updated_tool_call = self.coordinator.update_tool_call_permission_response(
                        session_id,
                        tool_use_id,
                        granted,
                        applied_updates=applied_updates or None,
                    )
                    if updated_tool_call:
                        tool_call_data = MessageRecord.from_tool_call(updated_tool_call).to_dict()

                        if session_id in self.session_queues:
                            emit(
                                self.session_queues[session_id], QUEUE_SESSION, "tool_call",
                                {
                                    "session_id": session_id,
                                    "data": tool_call_data,
                                    "timestamp": datetime.now(UTC).isoformat(),
                                },
                                scope=session_id, backend_id=self.tenant_context.backend_id,
                            )
                        logger.debug(
                            f"Emitted tool_call {'running' if granted else 'denied'} "
                            f"for {tool_use_id} in session {session_id}"
                        )

        except Exception:
            logger.exception("Error emitting tool_call updates")

    async def _on_state_change(self, state_data: dict):
        """Handle session state changes"""
        try:
            session_id = state_data.get("session_id")
            if session_id:
                session_info_dict = await self.coordinator.get_session_info(session_id)
                if session_info_dict:
                    session_dict = session_info_dict.get("session", {})
                    # Issue #500: Include queue status in state changes
                    session_dict["queue_pending_count"] = (
                        self.coordinator.queue_manager.get_pending_count(session_id)
                    )
                    self._broadcast_state_change(session_id, session_dict, state_data.get("timestamp"))
        except Exception:
            logger.exception("Error handling state change")

    async def _on_metadata_change(self, session_id: str) -> None:
        """Handle a metadata-only session update (issue #2159) — name, model,
        permission_mode, allowed_tools, order, unread tracking, etc. Mirrors
        _on_state_change(), but broadcasts session_metadata_updated instead of
        state_change since the SessionState itself didn't change.
        """
        try:
            session_info_dict = await self.coordinator.get_session_info(session_id)
            if session_info_dict:
                session_dict = session_info_dict.get("session", {})
                session_dict["queue_pending_count"] = (
                    self.coordinator.queue_manager.get_pending_count(session_id)
                )
                self._broadcast_metadata_change(session_id, session_dict)
        except Exception:
            logger.exception("Error handling metadata change")

    async def _on_processing_change(self, session_id: str, is_processing: bool) -> None:
        """Handle an is_processing-only session update (issue #2184). Mirrors
        _on_metadata_change(), but broadcasts processing_change instead of
        session_metadata_updated since the SessionState itself didn't change.
        """
        try:
            session_info_dict = await self.coordinator.get_session_info(session_id)
            if session_info_dict:
                session_dict = session_info_dict.get("session", {})
                session_dict["queue_pending_count"] = (
                    self.coordinator.queue_manager.get_pending_count(session_id)
                )
                self._broadcast_processing_change(session_id, session_dict)
        except Exception:
            logger.exception("Error handling processing change")

    def _on_tool_call_broadcast(self, session_id: str, tool_call_data: dict):
        """Issue #520: Append tool_call message to session poll queue. Called synchronously from coordinator."""
        if session_id in self.session_queues:
            emit(
                self.session_queues[session_id], QUEUE_SESSION, "tool_call",
                {
                    "session_id": session_id,
                    "data": tool_call_data,
                    "timestamp": datetime.now(UTC).isoformat(),
                },
                scope=session_id, backend_id=self.tenant_context.backend_id,
            )

    def _broadcast_attention_changed(self, data: dict) -> None:
        """Emit attention_changed (issue #2630): one session's new attention entry (None = it
        needs nothing any more) and the reason."""
        try:
            emit(
                self.ui_queue, QUEUE_UI, "attention_changed", {"data": data},
                scope=data.get("session_id"), backend_id=self.tenant_context.backend_id,
            )
        except Exception:
            logger.exception("Error appending attention_changed")

    def _broadcast_summary_headline(self, data: dict) -> None:
        """Emit summary_headline (issue #2732): one turn's summary arrived, changed or was withdrawn."""
        try:
            emit(
                self.ui_queue, QUEUE_UI, "summary_headline", {"data": data},
                scope=data.get("session_id"), backend_id=self.tenant_context.backend_id,
            )
        except Exception:
            logger.exception("Error appending summary_headline")

    def _broadcast_summary_headlines_changed(self, data: dict) -> None:
        try:
            emit(
                self.ui_queue, QUEUE_UI, "summary_headlines_changed", {"data": data},
                backend_id=self.tenant_context.backend_id,
            )
        except Exception:
            logger.exception("Error appending summary_headlines_changed")

    async def _on_attention_state_change(self, state_data: dict) -> None:
        session_id = state_data.get("session_id")
        if session_id:
            self.coordinator.attention.on_state_changed(session_id)

    async def _on_attention_metadata_change(self, session_id: str) -> None:
        self.coordinator.attention.on_metadata_changed(session_id)

    async def _on_session_reset(self, session_id: str):
        """Issue #500: Append session_reset to UI queue so frontend clears stale messages."""
        await self.coordinator.attention.on_session_reset(session_id)
        self.coordinator.summarizer.dispatcher.cancel_session(session_id)  # issue #2724
        try:
            # Issue #2305: pre-reset records must never reappear — restart the session
            # stream's cursor space (in place; new generation => new epoch, which the
            # Frontend relay surfaces as stream_reset) before start_session emits new events.
            session_queue = self.session_queues.get(session_id)
            if session_queue is not None:
                session_queue.reset()
            emit(
                self.ui_queue, QUEUE_UI, "session_reset", {"data": {"session_id": session_id}},
                scope=session_id, backend_id=self.tenant_context.backend_id,
            )
            logger.info(f"Appended session_reset for {session_id} to UI queue")
        except Exception:
            logger.exception("Error appending session_reset")

    async def _on_session_deleted(self, session_id: str):
        """Issue #1986: Broadcast session_deleted so every open tab removes the session."""
        self._broadcast_session_deleted(session_id)
        self.coordinator.attention.on_session_deleted(session_id)
        self.coordinator.summarizer.dispatcher.cancel_session(session_id)  # issue #2724

    async def cleanup(self):
        """Cleanup resources"""
        await self.coordinator.attention.stop()
        await self.coordinator.summarizer.shutdown()  # issue #2724
        # Issue #2391: stop the periodic sidecar sweep
        sweeper = getattr(self, "_sidecar_sweeper", None)
        if sweeper is not None:
            await sweeper.stop()
        await self.coordinator.followups.stop()  # issue #2631
        # Issue #1387: Stop vault refresh manager
        await self.coordinator.vault_refresh_manager.stop()
        # Issue #2437: stop the history backfill (current chunk is atomic: rolled back or committed)
        if getattr(self, "analytics_retention", None) is not None:
            await self.analytics_retention.stop()
        if getattr(self, "history_backfill", None) is not None:
            await self.history_backfill.stop()
        if getattr(self, "owner_action_backfill", None) is not None:
            await self.owner_action_backfill.stop()
        # Issue #1130: Stop session watchdog service
        if self._watchdog is not None:
            await self._watchdog.stop()
        try:
            await self.litellm_proxy_manager.stop()
        except Exception:
            logger.exception("Error stopping LiteLLM proxy during cleanup")
        try:
            await self.coordinator.oauth_callback_listener_manager.shutdown()
        except Exception:
            logger.exception("Error stopping OAuth callback listeners during cleanup")
        # Issue #1789: tear down any remaining dynamic OAuth callback routes + their
        # auth_middleware.exempt_paths entries.
        for path in list(self._dynamic_oauth_routes.values()):
            try:
                self._remove_dynamic_oauth_route(path)
            except Exception:
                logger.exception(f"Error removing dynamic OAuth callback route {path} during cleanup")
        self._dynamic_oauth_routes.clear()
        await self.coordinator.cleanup()
        self.coordinator._session_query.shutdown()  # issue #2030: stop the cold-scan pool
        logger.info("Backend cleanup completed")


def _mock_factory_for_fixtures(
    mock_cls, fixtures_dir: Path, available_fixtures: set[str], coordinator=None
):
    """Create a factory that maps session names to fixture directories (issue #561).

    Issue #2109 (AC8/4a-F): `coordinator`, when given, is threaded into the mock SDK
    so raw-layer replay (_start_raw_replay) can call mark_session_tools_interrupted()
    at recorded restart/interrupt points — same mechanism as the test-only mock
    factories in backend/tests/integration/conftest.py.
    """
    def factory(session_id, working_directory, **kwargs):
        session_name = kwargs.pop("session_name", None)
        if session_name:
            candidate = fixtures_dir / session_name
            if candidate.is_dir():
                kwargs["session_dir"] = str(candidate)
            else:
                raise ValueError(
                    f"No fixture found for session name '{session_name}'. "
                    f"Available fixtures: {', '.join(sorted(available_fixtures))}"
                )
        if coordinator is not None:
            kwargs.setdefault("coordinator", coordinator)
        return mock_cls(session_id=session_id, working_directory=working_directory, **kwargs)
    return factory


def create_app(
    data_dir: Path = None,
    experimental: bool = False,
    mock_sdk: bool = False,
    fixtures_dir: Path | None = None,
    available_fixtures: list[str] | None = None,
    auth_token: str | None = None,
    host: str = "127.0.0.1",
    port: int = 8000,
    litellm_port: int | None = None,
    session_recording_enabled: bool = False,
    tenant_context: TenantContext | None = None,
) -> FastAPI:
    """Create and configure the Backend FastAPI application"""
    app_instance = BackendApp(
        data_dir, experimental=experimental,
        mock_sdk=mock_sdk, fixtures_dir=fixtures_dir,
        available_fixtures=available_fixtures,
        auth_token=auth_token,
        host=host, port=port,
        litellm_port=litellm_port,
        session_recording_enabled=session_recording_enabled,
        tenant_context=tenant_context,
    )

    @asynccontextmanager
    async def _lifespan(_app: FastAPI):
        await app_instance.initialize()
        freeze_startup_heap()  # issue #2336
        yield
        await app_instance.cleanup()

    app_instance.app.router.lifespan_context = _lifespan
    return app_instance.app
