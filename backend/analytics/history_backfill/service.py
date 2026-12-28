"""HistoryBackfillService: background rebuild of Portfolio lifecycle history (issue #2437).

Resource bounds (per run):
one worker, sessions strictly sequential; scan duty cycle 33% (``SCAN_THROTTLE`` = 2: sleep 2x the
busy time per 1 MiB batch); <= 500 rows per transaction (``MAX_CHUNK_STINTS`` stints) with a 50 ms
sleep after each commit; a pass over one session is a slice of ``SLICE_SECONDS`` wall or
``SLICE_BYTES`` scanned, then checkpoint and requeue at the tail; 0.5 s between sessions; the scan
runs in a worker thread and the event loop only awaits; shutdown / forced rebuild set a cancel event
honoured per batch. Memory: one 1 MiB batch + <= 500 pending rows + the session's lifecycle rows
around a chunk (cap 200k).
"""
from __future__ import annotations

import asyncio
import logging
import os
import threading
import time
from collections import deque
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

from ...message_history_reader import FileMessageHistoryReader
from ...models.messages import LegacyMessageFormatError
from . import store
from .compose import TooManyRowsError, apply_chunk
from .derive import Deriver, Stint, iter_units
from .store import COMPLETE, PENDING, RUNNING, UNREBUILDABLE, Coverage

logger = logging.getLogger(__name__)

SCAN_THROTTLE = 2.0
MAX_CHUNK_STINTS = 250
POST_COMMIT_SLEEP = 0.05
BETWEEN_SESSIONS_SLEEP = 0.5
SLICE_SECONDS = 20.0
SLICE_BYTES = 256 * 1024 * 1024
RECONCILE_INTERVAL = 600.0
_LIVE_STATES = frozenset({"starting", "paused"})


def _state_name(info: Any) -> str:
    state = getattr(info, "state", None)
    return str(getattr(state, "value", state))


class HistoryBackfillService:
    def __init__(
        self, db: Any, session_manager: Any, audit_writer: Any = None, *,
        clock: Callable[[], float] = time.time,
        monotonic: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        throttle: float = SCAN_THROTTLE, slice_seconds: float = SLICE_SECONDS,
        slice_bytes: int = SLICE_BYTES, reconcile_interval: float = RECONCILE_INTERVAL,
        retention_days: Callable[[], int] | None = None,
    ) -> None:
        self._retention_days = retention_days
        self._db = db
        self._sm = session_manager
        self._audit = audit_writer
        self._clock = clock
        self._mono = monotonic
        self._sleep = sleep
        self._throttle = throttle
        self._slice_seconds = slice_seconds
        self._slice_bytes = slice_bytes
        self._reconcile_interval = reconcile_interval
        self._todo: deque[str] = deque()
        self._status: dict[str, str] = {}  # tracked session -> stored status
        self._active: str | None = None
        self._cancel = threading.Event()  # shutdown
        self._slice_cancel = threading.Event()  # forced rebuild of the active session
        self._wake = asyncio.Event()
        self._task: asyncio.Task | None = None
        self._lock = asyncio.Lock()
        self.generation = 0
        self._running = False
        self._run_started = 0.0
        self._run_rows = 0
        self._run_bytes = 0
        self._run_done = 0
        self._run_unrebuildable = 0

    # -- lifecycle -----------------------------------------------------------------------------

    def start(self) -> None:
        if self._task is None:
            self._task = asyncio.ensure_future(self._run())

    async def stop(self) -> None:
        self._cancel.set()
        self._slice_cancel.set()
        task, self._task = self._task, None
        if task is not None:
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):
                pass

    # -- public state --------------------------------------------------------------------------

    @property
    def active_session_id(self) -> str | None:
        return self._active

    def history_rebuild(self) -> dict[str, Any]:
        pending = len(self._todo) + (1 if self._active else 0)
        total = len(self._status)
        return {
            "state": "running" if self._running else "idle",
            "sessions_total": total,
            "sessions_done": max(total - pending, 0),
            "sessions_unrebuildable": sum(1 for s in self._status.values() if s == UNREBUILDABLE),
            "generation": self.generation,
        }

    def prioritize(self, session_ids: list[str]) -> None:
        """Move sessions with incomplete history to the queue front (non-blocking, idempotent)."""
        sessions = self._sm._active_sessions
        front: list[str] = []
        for sid in session_ids:
            if sid not in sessions or sid == self._active:
                continue
            if self._status.get(sid) in (COMPLETE, UNREBUILDABLE):
                continue
            front.append(sid)
        if not front:
            return
        for sid in front:
            self._status.setdefault(sid, PENDING)
            if sid in self._todo:
                self._todo.remove(sid)
        for sid in reversed(front):
            self._todo.appendleft(sid)
        self._begin_run()
        self._wake.set()

    async def force(self, session_id: str, mode: str) -> None:
        """Forced rebuild: ``resume`` just requeues, ``full`` deletes only ``bf:`` rows first."""
        if session_id not in self._sm._active_sessions:
            raise KeyError(session_id)
        if mode == "full":
            if self._active == session_id:
                self._slice_cancel.set()
            async with self._lock:
                await store.delete_backfilled_rows(self._db, session_id)
                await store.save(self._db, Coverage(session_id, updated_at=self._clock()))
        elif self._active == session_id:
            return
        self._status[session_id] = PENDING
        if session_id in self._todo:
            self._todo.remove(session_id)
        self._todo.appendleft(session_id)
        self._begin_run()
        self._wake.set()

    # -- main loop -----------------------------------------------------------------------------

    async def _run(self) -> None:
        try:
            await self._reconcile(initial=True)
            while not self._cancel.is_set():
                while self._todo and not self._cancel.is_set():
                    await self._process_next()
                    await self._sleep(BETWEEN_SESSIONS_SLEEP)
                self._end_run()
                try:
                    await asyncio.wait_for(self._wake.wait(), self._reconcile_interval)
                except TimeoutError:
                    await self._reconcile()
                self._wake.clear()
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("history backfill worker stopped unexpectedly")

    def _begin_run(self) -> None:
        if not self._running:
            self._running = True
            self._run_started = self._mono()
            self._run_rows = self._run_bytes = self._run_done = self._run_unrebuildable = 0

    def _end_run(self) -> None:
        if not self._running:
            return
        self._running = False
        logger.info(
            "history backfill run: sessions_done=%d unrebuildable=%d rows=%d MiB=%.1f "
            "elapsed_s=%.1f", self._run_done, self._run_unrebuildable, self._run_rows,
            self._run_bytes / 1048576, self._mono() - self._run_started,
        )

    async def _reconcile(self, initial: bool = False) -> None:
        """Classify every session against the table; queue those needing work."""
        sessions = dict(self._sm._active_sessions)
        try:
            rows = await store.load_all(self._db)
        except Exception:
            logger.exception("history backfill: coverage table unreadable; skipping reconcile")
            return
        for sid in list(self._status):
            if sid not in sessions:
                self._status.pop(sid, None)
        for sid in sessions:
            if self._cancel.is_set():
                return
            cov = rows.get(sid)
            if sid == self._active or sid in self._todo:
                continue
            try:
                path = self._path(sid)
                history_id, size = await asyncio.to_thread(self._probe, path)
                why = store.needs_scan(cov, history_id, size)
                if why is None:
                    self._status[sid] = cov.status if cov else PENDING
                elif cov is None and size == 0 and (
                    os.path.exists(path) or _state_name(sessions[sid]) == "created"
                ):
                    # nothing recorded yet and an empty / absent file of a new session
                    new = Coverage(sid, COMPLETE, history_id, 0, 0, self._clock(), None, None,
                                   updated_at=self._clock())
                    await store.save(self._db, new)
                    self._status[sid] = COMPLETE
                else:
                    self._status[sid] = cov.status if cov and why == "resume" else PENDING
                    if why == "changed" and cov is not None:
                        await store.save(self._db, Coverage(sid, updated_at=self._clock()))
                    self._todo.append(sid)
            except Exception:
                logger.exception("history backfill: classify failed session=%s", sid)
            await asyncio.sleep(0)
        if self._todo:
            self._begin_run()
            self._wake.set()

    def _path(self, session_id: str) -> Path:
        return Path(self._sm.sessions_dir) / session_id / "messages.jsonl"

    @staticmethod
    def _probe(path: Path) -> tuple[str, int]:
        return FileMessageHistoryReader(path).probe()

    # -- one session ---------------------------------------------------------------------------

    async def _process_next(self) -> None:
        sid = self._todo.popleft()
        info = self._sm._active_sessions.get(sid)
        if info is None:
            self._status.pop(sid, None)
            return
        self._active = sid
        self._slice_cancel.clear()
        started = self._mono()
        try:
            async with self._lock:
                await self._process(sid, info)
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.error(
                "history backfill: session=%s failed reason=internal_error exc=%s",
                sid, type(e).__name__,
            )
        finally:
            self._active = None
            self.generation += 1
            logger.debug("history backfill: session=%s slice ms=%d", sid,
                         (self._mono() - started) * 1000)

    async def _process(self, sid: str, info: Any) -> None:
        path = self._path(sid)
        try:
            history_id, size = await asyncio.to_thread(self._probe, path)
            exists = await asyncio.to_thread(os.path.exists, path)
        except OSError:
            await self._finish_unrebuildable(sid, None, 0, "history_unreadable")
            return
        cov = (await store.load_many(self._db, [sid])).get(sid)
        why = store.needs_scan(cov, history_id, size)
        if cov is None or why in ("new", "changed"):
            cov = Coverage(sid, PENDING, history_id, 0, size, updated_at=self._clock())
        elif why is None:
            self._status[sid] = cov.status
            return
        if not exists and _state_name(info) != "created":
            await self._finish_unrebuildable(sid, history_id, size, "history_missing")
            return
        live = bool(getattr(info, "is_processing", False)) or _state_name(info) in _LIVE_STATES
        if self._audit is not None:
            try:
                await self._audit.flush()
            except Exception:
                logger.exception("history backfill: audit flush failed (continuing)")
        region_end = self._clock()
        reader = FileMessageHistoryReader(path, label=sid)
        deriver = Deriver()
        start_offset = cov.scan_offset if cov.history_id == history_id else 0
        gen = iter_units(
            reader, deriver, start=start_offset, cancel=self._cancel_any(),
            throttle=self._throttle, close_open=not live,
        )
        t0 = self._mono()
        slice_start = start_offset
        turns = cov.turns
        first_ts = cov.first_ts
        project_id = getattr(info, "project_id", None)
        cov = cov.with_(status=RUNNING, history_id=history_id, scan_size=size,
                        region_end=region_end)
        exhausted = False
        try:
            while not exhausted:
                units, exhausted = await asyncio.to_thread(self._pull, gen)
                if self._cancel.is_set() or self._slice_cancel.is_set():
                    return  # the pulled units never reached the DB: nothing to undo
                stints: list[Stint] = [s for u in units for s in u.stints]
                if self._retention_days is not None:
                    # Issue #2619: never re-create rows older than the retention window.
                    cutoff = self._clock() - self._retention_days() * 86400.0
                    stints = [s for s in stints if s.start >= cutoff]
                turns += sum(u.turns for u in units)
                if deriver.first_ts is not None:
                    first_ts = deriver.first_ts if first_ts is None else min(
                        first_ts, deriver.first_ts)
                offset = units[-1].end_offset if units else cov.scan_offset
                if exhausted:
                    offset = max(offset, deriver.scan_end)
                cov = cov.with_(
                    scan_offset=offset, first_ts=first_ts, turns=turns,
                    last_ts=min(deriver.last_ts, region_end) if deriver.last_ts else cov.last_ts,
                    skipped_lines=deriver.skipped,
                )
                if exhausted:
                    final, reason = self._final_status(deriver)
                    cov = cov.with_(status=final, reason=reason)
                inserted, cov = await self._db.locked_write(
                    lambda conn, st=stints, c=cov: apply_chunk(
                        conn, sid, project_id, st, region_end, c)
                )
                self._run_rows += inserted
                self._run_bytes += max(offset - slice_start, 0)
                slice_start = offset
                await self._sleep(POST_COMMIT_SLEEP)
                if not exhausted and (
                    self._mono() - t0 >= self._slice_seconds
                    or offset - start_offset >= self._slice_bytes
                ):
                    self._status[sid] = RUNNING
                    self._todo.append(sid)
                    self.generation += 1
                    return
        except LegacyMessageFormatError:
            await self._finish_unrebuildable(sid, history_id, size, "legacy_format")
            return
        except TooManyRowsError:
            await self._finish_unrebuildable(sid, history_id, size, "too_many_rows")
            return
        except OSError:
            await self._finish_unrebuildable(sid, history_id, size, "history_unreadable")
            return
        finally:
            try:
                gen.close()
            except ValueError:
                pass  # shutdown cancelled us while the worker thread still runs the generator
        self._status[sid] = cov.status
        self._run_done += 1
        if cov.status == UNREBUILDABLE:
            self._run_unrebuildable += 1
        logger.info(
            "history backfill: session=%s status=%s turns=%d rows=%d skipped_lines=%d bytes=%d "
            "ms=%d", sid, cov.status, cov.turns, cov.rows_written, cov.skipped_lines,
            cov.scan_offset, (self._mono() - t0) * 1000,
        )

    def _cancel_any(self) -> Any:
        class _Either:
            def __init__(self, a: threading.Event, b: threading.Event) -> None:
                self._a, self._b = a, b

            def is_set(self) -> bool:
                return self._a.is_set() or self._b.is_set()

        return _Either(self._cancel, self._slice_cancel)

    @staticmethod
    def _final_status(deriver: Deriver) -> tuple[str, str | None]:
        if deriver.is_corrupt:
            return UNREBUILDABLE, "corrupt_history"
        return COMPLETE, None

    def _pull(self, gen: Any) -> tuple[list[Any], bool]:
        """Worker thread: advance the scan until a chunk is full, the slice is over or EOF."""
        units: list[Any] = []
        stints = 0
        for unit in gen:
            units.append(unit)
            stints += len(unit.stints)
            if stints >= MAX_CHUNK_STINTS:
                return units, False
        return units, True

    async def _finish_unrebuildable(
        self, sid: str, history_id: str | None, size: int, reason: str
    ) -> None:
        cov = Coverage(sid, UNREBUILDABLE, history_id, 0, size, self._clock(), reason=reason,
                       updated_at=self._clock())
        await store.save(self._db, cov)
        self._status[sid] = UNREBUILDABLE
        self._run_done += 1
        self._run_unrebuildable += 1
        logger.info("history backfill: session=%s status=unrebuildable reason=%s", sid, reason)
