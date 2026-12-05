"""Self-DM safety-net poll (issue #2396).

A Socket Mode connection can stay "alive" (pings and pongs answered) while Slack delivers no, or only
some, events to it. This poller reads the owner's self-DM history on a short interval and feeds what it
finds through the SAME pipeline as a live event (``InboundService.accept_event``: classify, trust rule,
persist-before-queue, worker ``_handle`` with age window, rate limits and the received reaction). The
dedupe ring is the single arbiter, so a message the live stream already delivered is dropped as a
duplicate and one that the stream missed is delivered exactly once.

A message found ONLY by the poll, at least the grace old, after the current connection was established
proves the stream missed it: it is audited as a recovery and ONE bounded forced reconnect is requested
through the supervisor's normal path. Rate limits and errors back the poll off; they never touch the
live connection or the service status. Owned instruction threads are covered through the history
window (``latest_reply`` of the thread parent), reading replies only for threads that changed.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Any

from ..adapter import RelayError
from ..safety import safe_error_code
from . import constants as const
from .backfill import _tsf
from .store import ACTIVE

if TYPE_CHECKING:
    from .service import InboundService

logger = logging.getLogger(__name__)

VIA = "safety_net"
RATE_LIMIT_CODES = ("ratelimited", "http_429")


class SafetyNet:
    def __init__(self, svc: InboundService, *, sleep: Callable[[float], Awaitable[None]] = asyncio.sleep) -> None:
        self._svc = svc
        self._sleep = sleep  # own clock: never the supervisor's
        self._task: asyncio.Task | None = None
        self._delay = const.SAFETY_NET_INTERVAL_SECONDS
        self._last_reconnect: float | None = None  # monotonic time of the last forced reconnect
        self._reconnect_reason: str | None = None  # consumed by the next hello's audit row
        self._error_audited: dict[str, float] = {}  # code -> monotonic time of the last audit row
        self.thread_latest_seen: dict[str, str] = {}  # thread_ts -> newest latest_reply already read

    # ---------------------------------------------------------------- lifecycle

    def start(self) -> None:
        if self._task is None or self._task.done():
            self._task = asyncio.get_running_loop().create_task(
                self._loop(), name=f"inbound-safety-net-{self._svc.relay_id}"
            )

    async def stop(self) -> None:
        task, self._task = self._task, None
        if task is not None:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    def pop_reconnect_reason(self) -> str | None:
        reason, self._reconnect_reason = self._reconnect_reason, None
        return reason

    async def _loop(self) -> None:
        while True:  # the first tick waits one interval: the hello backfill covers the start
            await self._sleep(self._delay)
            try:
                await self.tick()
                self._delay = const.SAFETY_NET_INTERVAL_SECONDS
            except asyncio.CancelledError:
                raise
            except RelayError as e:
                await self._on_error(e.code)
            except Exception:  # a dead poller would silently disable the net: keep running
                logger.exception("Inbound safety-net tick failed")
                self._backoff()

    def _backoff(self) -> None:
        self._delay = min(self._delay * 2, const.SAFETY_NET_BACKOFF_MAX_SECONDS)

    async def _on_error(self, code: str) -> None:
        self._backoff()
        svc = self._svc
        safe = safe_error_code(code)
        now = svc._mono()
        limited = code in RATE_LIMIT_CODES
        key = "ratelimited" if limited else safe
        last = self._error_audited.get(key)
        if last is None or now - last >= const.SAFETY_NET_ERROR_AUDIT_SECONDS:  # no spam while it persists
            self._error_audited[key] = now
            if limited:
                await svc._audit.record(
                    svc.relay_id, event="inbound_safety_net", outcome="rate_limited", code="ratelimited",
                    retry=int(self._delay),
                )
            else:
                await svc._audit.record(svc.relay_id, event="inbound_safety_net", outcome="error", code=safe)

    # --------------------------------------------------------------------- tick

    def _eligible(self) -> tuple[Any, str] | None:
        """(record, self-DM channel) when the poll may run; every miss is a silent no-op."""
        svc = self._svc
        record = svc.record
        if record is None or not record.inbound_enabled or not record.owner_user_id:
            return None
        if not record.self_dm_channel_id or not svc._manager.has_token(svc.relay_id, "user"):
            return None
        if svc.status in (const.STATUS_DISABLED, const.STATUS_STOPPED):
            return None
        return record, record.self_dm_channel_id

    async def tick(self) -> None:
        """One poll. Raises ``RelayError`` (rate limit / Slack error) for the loop's backoff."""
        eligible = self._eligible()
        if eligible is None:
            return
        _record, channel = eligible
        svc = self._svc
        cursor = svc.state.cursors.get(channel)
        if cursor is None:
            return
        adapter = svc._manager.adapter_for(svc.relay_id)
        await svc.api_limiter.wait()
        page = await adapter.read_history(
            channel, limit=const.SAFETY_NET_HISTORY_LIMIT, retry=False
        )
        window = list(page.messages)
        if len(window) >= const.SAFETY_NET_HISTORY_LIMIT and min(
            (_tsf(m.ts) for m in window), default=0.0
        ) > _tsf(cursor):
            # more than a page arrived since the cursor: the paged read is authoritative (3 pages max)
            window, truncated = await svc._read_self_dm_since(
                adapter, channel, cursor, retry=False, pace=svc.api_limiter.wait
            )
            if truncated:
                await svc._audit.record(
                    svc.relay_id, event="inbound_housekeeping", outcome="truncated",
                    code="backfill_truncated", channel_id=channel, count=len(window),
                )
        fresh = [m for m in window if m.ts and _tsf(m.ts) > _tsf(cursor)]
        recovered = await self._ingest(fresh, channel)
        await self._threads(adapter, channel, window, recovered)
        if recovered:
            await self._recovered(channel, recovered)

    def _via_for(self, msg: Any) -> str | None:
        """The poll's own tag for a message old enough that the live event should long have arrived."""
        age = self._svc._now() - _tsf(msg.ts)
        return VIA if age >= const.SAFETY_NET_RECOVERY_GRACE_SECONDS else None

    def _stream_missed(self, msg: Any) -> bool:
        """The message arrived while the CURRENT connection was up (older ones are the hello backfill's)."""
        connected_at = self._svc.connected_at
        return connected_at is not None and _tsf(msg.ts) > connected_at

    async def _ingest(self, messages: list, channel: str) -> list[tuple[Any, str]]:
        """Pipeline + cursor advance; returns [(message, code)] the live stream demonstrably missed."""
        svc = self._svc
        accepted = await svc._ingest_self_dm(messages, channel, via_for=self._via_for)
        return [(m, "top_level") for m, via in accepted if via and self._stream_missed(m)]

    async def _threads(self, adapter, channel: str, window: list, recovered: list) -> None:
        svc = self._svc
        parents = {m.ts: m for m in window if m.ts and m.latest_reply}
        if not parents:
            return  # nothing in the window has replies: no store scan, no reads
        due: list[tuple[float, dict[str, Any], Any, str]] = []
        active: set[str] = set()
        for thread in await svc.store.list(svc.relay_id):
            if thread.get("kind") != const.THREAD_KIND or thread.get("status") != ACTIVE:
                continue
            if thread.get("channel") != channel:
                continue
            active.add(thread["thread_ts"])
            parent = parents.get(thread["thread_ts"])
            if parent is None:
                continue  # outside the window (the hello backfill covers it) or no replies
            seen = self.thread_latest_seen.get(thread["thread_ts"]) or thread.get("last_seen_ts") \
                or thread["thread_ts"]
            if _tsf(parent.latest_reply) > _tsf(seen):
                due.append((_tsf(parent.latest_reply), thread, parent, seen))
        for gone in set(self.thread_latest_seen) - active:  # expired / deleted threads
            del self.thread_latest_seen[gone]
        due.sort(key=lambda d: d[0])
        for _stamp, thread, parent, seen in due[: const.SAFETY_NET_THREAD_READS_PER_TICK]:
            collected: list = []
            page_cursor: str | None = None
            for _ in range(const.BACKFILL_MAX_PAGES):
                await svc.api_limiter.wait()
                page = await adapter.read_thread(
                    channel, thread["thread_ts"], const.BACKFILL_PAGE_SIZE, page_cursor, oldest=seen,
                    retry=False,
                )
                collected.extend(page.messages)
                page_cursor = page.next_cursor
                if not page_cursor:
                    break
            newest = seen
            for msg in sorted(collected, key=lambda m: _tsf(m.ts)):
                if msg.ts == thread["thread_ts"] or _tsf(msg.ts) <= _tsf(seen):
                    continue
                if msg.thread_ts is None:
                    msg.thread_ts = thread["thread_ts"]
                via = self._via_for(msg)
                if await svc._accept_backfilled(msg, channel, via=via) and via and self._stream_missed(msg):
                    recovered.append((msg, "thread"))
                if _tsf(msg.ts) > _tsf(newest):
                    newest = msg.ts
            # pages left over (a very busy thread): only what was read counts as seen; the next tick continues
            self.thread_latest_seen[thread["thread_ts"]] = newest if page_cursor else parent.latest_reply

    # ----------------------------------------------------------------- recovery

    async def _recovered(self, channel: str, recovered: list[tuple[Any, str]]) -> None:
        svc = self._svc
        first, code = recovered[0]
        await svc._audit.record(
            svc.relay_id, event="inbound_safety_net", outcome="recovered", code=code,
            count=len(recovered), channel_id=channel, message_ts=first.ts,
        )
        now = svc._mono()
        if self._last_reconnect is not None and now - self._last_reconnect < \
                const.SAFETY_NET_RECONNECT_MIN_INTERVAL_SECONDS:
            await svc._audit.record(
                svc.relay_id, event="inbound_safety_net", outcome="reconnect_suppressed",
                code="bounded", count=len(recovered), channel_id=channel,
            )
            return
        if svc.force_reconnect(VIA):
            self._last_reconnect = now
            self._reconnect_reason = VIA
