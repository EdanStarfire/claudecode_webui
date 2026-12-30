"""Analytics retention (issue #2619): bounded-batch pruning of time-series rows by age.

Prunes ``audit_events``, ``turn_usage``, ``unread_turns`` and ``owner_actions``; ``session_usage`` (cumulative totals) and the
``history_backfill`` coverage rows (one per session, not time-series) are never touched.
Each batch is one short write-lock hold followed by a pause, so the audit writer and Portfolio
reads are never starved. The cutoff is anchored to the newest stored row (never later than
now): a forward clock jump or an idle install cannot wipe the database.
"""
from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Callable
from typing import Any

logger = logging.getLogger(__name__)

SECONDS_PER_DAY = 86400.0
PRUNE_INTERVAL = 6 * 3600.0
BATCH_ROWS = 2000
PAUSE_SECONDS = 0.05
MAX_RECLAIM_STEPS = 50
_TABLES = (("audit_events", "timestamp"), ("turn_usage", "ts"), ("unread_turns", "ts"),
           ("owner_actions", "ts"))


def cutoff_for(days: int, now: float | None = None) -> float:
    return (time.time() if now is None else now) - days * SECONDS_PER_DAY


class AnalyticsRetentionService:
    def __init__(
        self, db: Any, get_days: Callable[[], int], *,
        clock: Callable[[], float] = time.time, interval: float = PRUNE_INTERVAL,
        batch_rows: int = BATCH_ROWS, pause: float = PAUSE_SECONDS,
    ) -> None:
        self._db = db
        self._get_days = get_days
        self._clock = clock
        self._interval = interval
        self._batch = batch_rows
        self._pause = pause
        self._task: asyncio.Task | None = None

    def start(self) -> None:
        if self._task is None:
            self._task = asyncio.ensure_future(self._run())

    async def stop(self) -> None:
        task, self._task = self._task, None
        if task is not None:
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):
                pass

    async def _run(self) -> None:
        while True:
            try:
                await self.run_once()
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("analytics retention cycle failed")
            await asyncio.sleep(self._interval)

    async def run_once(self) -> int:
        """One enforcement cycle; returns the number of rows deleted."""
        days = self._get_days()
        newest = 0.0
        for table, column in _TABLES:
            val = await self._db.execute_scalar(f"SELECT MAX({column}) FROM {table}")
            newest = max(newest, float(val or 0.0))
        if newest <= 0.0:
            return 0
        cutoff = cutoff_for(days, min(self._clock(), newest))
        total = 0
        for table, _column in _TABLES:
            while True:
                n = await self._db.prune_batch(table, cutoff, self._batch)
                total += n
                if n < self._batch:
                    break
                await asyncio.sleep(self._pause)
        if total:
            for _ in range(MAX_RECLAIM_STEPS):
                if not await self._db.reclaim_space():
                    break
                await asyncio.sleep(self._pause)
            logger.info("analytics retention: pruned %d rows older than %d days", total, days)
        return total
