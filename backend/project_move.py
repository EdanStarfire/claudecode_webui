"""Move sessions to another project (issue #2744).

The session's ``state.json`` ``project_id`` is the truth; the projects' session lists, the
schedules under ``legions/{project}/`` and a few caches follow it. A move is one *group* (the
selected session plus, by default, everything below it) and is crash safe through a journal:

1. validate, build the plan (the full intended end state: new and previous fields per
   session, the schedules to transfer), write ``project_move_journal.json`` atomically;
2. apply idempotent steps: schedules (+ history + figures) -> sessions -> project lists;
3. delete the journal, then tell the UI.

Every step converges to the plan's end state whatever the current state is, so a crash at any
point is finished at start-up (``recover``, before storage managers and the scheduler load).
A failure while the process lives applies the inverse plan (previous and new swapped) through
the same steps. Either way each session and its schedules end in exactly one project.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import uuid
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

from backend.legion import schedule_transfer
from backend.session_lifecycle import SessionState, is_terminating
from backend.slug_utils import slugify_name
from backend.summarizer import is_system
from shared.logging_config import get_logger

logger = get_logger("project_move", category="PROJECT_MANAGER")

JOURNAL_NAME = "project_move_journal.json"
MAX_NAME_LENGTH = 200
# Fields a plan records per session (plus the child add/remove operations of a parent that stays).
PLAN_FIELDS = (
    "project_id", "parent_overseer_id", "overseer_level", "child_minion_ids", "is_overseer",
    "name", "slug",
)


class MoveError(Exception):
    """The whole request is invalid (unknown target, summarizer target, empty selection)."""

    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


def _reason(code: str, message: str, info=None) -> dict[str, Any]:
    out = {"code": code, "message": message}
    if info is not None:
        out["session_id"] = info.session_id
        out["session_name"] = info.name
    return out


class ProjectMoveService:
    def __init__(
        self,
        data_dir: Path,
        session_manager,
        project_manager,
        *,
        scheduler: Callable[[], Any] = lambda: None,
        open_prompts: Callable[[str], int] = lambda _sid: 0,
        default_max: Callable[[], int] = lambda: 20,
        on_moved: Callable[[dict], Awaitable[None] | None] | None = None,
    ):
        self.data_dir = Path(data_dir)
        self.sessions = session_manager
        self.projects = project_manager
        self._scheduler = scheduler
        self._open_prompts = open_prompts
        self._default_max = default_max
        self.on_moved = on_moved
        self._lock = asyncio.Lock()
        # Test seam: called with a step name after each apply step (may raise).
        self.fault: Callable[[str], None] | None = None

    # ------------------------------------------------------------------ journal

    @property
    def journal_path(self) -> Path:
        return self.data_dir / JOURNAL_NAME

    def _write_journal(self, plan: dict) -> None:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        tmp = self.journal_path.with_name(JOURNAL_NAME + ".tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(plan, f, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, self.journal_path)

    def _delete_journal(self) -> None:
        with contextlib.suppress(FileNotFoundError):
            self.journal_path.unlink()

    def _checkpoint(self, step: str) -> None:
        if self.fault is not None:
            self.fault(step)

    @staticmethod
    def _invert(plan: dict) -> dict:
        return {
            **plan,
            "direction": "rollback" if plan.get("direction") != "rollback" else "forward",
            "from": plan["to"], "to": plan["from"],
            "restore_order": plan.get("from_order"), "from_order": None,
            "sessions": [
                {"session_id": e["session_id"], "prev": e["new"], "new": e["prev"]}
                for e in plan["sessions"]
            ],
        }

    # ------------------------------------------------------------------ recovery

    async def recover(self) -> bool:
        """Finish an interrupted move (start-up, before anything reads project data).

        Returns True when a journal was found and completed."""
        path = self.journal_path
        if not path.exists():
            return False
        try:
            plan = json.loads(path.read_text(encoding="utf-8"))
            if not all(key in plan for key in ("sessions", "moved_ids", "from", "to")):
                raise KeyError("incomplete journal")
        except (OSError, ValueError, KeyError, TypeError):
            logger.error("Unreadable project move journal moved aside: %s", path)
            with contextlib.suppress(OSError):
                os.replace(path, path.with_name(JOURNAL_NAME + ".corrupt"))
            return False
        logger.warning(
            "Completing interrupted project move %s (%s): %d session(s) to project %s",
            plan.get("move_id"), plan.get("direction"), len(plan["moved_ids"]), plan["to"],
        )
        await self._apply(plan)
        self._delete_journal()
        return True

    # ------------------------------------------------------------------ public

    async def check(self, session_ids, target_id, include_children=True, renames=None) -> dict:
        """Dry run: what would move, what is refused and why. Changes nothing."""
        return await self._run(session_ids, target_id, include_children, renames or {}, dry=True)

    async def move(self, session_ids, target_id, include_children=True, renames=None) -> dict:
        return await self._run(session_ids, target_id, include_children, renames or {}, dry=False)

    # ------------------------------------------------------------------ orchestration

    async def _run(self, session_ids, target_id, include_children, renames, *, dry) -> dict:
        ids = list(dict.fromkeys(session_ids or []))
        if not ids:
            raise MoveError(400, "no_sessions", "No session selected")
        target = await self.projects.get_project(target_id)
        if target is None:
            raise MoveError(404, "target_not_found", "Target project not found")
        if is_system(target):
            raise MoveError(409, "target_system", "Sessions cannot be moved into the summarizer project")
        for name in renames.values():
            if not isinstance(name, str) or not name.strip() or len(name.strip()) > MAX_NAME_LENGTH:
                raise MoveError(400, "invalid_name", "A new name must be 1-200 characters")

        async with self._lock:
            ordered = sorted(ids, key=lambda s: getattr(self.sessions.peek_session(s), "overseer_level", 0) or 0)
            results: list[dict] = []
            assigned: dict[str, dict] = {}
            extra_slugs: set[str] = set()
            extra_count = 0
            for sid in ordered:
                if include_children and sid in assigned:
                    results.append(self._alias(sid, assigned[sid]))
                    continue
                plan, entry = self._plan_group(
                    sid, target, include_children, renames, extra_slugs, extra_count
                )
                results.append(entry)
                if plan is None:
                    continue
                if include_children:
                    for member in plan["moved_ids"]:
                        assigned[member] = entry
                if dry:
                    extra_count += len(plan["moved_ids"])
                    extra_slugs |= {
                        s for e in plan["sessions"] if e["new"].get("project_id") == target.project_id
                        and (s := e["new"].get("slug"))
                    }
                    continue
                await self._execute(plan, entry)
            by_id = {r["session_id"]: r for r in results}
            return {
                "target": {"project_id": target.project_id, "name": target.name},
                "dry_run": dry,
                "results": [by_id[s] for s in ids if s in by_id],
                "moved": sum(1 for r in results if r["status"] == "moved"),
                "refused": sum(1 for r in results if r["status"] in ("refused", "failed")),
            }

    def _alias(self, sid: str, root_entry: dict) -> dict:
        info = self.sessions.peek_session(sid)
        out = {k: v for k, v in root_entry.items() if k not in ("session_id", "name")}
        return {"session_id": sid, "name": info.name if info else None, "moves_with": root_entry["session_id"], **out}

    async def _execute(self, plan: dict, entry: dict) -> None:
        self._write_journal(plan)
        try:
            await self._apply(plan)
        except Exception:
            logger.exception("Project move failed; rolling back (%s)", plan["move_id"])
            inverse = self._invert(plan)
            try:
                self._write_journal(inverse)
                await self._apply(inverse)
                self._delete_journal()
            except Exception:
                logger.exception("Project move rollback failed; restart completes it")
            entry["status"] = "failed"
            entry["reasons"] = [_reason("move_failed", "The move failed and was undone")]
            return
        self._delete_journal()
        entry["status"] = "moved"
        await self._after_moved(plan)

    async def _after_moved(self, plan: dict) -> None:
        touched = [e["session_id"] for e in plan["sessions"]]
        try:
            for sid in touched:
                await self.sessions.notify_metadata_changed(sid)
            if self.on_moved is not None:
                out = self.on_moved({
                    "from": plan["from"], "to": plan["to"], "moved_ids": plan["moved_ids"],
                    "schedule_ids": plan.get("schedule_ids", []),
                })
                if asyncio.iscoroutine(out):
                    await out
        except Exception:
            logger.exception("Project move notifications failed")

    # ------------------------------------------------------------------ apply (idempotent)

    async def _apply(self, plan: dict) -> None:
        src, dst, moved = plan["from"], plan["to"], list(plan["moved_ids"])
        ids = set(plan.get("schedule_ids", ())) | self._scan_schedule_ids(src, moved)
        scheduler = self._scheduler()
        if scheduler is not None:
            await scheduler.move_schedules(moved, src, dst, ids)
        else:
            schedule_transfer.transfer_all(self.data_dir, ids, moved, src, dst)
        self._checkpoint("schedules")
        for i, entry in enumerate(plan["sessions"]):
            await self._apply_session(entry["session_id"], entry["new"])
            self._checkpoint(f"session:{i}")
        await self.projects.move_sessions(src, dst, moved, plan.get("restore_order"))
        self._checkpoint("lists")

    async def _apply_session(self, session_id: str, new: dict) -> None:
        info = self.sessions.peek_session(session_id)
        if info is None:
            return
        fields = {k: v for k, v in new.items() if k in PLAN_FIELDS}
        children = list(info.child_minion_ids or [])
        if "remove_children" in new or "add_children" in new:
            children = [c for c in children if c not in set(new.get("remove_children", ()))]
            children += [c for c in new.get("add_children", ()) if c not in children]
            fields["child_minion_ids"] = children
            fields["is_overseer"] = bool(children)
        await self.sessions.apply_move_fields(session_id, fields)

    def _scan_schedule_ids(self, project_id: str, session_ids: list[str]) -> set[str]:
        path = schedule_transfer.legion_dir(self.data_dir, project_id) / schedule_transfer.SCHEDULES
        try:
            items = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return set()
        wanted = set(session_ids)
        return {i["schedule_id"] for i in items if i.get("minion_id") in wanted}

    # ------------------------------------------------------------------ validation and plan

    def _busy_reason(self, info) -> dict | None:
        state = info.state
        if state == SessionState.STARTING:
            return _reason("starting", "is starting", info)
        if is_terminating(state):
            return _reason("stopping", "is stopping", info)
        if info.is_processing:
            return _reason("working", "is working", info)
        if self._open_prompts(info.session_id):
            return _reason("waiting", "is waiting for an answer to a permission or question prompt", info)
        scheduler = self._scheduler()
        if scheduler is not None and scheduler.has_inflight_scripts(info.session_id):
            return _reason("working", "is running a scheduled script", info)
        return None

    def _descendants(self, root_id: str) -> list[tuple[str, int]]:
        out: list[tuple[str, int]] = []
        seen = {root_id}
        stack = [(root_id, 0)]
        while stack:
            sid, depth = stack.pop(0)
            info = self.sessions.peek_session(sid)
            for child in (info.child_minion_ids or []) if info else []:
                if child not in seen:
                    seen.add(child)
                    out.append((child, depth + 1))
                    stack.append((child, depth + 1))
        return out

    def _plan_group(self, root_id, target, include_children, renames, extra_slugs, extra_count):
        root = self.sessions.peek_session(root_id)
        entry: dict[str, Any] = {
            "session_id": root_id, "name": root.name if root else None, "status": "refused",
            "reasons": [], "moves": [], "detached_from_parent": None, "children_detached": [],
            "summaries_warning": False, "schedule_count": 0,
        }
        reasons: list[dict] = entry["reasons"]
        if root is None:
            reasons.append(_reason("not_found", "Session not found"))
            return None, entry
        src_id = root.project_id
        src = self.projects._active_projects.get(src_id) if src_id else None
        if src is None:
            reasons.append(_reason("no_project", "The session has no project", root))
            return None, entry
        if src_id == target.project_id:
            reasons.append(_reason("same_project", "is already in this project", root))
            return None, entry

        desc = self._descendants(root_id) if include_children else []
        members = [(root_id, 0)] + desc
        depth = dict(members)
        infos = {sid: self.sessions.peek_session(sid) for sid, _ in members}
        for info in infos.values():
            if info is None:
                reasons.append(_reason("not_found", "A child session was not found"))
                continue
            if is_system(info):
                reasons.append(_reason("summarizer", "is a summarizer session", info))
            elif info.is_ephemeral:
                reasons.append(_reason("schedule_owned", "belongs to a schedule", info))
            elif info.project_id != src_id:
                reasons.append(_reason("inconsistent", "is not in the same project as its parent", info))
            else:
                busy = self._busy_reason(info)
                if busy:
                    reasons.append(busy)
        if reasons:
            return None, entry

        def new_name(sid: str) -> str | None:
            return renames[sid].strip() if sid in renames else infos[sid].name

        target_slugs = {
            s.slug for s in self.sessions.snapshot_sessions()
            if s.project_id == target.project_id and not is_system(s) and s.slug
        } | extra_slugs
        for sid, _ in members:
            slug = slugify_name(new_name(sid)) if new_name(sid) else None
            if slug and slug in target_slugs:
                r = _reason("name_clash", f"'{new_name(sid)}' already exists in the target project", infos[sid])
                r["suggestion"] = f"{new_name(sid)} (moved)"
                reasons.append(r)
        in_target = sum(
            1 for s in self.sessions.snapshot_sessions()
            if s.project_id == target.project_id and not is_system(s)
        )
        limit = target.max_concurrent_minions or self._default_max()
        if in_target + extra_count + len(members) > limit:
            reasons.append(_reason(
                "agent_limit",
                f"The target project allows {limit} agents and has {in_target + extra_count}; "
                f"{len(members)} would be added",
            ))
        if reasons:
            return None, entry

        order = {s: i for i, s in enumerate(src.session_ids)}
        moved_ids = sorted((sid for sid, _ in members), key=lambda s: order.get(s, len(order)))
        sessions: list[dict] = []

        def snap(info) -> dict:
            return {k: getattr(info, k) for k in PLAN_FIELDS}

        parent = self.sessions.peek_session(root.parent_overseer_id) if root.parent_overseer_id else None
        detached = root.parent_overseer_id is not None
        base_level = 0 if detached else (root.overseer_level or 0)
        for sid, _ in members:
            info = infos[sid]
            new = snap(info)
            new["project_id"] = target.project_id
            if sid in renames and new_name(sid) != info.name:
                new["name"], new["slug"] = new_name(sid), slugify_name(new_name(sid))
            new["overseer_level"] = base_level + depth[sid]
            if sid == root_id:
                if detached:
                    new["parent_overseer_id"] = None
                if not include_children:
                    new["child_minion_ids"], new["is_overseer"] = [], False
            sessions.append({"session_id": sid, "prev": snap(info), "new": new})
        entry["moves"] = [{"session_id": s, "name": infos[s].name} for s, _ in members]

        if detached:
            entry["detached_from_parent"] = {
                "session_id": root.parent_overseer_id, "name": parent.name if parent else None,
            }
            if parent is not None:
                sessions.append({
                    "session_id": parent.session_id,
                    "prev": {"add_children": [root_id]}, "new": {"remove_children": [root_id]},
                })
        if not include_children:
            for child_id in root.child_minion_ids or []:
                child = self.sessions.peek_session(child_id)
                if child is None:
                    continue
                entry["children_detached"].append({"session_id": child_id, "name": child.name})
                sub = [(child_id, 0)] + self._descendants(child_id)
                for sid, d in sub:
                    info = self.sessions.peek_session(sid)
                    prev = {"overseer_level": info.overseer_level}
                    new = {"overseer_level": d}
                    if sid == child_id:
                        prev["parent_overseer_id"], new["parent_overseer_id"] = info.parent_overseer_id, None
                    sessions.append({"session_id": sid, "prev": prev, "new": new})

        ids = self._schedule_ids_of(src_id, moved_ids)
        entry["schedule_count"] = len(ids)
        entry["summaries_warning"] = bool(src.summarizer_opt_out) and not target.summarizer_opt_out
        plan = {
            "version": 1, "move_id": str(uuid.uuid4()), "direction": "forward",
            "from": src_id, "to": target.project_id, "moved_ids": moved_ids,
            "from_order": list(src.session_ids), "schedule_ids": sorted(ids), "sessions": sessions,
        }
        entry["status"] = "ok"
        return plan, entry

    def _schedule_ids_of(self, project_id: str, session_ids: list[str]) -> set[str]:
        scheduler = self._scheduler()
        wanted = set(session_ids)
        ids = self._scan_schedule_ids(project_id, session_ids)
        if scheduler is not None:
            ids |= {
                s.schedule_id for s in scheduler._schedules.values()
                if s.legion_id == project_id and s.minion_id in wanted
            }
        return ids


def build_project_mover(coordinator) -> ProjectMoveService:
    """The service wired to a SessionCoordinator (scheduler, open prompts, caches and the UI event)."""

    def scheduler():
        system = getattr(coordinator, "legion_system", None)
        return system.scheduler_service if system is not None else None

    def open_prompts(session_id: str) -> int:
        permissions = coordinator.permission_service
        pending = permissions.pending_by_session.get(session_id) if permissions else None
        return len(pending or ()) + coordinator.attention.open_prompt_count(session_id)

    async def on_moved(moved: dict) -> None:
        for sid in moved["moved_ids"]:
            manager = coordinator._storage_managers.get(sid)
            if manager is not None:
                manager._project_id = moved["to"]  # audit rows written from now on
        broadcast = getattr(coordinator, "broadcast_sessions_moved", None)
        if broadcast is None:
            return
        projects = []
        for pid in (moved["from"], moved["to"]):
            project = await coordinator.project_manager.get_project(pid)
            if project is not None:
                projects.append(project.to_dict())
        broadcast({
            "moves": [
                {"session_id": sid, "from_project_id": moved["from"], "to_project_id": moved["to"]}
                for sid in moved["moved_ids"]
            ],
            "projects": projects,
            "schedule_ids": moved["schedule_ids"],
        })

    return ProjectMoveService(
        coordinator.data_dir, coordinator.session_manager, coordinator.project_manager,
        scheduler=scheduler, open_prompts=open_prompts,
        default_max=lambda: getattr(getattr(coordinator, "legion_system", None), "default_max_minions", 20),
        on_moved=on_moved,
    )
