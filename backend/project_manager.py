"""
Project Management for Claude Code WebUI

Handles project lifecycle, session association, and hierarchical organization
of sessions within working directory-based projects.
"""

import asyncio
import gc
import json
import logging
import os
import shutil
import subprocess
import time
import uuid
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from shared.logging_config import get_logger

from .reach_config import validate_reach_config

logger = logging.getLogger(__name__)
project_logger = get_logger('project_manager', category='PROJECT_MANAGER')


@dataclass
class ProjectInfo:
    """Project metadata and state information.

    Issue #313: All projects now support Legion (multi-agent) capabilities.
    Issue #349: All sessions are minions (is_minion field removed).
    """
    project_id: str
    name: str
    working_directory: str  # Absolute path (IMMUTABLE)
    session_ids: list[str]  # Ordered list of child session IDs
    is_expanded: bool = True  # Expansion state (persisted)
    created_at: datetime = None
    updated_at: datetime = None
    order: int = 0  # Display order among projects

    # Legion fields (available for all projects - issue #313)
    minion_ids: list[str] = None  # Alias for session_ids (deprecated distinction)
    max_concurrent_minions: int = 20  # Max concurrent minions per project
    active_minion_count: int = 0  # Currently active minions

    # Fleet halt/resume snapshot (issue #2159 stage 6c): which sessions this
    # project's "Stop All"/"Stop Selected" halted, so "Resume Sessions" survives a
    # browser reload or a Backend restart instead of only living in sessionStorage
    # (the bug this stage replaces). fleet_stopped_processing_ids is always a subset
    # of fleet_stopped_session_ids — the sessions that were actively mid-task when
    # halted, which get a catch-up message on resume instead of a bare cold start.
    fleet_stopped_session_ids: list[str] = None
    fleet_stopped_processing_ids: list[str] = None

    # Issue #2723: marks a system project (``"summarizer"``). Its own marker, never the
    # ephemeral flag of its sessions; None for every ordinary project.
    system_kind: str | None = None

    # Issue #2724: True keeps the text of every session of this project away from the summarizer.
    summarizer_opt_out: bool = False

    # Issue #2745: who can see and message the agents of this project (None = Anyone allowed). The
    # stricter of this and a session's own setting applies; see reach_config.py.
    reachable_by: str | None = None
    reachable_by_include_siblings: bool | None = None

    def __post_init__(self):
        if self.created_at is None:
            self.created_at = datetime.now(UTC)
        if self.updated_at is None:
            self.updated_at = datetime.now(UTC)
        if self.session_ids is None:
            self.session_ids = []
        # Initialize legion-specific fields
        if self.minion_ids is None:
            self.minion_ids = []
        if self.fleet_stopped_session_ids is None:
            self.fleet_stopped_session_ids = []
        if self.fleet_stopped_processing_ids is None:
            self.fleet_stopped_processing_ids = []

    # Retired project groups (kanban_groups / kanban_group_assignments), kept only until
    # the start-up conversion into global groups succeeded: ``{"groups": [...],
    # "assignments": {...}}``. Not a dataclass field; never part of ``to_dict``.
    legacy_groups = None

    def to_dict(self) -> dict[str, Any]:
        """Convert to dictionary for JSON serialization"""
        data = asdict(self)
        data['created_at'] = self.created_at.isoformat()
        data['updated_at'] = self.updated_at.isoformat()
        return data

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> 'ProjectInfo':
        """Create from dictionary loaded from JSON"""
        data['created_at'] = datetime.fromisoformat(data['created_at'])
        data['updated_at'] = datetime.fromisoformat(data['updated_at'])
        if 'session_ids' not in data:
            data['session_ids'] = []
        # Migration: Silently discard is_multi_agent from old state.json files (issue #359)
        data.pop('is_multi_agent', None)
        # Migration: Add legion fields if missing
        if 'minion_ids' not in data:
            data['minion_ids'] = []
        if 'max_concurrent_minions' not in data:
            data['max_concurrent_minions'] = 20
        if 'active_minion_count' not in data:
            data['active_minion_count'] = 0
        # Retired project groups: held for the conversion into global groups
        legacy = None
        if 'kanban_groups' in data or 'kanban_group_assignments' in data:
            legacy = {
                "groups": data.pop('kanban_groups', None),
                "assignments": data.pop('kanban_group_assignments', None),
            }
        # Migration: Add fleet snapshot fields if missing (issue #2159 stage 6c)
        if 'fleet_stopped_session_ids' not in data:
            data['fleet_stopped_session_ids'] = []
        if 'fleet_stopped_processing_ids' not in data:
            data['fleet_stopped_processing_ids'] = []
        data.setdefault('system_kind', None)
        data.setdefault('summarizer_opt_out', False)
        data.setdefault('reachable_by', None)
        data.setdefault('reachable_by_include_siblings', None)
        project = cls(**data)
        project.legacy_groups = legacy
        return project


class ProjectManager:
    """Manages project lifecycle and session associations"""

    def __init__(self, data_dir: Path):
        self.data_dir = data_dir
        self.projects_dir = self.data_dir / "projects"
        self._active_projects: dict[str, ProjectInfo] = {}
        self._project_locks: dict[str, asyncio.Lock] = {}

    @staticmethod
    def _windows_rmtree_fallback(path: Path) -> subprocess.CompletedProcess:
        """Synchronous Windows rmdir fallback for a directory shutil.rmtree() failed on.

        Issue #1942: gc.collect() here is reactive (only reached after a real
        shutil.rmtree() failure, unlike the unconditional calls removed elsewhere),
        so it's kept — but run via asyncio.to_thread() by callers to avoid blocking
        the event loop.
        """
        gc.collect()
        time.sleep(0.5)
        return subprocess.run(
            ['rmdir', '/s', '/q', str(path)],
            shell=True,
            capture_output=True,
            text=True
        )

    async def initialize(self):
        """Initialize project manager and load existing projects"""
        try:
            self.data_dir.mkdir(exist_ok=True)
            self.projects_dir.mkdir(exist_ok=True)
            await self._load_existing_projects()
            project_logger.info(f"ProjectManager initialized with {len(self._active_projects)} existing projects")
        except Exception as e:
            logger.error(f"Failed to initialize ProjectManager: {e}")
            raise

    async def _load_existing_projects(self):
        """Load existing project state from filesystem"""
        try:
            for project_dir in self.projects_dir.iterdir():
                if project_dir.is_dir():
                    state_file = project_dir / "state.json"
                    if state_file.exists():
                        try:
                            with open(state_file) as f:
                                data = json.load(f)
                            project_info = ProjectInfo.from_dict(data)
                            self._active_projects[project_info.project_id] = project_info
                            self._project_locks[project_info.project_id] = asyncio.Lock()
                            project_logger.debug(f"Loaded project {project_info.project_id} ({project_info.name})")
                        except Exception as e:
                            logger.error(f"Failed to load project from {project_dir}: {e}")
        except Exception as e:
            logger.error(f"Error loading existing projects: {e}")

    async def create_project(
        self,
        name: str,
        working_directory: str,
        order: int | None = None,
        max_concurrent_minions: int = 20,
        system_kind: str | None = None,
    ) -> ProjectInfo:
        """Create a new project with unique ID."""
        project_id = str(uuid.uuid4())
        now = datetime.now(UTC)

        # Convert to absolute path
        working_directory = str(Path(working_directory).resolve())

        # Set new project order to 0 (top of list) and increment existing projects
        if order is None:
            await self._shift_existing_projects_down()
            order = 0

        project_info = ProjectInfo(
            project_id=project_id,
            name=name,
            working_directory=working_directory,
            session_ids=[],
            is_expanded=True,
            created_at=now,
            updated_at=now,
            order=order,
            max_concurrent_minions=max_concurrent_minions,
            system_kind=system_kind,
        )

        try:
            # Create project directory structure
            project_dir = self.projects_dir / project_id
            project_dir.mkdir(exist_ok=True)

            # Store project info
            self._active_projects[project_id] = project_info
            self._project_locks[project_id] = asyncio.Lock()

            await self._persist_project_state(project_id)

            project_logger.info(f"Created project {project_id} ({name}) at {working_directory}")
            return project_info

        except Exception as e:
            logger.error(f"Failed to create project {project_id}: {e}")
            # Cleanup on failure
            if project_id in self._active_projects:
                del self._active_projects[project_id]
            if project_id in self._project_locks:
                del self._project_locks[project_id]
            raise

    async def get_project(self, project_id: str) -> ProjectInfo | None:
        """Get project information"""
        return self._active_projects.get(project_id)

    async def list_projects(self) -> list[ProjectInfo]:
        """List all projects sorted by order"""
        projects = list(self._active_projects.values())

        # Sort by order (None/missing order gets high value), then by created_at as fallback
        def sort_key(project: ProjectInfo):
            order = project.order if project.order is not None else 999999
            return (order, project.created_at)

        return sorted(projects, key=sort_key)

    async def find_project_for_session(self, session_id: str) -> ProjectInfo | None:
        """Find the project that contains a given session"""
        projects = await self.list_projects()
        for project in projects:
            if session_id in project.session_ids:
                return project
        return None

    async def update_project(
        self,
        project_id: str,
        name: str | None = None,
        is_expanded: bool | None = None,
        order: int | None = None,
        max_concurrent_minions: int | None = None,
        summarizer_opt_out: bool | None = None,
        reachable_by: str | None = None,
        reachable_by_include_siblings: bool | None = None,
    ) -> bool:
        """Update project metadata (name, expansion state, order only - path is immutable)"""
        async with self._get_project_lock(project_id):
            try:
                project = self._active_projects.get(project_id)
                if not project:
                    logger.error(f"Project {project_id} not found")
                    return False

                # Update mutable fields only
                if name is not None:
                    project.name = name
                if is_expanded is not None:
                    project.is_expanded = is_expanded
                if order is not None:
                    project.order = order
                if max_concurrent_minions is not None:
                    project.max_concurrent_minions = max_concurrent_minions
                if summarizer_opt_out is not None:
                    project.summarizer_opt_out = summarizer_opt_out
                # Issue #2745: "" clears the setting back to Anyone allowed
                if reachable_by is not None:
                    validate_reach_config({"reachable_by": reachable_by or None})
                    project.reachable_by = reachable_by or None
                if reachable_by_include_siblings is not None:
                    project.reachable_by_include_siblings = reachable_by_include_siblings

                project.updated_at = datetime.now(UTC)
                await self._persist_project_state(project_id)
                project_logger.info(f"Updated project {project_id}")
                return True

            except Exception as e:
                logger.error(f"Failed to update project {project_id}: {e}")
                return False

    async def delete_project(self, project_id: str) -> bool:
        """Delete a project and remove from registry"""
        async with self._get_project_lock(project_id):
            try:
                project = self._active_projects.get(project_id)
                if not project:
                    logger.error(f"Project {project_id} not found")
                    return False

                # Delete project directory and all contents
                project_dir = self.projects_dir / project_id
                if project_dir.exists():
                    try:
                        shutil.rmtree(project_dir)
                        project_logger.info(f"Deleted project directory: {project_dir}")
                    except Exception as e:
                        logger.warning(f"Standard deletion failed for {project_dir}: {e}")

                        # Try Windows-specific fallback deletion
                        if os.name == 'nt':  # Windows
                            try:
                                project_logger.info(f"Attempting Windows-specific deletion for {project_dir}")
                                result = await asyncio.to_thread(self._windows_rmtree_fallback, project_dir)

                                if result.returncode == 0:
                                    project_logger.info(f"Successfully deleted directory using Windows rmdir: {project_dir}")
                                else:
                                    logger.error(f"Windows rmdir failed: {result.stderr}")
                                    return False

                            except Exception:
                                logger.exception(f"Windows fallback deletion also failed for {project_dir}")
                                return False
                        else:
                            logger.error(f"Failed to delete project directory {project_dir}: {e}")
                            return False

                # Only remove from memory after successful file deletion
                del self._active_projects[project_id]

                # Remove project lock
                if project_id in self._project_locks:
                    del self._project_locks[project_id]

                project_logger.info(f"Successfully deleted project {project_id}")
                return True

            except Exception:
                logger.exception(f"Failed to delete project {project_id}")
                return False

    async def _delete_project_internal(self, project_id: str) -> bool:
        """
        Internal project deletion when already holding the project lock.

        This is called from remove_session_from_project() when a project becomes empty.
        DO NOT call this method directly - use delete_project() instead, which acquires the lock.

        Args:
            project_id: ID of project to delete

        Returns:
            bool: True if deletion successful, False otherwise
        """
        try:
            project = self._active_projects.get(project_id)
            if not project:
                logger.error(f"Project {project_id} not found for internal deletion")
                return False

            # Delete project directory and all contents
            project_dir = self.projects_dir / project_id
            if project_dir.exists():
                try:
                    shutil.rmtree(project_dir)
                    project_logger.info(f"Deleted project directory: {project_dir}")
                except Exception as e:
                    logger.warning(f"Standard deletion failed for {project_dir}: {e}")

                    # Try Windows-specific fallback deletion
                    if os.name == 'nt':  # Windows
                        try:
                            project_logger.info(f"Attempting Windows-specific deletion for {project_dir}")
                            result = await asyncio.to_thread(self._windows_rmtree_fallback, project_dir)

                            if result.returncode == 0:
                                project_logger.info(f"Successfully deleted directory using Windows rmdir: {project_dir}")
                            else:
                                logger.error(f"Windows rmdir failed: {result.stderr}")
                                return False

                        except Exception:
                            logger.exception(f"Windows fallback deletion also failed for {project_dir}")
                            return False
                    else:
                        logger.error(f"Failed to delete project directory {project_dir}: {e}")
                        return False

            # Only remove from memory after successful file deletion
            del self._active_projects[project_id]

            # Note: We don't delete the lock here since we're currently holding it
            # The lock will be released when remove_session_from_project() exits
            # and can be garbage collected later

            project_logger.info(f"Successfully deleted project {project_id} (internal deletion)")
            return True

        except Exception:
            logger.exception(f"Failed to delete project {project_id} internally")
            return False

    async def add_session_to_project(self, project_id: str, session_id: str) -> bool:
        """Add a session to project's session list"""
        async with self._get_project_lock(project_id):
            try:
                project = self._active_projects.get(project_id)
                if not project:
                    logger.error(f"Project {project_id} not found")
                    return False

                if session_id not in project.session_ids:
                    project.session_ids.insert(0, session_id)  # Insert at beginning (new sessions at top)
                    project.updated_at = datetime.now(UTC)
                    await self._persist_project_state(project_id)
                    project_logger.info(f"Added session {session_id} to project {project_id}")
                    return True
                else:
                    logger.warning(f"Session {session_id} already in project {project_id}")
                    return True

            except Exception as e:
                logger.error(f"Failed to add session to project: {e}")
                return False

    async def remove_session_from_project(self, project_id: str, session_id: str) -> tuple[bool, bool]:
        """
        Remove a session from project's session list.
        If project becomes empty after removal, automatically delete it.

        Returns:
            tuple[bool, bool]: (removal_success, project_was_deleted)
                - removal_success: True if session was removed or wasn't in project
                - project_was_deleted: True if project was deleted due to being empty
        """
        async with self._get_project_lock(project_id):
            try:
                project = self._active_projects.get(project_id)
                if not project:
                    logger.error(f"Project {project_id} not found")
                    return (False, False)

                if session_id in project.session_ids:
                    project.session_ids.remove(session_id)
                    project.updated_at = datetime.now(UTC)
                    await self._persist_project_state(project_id)
                    project_logger.info(f"Removed session {session_id} from project {project_id} ({len(project.session_ids)} session(s) remaining)")
                    return (True, False)
                else:
                    logger.warning(f"Session {session_id} not found in project {project_id}")
                    return (True, False)

            except Exception as e:
                logger.error(f"Failed to remove session from project: {e}")
                return (False, False)

    async def move_sessions(
        self, from_id: str | None, to_id: str | None, session_ids: list[str],
        restore_order: list[str] | None = None,
    ) -> None:
        """Move session ids between two projects' lists (idempotent, safe to repeat after a crash).

        The target is written first, so a crash in between leaves an id in both lists (the move
        journal finishes it), never in none. Moved ids go to the top in their given order; a
        source's fleet-stop snapshot forgets them. ``restore_order`` (an undo) puts them back at
        their old places in the target. A missing project is skipped.
        """
        ids = list(dict.fromkeys(session_ids))
        if to_id and to_id != from_id and to_id in self._active_projects:
            async with self._get_project_lock(to_id):
                project = self._active_projects[to_id]
                if restore_order is not None:
                    have = set(project.session_ids) | set(ids)
                    back = [s for s in restore_order if s in have]
                    project.session_ids = [s for s in project.session_ids if s not in back] + back
                else:
                    project.session_ids = ids + [s for s in project.session_ids if s not in ids]
                project.updated_at = datetime.now(UTC)
                await self._persist_project_state(to_id)
        if from_id and from_id != to_id and from_id in self._active_projects:
            async with self._get_project_lock(from_id):
                project = self._active_projects[from_id]
                gone = set(ids)
                project.session_ids = [s for s in project.session_ids if s not in gone]
                project.fleet_stopped_session_ids = [
                    s for s in project.fleet_stopped_session_ids if s not in gone
                ]
                project.fleet_stopped_processing_ids = [
                    s for s in project.fleet_stopped_processing_ids if s not in gone
                ]
                project.updated_at = datetime.now(UTC)
                await self._persist_project_state(from_id)

    async def reorder_project_sessions(self, project_id: str, session_ids: list[str]) -> bool:
        """Reorder sessions within a project"""
        async with self._get_project_lock(project_id):
            try:
                project = self._active_projects.get(project_id)
                if not project:
                    logger.error(f"Project {project_id} not found")
                    return False

                # Validate that all session_ids belong to this project
                current_session_set = set(project.session_ids)
                new_session_set = set(session_ids)

                if current_session_set != new_session_set:
                    logger.error(f"Session IDs mismatch for project {project_id}")
                    return False

                # Update session order
                project.session_ids = session_ids
                project.updated_at = datetime.now(UTC)
                await self._persist_project_state(project_id)
                project_logger.info(f"Reordered sessions in project {project_id}")
                return True

            except Exception as e:
                logger.error(f"Failed to reorder sessions in project: {e}")
                return False

    async def record_fleet_stopped(
        self, project_id: str, session_ids: list[str], processing_session_ids: list[str] | None = None
    ) -> ProjectInfo | None:
        """Merge newly-halted session ids into the project's fleet snapshot
        (issue #2159 stage 6c). Union, not overwrite — "Stop All" and "Stop
        Selected" can both contribute to the same snapshot independently; a
        later call must not drop what an earlier one already recorded.
        """
        async with self._get_project_lock(project_id):
            try:
                project = self._active_projects.get(project_id)
                if not project:
                    logger.error(f"Project {project_id} not found")
                    return None

                stopped = set(project.fleet_stopped_session_ids) | set(session_ids)
                project.fleet_stopped_session_ids = sorted(stopped)
                if processing_session_ids:
                    processing = set(project.fleet_stopped_processing_ids) | set(processing_session_ids)
                    project.fleet_stopped_processing_ids = sorted(processing)

                project.updated_at = datetime.now(UTC)
                await self._persist_project_state(project_id)
                project_logger.info(
                    f"Recorded {len(session_ids)} fleet-stopped session(s) for project {project_id}"
                )
                return project

            except Exception as e:
                logger.error(f"Failed to record fleet-stopped sessions for project {project_id}: {e}")
                return None

    async def clear_fleet_stopped(self, project_id: str, session_ids: list[str]) -> ProjectInfo | None:
        """Remove specific session ids from the project's fleet snapshot
        (issue #2159 stage 6c) — called once each has been successfully
        resumed/started, or no longer exists."""
        async with self._get_project_lock(project_id):
            try:
                project = self._active_projects.get(project_id)
                if not project:
                    logger.error(f"Project {project_id} not found")
                    return None

                drop = set(session_ids)
                project.fleet_stopped_session_ids = [
                    sid for sid in project.fleet_stopped_session_ids if sid not in drop
                ]
                project.fleet_stopped_processing_ids = [
                    sid for sid in project.fleet_stopped_processing_ids if sid not in drop
                ]

                project.updated_at = datetime.now(UTC)
                await self._persist_project_state(project_id)
                project_logger.info(
                    f"Cleared {len(session_ids)} fleet-stopped session(s) for project {project_id}"
                )
                return project

            except Exception as e:
                logger.error(f"Failed to clear fleet-stopped sessions for project {project_id}: {e}")
                return None

    async def get_fleet_snapshot(self, project_id: str) -> dict[str, list[str]] | None:
        """Return the project's current fleet snapshot (issue #2159 stage 6c),
        pruned against its own live session_ids so a deleted session doesn't
        linger forever. Mutates and persists the pruned result, mirroring the
        old sessionStorage pruneStoppedSet()'s side effect."""
        async with self._get_project_lock(project_id):
            try:
                project = self._active_projects.get(project_id)
                if not project:
                    return None

                valid = set(project.session_ids)
                pruned_stopped = [sid for sid in project.fleet_stopped_session_ids if sid in valid]
                pruned_processing = [sid for sid in project.fleet_stopped_processing_ids if sid in valid]

                if (
                    pruned_stopped != project.fleet_stopped_session_ids
                    or pruned_processing != project.fleet_stopped_processing_ids
                ):
                    project.fleet_stopped_session_ids = pruned_stopped
                    project.fleet_stopped_processing_ids = pruned_processing
                    project.updated_at = datetime.now(UTC)
                    await self._persist_project_state(project_id)

                return {
                    "stopped_session_ids": list(project.fleet_stopped_session_ids),
                    "processing_session_ids": list(project.fleet_stopped_processing_ids),
                }

            except Exception as e:
                logger.error(f"Failed to get fleet snapshot for project {project_id}: {e}")
                return None

    async def reorder_projects(self, project_ids: list[str]) -> bool:
        """Reorder projects by assigning sequential order values"""
        try:
            project_logger.debug(f"Reorder request for projects: {project_ids}")
            project_logger.debug(f"Active projects: {list(self._active_projects.keys())}")

            # Validate that all project_ids exist
            valid_project_ids = []
            for project_id in project_ids:
                if project_id in self._active_projects:
                    valid_project_ids.append(project_id)
                else:
                    logger.warning(f"Project {project_id} not found during reorder (not in _active_projects)")

            if not valid_project_ids:
                logger.error("No valid projects found for reordering")
                return False

            # Update order values sequentially
            tasks = []
            for i, project_id in enumerate(valid_project_ids):
                tasks.append(self._update_project_order(project_id, i))

            results = await asyncio.gather(*tasks, return_exceptions=True)

            # Check if all updates succeeded
            success_count = sum(1 for result in results if result is True)
            if success_count == len(valid_project_ids):
                project_logger.info(f"Successfully reordered {success_count} projects")
                return True
            else:
                logger.error(f"Reorder partially failed: {success_count}/{len(valid_project_ids)} projects updated")
                return False

        except Exception as e:
            logger.error(f"Failed to reorder projects: {e}")
            return False

    async def toggle_expansion(self, project_id: str) -> bool:
        """Toggle project expansion state"""
        async with self._get_project_lock(project_id):
            try:
                project = self._active_projects.get(project_id)
                if not project:
                    logger.error(f"Project {project_id} not found")
                    return False

                project.is_expanded = not project.is_expanded
                project.updated_at = datetime.now(UTC)
                await self._persist_project_state(project_id)
                project_logger.info(f"Toggled expansion for project {project_id} to {project.is_expanded}")
                return True

            except Exception as e:
                logger.error(f"Failed to toggle expansion for project {project_id}: {e}")
                return False

    async def _update_project_order(self, project_id: str, order: int) -> bool:
        """Update project order"""
        async with self._get_project_lock(project_id):
            try:
                project = self._active_projects.get(project_id)
                if not project:
                    logger.error(f"Project {project_id} not found")
                    return False

                project.order = order
                project.updated_at = datetime.now(UTC)
                await self._persist_project_state(project_id)
                return True

            except Exception as e:
                logger.error(f"Failed to update project {project_id} order: {e}")
                return False

    async def _shift_existing_projects_down(self):
        """Increment order of all existing projects by 1 to make room for new project at top"""
        try:
            existing_projects = list(self._active_projects.values())

            tasks = []
            for project in existing_projects:
                current_order = project.order if project.order is not None else 999999
                new_order = current_order + 1
                tasks.append(self._update_project_order(project.project_id, new_order))

            if tasks:
                results = await asyncio.gather(*tasks, return_exceptions=True)
                success_count = sum(1 for result in results if result is True)
                project_logger.info(f"Shifted {success_count}/{len(tasks)} existing projects down for new project")

        except Exception as e:
            logger.error(f"Failed to shift existing projects down: {e}")

    def _get_project_lock(self, project_id: str) -> asyncio.Lock:
        """Get or create lock for project"""
        if project_id not in self._project_locks:
            self._project_locks[project_id] = asyncio.Lock()
        return self._project_locks[project_id]

    async def _persist_project_state(self, project_id: str):
        """Persist project state to filesystem"""
        try:
            project = self._active_projects[project_id]
            project_dir = self.projects_dir / project_id
            project_dir.mkdir(exist_ok=True)

            state_file = project_dir / "state.json"
            payload = project.to_dict()
            if project.legacy_groups is not None:
                # Not converted yet: keep the old fields on disk so no other write loses them.
                payload['kanban_groups'] = project.legacy_groups["groups"]
                payload['kanban_group_assignments'] = project.legacy_groups["assignments"]
            tmp_file = state_file.with_suffix('.json.tmp')  # replace, never half-write (move journal)
            with open(tmp_file, 'w') as f:
                json.dump(payload, f, indent=2)
            os.replace(tmp_file, state_file)

        except Exception as e:
            logger.error(f"Failed to persist project state for {project_id}: {e}")
            raise
