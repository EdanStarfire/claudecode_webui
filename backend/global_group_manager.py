"""
Global groups: named groups that span projects (issue #2550).

Definitions live in ``data/global_groups.json``; membership is stored on the session
(``SessionInfo.global_group_id``). List order is the display order.
"""

import asyncio
import json
import logging
import os
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from .storage_utils import write_alphabetized_json

logger = logging.getLogger(__name__)

FILE_VERSION = 1
MAX_NAME_LENGTH = 100


class DuplicateGroupNameError(ValueError):
    """A global group with the same (case-insensitive) name already exists."""


class PromoteError(Exception):
    """A promote request cannot proceed (issue #2554); ``code`` is machine-readable."""

    def __init__(self, code: str, message: str, **extra: Any):
        super().__init__(message)
        self.code = code
        self.extra = extra


class GroupIdsMismatchError(ValueError):
    """Reorder ids do not equal the current set of group ids."""


def validate_group_name(name: Any) -> str:
    """Trim and validate a group name (1-100 chars)."""
    if not isinstance(name, str):
        raise ValueError("Group name must be a string")
    name = name.strip()
    if not name:
        raise ValueError("Group name cannot be empty")
    if len(name) > MAX_NAME_LENGTH:
        raise ValueError(f"Group name cannot exceed {MAX_NAME_LENGTH} characters")
    return name


class GlobalGroupManager:
    """Persists global group definitions; one asyncio.Lock serialises all mutations."""

    def __init__(self, data_dir: Path):
        self.file_path = Path(data_dir) / "global_groups.json"
        self._groups: list[dict[str, Any]] = []
        self._lock = asyncio.Lock()
        self._load()

    def _load(self) -> None:
        """Load the file; a corrupt one is moved aside and treated as empty."""
        self._groups = []
        if not self.file_path.exists():
            return
        try:
            raw = json.loads(self.file_path.read_text(encoding="utf-8"))
            if not isinstance(raw, dict) or not isinstance(raw.get("groups"), list):
                raise ValueError("unexpected document shape")
            groups: list[dict[str, Any]] = []
            seen: set[str] = set()
            for g in raw["groups"]:
                gid, name = g["group_id"], validate_group_name(g["name"])
                if not isinstance(gid, str) or gid in seen:
                    raise ValueError("bad or duplicate group_id")
                seen.add(gid)
                groups.append({
                    "group_id": gid,
                    "name": name,
                    "created_at": g.get("created_at"),
                    "promoted_from": g.get("promoted_from"),
                })
            self._groups = groups
        except Exception as e:
            aside = self.file_path.with_name(
                f"global_groups.corrupt-{datetime.now(UTC).strftime('%Y%m%dT%H%M%S%f')}.json"
            )
            logger.warning("Unreadable %s (%s); moving to %s", self.file_path, e, aside.name)
            try:
                os.replace(self.file_path, aside)
            except OSError:
                logger.exception("Could not move corrupt %s aside", self.file_path)
            self._groups = []

    def _save(self) -> None:
        self.file_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.file_path.with_suffix(".json.tmp")
        write_alphabetized_json(tmp, {"version": FILE_VERSION, "groups": self._groups})
        os.replace(tmp, self.file_path)

    def _name_taken(self, name: str, *, except_id: str | None = None) -> bool:
        key = name.casefold()
        return any(
            g["name"].casefold() == key and g["group_id"] != except_id for g in self._groups
        )

    def list_groups(self) -> list[dict[str, Any]]:
        return [dict(g) for g in self._groups]

    def group_ids(self) -> set[str]:
        return {g["group_id"] for g in self._groups}

    def find_by_name(self, name: str) -> dict[str, Any] | None:
        key = name.strip().casefold()
        return next((dict(g) for g in self._groups if g["name"].casefold() == key), None)

    def has_group(self, group_id: str) -> bool:
        return any(g["group_id"] == group_id for g in self._groups)

    async def create_group(
        self, name: str, promoted_from: dict[str, str] | None = None
    ) -> dict[str, Any]:
        name = validate_group_name(name)
        async with self._lock:
            if self._name_taken(name):
                raise DuplicateGroupNameError(f"A global group named '{name}' already exists")
            group = {
                "group_id": str(uuid.uuid4()),
                "name": name,
                "created_at": datetime.now(UTC).isoformat(),
                "promoted_from": promoted_from,
            }
            self._groups.append(group)
            self._save()
            return dict(group)

    async def rename_group(self, group_id: str, name: str) -> dict[str, Any] | None:
        """Rename; None when the group is unknown."""
        name = validate_group_name(name)
        async with self._lock:
            group = next((g for g in self._groups if g["group_id"] == group_id), None)
            if group is None:
                return None
            if self._name_taken(name, except_id=group_id):
                raise DuplicateGroupNameError(f"A global group named '{name}' already exists")
            group["name"] = name
            self._save()
            return dict(group)

    async def delete_group(self, group_id: str) -> bool:
        async with self._lock:
            remaining = [g for g in self._groups if g["group_id"] != group_id]
            if len(remaining) == len(self._groups):
                return False
            self._groups = remaining
            self._save()
            return True

    async def reorder_groups(self, group_ids: list[str]) -> None:
        """Apply a new order; ids must equal the current set exactly."""
        async with self._lock:
            if len(group_ids) != len(set(group_ids)) or set(group_ids) != self.group_ids():
                raise GroupIdsMismatchError("group_ids must match the current set of global groups")
            by_id = {g["group_id"]: g for g in self._groups}
            self._groups = [by_id[gid] for gid in group_ids]
            self._save()
