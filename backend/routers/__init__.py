"""
Per-domain APIRouter modules for the Backend control plane.

Each router module exposes build_router(webui) -> APIRouter.
register_all() wires every router into the FastAPI app.
"""

from fastapi import FastAPI

from . import (
    analytics,
    archives,
    attention,
    audit,
    client_debug,
    config,
    diff,
    digest,
    edit_history,
    files,
    filesystem,
    fleet,
    fleet_status,
    followups,
    global_groups,
    hooks,
    legion,
    mcp,
    permissions,
    poll,
    portfolio,
    profiles,
    project_moves,
    projects,
    provider_catalog,
    proxy,
    queue,
    reach,
    relay,
    schedules,
    secrets,
    session_routing,
    session_runtime,
    sessions,
    skills,
    summarizer,
    system,
    templates,
)


def register_all(app: FastAPI, webui) -> None:
    """Register all backend domain routers with the FastAPI app."""
    app.include_router(analytics.build_router(webui))
    app.include_router(attention.build_router(webui))
    app.include_router(fleet_status.build_router(webui))
    app.include_router(audit.build_router(webui))
    app.include_router(client_debug.build_router(webui))
    app.include_router(config.build_router(webui))
    app.include_router(poll.build_router(webui))
    app.include_router(portfolio.build_router(webui))
    app.include_router(permissions.build_router(webui))
    app.include_router(filesystem.build_router(webui))
    app.include_router(skills.build_router(webui))
    app.include_router(fleet.build_router(webui))
    app.include_router(followups.build_router(webui))
    app.include_router(global_groups.build_router(webui))
    app.include_router(project_moves.build_router(webui))
    app.include_router(provider_catalog.build_router(webui))
    app.include_router(proxy.build_router(webui))
    app.include_router(reach.build_router(webui))
    app.include_router(relay.build_router(webui))
    app.include_router(secrets.build_router(webui))
    app.include_router(profiles.build_router(webui))
    app.include_router(archives.build_router(webui))
    app.include_router(templates.build_router(webui))
    app.include_router(queue.build_router(webui))
    app.include_router(legion.build_router(webui))
    app.include_router(mcp.build_router(webui))
    app.include_router(hooks.build_router(webui))
    app.include_router(schedules.build_router(webui))
    app.include_router(summarizer.build_router(webui))
    app.include_router(system.build_router(webui))
    app.include_router(diff.build_router(webui))
    app.include_router(digest.build_router(webui))
    app.include_router(edit_history.build_router(webui))
    app.include_router(files.build_router(webui))
    app.include_router(projects.build_router(webui))
    app.include_router(session_routing.build_router(webui))
    app.include_router(session_runtime.build_router(webui))
    app.include_router(sessions.build_router(webui))
