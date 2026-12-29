"""Archived session identity for deleted sessions (issue #2660).

Analytics and Audit rows outlive their session. The last known name, parent and project of a
deleted session are read from its newest archive (``archives/minions/{id}/{timestamp}/``):
``state.json`` first, ``disposal_metadata.json`` as fallback. Only those two small files are
opened, never ``messages.jsonl``, and no content is logged.

Entries are cached per session and validated with one ``stat`` of the session's archive
directory (its mtime changes when an archive is added), so a request costs one stat per distinct
deleted session and file reads only on the first sight or after a new archive appeared.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import threading
from dataclasses import dataclass
from pathlib import Path

logger = logging.getLogger(__name__)

# Session ids are UUIDs; ids come from the database, so they are never joined into a path
# unless they match this shape (no separators, dots or NULs).
_SAFE_ID = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
_MAX_JSON_BYTES = 2 * 1024 * 1024


@dataclass(frozen=True)
class ArchivedIdentity:
    name: str
    parent_session_id: str | None
    project_id: str | None


def _read_json(path: Path) -> dict | None:
    try:
        if path.stat().st_size > _MAX_JSON_BYTES:
            return None
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _str_or_none(value) -> str | None:
    return value if isinstance(value, str) and value.strip() else None


def _identity_from_archive(archive_dir: Path) -> ArchivedIdentity | None:
    state = _read_json(archive_dir / "state.json") or {}
    meta: dict | None = None
    name = _str_or_none(state.get("name"))
    parent = _str_or_none(state.get("parent_overseer_id"))
    project = _str_or_none(state.get("project_id"))
    if name is None or parent is None or project is None:
        meta = _read_json(archive_dir / "disposal_metadata.json") or {}
        name = name or _str_or_none(meta.get("minion_name"))
        parent = parent or _str_or_none(meta.get("parent_overseer_id"))
        project = project or _str_or_none(meta.get("legion_id"))
    if name is None:
        return None
    return ArchivedIdentity(name=name, parent_session_id=parent, project_id=project)


class ArchiveNameIndex:
    """Lazy, per-session cached lookup of archived identities. Thread-safe."""

    def __init__(self, archives_dir: Path) -> None:
        self._dir = archives_dir
        # session_id -> (dir mtime_ns, identity or None)
        self._cache: dict[str, tuple[int, ArchivedIdentity | None]] = {}
        self._lock = threading.Lock()

    def _lookup(self, session_id: str) -> ArchivedIdentity | None:
        if not _SAFE_ID.match(session_id):
            return None
        session_dir = self._dir / session_id
        try:
            mtime = session_dir.stat().st_mtime_ns
        except OSError:
            with self._lock:
                self._cache.pop(session_id, None)
            return None
        with self._lock:
            cached = self._cache.get(session_id)
        if cached is not None and cached[0] == mtime:
            return cached[1]
        identity = None
        try:
            names = sorted(
                (e.name for e in os.scandir(session_dir) if e.is_dir()), reverse=True
            )
        except OSError:
            names = []
        newest_ok = False
        for i, archive_name in enumerate(names):  # newest timestamp first
            if not _SAFE_ID.match(archive_name):
                continue
            identity = _identity_from_archive(session_dir / archive_name)
            if identity is not None:
                newest_ok = i == 0
                break
        # Only a result read from the newest archive is cached: an archive directory that is
        # still being written (state.json not copied yet) does not change the session
        # directory's mtime when its files appear, so a fallback or empty result is re-read.
        if newest_ok:
            with self._lock:
                self._cache[session_id] = (mtime, identity)
        return identity

    def lookup_many(self, session_ids) -> dict[str, ArchivedIdentity]:
        """Blocking; call from a worker thread. Ids without a usable archive are omitted."""
        found: dict[str, ArchivedIdentity] = {}
        for sid in set(session_ids):
            if not sid:
                continue
            try:
                identity = self._lookup(sid)
            except Exception:
                logger.debug("archive identity lookup failed", exc_info=True)
                continue
            if identity is not None:
                found[sid] = identity
        return found

    async def alookup_many(self, session_ids) -> dict[str, ArchivedIdentity]:
        ids = [s for s in set(session_ids) if s]
        if not ids:
            return {}
        return await asyncio.to_thread(self.lookup_many, ids)


_INDEXES: dict[str, ArchiveNameIndex] = {}
_INDEXES_LOCK = threading.Lock()


def get_archive_name_index(data_dir: Path) -> ArchiveNameIndex:
    """One shared index per data directory."""
    archives_dir = Path(data_dir) / "archives" / "minions"
    key = str(archives_dir)
    with _INDEXES_LOCK:
        index = _INDEXES.get(key)
        if index is None:
            index = _INDEXES[key] = ArchiveNameIndex(archives_dir)
        return index
