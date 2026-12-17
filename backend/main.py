#!/usr/bin/env python3
"""
Main entry point for the Backend control-plane process (issue #498).

Independently runnable: `python -m backend.main --host 127.0.0.1 --port <n> --token <t>
--data-dir <dir>`. Auto-started by the Frontend API for the single-user self-hosted
case (backend_supervisor.py, Phase 3, always passing --embedded) or pointed at
manually for a remote deployment (--host stays gated by check_network_binding).
--embedded mode binds loopback plus Docker's default bridge gateway (if reachable
on this host) instead of --host, for Docker sandbox reachability on native Docker
Engine hosts (issue #1850) — see build_embedded_sockets() in docker_utils.py.
"""

import argparse
import asyncio
import os
import secrets
import sys
from pathlib import Path

import uvicorn

# Add project root to path (so imports like "from backend.legion..." / "from shared..." work)
sys.path.insert(0, str(Path(__file__).parent.parent))

from backend.config_manager import check_network_binding, ensure_config_file, load_config
from backend.docker_utils import (
    PROXY_CAPTURE_ENV,
    build_embedded_sockets,
    detect_docker_bridge_gateway,
)
from backend.secrets_keyring import configure_keyring
from backend.tenant_context import TenantContext
from backend.web_server import create_app
from shared.logging_config import configure_logging


def configure_webui_base_url(port: int) -> None:
    """Advertise this Backend's own bind port so Docker/LiteLLM-proxy sidecars call
    back on the right port (issue #498 Phase 4).

    session_coordinator.py reads WEBUI_BASE_URL via os.environ.get() and forwards it
    into spawned sidecar containers (docker_utils.py); cc-webui.internal is a
    --add-host alias (backend/docker/claude-docker) resolving to the Docker host
    machine, so only the port needs to be correct here. Docker lives entirely in
    Backend now — this used to be set by the pre-split unified main.py using
    Frontend's port, which would have been wrong for sidecars now calling Backend.
    """
    os.environ.setdefault("WEBUI_BASE_URL", f"http://cc-webui.internal:{port}")


def main():
    """Main function to start the Backend control-plane server."""

    parser = argparse.ArgumentParser(
        description="Claude Code WebUI Backend (control plane)",
    )

    # Server options
    parser.add_argument(
        '--host', default='127.0.0.1',
        help='Bind address (default: 127.0.0.1, localhost only).'
    )
    parser.add_argument('--port', type=int, default=8100, help='Port to bind to (default: 8100)')
    parser.add_argument(
        '--litellm-port', type=int, default=None,
        help='Pin the embedded LiteLLM proxy to a specific port (default: dynamic '
             'OS-assigned port, or a previously persisted value in providers.json)'
    )
    parser.add_argument('--data-dir', default='./data', help='Data directory location (default: ./data)')
    parser.add_argument(
        '--embedded', action='store_true',
        help='Set only by BackendSupervisor when auto-starting Backend '
             '(src/backend_supervisor.py) — never for manual/remote use. Binds loopback '
             "plus Docker's default bridge gateway (if reachable on this host) instead of "
             '--host, so Docker sandbox containers can reach Backend on native Docker '
             'Engine hosts (issue #1850). Never a wildcard/LAN-facing bind, so the '
             'network-binding consent gate below does not apply to this mode.'
    )

    # Experimental features
    parser.add_argument('--experimental', action='store_true', help='Enable experimental features (Agent Teams)')

    # Issue #1998: dev-only raw SDK traffic capture for fixture building. Structurally
    # unavailable (config rejected, UI absent, export endpoint 403s) unless this flag is set.
    parser.add_argument(
        '--enable-session-recording', action='store_true',
        help='Enable the session recording / fixture export developer feature. Off by '
             'default — this is a dev-only capability for building test fixtures, not an '
             'end-user feature.'
    )

    # Backend-scoped auth token — always required, no "auth disabled" mode (issue #498:
    # two trust boundaries, browser token and backend token, are never bridged).
    parser.add_argument(
        '--token', type=str, default=None,
        help='Backend-scoped bearer token (generated if not supplied — standalone/manual use only; '
             'auto-started Backends always receive one from the Frontend supervisor)'
    )

    # Mock SDK mode (for browser automation testing — issue #561)
    parser.add_argument(
        '--mock-sdk', action='store_true',
        help='Use MockClaudeSDK with fixture replay instead of real SDK'
    )
    parser.add_argument(
        '--fixtures-dir', type=str, default=None,
        help='Directory containing named fixture subdirectories (required with --mock-sdk)'
    )

    # Debug flags (backend-relevant subset — polling/static/auth-check flags stay Frontend-side)
    debug_group = parser.add_argument_group("Debug Flags")
    debug_group.add_argument('--debug-polling', action='store_true', help='Enable poll transport signal logging (events-returned lines)')
    debug_group.add_argument('--debug-all-polling', action='store_true', help='Enable full uvicorn access-log for /api/poll/* (high volume)')
    debug_group.add_argument('--debug-sdk', action='store_true', help='Enable SDK integration debugging')
    debug_group.add_argument('--debug-permissions', action='store_true', help='Enable permission callback debugging')
    debug_group.add_argument('--debug-storage', action='store_true', help='Enable data storage debugging')
    debug_group.add_argument('--debug-parser', action='store_true', help='Enable message parser debugging')
    debug_group.add_argument('--debug-error-handler', action='store_true', help='Enable error handler debugging')
    debug_group.add_argument('--debug-legion', action='store_true', help='Enable Legion multi-agent system debugging')
    debug_group.add_argument('--debug-session-manager', action='store_true', help='Enable session manager debugging')
    debug_group.add_argument('--debug-template-manager', action='store_true', help='Enable template manager debugging')
    debug_group.add_argument('--debug-skill-manager', action='store_true', help='Enable skill manager debugging')
    debug_group.add_argument('--debug-queue-manager', action='store_true', help='Enable queue manager debugging')
    debug_group.add_argument('--debug-queue-processor', action='store_true', help='Enable queue processor debugging')
    debug_group.add_argument('--debug-archive', action='store_true', help='Enable archive manager debugging')
    debug_group.add_argument('--debug-project-manager', action='store_true', help='Enable project manager debugging')
    debug_group.add_argument('--debug-profile-manager', action='store_true', help='Enable profile manager debugging')
    debug_group.add_argument('--debug-oauth', action='store_true', help='Enable OAuth flow + shared-MCP-connection debugging')
    debug_group.add_argument('--debug-proxy-capture', action='store_true', help='Write a redacted Docker proxy traffic capture (mitm.flows) for proxy-enabled sessions; sensitive, off by default, NOT implied by --debug-all (issue #2416)')
    debug_group.add_argument('--debug-all', action='store_true', help='Enable all debug logging (excludes --debug-all-polling and --debug-proxy-capture)')

    args = parser.parse_args()

    # Configure keyring backend early (before ApplicationService init)
    configure_keyring(Path.home())

    # Ensure config file exists (creates with safe defaults on first run) — shared
    # ~/.config/cc_webui/config.json, Backend owns everything but the networking/
    # backend_connection sections (issue #498 config-split design).
    config_file = ensure_config_file()
    app_config = load_config(config_file)

    # Validate network binding permission — skipped in --embedded mode, since that
    # mode never does a real network-facing (wildcard/LAN) bind; see build_embedded_
    # sockets() below and the --embedded help text (issue #1850). Manual/remote
    # (non-embedded) invocations are completely unaffected — gated exactly as before.
    if not args.embedded and not check_network_binding(args.host, app_config, config_file):
        sys.exit(1)

    # Validate and create data directory
    data_dir_path = Path(args.data_dir).resolve()
    try:
        data_dir_path.mkdir(parents=True, exist_ok=True)
        print(f"Using data directory: {data_dir_path}")
    except Exception as e:
        print(f"Failed to create data directory {data_dir_path}: {e}", file=sys.stderr)
        sys.exit(1)

    # Issue #2268 AC1: construct the one TenantContext for this process now that
    # data_dir/config_file/host are all resolved — threaded through create_app()
    # into BackendApp and from there into every collaborator that used to
    # independently re-derive a data_dir/config_file fallback or import-time
    # Path.home() constant.
    tenant_context = TenantContext(
        data_dir=data_dir_path,
        config_file=config_file,
        host=args.host,
    )

    # Issue #2416: opt-in Docker proxy traffic capture; read by docker_utils.proxy_capture_enabled()
    if args.debug_proxy_capture:
        os.environ[PROXY_CAPTURE_ENV] = "1"
    else:
        os.environ.pop(PROXY_CAPTURE_ENV, None)

    # Configure logging with debug flags
    configure_logging(
        debug_polling=args.debug_polling,
        debug_all_polling=args.debug_all_polling,
        debug_sdk=args.debug_sdk,
        debug_permissions=args.debug_permissions,
        debug_storage=args.debug_storage,
        debug_parser=args.debug_parser,
        debug_error_handler=args.debug_error_handler,
        debug_legion=args.debug_legion,
        debug_session_manager=args.debug_session_manager,
        debug_template_manager=args.debug_template_manager,
        debug_skill_manager=args.debug_skill_manager,
        debug_queue_manager=args.debug_queue_manager,
        debug_queue_processor=args.debug_queue_processor,
        debug_archive=args.debug_archive,
        debug_project_manager=args.debug_project_manager,
        debug_profile_manager=args.debug_profile_manager,
        debug_oauth=args.debug_oauth,
        debug_all=args.debug_all,
        log_dir=str(data_dir_path / "logs" / "backend")
    )

    # Validate mock SDK arguments (issue #561)
    if args.mock_sdk:
        if not args.fixtures_dir:
            parser.error("--fixtures-dir is required when --mock-sdk is specified")
        fixtures_path = Path(args.fixtures_dir).resolve()
        if not fixtures_path.is_dir():
            parser.error(f"Fixtures directory does not exist: {fixtures_path}")
        available_fixtures = sorted(
            d.name for d in fixtures_path.iterdir() if d.is_dir()
        )
        if not available_fixtures:
            parser.error(f"No fixture subdirectories found in: {fixtures_path}")
        print(f"Mock SDK mode enabled. Available fixtures: {', '.join(available_fixtures)}")
    else:
        fixtures_path = None
        available_fixtures = None

    auth_token = args.token or secrets.token_urlsafe(32)
    if not args.token:
        print(f"No --token supplied; generated one for standalone use: {auth_token}")

    configure_webui_base_url(args.port)

    # Create FastAPI app
    app = create_app(
        data_dir=data_dir_path,
        experimental=args.experimental,
        mock_sdk=args.mock_sdk,
        fixtures_dir=fixtures_path if args.mock_sdk else None,
        available_fixtures=available_fixtures,
        auth_token=auth_token,
        host=args.host,
        port=args.port,
        litellm_port=args.litellm_port,
        session_recording_enabled=args.enable_session_recording,
        tenant_context=tenant_context,
    )

    # Run the server
    if args.embedded:
        # Loopback plus Docker's default bridge gateway (if reachable on this host) —
        # never a wildcard bind (issue #1850). Falls back to loopback-only wherever
        # Docker is unavailable or the gateway address isn't real on this host (e.g.
        # Docker Desktop/Rancher, whose bridge lives inside a VM, not the actual host).
        bridge_gateway = asyncio.run(detect_docker_bridge_gateway())
        sockets = build_embedded_sockets(args.port, bridge_gateway)
        # Frontend's BackendSupervisor always reaches Backend over 127.0.0.1 (base_url,
        # wait_ready()) — if loopback specifically failed to bind (unlike the bridge
        # gateway, this is never expected to fail) while some other address still
        # succeeded, continuing would silently produce a Backend Frontend can never
        # reach instead of a clear startup failure.
        if not any(s.getsockname()[0] == "127.0.0.1" for s in sockets):
            print(f"Failed to bind 127.0.0.1:{args.port}", file=sys.stderr)
            sys.exit(1)
        bound = ", ".join(f"{s.getsockname()[0]}:{s.getsockname()[1]}" for s in sockets)
        print(f"Embedded Backend listening on: {bound}")
        # server.run(), not asyncio.run(server.serve(...)) — .run() calls
        # config.setup_event_loop() first (installs uvloop when available), which a
        # bare .serve() call would silently skip.
        server = uvicorn.Server(uvicorn.Config(app, log_level="info", access_log=True))
        server.run(sockets=sockets)
    else:
        uvicorn.run(
            app,
            host=args.host,
            port=args.port,
            log_level="info",
            access_log=True
        )


if __name__ == "__main__":
    main()
