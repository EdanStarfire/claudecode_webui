"""Start-up conversion of retired project groups into global groups (issue #2701).

A project that still carries ``kanban_groups`` / ``kanban_group_assignments`` (``ProjectInfo.
legacy_groups``) gets one global group per project group, named ``<group> (<project>)``.
Restartable: a created group records ``promoted_from = {project_id, group_id}`` and a later
run reuses it, so an interrupted conversion never duplicates. The project's fields are
cleared only after every group of that project was handled; a failure leaves them in place
and the next start retries. Logs carry counts only.
"""

import logging
from collections.abc import Callable
from typing import Any

from shared.logging_config import get_logger

from .global_group_manager import MAX_NAME_LENGTH, DuplicateGroupNameError

logger = logging.getLogger(__name__)
conv_logger = get_logger('coordinator', category='COORDINATOR')

UNTITLED = "Untitled"


def _clean(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def build_group_name(group_name: str, project_name: str, number: int = 1) -> str:
    """``<group> (<project>)`` (+ `` N`` for N > 1) within the name limit: the project suffix
    is kept, the group part is shortened (the project part only when it alone is too long)."""
    project_part = project_name
    tail = f" ({project_part})" + (f" {number}" if number > 1 else "")
    if len(tail) > MAX_NAME_LENGTH - 20:
        keep = max(1, MAX_NAME_LENGTH - 20 - len(tail) + len(project_part))
        project_part = project_part[:keep].rstrip() or project_part[:1]
        tail = f" ({project_part})" + (f" {number}" if number > 1 else "")
    room = MAX_NAME_LENGTH - len(tail)
    return (group_name[:room].rstrip() or group_name[:1]) + tail


async def _create_group(manager, group_name: str, project_name: str, marker: dict) -> dict:
    number = 1
    while True:
        name = build_group_name(group_name, project_name, number)
        try:
            return await manager.create_group(name, promoted_from=marker)
        except DuplicateGroupNameError:
            number += 1


async def _convert_project(project, mgr, sm, project_manager, counts: dict[str, int]) -> list[dict]:
    """Convert one project; returns the assignment changes. Raises on any failure."""
    legacy = project.legacy_groups
    project_name = _clean(project.name) or UNTITLED
    raw_groups = legacy.get("groups") if isinstance(legacy.get("groups"), list) else []
    raw_assign = legacy.get("assignments") if isinstance(legacy.get("assignments"), dict) else {}

    target: dict[str, str] = {}  # project group id -> global group id
    for entry in raw_groups:
        if not isinstance(entry, dict) or not isinstance(entry.get("group_id"), str):
            continue
        pgid = entry["group_id"]
        if pgid in target:
            continue
        marker = {"project_id": project.project_id, "group_id": pgid}
        existing = next((g for g in mgr.list_groups() if g.get("promoted_from") == marker), None)
        if existing is not None:
            target[pgid] = existing["group_id"]
            continue
        group = await _create_group(mgr, _clean(entry.get("name")) or UNTITLED, project_name, marker)
        target[pgid] = group["group_id"]
        counts["groups_created"] += 1

    changes: list[dict] = []
    for sid, pgid in raw_assign.items():
        gid = target.get(pgid) if isinstance(pgid, str) else None
        session = await sm.get_session_info(sid) if gid and isinstance(sid, str) else None
        if session is None or session.is_ephemeral:
            counts["dropped"] += 1
        elif session.global_group_id == gid:
            counts["already_members"] += 1
        elif session.global_group_id:
            counts["skipped"] += 1
        else:
            outcome = await sm.set_global_group_id(sid, gid, only_if_unset=True)
            if outcome == "updated":
                counts["members_assigned"] += 1
                changes.append({"session_id": sid, "group_id": gid})
            elif outcome == "unchanged":
                counts["skipped"] += 1
            else:
                counts["dropped"] += 1

    project.legacy_groups = None
    try:
        async with project_manager._get_project_lock(project.project_id):
            await project_manager._persist_project_state(project.project_id)
    except Exception:
        project.legacy_groups = legacy  # not cleared on disk: retried on the next start
        raise
    return changes


async def convert_project_groups(
    project_manager,
    session_manager,
    global_group_manager,
    emit_groups_updated: Callable[[list[dict]], None] | None = None,
    emit_assignment: Callable[[list[dict]], None] | None = None,
) -> dict[str, int]:
    """Convert every project that still has project groups. Never raises; returns totals."""
    totals = {
        "projects": 0, "failed": 0, "groups_created": 0, "members_assigned": 0,
        "skipped": 0, "dropped": 0, "already_members": 0,
    }
    projects = [p for p in await project_manager.list_projects() if p.legacy_groups is not None]
    projects.sort(key=lambda p: (_clean(p.name).casefold(), p.created_at, p.project_id))
    for project in projects:
        counts = {k: 0 for k in totals if k not in ("projects", "failed")}
        try:
            changes = await _convert_project(
                project, global_group_manager, session_manager, project_manager, counts
            )
        except Exception as e:
            totals["failed"] += 1
            logger.error(
                "Project group conversion failed for project %s (%s); retried on next start",
                project.project_id, type(e).__name__,
            )
            continue
        totals["projects"] += 1
        for key, value in counts.items():
            totals[key] += value
        conv_logger.info(
            "Converted project groups of project %s: groups_created=%d members_assigned=%d "
            "skipped=%d dropped=%d already_members=%d",
            project.project_id, counts["groups_created"], counts["members_assigned"],
            counts["skipped"], counts["dropped"], counts["already_members"],
        )
        try:
            if counts["groups_created"] and emit_groups_updated:
                emit_groups_updated(global_group_manager.list_groups())
            if changes and emit_assignment:
                emit_assignment(changes)
        except Exception:
            logger.exception("Could not emit global group events after project conversion")
    return totals
