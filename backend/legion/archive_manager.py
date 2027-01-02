"""
ArchiveManager - Archives minion session data before disposal.

Responsibilities:
- Copy session files (messages.jsonl, state.json) to archive directory
- Create disposal_metadata.json with context
- Support later analysis and debugging of disposed minions
"""

import asyncio
import json
import logging
import mimetypes
import os
import shutil
import threading
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING

from backend.archive_io import run_archive_io
from backend.history_distiller import distill_session_history
from backend.message_history_reader import (
    FileMessageHistoryReader,
    WindowBudget,
    read_history_payload,
)
from backend.models.archive_models import ArchiveResult, DisposalMetadata
from backend.proxy_events_reader import MAX_LIMIT, read_events
from backend.task_utils import task_done_log_exception
from shared.logging_config import get_logger

if TYPE_CHECKING:
    from backend.legion_system import LegionSystem

# Get specialized logger for archive operations
archive_logger = get_logger('archive', category='ARCHIVE')
_COPY_CHUNK_BYTES = 8 * 1024 * 1024
_COPY_SYNC_BYTES = 16 * 1024 * 1024


class _SnapshotCancelledError(Exception):
    """Raised inside the worker thread when the awaiting snapshot was cancelled."""


logger = logging.getLogger(__name__)


_SCRUB_KEYS = {"secret_fetch_token"}
_RUNTIME_KEYS = {
    "is_processing",
    "latest_message",
    "latest_message_type",
    "latest_message_time",
    "claude_code_session_id",
}


def scrub_state_for_archive(state: dict) -> dict:
    """Return a copy of state with sensitive and runtime-only keys removed."""
    out = {k: v for k, v in state.items() if k not in _SCRUB_KEYS}
    for k in _RUNTIME_KEYS:
        out.pop(k, None)
    err = out.pop("error_message", None)
    if err:
        out["error_summary"] = (err[:200] + "…") if len(err) > 200 else err
    return out


# Issue #1464: virtual archive log name for the merged access/litellm event stream.
EVENTS_LOG_NAME = "events"
_PROXY_LOG_NAMES = ("access.log", "dns.log", "socks5.log", "dropped.log", "litellm.log")


def _safe_child_path(parent_dir: Path, filename: str) -> Path | None:
    """Resolve filename as a basename-only child of parent_dir, rejecting traversal.

    filename is free-text from the client (unlike _PROXY_LOG_NAMES, which is a
    fixed allowlist). Rejects anything containing path separators or "..", and
    as a second line of defense also rejects any resolved path that would
    escape parent_dir (covers bare ".." — Path("..").name == ".." so the
    basename-equality check alone doesn't catch it).
    """
    if not filename or filename in (".", "..") or Path(filename).name != filename:
        return None
    candidate = parent_dir / filename
    try:
        resolved_parent = parent_dir.resolve()
        resolved_candidate = candidate.resolve()
    except (OSError, ValueError):
        # ValueError covers e.g. embedded null bytes, which raise instead of
        # just failing an OSError-style filesystem check.
        return None
    if not resolved_candidate.is_relative_to(resolved_parent):
        return None
    return candidate


@dataclass
class SnapshotContext:
    """Describes what to include in an archive snapshot."""
    session_id: str
    legion_id: str | None
    auto_memory_directory: Path | None
    docker_enabled: bool
    proxy_enabled: bool
    is_reset: bool
    will_be_deleted: bool


class ArchiveManager:
    """Manages archiving of disposed minion session data."""

    def __init__(self, system: 'LegionSystem'):
        """
        Initialize ArchiveManager with LegionSystem.

        Args:
            system: LegionSystem instance for accessing session coordinator
        """
        self.system = system
        self._archives_dir: Path | None = None

    @property
    def archives_dir(self) -> Path:
        """Get the archives directory, creating if needed."""
        if self._archives_dir is None:
            data_dir = self.system.session_port.session_manager.data_dir
            self._archives_dir = data_dir / "archives" / "minions"
            self._archives_dir.mkdir(parents=True, exist_ok=True)
        return self._archives_dir

    # ------------------------------------------------------------------
    # Unified snapshot helper (issue #1244)
    # ------------------------------------------------------------------

    async def snapshot_artifacts(
        self,
        session_dir: Path,
        archive_dir: Path,
        ctx: SnapshotContext,
    ) -> list[str]:
        """Copy the unified artifact set into archive_dir.

        Returns list of artifact name tokens archived (for telemetry).
        archive_dir is created by the caller before this method is invoked.

        The copying runs on the archive thread pool (issue #2312) so a large messages.jsonl
        does not block the event loop. If the awaiting task is cancelled, the worker is told
        to stop, awaited to a halt, and ``archive_dir`` (exclusive to this snapshot) is removed,
        so no partial archive is left behind.
        """
        cancel = threading.Event()
        job = asyncio.ensure_future(
            run_archive_io(self._snapshot_artifacts_sync, session_dir, archive_dir, ctx, cancel)
        )
        try:
            return await asyncio.shield(job)
        except asyncio.CancelledError:
            cancel.set()
            # Shielded so a second cancel cannot skip the cleanup.
            await asyncio.shield(asyncio.ensure_future(self._discard_cancelled(job, archive_dir)))
            raise

    @staticmethod
    async def _discard_cancelled(job: "asyncio.Future", archive_dir: Path) -> None:
        # The worker cannot be interrupted; it checks the cancel flag between chunks/artifacts.
        await asyncio.wait({job})
        if not job.cancelled():
            job.exception()  # mark retrieved: the worker's cancel error is expected
        await asyncio.to_thread(shutil.rmtree, archive_dir, True)

    def _snapshot_artifacts_sync(
        self,
        session_dir: Path,
        archive_dir: Path,
        ctx: SnapshotContext,
        cancel: threading.Event,
    ) -> list[str]:
        archived: list[str] = []

        def check() -> None:
            if cancel.is_set():
                raise _SnapshotCancelledError

        # Always-archive artifacts
        check()
        self._copy_if_exists(session_dir / "messages.jsonl", archive_dir, archived, cancel)
        check()
        self._scrub_and_copy_state(session_dir, archive_dir, archived)
        check()
        self._copy_if_exists(session_dir / "queue.jsonl", archive_dir, archived, cancel)
        check()
        self._copy_dir_if_exists(session_dir / "resources", archive_dir, archived)
        check()
        self._copy_dir_if_exists(session_dir / "attachments", archive_dir, archived)

        # Disposal-only artifacts
        if not ctx.is_reset:
            check()
            self._copy_dir_if_exists(session_dir / "history", archive_dir, archived)

            check()
            if ctx.auto_memory_directory is not None:
                self._copy_external_memory(
                    ctx.auto_memory_directory, session_dir, archive_dir, archived
                )
            else:
                self._copy_dir_if_exists(session_dir / "memory", archive_dir, archived)

            check()
            if ctx.legion_id:
                self._copy_legion_schedules(ctx.legion_id, archive_dir, archived)

        # Proxy logs — both disposal and reset (decision #11)
        check()
        if ctx.proxy_enabled:
            self._copy_proxy_logs(session_dir, archive_dir, archived)

        return archived

    def _copy_if_exists(
        self,
        src: Path,
        dst_dir: Path,
        archived: list[str],
        cancel: threading.Event | None = None,
    ) -> None:
        if not src.exists():
            return
        # Copy to a temp name and rename, so the final name only ever holds a complete file.
        # Chunked so a cancellation request stops a large copy within one chunk.
        dst = dst_dir / src.name
        tmp = dst_dir / f".{src.name}.tmp"
        try:
            with open(src, "rb") as fsrc, open(tmp, "wb") as fdst:
                unsynced = 0
                while chunk := fsrc.read(_COPY_CHUNK_BYTES):
                    if cancel is not None and cancel.is_set():
                        raise _SnapshotCancelledError
                    fdst.write(chunk)
                    unsynced += len(chunk)
                    if unsynced >= _COPY_SYNC_BYTES:
                        # Bound the dirty pages a big copy queues up, so the filesystem
                        # journal stays responsive for the loop's small synchronous I/O.
                        fdst.flush()
                        os.fdatasync(fdst.fileno())
                        unsynced = 0
            shutil.copystat(src, tmp)
            os.replace(tmp, dst)
        finally:
            tmp.unlink(missing_ok=True)
        archived.append(src.name)

    def _scrub_and_copy_state(
        self, session_dir: Path, archive_dir: Path, archived: list[str]
    ) -> None:
        state_file = session_dir / "state.json"
        if not state_file.exists():
            return
        try:
            state = json.loads(state_file.read_text(encoding="utf-8"))
            scrubbed = scrub_state_for_archive(state)
            (archive_dir / "state.json").write_text(
                json.dumps(scrubbed, indent=2, ensure_ascii=False),
                encoding="utf-8",
            )
            archived.append("state.json")
        except Exception:
            logger.exception("Failed to scrub/copy state.json for archive")

    def _copy_dir_if_exists(self, src: Path, dst_dir: Path, archived: list[str]) -> None:
        if src.is_dir():
            shutil.copytree(src, dst_dir / src.name)
            archived.append(f"{src.name}/")

    def _copy_external_memory(
        self,
        custom_dir: Path,
        session_dir: Path,
        archive_dir: Path,
        archived: list[str],
    ) -> None:
        """Copy out-of-tree memory dir into archive_dir/memory_external/."""
        try:
            resolved_custom = custom_dir.resolve()
            resolved_session = session_dir.resolve()
            if resolved_custom.is_relative_to(resolved_session):
                # In-tree — handled by normal _copy_dir_if_exists on memory/
                self._copy_dir_if_exists(custom_dir, archive_dir, archived)
                return
            if custom_dir.is_dir():
                shutil.copytree(custom_dir, archive_dir / "memory_external")
                archived.append("memory_external/")
        except Exception:
            logger.exception("Failed to copy external memory for archive")

    def _copy_proxy_logs(
        self, session_dir: Path, archive_dir: Path, archived: list[str]
    ) -> None:
        proxy_src = session_dir / "docker_claude_data" / "proxy"
        if not proxy_src.is_dir():
            return
        proxy_dst = archive_dir / "proxy"
        any_copied = False
        for name in _PROXY_LOG_NAMES:
            src = proxy_src / name
            if src.exists():
                proxy_dst.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, proxy_dst / name)
                any_copied = True
        if any_copied:
            archived.append("proxy/")

    def _copy_legion_schedules(
        self, legion_id: str, archive_dir: Path, archived: list[str]
    ) -> None:
        data_dir = self.system.session_port.session_manager.data_dir
        legion_dir = data_dir / "legions" / legion_id
        for fname in ("schedules.json", "schedule_history.jsonl", "schedule_metrics.json"):
            src = legion_dir / fname
            if src.exists():
                shutil.copy2(src, archive_dir / fname)
                archived.append(fname)

    async def archive_minion(
        self,
        minion_id: str,
        reason: str,
        parent_overseer_id: str | None,
        parent_overseer_name: str | None,
        descendants_count: int = 0,
        will_be_deleted: bool = False
    ) -> ArchiveResult:
        """
        Archive a minion's session data before disposal.

        Creates an archive at:
        data/archives/minions/{session_id}/{timestamp}/
            - messages.jsonl (copy of session messages)
            - state.json (copy of session state)
            - disposal_metadata.json (disposal context)

        Args:
            minion_id: Session ID of the minion being disposed
            reason: Reason for disposal (e.g., "parent_initiated")
            parent_overseer_id: Parent who initiated disposal
            parent_overseer_name: Captured parent name
            descendants_count: Number of descendants disposed in cascade
            will_be_deleted: If True, session will be deleted after archive (affects final_state)

        Returns:
            ArchiveResult with success status and archive path
        """
        try:
            # Get minion session info
            session_info = await self.system.session_port.session_manager.get_session_info(
                minion_id
            )
            if not session_info:
                return ArchiveResult(
                    success=False,
                    archive_path=None,
                    minion_id=minion_id,
                    minion_name="unknown",
                    error_message=f"Session {minion_id} not found"
                )

            # Create archive directory with timestamp
            timestamp = datetime.now(UTC).strftime("%Y%m%d_%H%M%S_%f")
            archive_dir = self.archives_dir / minion_id / timestamp
            archive_dir.mkdir(parents=True, exist_ok=True)

            # Get source session directory
            session_dir = self.system.session_port.session_manager.sessions_dir / minion_id

            # Build snapshot context from session config
            cfg = session_info.config or {}
            auto_mem_raw = cfg.get("auto_memory_directory")
            auto_mem_dir: Path | None = Path(auto_mem_raw) if auto_mem_raw else None
            ctx = SnapshotContext(
                session_id=minion_id,
                legion_id=session_info.project_id or None,
                auto_memory_directory=auto_mem_dir,
                docker_enabled=bool(cfg.get("docker_enabled", False)),
                proxy_enabled=bool(cfg.get("docker_proxy_enabled", False)),
                is_reset=False,
                will_be_deleted=will_be_deleted,
            )
            files_archived = await self.snapshot_artifacts(session_dir, archive_dir, ctx)

            # Create disposal metadata
            # Use "deleted" as final_state if session will be deleted after archive
            final_state = "deleted" if will_be_deleted else session_info.state.value
            metadata = DisposalMetadata(
                disposed_at=datetime.now(UTC).timestamp(),
                reason=reason,
                parent_overseer_id=parent_overseer_id,
                parent_overseer_name=parent_overseer_name,
                legion_id=session_info.project_id or "",
                final_state=final_state,
                minion_id=minion_id,
                minion_name=session_info.name or "unknown",
                minion_role=session_info.role,
                overseer_level=session_info.overseer_level or 0,
                child_minion_ids=list(session_info.child_minion_ids or []),
                descendants_count=descendants_count
            )

            # Write disposal_metadata.json
            metadata_file = archive_dir / "disposal_metadata.json"
            with open(metadata_file, 'w', encoding='utf-8') as f:
                json.dump(metadata.to_dict(), f, indent=2, ensure_ascii=False)
            files_archived.append("disposal_metadata.json")

            archive_logger.info(
                f"Archived minion {session_info.name} ({minion_id}) to {archive_dir}"
            )

            # Fire-and-forget distillation — writes a final entry into archive_dir/history/.
            # The live history/ was already copied by snapshot_artifacts (disposal path).
            # Issue #710: Skip distillation when history distillation is disabled
            if cfg.get("history_distillation_enabled", True):
                archived_messages = archive_dir / "messages.jsonl"
                if archived_messages.exists():
                    history_dir = archive_dir / "history"
                    history_dir.mkdir(exist_ok=True)
                    history_output = history_dir / f"{timestamp}_disposal.md"
                    archive_ts = datetime.now(UTC).isoformat()
                    t = asyncio.create_task(
                        distill_session_history(archived_messages, history_output, minion_id, archive_ts)
                    )
                    t.add_done_callback(task_done_log_exception)
                    archive_logger.debug(f"Launched history distillation for minion {minion_id}")

            return ArchiveResult(
                success=True,
                archive_path=str(archive_dir),
                minion_id=minion_id,
                minion_name=session_info.name or "unknown",
                files_archived=files_archived
            )

        except Exception as e:
            error_msg = f"Failed to archive minion {minion_id}: {e}"
            logger.error(error_msg)
            archive_logger.error(error_msg)
            return ArchiveResult(
                success=False,
                archive_path=None,
                minion_id=minion_id,
                minion_name="unknown",
                error_message=str(e)
            )

    async def get_archive_info(self, minion_id: str) -> list[dict]:
        """
        Get list of archives for a minion.

        Args:
            minion_id: Session ID of the minion

        Returns:
            List of archive info dicts with timestamp and path
        """
        archives = []
        minion_archive_dir = self.archives_dir / minion_id

        if not minion_archive_dir.exists():
            return archives

        for archive_dir in sorted(minion_archive_dir.iterdir()):
            if archive_dir.is_dir():
                metadata_file = archive_dir / "disposal_metadata.json"
                metadata = None
                if metadata_file.exists():
                    with open(metadata_file, encoding='utf-8') as f:
                        metadata = json.load(f)

                archives.append({
                    "timestamp": archive_dir.name,
                    "path": str(archive_dir),
                    "metadata": metadata
                })

        return archives

    async def get_archives(self, session_id: str) -> list[dict]:
        """
        List all archives for a session with summary info.

        Args:
            session_id: Session ID to list archives for

        Returns:
            List of archive summaries with archive_id, timestamp, reason, messages_count
        """
        archives = []
        session_archive_dir = self.archives_dir / session_id

        if not session_archive_dir.exists():
            return archives

        for archive_dir in sorted(session_archive_dir.iterdir()):
            if not archive_dir.is_dir():
                continue

            archive_id = archive_dir.name
            reason = None
            disposed_at = None

            # Read disposal metadata
            metadata_file = archive_dir / "disposal_metadata.json"
            if metadata_file.exists():
                try:
                    with open(metadata_file, encoding='utf-8') as f:
                        metadata = json.load(f)
                    reason = metadata.get("reason")
                    disposed_at = metadata.get("disposed_at")
                except (json.JSONDecodeError, OSError):
                    pass

            # Count messages
            messages_count = 0
            messages_file = archive_dir / "messages.jsonl"
            if messages_file.exists():
                try:
                    with open(messages_file, encoding='utf-8') as f:
                        for line in f:
                            if line.strip():
                                messages_count += 1
                except OSError:
                    pass

            archives.append({
                "archive_id": archive_id,
                "timestamp": archive_id,
                "reason": reason,
                "disposed_at": disposed_at,
                "messages_count": messages_count,
            })

        return archives

    def archive_names(self, session_id: str) -> list[str]:
        """Archive directory names of a session, ascending (names are UTC timestamps). A directory
        listing only: no file is opened (issue #2548). Blocking, call from a worker thread."""
        try:
            return sorted(
                e.name for e in os.scandir(self.archives_dir / session_id) if e.is_dir()
            )
        except (FileNotFoundError, NotADirectoryError):
            return []

    def archive_run_info(self, session_id: str, archive_id: str) -> dict:
        """Cheap facts about one archive for the run list (issue #2548): ``reason`` and
        ``disposed_at`` of ``disposal_metadata.json``, ``finished_turn_count`` of ``state.json``
        (turns that reached a result; not read from ``messages.jsonl``), ``has_messages``. Never
        raises: unreadable files read as absent. Blocking, call from a worker thread."""
        d = self.archives_dir / session_id / archive_id
        info: dict = {"reason": None, "disposed_at": None, "finished_turns": None, "has_messages": False}

        def _json(name: str) -> dict:
            try:
                with open(d / name, encoding="utf-8") as f:
                    data = json.load(f)
                return data if isinstance(data, dict) else {}
            except (OSError, ValueError):
                return {}

        meta = _json("disposal_metadata.json")
        info["reason"] = meta.get("reason")
        info["disposed_at"] = meta.get("disposed_at")
        count = _json("state.json").get("finished_turn_count")
        info["finished_turns"] = count if isinstance(count, int) and count >= 0 else None
        try:
            info["has_messages"] = (d / "messages.jsonl").stat().st_size > 0
        except OSError:
            info["has_messages"] = False
        return info

    async def get_archive_messages(
        self, session_id: str, archive_id: str, offset: int = 0, limit: int | None = 50
    ) -> dict:
        """
        Read paginated messages from an archive's messages.jsonl.

        Args:
            session_id: Session ID
            archive_id: Archive timestamp directory name
            offset: Start index
            limit: Max messages to return (None for all)

        Returns:
            Dict with messages list, total count, offset, has_more
        """
        archive_dir = self.archives_dir / session_id / archive_id
        messages_file = archive_dir / "messages.jsonl"

        if not messages_file.exists():
            return {"messages": [], "total_count": 0, "offset": offset, "has_more": False}

        messages = []
        total_count = 0

        try:
            with open(messages_file, encoding='utf-8') as f:
                lines = f.readlines()

            total_count = sum(1 for line in lines if line.strip())
            start_idx = offset
            end_idx = start_idx + limit if limit else None
            selected_lines = lines[start_idx:end_idx]

            for line in selected_lines:
                line = line.strip()
                if line:
                    try:
                        messages.append(json.loads(line))
                    except json.JSONDecodeError:
                        pass
        except OSError as e:
            archive_logger.error(f"Failed to read archive messages: {e}")

        return {
            "messages": messages,
            "total_count": total_count,
            "offset": offset,
            "has_more": (offset + len(messages)) < total_count,
        }

    def archive_messages_path(self, session_id: str, archive_id: str):
        """Path of an archive's messages.jsonl (issue #2030 history index)."""
        for part in (session_id, archive_id):
            if not part or part != Path(part).name or part in (".", ".."):
                raise ValueError("invalid archive path component")
        return self.archives_dir / session_id / archive_id / "messages.jsonl"

    async def get_archive_window(
        self, session_id: str, archive_id: str, *, before: str | None, budget: WindowBudget
    ) -> dict:
        """Tail window / ``before`` page of an archive's messages.jsonl (issue #2030).

        Same reader as live sessions. A missing archive yields an empty window.
        """
        messages_file = self.archives_dir / session_id / archive_id / "messages.jsonl"
        return await read_history_payload(
            FileMessageHistoryReader(
                messages_file, label=f"{session_id}/{archive_id}", strict_legacy=False
            ),
            before=before, budget=budget,
        )

    async def get_archive_state(self, session_id: str, archive_id: str) -> dict | None:
        """
        Read state.json and disposal_metadata.json from an archive.

        Args:
            session_id: Session ID
            archive_id: Archive timestamp directory name

        Returns:
            Dict with state and metadata, or None if archive not found
        """
        archive_dir = self.archives_dir / session_id / archive_id
        if not archive_dir.exists():
            return None

        result = {"state": None, "metadata": None}

        state_file = archive_dir / "state.json"
        if state_file.exists():
            try:
                with open(state_file, encoding='utf-8') as f:
                    result["state"] = json.load(f)
            except (json.JSONDecodeError, OSError):
                pass

        metadata_file = archive_dir / "disposal_metadata.json"
        if metadata_file.exists():
            try:
                with open(metadata_file, encoding='utf-8') as f:
                    result["metadata"] = json.load(f)
            except (json.JSONDecodeError, OSError):
                pass

        return result

    async def get_archive_resources(
        self, session_id: str, archive_id: str
    ) -> list[dict]:
        """
        Read resource metadata from an archive's resources/resources.jsonl.

        Args:
            session_id: Session ID
            archive_id: Archive timestamp directory name

        Returns:
            List of resource metadata dicts (filtered, sorted by timestamp)
        """
        archive_dir = self.archives_dir / session_id / archive_id
        resources_file = archive_dir / "resources" / "resources.jsonl"

        if not resources_file.exists():
            return []

        resources = []
        removed_ids: set[str] = set()

        try:
            with open(resources_file, encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if line:
                        try:
                            entry = json.loads(line)
                            if entry.get("type") == "remove":
                                removed_ids.add(entry.get("resource_id", ""))
                            else:
                                resources.append(entry)
                        except json.JSONDecodeError:
                            pass
        except OSError as e:
            archive_logger.error(f"Failed to read archive resources: {e}")

        if removed_ids:
            resources = [r for r in resources if r.get("resource_id") not in removed_ids]

        resources.sort(key=lambda x: x.get("timestamp", 0))
        return resources

    async def get_archive_resource_file(
        self, session_id: str, archive_id: str, resource_id: str
    ) -> bytes | None:
        """
        Read a resource binary file from an archive.

        Args:
            session_id: Session ID
            archive_id: Archive timestamp directory name
            resource_id: Resource identifier

        Returns:
            Raw file bytes or None if not found
        """
        archive_dir = self.archives_dir / session_id / archive_id
        resource_path = archive_dir / "resources" / f"{resource_id}.bin"

        if not resource_path.exists():
            return None

        try:
            with open(resource_path, "rb") as f:
                return f.read()
        except OSError as e:
            archive_logger.error(f"Failed to read archive resource file: {e}")
            return None

    async def get_archive_queue(
        self, session_id: str, archive_id: str
    ) -> list[dict]:
        """Read queue.jsonl from an archive, returning parsed records."""
        archive_dir = self.archives_dir / session_id / archive_id
        queue_file = archive_dir / "queue.jsonl"
        if not queue_file.exists():
            return []
        records: list[dict] = []
        try:
            with open(queue_file, encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if line:
                        try:
                            records.append(json.loads(line))
                        except json.JSONDecodeError:
                            pass
        except OSError as e:
            archive_logger.error(f"Failed to read archive queue: {e}")
        return records

    async def get_archive_proxy_logs(
        self, session_id: str, archive_id: str
    ) -> list[dict]:
        """List archived proxy log files with size and line count.

        Returns list of {name, size_bytes, line_count} for each log present.
        """
        archive_dir = self.archives_dir / session_id / archive_id
        proxy_dir = archive_dir / "proxy"
        if not proxy_dir.is_dir():
            return []
        result: list[dict] = []
        for name in _PROXY_LOG_NAMES:
            log_file = proxy_dir / name
            if not log_file.exists():
                continue
            try:
                content = log_file.read_bytes()
                line_count = content.count(b"\n")
                result.append({
                    "name": name,
                    "size_bytes": len(content),
                    "line_count": line_count,
                })
            except OSError as e:
                archive_logger.error(f"Failed to stat proxy log {name}: {e}")
        return result

    async def get_archive_history(
        self, session_id: str, archive_id: str
    ) -> list[dict]:
        """List history .md files in an archive, returning {name, size_bytes, mtime}."""
        archive_dir = self.archives_dir / session_id / archive_id
        history_dir = archive_dir / "history"
        if not history_dir.is_dir():
            return []
        entries: list[dict] = []
        for md_file in sorted(history_dir.glob("*.md")):
            try:
                stat = md_file.stat()
                entries.append({
                    "name": md_file.name,
                    "size_bytes": stat.st_size,
                    "mtime": stat.st_mtime,
                })
            except OSError:
                pass
        return entries

    async def get_archive_schedules(
        self, session_id: str, archive_id: str
    ) -> dict:
        """Read archived schedules.json and schedule_history.jsonl from an archive.

        The source files are legion-wide (copied verbatim by _copy_legion_schedules),
        so results are filtered down to this minion's own schedules — otherwise a
        minion's archive would show every other minion's schedules in the same legion.

        Returns {schedules: list, history: list}.
        """
        archive_dir = self.archives_dir / session_id / archive_id
        all_schedules: list = []
        all_history: list = []

        sched_file = archive_dir / "schedules.json"
        if sched_file.exists():
            try:
                all_schedules = json.loads(sched_file.read_text(encoding="utf-8"))
            except (json.JSONDecodeError, OSError) as e:
                archive_logger.error(f"Failed to read archived schedules: {e}")

        hist_file = archive_dir / "schedule_history.jsonl"
        if hist_file.exists():
            try:
                with open(hist_file, encoding="utf-8") as f:
                    for line in f:
                        line = line.strip()
                        if line:
                            try:
                                all_history.append(json.loads(line))
                            except json.JSONDecodeError:
                                pass
            except OSError as e:
                archive_logger.error(f"Failed to read archived schedule history: {e}")

        schedules = [
            s for s in all_schedules
            if s.get("minion_id") == session_id or s.get("ephemeral_agent_id") == session_id
        ]
        own_schedule_ids = {s.get("schedule_id") for s in schedules}
        history = [h for h in all_history if h.get("schedule_id") in own_schedule_ids]

        return {"schedules": schedules, "history": history}

    async def get_archive_attachments(
        self, session_id: str, archive_id: str
    ) -> list[dict]:
        """List files in archived attachments/ directory.

        Returns list of {name, size_bytes} for each file present.
        """
        archive_dir = self.archives_dir / session_id / archive_id
        att_dir = archive_dir / "attachments"
        if not att_dir.is_dir():
            return []
        entries: list[dict] = []
        for att_file in sorted(att_dir.iterdir()):
            if att_file.is_file():
                try:
                    entries.append({
                        "name": att_file.name,
                        "size_bytes": att_file.stat().st_size,
                    })
                except OSError:
                    pass
        return entries

    async def archive_exists(self, session_id: str, archive_id: str) -> bool:
        """Check whether an archive directory exists.

        Distinct from "artifact not captured for this archive" (e.g. proxy
        wasn't enabled) — that case returns 200-empty from the listing/content
        methods above. This check is for the archive itself being invalid
        (bad session_id/archive_id), which routes should 404 on.
        """
        return (self.archives_dir / session_id / archive_id).exists()

    async def get_archive_proxy_log_content(
        self,
        session_id: str,
        archive_id: str,
        log_name: str,
        offset: int = 0,
        limit: int = 100,
        from_end: bool = False,
    ) -> dict:
        """Read a chunk of lines from an archived proxy log file.

        log_name is validated against the fixed _PROXY_LOG_NAMES allowlist
        (not a free-text filename, so no path-traversal surface) — raises
        ValueError for anything else. from_end=True returns the last `limit`
        lines (for the initial tail chunk); from_end=False paginates forward
        from `offset` (for the head chunk + "load more").

        Returns {"lines": [...], "total_lines": N, "start_line": N, "end_line": N}.
        An uncaptured/missing log file returns an empty-but-valid result, not None.
        """
        if log_name != EVENTS_LOG_NAME and log_name not in _PROXY_LOG_NAMES:
            raise ValueError(f"Invalid proxy log name: {log_name!r}")

        archive_dir = self.archives_dir / session_id / archive_id
        empty = {"lines": [], "total_lines": 0, "start_line": 0, "end_line": 0}
        if log_name == EVENTS_LOG_NAME:
            # Issue #1464: the merged v2 stream (access.log + litellm.log), at most the
            # newest MAX_LIMIT normalized entries, one JSON object per line.
            merged = read_events(archive_dir / "proxy", MAX_LIMIT, count_total=False)
            lines = [json.dumps(entry, separators=(",", ":")) for entry in merged["entries"]]
        else:
            log_file = archive_dir / "proxy" / log_name
            if not log_file.exists():
                return empty
            try:
                lines = log_file.read_text(encoding="utf-8", errors="replace").splitlines()
            except OSError as e:
                archive_logger.error(f"Failed to read proxy log {log_name}: {e}")
                return empty

        total_lines = len(lines)
        if from_end:
            start_line = max(0, total_lines - limit)
            selected = lines[start_line:]
        else:
            start_line = max(0, offset)
            selected = lines[start_line : start_line + limit]
        end_line = start_line + len(selected)

        return {
            "lines": selected,
            "total_lines": total_lines,
            "start_line": start_line,
            "end_line": end_line,
        }

    async def get_archive_history_content(
        self, session_id: str, archive_id: str, filename: str
    ) -> str | None:
        """Read raw markdown text for an archived history file.

        filename is free-text from the client — validated as a basename-only
        child of archive_dir/history/ via _safe_child_path (path-traversal
        protection here is load-bearing, not a convenience check).

        Returns None if filename is invalid, outside history/, or missing.
        """
        archive_dir = self.archives_dir / session_id / archive_id
        history_dir = archive_dir / "history"
        safe_path = _safe_child_path(history_dir, filename)
        if safe_path is None or not safe_path.is_file():
            return None
        try:
            return safe_path.read_text(encoding="utf-8")
        except OSError as e:
            archive_logger.error(f"Failed to read archive history file {filename}: {e}")
            return None

    async def get_archive_attachment_file(
        self, session_id: str, archive_id: str, filename: str
    ) -> tuple[bytes, str] | None:
        """Read raw bytes + guessed content type for an archived attachment file.

        filename is free-text from the client — validated as a basename-only
        child of archive_dir/attachments/ via _safe_child_path (this serves
        arbitrary user-uploaded filenames; path traversal here is a real
        attack surface, not a convenience check).

        Returns None if filename is invalid, outside attachments/, or missing.
        """
        archive_dir = self.archives_dir / session_id / archive_id
        att_dir = archive_dir / "attachments"
        safe_path = _safe_child_path(att_dir, filename)
        if safe_path is None or not safe_path.is_file():
            return None
        try:
            content = safe_path.read_bytes()
        except OSError as e:
            archive_logger.error(f"Failed to read archive attachment {filename}: {e}")
            return None
        content_type, _ = mimetypes.guess_type(safe_path.name)
        return content, content_type or "application/octet-stream"

    async def list_project_deleted_agents(self, project_id: str) -> list[dict]:
        """
        List deleted agents for a project by scanning archives.

        Filters for agents whose session no longer exists in active sessions
        (excluding reset snapshots whose sessions still exist).

        Args:
            project_id: Project/legion ID

        Returns:
            List of deleted agent summaries with agent_id, name, role,
            archive_count, last_archived_at
        """
        if not self.archives_dir.exists():
            return []

        # Get active session IDs to exclude reset snapshots
        # But include ephemeral sessions (they persist but should appear here)
        active_session_ids = set()
        ephemeral_session_ids = set()
        session_manager = self.system.session_port.session_manager
        sessions_dir = session_manager.sessions_dir
        if sessions_dir.exists():
            for session_dir in sessions_dir.iterdir():
                if session_dir.is_dir():
                    active_session_ids.add(session_dir.name)
                    # Check if this session is ephemeral
                    session_info = session_manager._active_sessions.get(session_dir.name)
                    if session_info and session_info.is_ephemeral:
                        ephemeral_session_ids.add(session_dir.name)

        agents: dict[str, dict] = {}

        for minion_dir in self.archives_dir.iterdir():
            if not minion_dir.is_dir():
                continue

            session_id = minion_dir.name

            # Skip sessions that still exist (reset snapshots) — but include ephemeral
            if session_id in active_session_ids and session_id not in ephemeral_session_ids:
                continue

            # Scan archive timestamps for this minion
            for archive_dir in sorted(minion_dir.iterdir()):
                if not archive_dir.is_dir():
                    continue

                metadata_file = archive_dir / "disposal_metadata.json"
                if not metadata_file.exists():
                    continue

                try:
                    with open(metadata_file, encoding='utf-8') as f:
                        metadata = json.load(f)
                except (json.JSONDecodeError, OSError):
                    continue

                # Filter by project/legion ID
                if metadata.get("legion_id") != project_id:
                    continue

                if session_id not in agents:
                    agents[session_id] = {
                        "agent_id": session_id,
                        "name": metadata.get("minion_name", "unknown"),
                        "role": metadata.get("minion_role"),
                        "archive_count": 0,
                        "last_archived_at": None,
                    }

                agents[session_id]["archive_count"] += 1
                # Update role if not yet set (e.g. first archive was a reset with None role)
                if not agents[session_id]["role"] and metadata.get("minion_role"):
                    agents[session_id]["role"] = metadata["minion_role"]
                # Fallback: read role from state.json if still missing
                if not agents[session_id]["role"]:
                    state_file = archive_dir / "state.json"
                    if state_file.exists():
                        try:
                            with open(state_file, encoding='utf-8') as sf:
                                state = json.load(sf)
                            if state.get("role"):
                                agents[session_id]["role"] = state["role"]
                        except (json.JSONDecodeError, OSError):
                            pass
                disposed_at = metadata.get("disposed_at")
                current_last = agents[session_id]["last_archived_at"]
                if disposed_at and (current_last is None or disposed_at > current_last):
                    agents[session_id]["last_archived_at"] = disposed_at

        return list(agents.values())

    async def erase_history(self, session_id: str) -> bool:
        """Delete all distilled history .md files for a session."""
        sessions_dir = self.system.session_port.session_manager.sessions_dir
        history_dir = sessions_dir / session_id / "history"
        if not history_dir.exists():
            return False
        try:
            shutil.rmtree(history_dir)
            archive_logger.info(f"Erased history for session {session_id}")
            return True
        except Exception as e:
            logger.error(f"Failed to erase history for {session_id}: {e}")
            return False

    async def erase_archives(self, session_id: str) -> bool:
        """Delete all archives for a session."""
        session_archive_dir = self.archives_dir / session_id
        if not session_archive_dir.exists():
            return False
        try:
            shutil.rmtree(session_archive_dir)
            archive_logger.info(f"Erased archives for session {session_id}")
            return True
        except Exception as e:
            logger.error(f"Failed to erase archives for {session_id}: {e}")
            return False

    async def check_history_archives_exist(self, session_id: str) -> dict:
        """Check if history and/or archives exist for a session."""
        sessions_dir = self.system.session_port.session_manager.sessions_dir
        history_dir = sessions_dir / session_id / "history"
        has_history = history_dir.exists() and any(history_dir.glob("*.md"))

        session_archive_dir = self.archives_dir / session_id
        has_archives = session_archive_dir.exists() and any(session_archive_dir.iterdir())

        return {"has_history": has_history, "has_archives": has_archives}
