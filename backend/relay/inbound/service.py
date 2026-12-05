"""InboundService: one per relay; the Socket Mode inbound pipeline (issue #2103 stage 3a).

Slack envelope -> normalize -> dedupe -> classify (pure trust rule) -> persisted in-flight entry ->
ack -> single worker -> age window / rate limit / session checks -> delivery sink -> audit.

Ack semantics are at-most-once with a persisted in-flight list: an accepted instruction is written
(fsync) before the handler returns (= before the ack). Events accepted but not yet enqueued are
re-run at startup. Once enqueued into the session's pending queue an instruction counts as
delivered from the relay's point of view; the pending ledger is recovered at startup (issue #2362): instructions replay,
monitor envelopes are cancelled and rebuilt by backfill.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import random
import time
import uuid
from collections import Counter, OrderedDict
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

from backend.session_lifecycle import is_errored

from ..adapter import RelayError
from ..audit import text_fields
from ..events import RelayEvent
from ..safety import safe_error_code
from . import constants as const
from . import content as monitor_content
from . import public as monitor_public
from .backfill import BackfillRun, backfill_dms, backfill_mentions
from .caches import ConversationInfoCache, ConversationListCache
from .coalescer import BufferedMessage, Coalescer, SessionBuffer
from .digest import DigestScheduler, RunNowRefusedError
from .dispatch import format_instruction, instruction_summary
from .health import (
    RECONNECTING_LONG_SECONDS,
    attention_for_session,
    collect_health,
    monitor_summary_counts,
)
from .matcher import MatchContext, matches_monitor, never_content
from .matcher import match as match_monitors
from .normalize import Drop, event_from_message, normalize_event
from .ratelimit import KeyedBuckets, TokenBucket
from .responder import InboundResponder
from .router import KIND_IGNORE, KIND_INSTRUCTION, KIND_REPLY, classify
from .safety_net import SafetyNet
from .search_limiter import SearchLimiter
from .state import InboundState, ts_key
from .store import ACTIVE, SUSPENDED, JsonSubscriptionStore
from .transport import (
    RawEnvelope,
    SocketTransport,
    TransportAuthError,
    TransportUnavailableError,
)
from .watcher import STATUS_GONE, DeliveryWatcher, WatchEntry

if TYPE_CHECKING:
    from backend.relay.audit import RelayAuditLog
    from backend.relay.service import RelayService
    from backend.relay_manager import RelayManager
    from backend.session_manager import SessionManager

logger = logging.getLogger(__name__)


@dataclass
class DeliveryOutcome:
    status: str  # delivered | already_delivered | failed
    error: str | None = None


InstructionSink = Callable[..., Awaitable[DeliveryOutcome]]
TransportFactory = Callable[[str], SocketTransport]


def comm_id_for(relay_id: str, channel: str, ts: str) -> str:
    """Deterministic: the same Slack message always maps to the same comm."""
    return str(uuid.uuid5(const.COMM_NAMESPACE, f"{relay_id}:{channel}:{ts}"))


class _NullPort:
    """No coordinator bound (tests of the pure pipeline): monitor envelopes cannot be delivered."""

    async def enqueue(self, session_id: str, **kwargs) -> DeliveryOutcome:
        return DeliveryOutcome("failed", "no delivery port")

    def item_status(self, session_id: str, comm_id: str) -> str | None:
        return None

    def pending_monitor_count(self, session_id: str, relay_id: str) -> int:
        return 0

    async def cancel(self, session_id: str, comm_id: str) -> bool:
        return False


def monitor_comm_id(relay_id: str, session_id: str, keys: list[str], attempt: int = 0) -> str:
    """Deterministic over the envelope's message keys: re-flushing the same buffer while the first
    attempt is still queued is the same comm (the queue dedupes it). A new ``attempt`` is used when
    the earlier comm already reached a terminal status (failed / cancelled / delivered), so a retry
    is never swallowed by the old ledger item."""
    digest = hashlib.sha256("|".join(keys).encode()).hexdigest()
    suffix = f":{attempt}" if attempt else ""
    return str(uuid.uuid5(const.MONITOR_COMM_NAMESPACE, f"{relay_id}:{session_id}:{digest}{suffix}"))


class InboundService:
    def __init__(
        self,
        relay_id: str,
        *,
        relay_manager: RelayManager,
        relay_service: RelayService,
        session_manager: SessionManager,
        audit: RelayAuditLog,
        sink: InstructionSink,
        relays_root: Path,
        transport_factory: TransportFactory,
        now: Callable[[], float] = time.time,
        mono: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        rng: Callable[[], float] = random.random,
        port: Any = None,
        names: Any = None,
        window_sleep: Callable[[float], Awaitable[None]] | None = None,
        watch_sleep: Callable[[float], Awaitable[None]] | None = None,
        search_sleep: Callable[[float], Awaitable[None]] | None = None,
        rerun_sleep: Callable[[float], Awaitable[None]] | None = None,
        attention_sleep: Callable[[float], Awaitable[None]] | None = None,
        digest_sleep: Callable[[float], Awaitable[None]] | None = None,
        api_sleep: Callable[[float], Awaitable[None]] | None = None,
        safety_net_sleep: Callable[[float], Awaitable[None]] | None = None,
    ) -> None:
        self.relay_id = relay_id
        self._manager = relay_manager
        self._relay_service = relay_service
        self._sessions = session_manager
        self._audit = audit
        self._sink = sink
        self._factory = transport_factory
        self._now, self._mono, self._sleep, self._rng = now, mono, sleep, rng
        relay_dir = relays_root / relay_id
        self.state = InboundState(relay_dir)
        self.store = JsonSubscriptionStore(relay_dir, relay_id, clock=now)
        self.store.on_monitors_changed = self._monitors_changed
        self._responder = InboundResponder(relay_manager)
        self._relay_bucket = TokenBucket(const.RELAY_RATE_PER_MINUTE, const.RELAY_BURST, mono)
        self._thread_buckets = KeyedBuckets(const.THREAD_RATE_PER_MINUTE, const.THREAD_BURST, mono)
        self._queue: asyncio.Queue[str] = asyncio.Queue()
        self._tasks: list[asyncio.Task] = []
        self._backfill_task: asyncio.Task | None = None
        self._transport: SocketTransport | None = None
        self._stop = asyncio.Event()
        self._stopping = False
        self._drops: Counter[str] = Counter()
        self._ack_tasks: dict[str, asyncio.Task] = {}  # in-flight key -> reaction add (issue #2364)
        self._rate_audit_at = -1e9
        self.status = const.STATUS_STOPPED
        self.detail: str | None = None
        self.connected_at: float | None = None
        self.started_at = now()
        self.status_changed_at: float | None = None  # last status change in THIS process (health)
        self.last_backfill: dict[str, Any] | None = None  # live only: lost on restart (health)
        # Slack's `num_connections` from the newest hello (None = unknown / not connected), issue #2396
        self.connection_count: int | None = None
        self.connection_count_at: float | None = None
        self._live_closed: asyncio.Event | None = None  # the running connection's close signal
        self._live_drop_reason: list[str] | None = None
        # --- monitors (stage 3b-i)
        self.port = port or _NullPort()
        self._names = names
        self.coalescer = Coalescer(
            self, now=now, mono=mono, sleep=window_sleep or asyncio.sleep,
        )
        self.watcher = DeliveryWatcher(
            self.port, self._on_watch_outcome, now=now, sleep=watch_sleep or asyncio.sleep,
        )
        self._high_water: dict[str, str] = {}  # monitor id -> newest ts buffered (in memory)
        self._hold: set[str] = set()  # monitors whose durable cursor is frozen after a failed envelope
        self._recent_keys: dict[str, OrderedDict[str, None]] = {}  # monitor id -> recent message keys
        self._policy_lock = asyncio.Lock()  # one policy evaluation at a time (suspend/resume do not interleave)
        self._replied: set[str] = set()  # instruction comm ids that already got a failure reply
        self._flush_audits: set[asyncio.Task] = set()
        # --- scope monitors (stage 3b-ii)
        self.search_limiter = SearchLimiter(mono, search_sleep or asyncio.sleep)
        self._rerun_sleep = rerun_sleep or asyncio.sleep
        self._attention_sleep = attention_sleep or asyncio.sleep  # own clock: never the supervisor's
        self._rerun_task: asyncio.Task | None = None
        self._reconnect_task: asyncio.Task | None = None
        self._rerun_sessions: set[str | None] = set()
        self._gaps: dict[str, tuple[float, float]] = {}  # session -> incomplete backfill period
        # --- scheduled digests (3c-i): own clock (never the supervisor's), shared Tier-3 spacing
        self._digest_sleep = digest_sleep or asyncio.sleep
        self.api_limiter = SearchLimiter(mono, api_sleep or asyncio.sleep, const.API_MIN_SPACING_SECONDS)
        self.digest = DigestScheduler(self)
        self.safety_net = SafetyNet(self, sleep=safety_net_sleep or asyncio.sleep)
        self.list_cache = ConversationListCache(mono)  # 3c-ii: shared by unread monitors and DM digests
        self.info_cache = ConversationInfoCache(mono)
        self.owner_tz: str | None = None  # the owner's Slack timezone, cached by ``resolve_owner_tz``
        self._owner_tz_at = -1e9

    # ------------------------------------------------------------- lifecycle

    @property
    def record(self):
        return self._manager.relays.get(self.relay_id)

    async def start(self) -> None:
        self._stopping = False
        self._stop.clear()
        self.state.load()
        self.store.load()
        self._high_water = {
            m["id"]: m["last_seen_ts"] for m in self.store.monitors() if m.get("last_seen_ts")
        }  # restart: high water = durable cursor, so enqueued-but-lost content is re-fetched
        for m in self.store.monitors():  # delivered keys survive a restart: the 60 s margin never repeats them
            if m.get("recent_keys"):
                self._recent_keys[m["id"]] = OrderedDict((k, None) for k in m["recent_keys"])
        self.watcher.start()
        if not self.state.existed:
            self.state.initialize_first_start(self._now())
        record = self.record
        if self.state.was_disabled and record is not None and record.inbound_enabled:
            # messages typed while the owner had inbound off are never replayed on re-enable
            if record.self_dm_channel_id:
                self.state.cursors[record.self_dm_channel_id] = f"{self._now():.6f}"
            self.state.was_disabled = False
        if record is not None and record.self_dm_channel_id:
            # first start: nothing before enablement is ever backfilled
            self.state.cursors.setdefault(record.self_dm_channel_id, f"{self._now():.6f}")
        await self.state.flush()
        for key in list(self.state.inflight):
            self._queue.put_nowait(key)  # re-run accepted-but-unfinished instructions
        loop = asyncio.get_running_loop()
        self._tasks = [
            loop.create_task(self._worker(), name=f"inbound-worker-{self.relay_id}"),
            loop.create_task(self._supervise(), name=f"inbound-supervisor-{self.relay_id}"),
            loop.create_task(self._housekeeping_loop(), name=f"inbound-housekeeping-{self.relay_id}"),
        ]
        self.digest.start()
        self.safety_net.start()
        if self.store.monitors():  # policies / attachments may have changed while the Backend was down
            self._spawn(self.reevaluate_all())
            self.refresh_monitor_sessions()  # summaries were computed before the store was loaded

    async def stop(self) -> None:
        self._stopping = True
        self._stop.set()
        tasks = list(self._tasks)
        if self._backfill_task is not None:
            tasks.append(self._backfill_task)
        if self._rerun_task is not None:
            tasks.append(self._rerun_task)
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await self.safety_net.stop()
        await self.digest.stop()  # a run in progress is cancelled: nothing enqueued, cursors untouched
        await self.coalescer.stop()  # buffers are dropped without enqueue; cursors stay durable
        await self.watcher.stop()
        self._tasks = []
        self._backfill_task = None
        self._rerun_task = None
        transport, self._transport = self._transport, None
        if transport is not None:
            try:
                await transport.disconnect()
            except Exception:
                logger.debug("Inbound transport disconnect failed", exc_info=True)
        await self._flush_drop_summary()
        await self.store.close()
        await self.state.close()
        self._set_status(const.STATUS_STOPPED, None, audit=False)

    # ---------------------------------------------------------------- status

    def _set_status(self, status: str, detail: str | None, *, audit: bool = True) -> None:
        changed = status != self.status or detail != self.detail
        # connecting <-> backoff is one continuous "reconnecting" spell (the supervisor flips between
        # them on every attempt): health measures how long it has lasted, not the last flip
        spell = {const.STATUS_CONNECTING, const.STATUS_BACKOFF}
        new_spell = status in spell and self.status not in spell
        # attention depends on the status class (a connecting <-> backoff flip is one spell) and, when off, on why
        relevant = (status != self.status and not (status in spell and self.status in spell)) or (
            status == const.STATUS_DISABLED and detail != self.detail
        )
        if status != self.status and not (status in spell and self.status in spell):
            self.status_changed_at = self._now()
        self.status, self.detail = status, detail
        refresh_count = False
        if status == const.STATUS_CONNECTED:
            if self.connected_at is None:
                self.connected_at = self._now()
        else:
            self.connected_at = None
            if self.connection_count is not None:  # a disconnected relay makes no claim about Slack's count
                self.connection_count = self.connection_count_at = None
                refresh_count = True
        if changed and audit and not self._stopping:
            self._spawn(self._audit.record(
                self.relay_id, event="inbound_connection", inbound_status=status, code=detail,
            ))
        if changed and (relevant or refresh_count) and not self._stopping:
            self.refresh_monitor_sessions()  # the session chips' attention follows the connection
            if new_spell:  # "reconnecting for too long" starts without any further status change
                if self._reconnect_task is not None:
                    self._reconnect_task.cancel()  # one timer: a flapping connection never stacks them
                self._reconnect_task = self._spawn(self._reconnect_check())

    def _monitors_changed(self, session_id: str) -> None:
        """A session's monitors changed: recompute its ``relay_summary`` (broadcast only on change)."""
        if not self._stopping:
            self._spawn(self._relay_service.refresh_summary(session_id))

    def refresh_monitor_sessions(self) -> None:
        """Sessions that hold monitors (at most the 100-per-relay cap) get their summary recomputed."""
        for session_id in dict.fromkeys(m["session_id"] for m in self.store.monitors() if m.get("session_id")):
            self._monitors_changed(session_id)

    async def _reconnect_check(self) -> None:
        await self._attention_sleep(RECONNECTING_LONG_SECONDS + 1)
        self.refresh_monitor_sessions()

    def session_monitor_summary(self, session_id: str) -> dict[str, Any]:
        """``{active, paused, suspended, attention}`` for the session chip: in memory, no I/O."""
        monitors = self.store.monitors(session_id)
        since = self.status_changed_at if self.status_changed_at is not None else self.started_at
        return {
            **monitor_summary_counts(monitors),
            "attention": attention_for_session(
                monitors, status=self.status, detail=self.detail, status_since=since, now=self._now(),
                digest_eligible=self.digest_eligibility() is None,
                connection_count=self.connection_count,
            ),
        }

    def _spawn(self, coro) -> asyncio.Task | None:
        try:
            task = asyncio.get_running_loop().create_task(coro)
        except RuntimeError:
            coro.close()
            return None
        self._tasks.append(task)
        task.add_done_callback(lambda t: self._tasks.remove(t) if t in self._tasks else None)
        return task

    def status_dict(self) -> dict[str, Any]:
        return {
            "status": self.status, "detail": self.detail, "connected_at": self.connected_at,
            "inflight": len(self.state.inflight), "connection_count": self.connection_count,
            "connection_count_at": self.connection_count_at,
        }

    async def health(self) -> dict[str, Any]:
        """Owner-facing health (``health.py``): live facts + monitors + the cached 24 h audit aggregate."""
        return await collect_health(
            self._audit, self.relay_id, enabled=bool(self.record and self.record.inbound_enabled),
            status=self.status_dict(), live_since=self.status_changed_at, started_at=self.started_at,
            monitors=self.store.monitors(), last_backfill=self.last_backfill, now=self._now(),
            digest_eligible=self.digest_eligibility() is None,
        )

    async def _eligibility(self) -> str | None:
        """None when the service may connect, else a sanitised reason (status ``disabled``)."""
        record = self.record
        if record is None:
            return "relay_missing"
        if not record.inbound_enabled:
            return "disabled_by_owner"
        if not record.app_token_secret or not self._manager.has_token(self.relay_id, "app"):
            return "no_app_token"
        if not self._manager.has_token(self.relay_id, "user"):
            return "no_user_token"
        if not record.owner_user_id:
            return "no_owner"
        if not record.self_dm_channel_id:
            try:
                dm = await self._manager.adapter_for(self.relay_id).open_dm(record.owner_user_id)
            except RelayError:
                return "no_self_dm"
            if not dm:
                return "no_self_dm"
            self._manager.record_self_dm(self.relay_id, record.owner_user_id, dm)
            self.state.cursors.setdefault(dm, f"{self._now():.6f}")
        return None

    # ------------------------------------------------------------ supervisor

    async def _supervise(self) -> None:
        reason = await self._eligibility()
        if reason:
            if reason == "disabled_by_owner":
                self.state.was_disabled = True  # the next enabled start skips what was typed meanwhile
                await self.state.flush()
            self._set_status(const.STATUS_DISABLED, reason)
            await self._stop.wait()
            return
        backoff = const.BACKOFF_BASE_SECONDS
        last_attempt = -1e9
        while not self._stopping:
            wait = const.MIN_CONNECT_SPACING_SECONDS - (self._mono() - last_attempt)
            if wait > 0:
                await self._sleep(wait)
            last_attempt = self._mono()
            self._set_status(const.STATUS_CONNECTING, None)
            closed = asyncio.Event()
            auth_code: list[str] = []
            drop_reason: list[str] = []

            def on_state(state: str, closed=closed, auth_code=auth_code, drop_reason=drop_reason) -> None:
                self._on_transport_state(state, closed, auth_code, drop_reason)

            self._live_closed, self._live_drop_reason = closed, drop_reason
            transport = self._factory(self.relay_id)
            transport.set_handlers(self.on_envelope, on_state)
            self._transport = transport
            connected_at: float | None = None
            try:
                await transport.connect()
                connected_at = self._mono()
                if self.status != const.STATUS_CONNECTED:
                    self._set_status(const.STATUS_CONNECTED, None)
                waiter = asyncio.ensure_future(closed.wait())
                stopper = asyncio.ensure_future(self._stop.wait())
                await asyncio.wait({waiter, stopper}, return_when=asyncio.FIRST_COMPLETED)
                waiter.cancel()
                stopper.cancel()
            except TransportAuthError as e:
                auth_code.append(e.code)
            except TransportUnavailableError as e:
                if e.code == "slack_sdk_missing":
                    self._set_status(const.STATUS_TRANSPORT_UNAVAILABLE, e.code)
                    await self._stop.wait()
                    return
                self._set_status(const.STATUS_BACKOFF, safe_error_code(e.code))
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("Inbound transport error")
                self._set_status(const.STATUS_BACKOFF, "transport_error")
            try:
                await transport.disconnect()
            except Exception:
                logger.debug("Inbound transport disconnect failed", exc_info=True)
            self._transport = None
            self._live_closed = self._live_drop_reason = None
            if self._stopping:
                return
            if auth_code:
                self._set_status(const.STATUS_AUTH_FAILED, safe_error_code(auth_code[0]))
                await self._stop.wait()  # no retries until credentials change (service restarted)
                return
            if connected_at is not None and self._mono() - connected_at >= const.STABLE_CONNECTION_SECONDS:
                backoff = const.BACKOFF_BASE_SECONDS
            if drop_reason:  # liveness stall (#2390) / safety-net recovery (#2396): backoff code `stall` / `safety_net`
                self._set_status(const.STATUS_BACKOFF, drop_reason[0])
            elif self.status != const.STATUS_BACKOFF:
                self._set_status(const.STATUS_BACKOFF, self.detail)
            delay = min(backoff, const.BACKOFF_MAX_SECONDS) * (0.5 + 0.5 * self._rng())
            await self._sleep(delay)
            backoff = min(backoff * 2, const.BACKOFF_MAX_SECONDS)

    def _on_transport_state(
        self, state: str, closed: asyncio.Event, auth_code: list[str], drop_reason: list[str],
    ) -> None:
        if state == "connected":
            self._set_status(const.STATUS_CONNECTED, None)
        elif state == "reconnecting":
            self._set_status(const.STATUS_CONNECTING, None)
        elif state == "auth_failed":
            auth_code.append("invalid_auth")
            closed.set()
        elif state == "dropped":
            closed.set()
        elif state == "stalled":
            drop_reason.append("stall")
            closed.set()

    # -------------------------------------------------------------- envelopes

    async def on_envelope(self, env: RawEnvelope) -> None:
        """Transport handler; its return is the ack point. Local work only (no Slack, no session)."""
        if env.type == "hello":
            self._record_hello(env.payload)
            self._start_backfill()
            return
        if env.type != "events_api":
            return
        record = self.record
        result = normalize_event(self.relay_id, env.payload, record.workspace_id if record else None)
        if isinstance(result, Drop):
            self._drop(result.reason)
            return
        await self.accept_event(result)

    def _record_hello(self, payload: dict[str, Any]) -> None:
        """Slack's hello carries `num_connections` (open connections for this app): record it, audit it,
        and refresh the chips when the multiple-connections state changed. Unknown -> None."""
        count = parse_connection_count(payload)
        was_multiple = (self.connection_count or 0) > 1
        self.connection_count = count
        self.connection_count_at = self._now() if count is not None else None
        self.spawn_audit(
            event="inbound_connection", inbound_status=const.STATUS_CONNECTED, code="hello",
            connection_count=count,
            reconnect_reason=self.safety_net.pop_reconnect_reason(),
        )
        if was_multiple != ((count or 0) > 1):
            self.refresh_monitor_sessions()

    def force_reconnect(self, reason: str) -> bool:
        """Close the live connection through the supervisor's normal tail (bounded close, status
        ``backoff`` with code ``reason``, spaced / jittered reconnect, hello backfill). A no-op unless
        the status is ``connected`` and the service is running: during connecting / backoff the next
        hello backfill and the poll already cover it. Returns whether a close was requested."""
        closed, drop = self._live_closed, self._live_drop_reason
        if self._stopping or self.status != const.STATUS_CONNECTED or closed is None or drop is None:
            return False
        if closed.is_set():
            return False
        drop.append(reason)
        closed.set()
        return True

    def _drop(self, reason: str) -> None:
        self._drops[reason] += 1

    async def accept_event(self, event: RelayEvent, via: str | None = None) -> bool:
        """Dedupe + classify + persist-before-ack. True when queued as an instruction/refusal.

        Ring discipline (stage 3b-i, M2): user-token events arrive for EVERY message of every channel
        the owner is in, so the dedupe ring is marked only for instruction candidates (below) and for
        events that match a monitor. An unmatched event is never remembered, so a flood of unrelated
        traffic cannot evict instruction keys (a replayed old instruction would otherwise get a
        second "received late" reply); its twin is classified again and dropped again, harmlessly.

        The self-DM cursor is NOT advanced here (issue #2396): a live event newer than a missed one
        would otherwise hide the missed one from the poll and the hello backfill. Only history reads
        (``_ingest_self_dm``) advance it; the ring absorbs the re-read of delivered messages. There is
        no await between ``seen`` and ``mark_seen``, so live / poll / backfill racing on one message
        produce exactly one in-flight entry. ``via`` tags the entry (``safety_net``) for the audit."""
        if self.state.seen(event.channel, event.ts):
            self._drop("deduped")
            return False
        self._learn_app_id(event)
        key = ts_key(event.channel, event.ts)
        try:
            record = self.record
            self_dm = record.self_dm_channel_id if record else None
            decision = classify(
                event, self_dm=self_dm, owner=record.owner_user_id if record else None,
                find_thread=self._find_thread,
                resolve_handle=self._relay_service.handles.get_session,
            )
            if decision.kind == KIND_IGNORE:
                # The Content seam: never reached for an instruction candidate, never an instruction.
                matched = self._monitor_match(event)
                if matched:
                    self.state.mark_seen(event.channel, event.ts)
                    self.coalescer.add(event, matched)
                    self.state.schedule_flush()
                else:
                    self._drop(decision.reason or "ignored")
                    if decision.reason in _CANDIDATE_IGNORES:
                        # an owner self-DM message that passed the trust rule but is not an
                        # instruction: remembered, like in 3a, so it is never re-classified later
                        self.state.mark_seen(event.channel, event.ts)
                return False
            self.state.mark_seen(event.channel, event.ts)
            self.state.inflight[key] = {
                "key": key, "event": event.to_dict(), "decision": decision.to_dict(),
                "reply_done": False, "accepted_at": self._now(),
                **({"via": via} if via else {}),
            }
            await self.state.flush(strict=True)  # durable before the ack, or no ack at all
        except BaseException:
            # not persisted / not classified: Slack redelivers (no ack) and must not hit the dedupe
            self.state.inflight.pop(key, None)
            self.state.unmark_seen(event.channel, event.ts)
            raise
        self._queue.put_nowait(key)
        return True

    def _learn_app_id(self, event: RelayEvent) -> None:
        if event.api_app_id and self.state.own_app_id != event.api_app_id:
            self.state.own_app_id = event.api_app_id
            self.state.schedule_flush()

    def _match_context(self) -> MatchContext:
        record = self.record
        return MatchContext(
            owner_user_id=record.owner_user_id if record else None,
            self_dm=record.self_dm_channel_id if record else None,
            own_app_id=self.state.own_app_id,
            is_instruction_thread=lambda c, t: self.store.find_thread(c, t) is not None,
            now=self._now(),
        )

    def _monitor_match(self, event: RelayEvent) -> list[dict[str, Any]]:
        """Monitors this event feeds; local and index-based (no scan, no I/O)."""
        candidates = [*self.store.monitors_for_channel(event.channel), *self.store.scope_monitors()]
        if not candidates:
            return []
        ctx = self._match_context()
        reason = never_content(event, ctx)
        if reason:
            self._drop(f"monitor_{reason}")
            return []
        return match_monitors(event, candidates, ctx)

    def monitor_key_seen(self, monitor_id: str, key: str) -> bool:
        return key in self._recent_keys.get(monitor_id, ())

    def note_monitor_key(self, monitor_id: str, key: str) -> None:
        """Remember a message handled for one monitor (bounded): a live twin of a backfilled message,
        or a redelivery, is then one delivery per monitor, without touching the shared ring."""
        keys = self._recent_keys.setdefault(monitor_id, OrderedDict())
        keys[key] = None
        keys.move_to_end(key)
        while len(keys) > const.MONITOR_RECENT_KEYS:
            keys.popitem(last=False)

    def buffer_lost(self, buf: SessionBuffer) -> None:
        """A buffer was dropped without being delivered (stop, dispose, flush failure): the in-memory
        high water falls back to the durable cursor so the next backfill re-fetches its content."""
        for mid in {mid for m in buf.messages.values() for mid in m.monitor_ids} | set(buf.cover):
            rec = self.store.get_monitor(mid)
            if rec is not None:
                self._high_water[mid] = rec.get("last_seen_ts") or self._ts_str(self._now())
                self._hold.add(mid)
                keys = self._recent_keys.get(mid)
                if keys:
                    for key in [f"{m.event.channel}:{m.event.ts}" for m in buf.messages.values()]:
                        keys.pop(key, None)

    def note_high_water(self, monitor_id: str, ts: str) -> None:
        if _tsf(ts) > _tsf(self._high_water.get(monitor_id)):
            self._high_water[monitor_id] = ts

    async def _rec(self, **fields: Any) -> None:
        """Audit a monitor event, naming the session (name + handle) so the viewer can show it."""
        session_id = fields.get("session_id")
        if session_id and "session_name" not in fields:
            try:
                info = await self._sessions.get_session_info(session_id)
            except Exception:
                info = None
            if info is not None:
                fields["session_name"] = getattr(info, "name", None)
                fields.setdefault("handle", (getattr(info, "config", None) or {}).get("relay_handle"))
        await self._audit.record(self.relay_id, **fields)

    def spawn_audit(self, **fields: Any) -> None:
        """Fire-and-forget audit write from synchronous code (never raises)."""
        task = self._spawn(self._rec(**fields))
        if task is not None:
            self._flush_audits.add(task)
            task.add_done_callback(self._flush_audits.discard)

    def _find_thread(self, channel: str, thread_ts: str) -> dict[str, Any] | None:
        """The owned thread record, or a pending one: a top-level instruction that is accepted but
        not yet processed owns its thread, so a quick follow-up is not lost to the worker lag."""
        record = self.store.find_thread(channel, thread_ts)
        if record is not None:
            return record
        pending = self.state.inflight.get(ts_key(channel, thread_ts))
        d = (pending or {}).get("decision") or {}
        if d.get("kind") == KIND_INSTRUCTION and d.get("top_level") and d.get("session_id"):
            return {"id": None, "session_id": d["session_id"], "status": "active"}
        return None

    # ------------------------------------------------------------------ worker

    async def _worker(self) -> None:
        while True:
            key = await self._queue.get()
            entry = self.state.inflight.get(key)
            if entry is None:
                continue
            try:
                await self._handle(entry)
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("Inbound instruction processing failed")
                await self._finish_error(entry)
            self.state.inflight.pop(key, None)
            await self.state.flush()

    async def _finish_error(self, entry: dict[str, Any]) -> None:
        event = RelayEvent.from_dict(entry["event"])
        d = entry["decision"]
        await self._retract_ack(entry, event, d)
        await self._audit_instruction(event, d, "error", "internal_error", via=entry.get("via"))
        await self._reply_once(entry, event, d.get("thread_ts") or event.ts, "delivery_failed")

    async def _reply_once(
        self, entry: dict[str, Any], event: RelayEvent, thread_ts: str, code: str
    ) -> None:
        if entry.get("reply_done"):
            return
        entry["reply_done"] = True  # at most one reply per source event, even across a crash
        await self.state.flush()
        ts = await self._responder.reply(self.relay_id, event.channel, thread_ts, code)
        await self._audit.record(
            self.relay_id, event="inbound_reply" if ts else "inbound_reply_failed",
            outcome="ok" if ts else "error", code=code, channel_id=event.channel,
            thread_ts=thread_ts, message_ts=ts,
        )

    async def _audit_instruction(
        self, event: RelayEvent, d: dict[str, Any], outcome: str, code: str | None = None,
        *, via: str | None = None,
    ) -> None:
        await self._audit.record(
            self.relay_id, event="inbound_instruction", outcome=outcome, code=code, via=via,
            session_id=d.get("session_id"), handle=d.get("handle"), channel_id=event.channel,
            thread_ts=d.get("thread_ts"), message_ts=event.ts,
            envelope_id=comm_id_for(self.relay_id, event.channel, event.ts), **text_fields(event.text),
        )

    async def _check_session(self, session_id: str) -> str | None:
        info = await self._sessions.get_session_info(session_id)
        if info is None:
            return "session_gone"
        if getattr(info, "is_ephemeral", False):
            return "ephemeral"
        if is_errored(info.state):
            return "session_error"
        attachment = await self._relay_service.effective_attachment(info)
        if attachment["relay_id"] != self.relay_id:
            return "not_attached"
        if not self._manager.has_token(self.relay_id, "user"):
            return "no_token"
        return None

    async def _handle(self, entry: dict[str, Any]) -> None:
        if entry.get("delivered"):  # re-run after a stop/crash that came after the enqueue
            return
        event = RelayEvent.from_dict(entry["event"])
        d = entry["decision"]
        thread_ts = d.get("thread_ts") or event.ts
        try:
            age = self._now() - float(event.ts)
        except ValueError:
            age = 0.0
        if age > const.INSTRUCTION_MAX_AGE_SECONDS:
            await self._audit_instruction(event, d, "late", "received_late", via=entry.get("via"))
            if self._relay_bucket.allow():
                await self._reply_once(entry, event, thread_ts, "received_late")
            return
        if d["kind"] == KIND_REPLY:
            await self._audit_instruction(event, d, "refused", d.get("reason"), via=entry.get("via"))
            await self._reply_once(entry, event, thread_ts, d["reason"])
            return
        # rate limit accepted instructions: over the limit -> drop, audit once per window, no reply
        if not self._relay_bucket.allow() or not self._thread_buckets.allow(
            ts_key(event.channel, thread_ts)
        ):
            if self._mono() - self._rate_audit_at > 60:
                self._rate_audit_at = self._mono()
                await self._audit_instruction(event, d, "rate_limited", "rate_limited", via=entry.get("via"))
            return
        session_id = d["session_id"]
        record = self.store.find_thread(event.channel, thread_ts) if not d.get("top_level") else None
        if record is not None and record.get("status") == SUSPENDED:
            await self._audit_instruction(event, d, "refused", "session_inactive", via=entry.get("via"))
            if not record.get("notified_inactive"):
                await self.store.update(self.relay_id, record["id"], notified_inactive=True)
                await self._reply_once(entry, event, thread_ts, "session_inactive")
            return
        code = await self._check_session(session_id)
        if code:
            await self._audit_instruction(event, d, "refused", code, via=entry.get("via"))
            await self._reply_once(entry, event, thread_ts, code)
            return
        created = False
        if d.get("top_level"):
            created = self.store.find_thread(event.channel, event.ts) is None
            record = await self.store.create_thread(session_id, event.channel, event.ts, event.ts)
            await self._enforce_cap()
        await self._ack_received(entry, event, d)
        relay_record = self.record
        dispatch = format_instruction(
            relay_record.name if relay_record else "Slack", event.channel, thread_ts, d["text"],
            event.file_count,
        )
        try:
            outcome = await self._sink(
                session_id,
                comm_id=comm_id_for(self.relay_id, event.channel, event.ts),
                summary=instruction_summary(d["text"]),
                content=d["text"],
                dispatch_content=dispatch,
                metadata={"relay_inbound": {
                    "relay_id": self.relay_id, "channel": event.channel, "thread_ts": thread_ts,
                    "message_ts": event.ts, "kind": "instruction",
                    "envelope_id": comm_id_for(self.relay_id, event.channel, event.ts),
                }},
                relay_id=self.relay_id,
            )
        except Exception:
            logger.exception("Inbound delivery failed")
            outcome = DeliveryOutcome("failed", "exception")
        if outcome.status == "failed":
            if created and record is not None:  # no thread (and no reply exemption) without delivery
                await self.store.remove(self.relay_id, record["id"])
            await self._retract_ack(entry, event, d)
            await self._audit_instruction(event, d, "refused", "delivery_failed", via=entry.get("via"))
            await self._reply_once(entry, event, thread_ts, "delivery_failed")
            return
        self._ack_tasks.pop(entry["key"], None)
        if outcome.status == "delivered":  # follow it to its outcome: a later failure / cancel is reported
            comm_id = comm_id_for(self.relay_id, event.channel, event.ts)
            self.watcher.watch(WatchEntry(
                "instruction", session_id, comm_id, self._now(),
                info={"channel": event.channel, "thread_ts": thread_ts, "message_ts": event.ts,
                      "handle": d.get("handle")},
            ))
        entry["delivered"] = True  # persisted: a re-run never enqueues this instruction again
        await self.state.flush()
        if record is not None and record.get("id"):
            await self.store.touch_thread(
                record["id"], last_seen_ts=event.ts if event.ts != thread_ts else None
            )
        await self._audit_instruction(
            event, d, "deduped" if outcome.status == "already_delivered" else "delivered",
            via=entry.get("via"),
        )

    # ------------------------------------------------- received reaction (issue #2364)

    async def _ack_received(self, entry: dict[str, Any], event: RelayEvent, d: dict[str, Any]) -> None:
        """Add the received reaction to an instruction that passed every check and is about to be
        enqueued. Reached ONLY from ``_handle`` after the age window, refusal, rate-limit, session
        and relay checks, and only for a self-DM instruction decision: ignored, refused, late,
        rate-limited, replayed and (3b) monitored-content events never get here, so they never get
        a reaction. This stays true for the future Content branch: it must not call this.

        At most once: ``acked`` is persisted (fsync) BEFORE the Slack call, so a restart, in-flight
        re-run or backfill replay never adds it again (and never re-adds one the owner removed); a
        crash in between loses the reaction, never doubles it. The call runs as a tracked
        background task with a hard timeout and no retry, so Slack can neither delay nor fail the
        enqueue."""
        record = self.record
        if (
            entry.get("acked") or d.get("kind") != KIND_INSTRUCTION
            or record is None or event.channel != record.self_dm_channel_id
        ):
            return
        entry["acked"] = True
        await self.state.flush()
        task = self._spawn(self._add_reaction(entry, event, d))
        if task is not None:
            self._ack_tasks[entry["key"]] = task  # popped on delivery or retraction

    async def _add_reaction(self, entry: dict[str, Any], event: RelayEvent, d: dict[str, Any]) -> None:
        outcome, code = "ok", None
        try:
            await asyncio.wait_for(
                self._manager.adapter_for(self.relay_id).react(
                    event.channel, event.ts, const.INBOUND_ACK_REACTION, retry=False
                ),
                const.ACK_TIMEOUT_SECONDS,
            )
        except RelayError as e:
            if e.code == "already_reacted":
                code = e.code  # present already: success, but not ours to remove
            else:
                outcome, code = "error", safe_error_code(e.code)
        except TimeoutError:
            outcome, code = "error", "timeout"
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Inbound reaction failed")
            outcome, code = "error", "internal_error"
        if outcome == "ok" and code is None:
            entry["ack_added"] = True  # persisted with the entry: only then may a retraction remove it
            self.state.schedule_flush()
        await self._audit_ack(event, d, outcome, code)

    async def _retract_ack(self, entry: dict[str, Any], event: RelayEvent, d: dict[str, Any]) -> None:
        """Delivery failed after the reaction was (or may have been) added: remove it, best effort."""
        if not entry.get("acked") or entry.get("delivered"):
            return
        task = self._ack_tasks.pop(entry.get("key"), None)
        if task is not None:  # bounded by ACK_TIMEOUT_SECONDS
            await asyncio.gather(task, return_exceptions=True)
        if not entry.get("ack_added"):
            return  # our add did not happen (failed, already present, lost in a crash): not ours to remove
        outcome, code = "removed", None
        try:
            await asyncio.wait_for(
                self._manager.adapter_for(self.relay_id).unreact(
                    event.channel, event.ts, const.INBOUND_ACK_REACTION, retry=False
                ),
                const.ACK_TIMEOUT_SECONDS,
            )
        except RelayError as e:
            if e.code != "no_reaction":
                outcome, code = "error", safe_error_code(e.code)
        except TimeoutError:
            outcome, code = "error", "timeout"
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Inbound reaction removal failed")
            outcome, code = "error", "internal_error"
        await self._audit_ack(event, d, outcome, code)

    async def _audit_ack(
        self, event: RelayEvent, d: dict[str, Any], outcome: str, code: str | None
    ) -> None:
        await self._audit.record(
            self.relay_id, event="inbound_ack", outcome=outcome, code=code,
            session_id=d.get("session_id"), handle=d.get("handle"), channel_id=event.channel,
            message_ts=event.ts,
        )

    async def _enforce_cap(self) -> None:
        expired, evicted = await self.store.housekeeping()
        if expired or evicted:
            await self._audit.record(
                self.relay_id, event="inbound_housekeeping", outcome="ok", count=expired + evicted,
                code="expired" if expired and not evicted else "evicted",
            )

    # ---------------------------------------------------------------- backfill

    def _start_backfill(self) -> None:
        if self._stopping or (self._backfill_task is not None and not self._backfill_task.done()):
            return
        self._backfill_task = asyncio.get_running_loop().create_task(
            self._backfill_safe(), name=f"inbound-backfill-{self.relay_id}"
        )

    async def _backfill_safe(self) -> None:
        try:
            await self.run_backfill()
        except asyncio.CancelledError:
            raise
        except RelayError as e:
            logger.warning("Inbound backfill failed (%s)", safe_error_code(e.code))
        except Exception:
            logger.exception("Inbound backfill failed")
        try:
            await self.backfill_monitors()
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Monitor backfill failed")

    async def run_backfill(self) -> None:
        """On every (re)connect: self-DM history since the cursor, plus owned-thread replies."""
        record = self.record
        if record is None or not record.self_dm_channel_id:
            return
        channel = record.self_dm_channel_id
        cursor = self.state.cursors.get(channel)
        if cursor is None:  # first start: now, no backfill
            self.state.cursors[channel] = f"{self._now():.6f}"
            self.state.schedule_flush()
            return
        adapter = self._manager.adapter_for(self.relay_id)
        messages, truncated = await self._read_self_dm_since(adapter, channel, cursor)
        if truncated:
            await self._audit.record(
                self.relay_id, event="inbound_housekeeping", outcome="truncated",
                code="backfill_truncated", channel_id=channel, count=len(messages),
            )
        await self._ingest_self_dm(messages, channel)
        for thread in await self.store.list(self.relay_id):
            if thread.get("kind") != const.THREAD_KIND or thread.get("status") != ACTIVE:
                continue
            await self._backfill_thread(adapter, thread)

    async def _read_self_dm_since(
        self, adapter, channel: str, cursor: str, *, retry: bool = True,
        pace: Callable[[], Awaitable[None]] | None = None,
    ) -> tuple[list, bool]:
        """Self-DM history newer than ``cursor`` (paged, 3 pages max); ``truncated`` when pages remain."""
        messages: list = []
        page_cursor: str | None = None
        truncated = False
        for page_no in range(const.BACKFILL_MAX_PAGES):
            if pace is not None:
                await pace()
            page = await adapter.read_history(
                channel, limit=const.BACKFILL_PAGE_SIZE, oldest=cursor, cursor=page_cursor,
                retry=retry,
            )
            messages.extend(page.messages)
            page_cursor = page.next_cursor
            if not page_cursor:
                break
            truncated = page_no == const.BACKFILL_MAX_PAGES - 1
        return messages, truncated

    async def _ingest_self_dm(
        self, messages: list, channel: str, *, via_for: Callable[[Any], str | None] | None = None,
    ) -> list[tuple[Any, str | None]]:
        """Feed history messages through the normal pipeline (oldest first), then advance the durable
        cursor to the newest ts read ("everything at or before this was read"). Returns
        ``[(message, via)]`` for the messages newly accepted as instructions / refusals."""
        accepted: list[tuple[Any, str | None]] = []
        newest: str | None = None
        for msg in sorted(messages, key=lambda m: _tsf(m.ts)):
            via = via_for(msg) if via_for is not None else None
            if await self._accept_backfilled(msg, channel, via=via):
                accepted.append((msg, via))
            if msg.ts and (newest is None or _tsf(msg.ts) > _tsf(newest)):
                newest = msg.ts
        if newest is not None:
            self.state.advance_cursor(channel, newest)
            self.state.schedule_flush()
        return accepted

    async def _backfill_thread(self, adapter, thread: dict[str, Any]) -> None:
        last = thread.get("last_seen_ts") or thread["thread_ts"]
        collected = []
        page_cursor: str | None = None
        for _ in range(const.BACKFILL_MAX_PAGES):
            page = await adapter.read_thread(
                thread["channel"], thread["thread_ts"], const.BACKFILL_PAGE_SIZE, page_cursor
            )
            collected.extend(page.messages)
            page_cursor = page.next_cursor
            if not page_cursor:
                break
        for msg in sorted(collected, key=lambda m: _tsf(m.ts)):
            if msg.ts == thread["thread_ts"] or _tsf(msg.ts) <= _tsf(last):
                continue
            if msg.thread_ts is None:
                msg.thread_ts = thread["thread_ts"]
            await self._accept_backfilled(msg, thread["channel"])

    async def _accept_backfilled(self, msg, channel: str, via: str | None = None) -> bool:
        event = event_from_message(self.relay_id, msg, channel)
        if isinstance(event, Drop):
            self._drop(event.reason)
            return False
        return await self.accept_event(event, via=via)

    # ------------------------------------------------------------ housekeeping

    async def run_housekeeping(self) -> None:
        await self._enforce_cap()
        for gone in await self.store.expire_monitors():
            self._forget_monitor(gone["id"])
            await self._rec(
                event="monitor_expired", outcome="ok", code=gone.get("_expired_reason"),
                session_id=gone["session_id"], monitor_id=gone["id"], monitor_kind=gone["kind"],
                channel_id=gone.get("channel"),
            )

    async def _flush_drop_summary(self) -> None:
        if not self._drops:
            return
        counts, self._drops = dict(self._drops), Counter()
        await self._audit.record(
            self.relay_id, event="inbound_drop_summary", outcome="ok",
            count=sum(counts.values()), reason_counts=counts,
        )

    async def _housekeeping_loop(self) -> None:
        ticks = 0
        while True:
            await asyncio.sleep(const.DROP_SUMMARY_INTERVAL_SECONDS)
            ticks += 1
            await self._flush_drop_summary()
            if ticks % 2 == 0:
                await self.run_housekeeping()

    # -------------------------------------------------------- session hooks (D6)

    async def on_session_deleted(self, session_id: str) -> None:
        for m in self.store.monitors(session_id):
            self._forget_monitor(m["id"])
        self.coalescer.discard_session(session_id)
        self.watcher.drop_session(session_id)
        removed = await self.store.remove_by_session(session_id)
        if removed:
            await self._rec(
                event="monitor_removed", outcome="ok", session_id=session_id,
                source="session", count=removed,
            )
        for key, entry in list(self.state.inflight.items()):
            if (entry.get("decision") or {}).get("session_id") == session_id:
                self.state.inflight.pop(key, None)
                self._ack_tasks.pop(key, None)
        await self.state.flush()

    async def on_session_disposed(self, session_id: str) -> None:
        """Suspend only ACTIVE records (another suspension reason is not overwritten; the owner
        ``paused`` flag is never touched). Buffered content is dropped; the durable cursors stay."""
        self.coalescer.discard_session(session_id)
        self.watcher.drop_session(session_id)
        for m in self.store.monitors(session_id):
            if m["status"] == ACTIVE:
                await self._suspend(m, const.SUSPEND_DISPOSED)
        await self.store.set_status_by_session(
            session_id, SUSPENDED, reason=const.SUSPEND_DISPOSED, only_status=ACTIVE,
            kinds=frozenset({const.THREAD_KIND}),
        )

    async def on_session_started(self, session_id: str) -> None:
        """Restore ONLY disposed-suspended records, then re-run the policy check (the channel may
        have been blocked meanwhile) and fetch what happened while disposed (24 h cap)."""
        restored = [
            m for m in self.store.monitors(session_id)
            if m["status"] == SUSPENDED and m.get("suspended_reason") == const.SUSPEND_DISPOSED
        ]
        await self.store.set_status_by_session(
            session_id, ACTIVE, only_reason=const.SUSPEND_DISPOSED,
            kinds=frozenset({const.THREAD_KIND, *const.MONITOR_KINDS}),
        )
        for m in restored:
            self._high_water[m["id"]] = m.get("last_seen_ts") or self._ts_str(self._now())
            self._hold.discard(m["id"])
            await self._rec(
                event="monitor_resumed", outcome="ok", session_id=session_id,
                monitor_id=m["id"], monitor_kind=m["kind"], channel_id=m.get("channel"),
                source="session_start",
            )
        if self.store.monitors(session_id):
            await self.reevaluate(session_id)
            if restored:
                self._spawn(self.backfill_monitors(session_id))
                if any(m.get("mode") == const.MODE_DIGEST for m in restored):
                    self._spawn(self.digest.tick())  # a slot missed while disposed runs once

    def has_thread_grant(self, session_id: str, channel: str, thread_ts: str) -> bool:
        record = self.record
        if record is None or not record.inbound_enabled:
            return False
        return self.store.has_active_thread(session_id, channel, thread_ts)


    # ======================================================= monitors (stage 3b-i)

    def monitor_eligibility(self) -> str | None:
        """None when monitors can work on this relay, else a sanitised reason."""
        record = self.record
        if record is None:
            return "relay_missing"
        if not record.inbound_enabled:
            return "disabled_by_owner"
        if not record.app_token_secret or not self._manager.has_token(self.relay_id, "app"):
            return "no_app_token"
        if not self._manager.has_token(self.relay_id, "user"):
            return "no_user_token"
        return None

    def digest_eligibility(self) -> str | None:
        """None when digests can run: they need only the user token (REST) and the owner's inbound
        switch, not the Socket Mode connection."""
        record = self.record
        if record is None:
            return "relay_missing"
        if not record.inbound_enabled:
            return "disabled_by_owner"
        if not self._manager.has_token(self.relay_id, "user"):
            return "no_user_token"
        return None

    async def resolve_owner_tz(self) -> str | None:
        """The owner's Slack timezone (``users.info``), cached for an hour; None when unknown."""
        record = self.record
        owner = getattr(record, "owner_user_id", None)
        if not owner:
            return None
        now = self._mono()
        if self.owner_tz is not None and now - self._owner_tz_at < 3600:
            return self.owner_tz
        try:
            info = await self._manager.adapter_for(self.relay_id).user_info(owner)
        except Exception:
            logger.debug("Owner timezone lookup failed", exc_info=True)
            return self.owner_tz
        tz = getattr(info, "tz", None)
        if isinstance(tz, str) and tz:
            self.owner_tz, self._owner_tz_at = tz, now
        return self.owner_tz

    async def run_monitor_now(
        self, monitor_id: str, *, trigger: str, session_id: str | None = None
    ) -> dict[str, Any]:
        """Start an immediate digest run (``agent`` 5 min / ``manual`` 60 s spacing). Every attempt,
        accepted or refused, is audited. Returns ``{"ok": True}`` or ``{"ok": False, code, message}``."""
        rec = self.store.get_monitor(monitor_id)
        source = "agent" if trigger == "agent" else "owner"
        try:
            result = self.digest.request_run_now(session_id, monitor_id, trigger=trigger)
        except RunNowRefusedError as e:
            owned = rec is not None and (session_id is None or rec.get("session_id") == session_id)
            await self._rec(
                event="monitor_digest", outcome="refused", code=e.code, source=source,
                session_id=rec["session_id"] if owned else session_id,
                monitor_id=monitor_id if owned else None,
            )
            return {"ok": False, "code": e.code, "message": e.message, **e.extra}
        await self._rec(
            event="monitor_digest", outcome="accepted", code="run_now", source=source,
            session_id=rec["session_id"], monitor_id=monitor_id, monitor_kind=rec["kind"],
            channel_id=rec.get("channel"),
        )
        return {"ok": True, **result}

    @staticmethod
    def _ts_str(now: float) -> str:
        return f"{now:.6f}"

    async def create_monitor(
        self, session_id: str, kind: str, channel: str | None, *, thread_ts: str | None,
        filters: dict[str, Any], expires_at: float | None, consent: dict[str, Any] | None = None,
        approval: str | None = None, prompt_via: str | None = None,
        schedule: dict[str, Any] | None = None, options: dict[str, Any] | None = None,
    ) -> tuple[dict[str, Any], str]:
        record, outcome = await self.store.create_monitor(
            session_id, kind, channel, thread_ts=thread_ts, filters=filters, expires_at=expires_at,
            consent=consent, schedule=schedule, options=options,
        )
        self._high_water[record["id"]] = record["last_seen_ts"]
        if outcome in ("created", "resumed"):
            keywords = filters.get("keywords") or []
            await self._rec(
                event="monitor_created" if outcome == "created" else "monitor_resumed",
                outcome="ok", session_id=session_id, monitor_id=record["id"], monitor_kind=kind,
                channel_id=channel, thread_ts=thread_ts, count=len(keywords),
                query_sha256=hashlib.sha256("\n".join(keywords).encode()).hexdigest() if keywords else None,
                source="agent", approval=approval, prompt_via=prompt_via,
                **({"code": "unread" if kind == const.KIND_MONITOR_UNREAD else "digest"} if schedule else {}),
            )
        return record, outcome

    async def remove_monitor(self, session_id: str, monitor_id: str, *, source: str = "agent") -> bool:
        """Remove one of *session_id*'s own monitors."""
        rec = self.store.get_monitor(monitor_id)
        if rec is None or rec.get("session_id") != session_id:
            return False
        await self.store.remove_monitor(monitor_id)
        self._forget_monitor(monitor_id)
        await self._cancel_pending_for({monitor_id})
        await self._rec(
            event="monitor_removed", outcome="ok", session_id=session_id,
            monitor_id=monitor_id, monitor_kind=rec["kind"], channel_id=rec.get("channel"),
            source=source,
        )
        return True

    def _forget_monitor(self, monitor_id: str) -> None:
        self._high_water.pop(monitor_id, None)
        self._hold.discard(monitor_id)
        self._recent_keys.pop(monitor_id, None)
        self.coalescer.discard_monitor(monitor_id)

    def list_monitors(self, session_id: str) -> list[dict[str, Any]]:
        return [dict(m) for m in self.store.monitors(session_id)]

    # ------------------------------------------------ owner actions (REST, stage 3b-ii)

    async def public_monitors(
        self, session_id: str | None = None, *, status: str | None = None, kind: str | None = None,
        limit: int = 100, offset: int = 0, mode: str | None = None,
    ) -> tuple[list[dict[str, Any]], int]:
        """Owner-facing rows (sorted by ``created_at``) and the total before paging."""
        rows = [
            m for m in self.store.monitors(session_id)
            if (kind is None or m["kind"] == kind)
            and (mode is None or monitor_public.monitor_mode(m) == mode)
            and (status is None or monitor_public.effective_state(m) == status)
        ]
        rows.sort(key=lambda m: (float(m.get("created_at") or 0), m["id"]))
        total = len(rows)
        page = rows[max(0, offset): max(0, offset) + max(1, min(limit, 200))]
        return await self._public_rows(page), total

    async def public_one(self, monitor_id: str) -> dict[str, Any] | None:
        rec = self.store.get_monitor(monitor_id)
        return (await self._public_rows([rec]))[0] if rec is not None else None

    async def _public_rows(self, page: list[dict[str, Any]]) -> list[dict[str, Any]]:
        labels = await self._owner_labels(page)
        out = []
        for m in page:
            info = await self._sessions.get_session_info(m["session_id"])
            cfg = (getattr(info, "config", None) or {}) if info is not None else {}
            out.append(monitor_public.public_monitor(
                m, session_name=getattr(info, "name", None), handle=cfg.get("relay_handle"),
                channel_label=labels["channels"].get(m.get("channel")) or m.get("channel"),
                user_labels=labels["users"], channel_labels=labels["channels"],
            ))
        return out

    async def _owner_labels(self, rows: list[dict[str, Any]]) -> dict[str, dict]:
        """Plain-text labels for the owner (IDs when a lookup fails; never blocks)."""
        channels: dict[str, str] = {}
        users: dict[str, str | None] = {}
        names = self._names
        if names is None or not rows:
            return {"channels": channels, "users": users}
        record = self.record
        owner = record.owner_user_id if record else None
        adapter = self._manager.adapter_for(self.relay_id)

        async def resolve() -> None:
            wanted = [m["channel"] for m in rows if m.get("channel")]
            for m in rows:
                opts = m.get("options") or {}
                wanted += list(opts.get("channels") or []) + list(opts.get("exclude") or [])
            for c in dict.fromkeys(wanted):
                channels[c] = await names.channel_label(adapter, self.relay_id, c, owner)
            ids = [u for m in rows for u in (m.get("filters") or {}).get("users") or []]
            if ids:
                users.update(await names.user_names(adapter, self.relay_id, ids))

        try:
            await asyncio.wait_for(resolve(), const.LABEL_TIMEOUT_SECONDS)
        except Exception:
            logger.debug("Monitor label resolution failed", exc_info=True)
        return {"channels": channels, "users": users}

    async def set_paused(self, monitor_id: str, paused: bool, *, source: str = "owner") -> dict[str, Any] | None:
        """Owner pause / resume. Pausing stops matching and drops buffered messages at the next flush;
        resuming restarts the cursor from NOW (the paused period is not backfilled) and does NOT lift a
        system suspension (``suspended_reason`` stays)."""
        rec = self.store.get_monitor(monitor_id)
        if rec is None:
            return None
        was_paused = bool(rec.get("paused"))
        now = self._now()
        rec = await self.store.set_paused(monitor_id, paused, resume_from=None if paused or not was_paused else now)
        if rec is None:
            return None
        if not paused and was_paused:
            self._high_water[monitor_id] = self._ts_str(now)
            self._hold.discard(monitor_id)
            self._recent_keys.pop(monitor_id, None)
        if paused and not was_paused:
            await self._cancel_pending_for({monitor_id})  # revoking: queued, undispatched content must not arrive
        if paused != was_paused:
            await self._rec(
                event="monitor_paused" if paused else "monitor_resumed", outcome="ok",
                session_id=rec["session_id"], monitor_id=monitor_id, monitor_kind=rec["kind"],
                channel_id=rec.get("channel"), source=source,
            )
        return rec

    async def delete_monitor(self, monitor_id: str, *, source: str = "owner") -> bool:
        rec = self.store.get_monitor(monitor_id)
        if rec is None:
            return False
        return await self.remove_monitor(rec["session_id"], monitor_id, source=source)

    # ---------------------------------------------------------- policy at delivery

    async def _session_problem(self, session_id: str) -> str | None:
        """None when the monitoring session can receive content now, else a short reason."""
        info = await self._sessions.get_session_info(session_id)
        if info is None:
            return "session_gone"
        if getattr(info, "is_ephemeral", False):
            return "ephemeral"
        if is_errored(info.state):
            return "session_error"
        attachment = await self._relay_service.effective_attachment(info)
        if attachment["relay_id"] != self.relay_id:
            return "not_attached"
        if not self._manager.has_token(self.relay_id, "user"):
            return "no_token"
        return None

    async def _desired_state(
        self, monitor: dict[str, Any], problem: str | None, policies: dict[str, Any]
    ) -> str | None:
        """None = the monitor may be active, else the suspension reason."""
        if problem:
            return const.SUSPEND_SESSION_INACTIVE
        if monitor.get("kind") in const.SCOPE_KINDS or monitor.get("kind") == const.KIND_MONITOR_UNREAD:
            return None  # no channel: blocked channels are filtered per message / per run
        eff = policies.get(monitor.get("channel"))
        policy = eff.policy if eff else None
        if policy == "blocked":
            return const.SUSPEND_CHANNEL_BLOCKED
        if policy is None:
            return const.SUSPEND_POLICY_UNSET
        return None

    async def apply_policy(
        self, session_id: str, *, resume: bool, only: set[str] | None = None
    ) -> tuple[set[str], dict[str, Any]]:
        async with self._policy_lock:
            return await self._apply_policy(session_id, resume=resume, only=only)

    async def _apply_policy(
        self, session_id: str, *, resume: bool, only: set[str] | None = None
    ) -> tuple[set[str], dict[str, Any]]:
        """Fresh policy + session check of the session's monitors (never cached). Suspends monitors
        whose channel is now blocked / unset or whose session cannot receive content; with
        ``resume`` also lifts those suspensions (from now, D4). Returns the ids that are active and
        the session's effective channel policies (the flush filters blocked channels of scope
        monitors with them)."""
        monitors = [m for m in self.store.monitors(session_id) if only is None or m["id"] in only]
        if not monitors:
            return set(), {}
        problem = await self._session_problem(session_id)
        policies: dict[str, Any] = {}
        if problem is None:
            info = await self._sessions.get_session_info(session_id)
            policies = await self._relay_service.effective_relay_policies(info, self.relay_id)
        valid: set[str] = set()
        for m in monitors:
            desired = await self._desired_state(m, problem, policies)
            if desired is None:
                if m["status"] == SUSPENDED and m.get("suspended_reason") in const.AUTO_RESUME_REASONS:
                    if not resume:
                        continue
                    now = self._now()
                    await self.store.set_monitor_status(m["id"], ACTIVE, resume_from=now)
                    self._high_water[m["id"]] = self._ts_str(now)
                    self._hold.discard(m["id"])
                    await self._rec(
                        event="monitor_resumed", outcome="ok", session_id=session_id,
                        monitor_id=m["id"], monitor_kind=m["kind"], channel_id=m.get("channel"),
                        source="policy",
                    )
                elif m["status"] != ACTIVE:
                    continue
                if not m.get("paused"):
                    valid.add(m["id"])
            elif m["status"] == ACTIVE:
                await self._suspend(m, desired)
        return valid, policies

    async def _suspend(self, monitor: dict[str, Any], reason: str) -> None:
        await self.store.set_monitor_status(monitor["id"], SUSPENDED, reason)
        if reason in _CANCELLING_REASONS:  # content already queued for this monitor must not arrive
            await self._cancel_pending_for({monitor["id"]})
        await self._rec(
            event="monitor_suspended", outcome="ok", code=reason,
            session_id=monitor["session_id"], monitor_id=monitor["id"], monitor_kind=monitor["kind"],
            channel_id=monitor.get("channel"),
        )

    async def reevaluate(self, session_id: str) -> None:
        await self.apply_policy(session_id, resume=True)

    async def reevaluate_all(self) -> None:
        for session_id in list(dict.fromkeys(m["session_id"] for m in self.store.monitors())):
            try:
                await self.reevaluate(session_id)
            except Exception:
                logger.exception("Monitor policy re-evaluation failed")

    async def _cancel_pending_for(self, monitor_ids: set[str]) -> None:
        """Cancel queued, not yet dispatched envelopes that carry content of these monitors. The
        watcher then reports them ``cancelled``; because we caused it, that neither counts as a
        delivery failure nor suspends anything, and the remaining monitors' content is re-fetched."""
        for entry in list(self.watcher.entries.values()):
            if entry.kind != "monitor" or not monitor_ids & set(entry.cover):
                continue
            entry.info["self_cancel"] = True
            try:
                cancelled = await self.port.cancel(entry.session_id, entry.comm_id)
            except Exception:
                logger.exception("Monitor envelope cancel failed")
                cancelled = False
            if not cancelled:
                entry.info.pop("self_cancel", None)  # already dispatched or gone: nothing to undo

    # ---------------------------------------------------------------- flush

    async def flush_buffer(self, buf: SessionBuffer) -> None:
        """Build and enqueue ONE envelope from a detached buffer (see ``Coalescer``)."""
        session_id = buf.session_id
        mids = {mid for m in buf.messages.values() for mid in m.monitor_ids} | set(buf.cover)
        valid, policies = await self.apply_policy(session_id, resume=False, only=mids)
        blocked = {c for c, eff in policies.items() if eff is not None and eff.policy == "blocked"}
        kept: list[BufferedMessage] = []
        blocked_cover: dict[str, str] = {}
        for m in sorted(buf.messages.values(), key=lambda x: _tsf(x.event.ts)):
            ids = []
            for i in m.monitor_ids:
                if i not in valid:
                    continue
                if m.event.channel in blocked and (rec := self.store.get_monitor(i)) is not None \
                        and rec["kind"] in const.SCOPE_KINDS:
                    # an explicitly blocked channel stays excluded from scope monitors: the message is
                    # dropped here (fresh policy), its ts still moves the cursor, the monitor stays active
                    self._drop("monitor_blocked_channel")
                    self.store.bump_counters(i, dropped=1)
                    if _tsf(m.event.ts) > _tsf(blocked_cover.get(i)):
                        blocked_cover[i] = m.event.ts
                    continue
                ids.append(i)
            if ids:
                kept.append(BufferedMessage(m.event, ids))
        included, omitted = monitor_content.select_for_envelope(kept)
        cover = {k: v for k, v in buf.cover.items() if k in valid}
        for mid, ts in blocked_cover.items():
            if _tsf(ts) > _tsf(cover.get(mid)):
                cover[mid] = ts
        for m in kept:
            for mid in m.monitor_ids:
                if _tsf(m.event.ts) > _tsf(cover.get(mid)):
                    cover[mid] = m.event.ts
        await self._flood_windows(buf, mids | set(buf.flooded))
        omitted_by_channel: Counter = Counter(buf.overflow)
        for m in omitted:
            omitted_by_channel[m.event.channel] += 1
        if not included:
            self._advance_unqueued_cover(cover)
            return
        gap = self._gaps.pop(session_id, None)  # an incomplete backfill is announced once, on the next envelope
        minutes = round((self._now() - buf.opened_at) / 60) or 1
        comm_id = await self._enqueue_envelope(
            session_id, included, omitted_by_channel, cover, kind="live", minutes=minutes, gap=gap,
            older_omitted=buf.older_omitted,
        )
        if comm_id is None and gap:
            self._gaps.setdefault(session_id, gap)

    async def _enqueue_envelope(
        self, session_id: str, included: list[BufferedMessage], omitted_by_channel: Counter,
        cover: dict[str, str], *, kind: str, minutes: int = 1,
        gap: tuple[float, float] | None = None, older_omitted: bool = False,
        since: float | None = None, notice: str | None = None, watch_info: dict[str, Any] | None = None,
    ) -> str | None:
        """Build and enqueue ONE envelope (live coalesced flush or a digest run). Returns its comm id, or None when
        the enqueue failed (``_monitor_failed`` has run: cursors stay)."""
        digest = kind == "digest"
        entries = await self._build_entries(included)
        monitor_ids = sorted({mid for m in included for mid in m.monitor_ids})
        dispatch = monitor_content.build_dispatch(
            entries, monitor_count=len(monitor_ids), minutes=minutes,
            omitted_by_channel=dict(omitted_by_channel), older_omitted=older_omitted, gap=gap,
            kind=kind, since=since, notice=notice,
        )
        summary = monitor_content.digest_summary(len(included)) if digest else monitor_content.monitor_summary(len(included))
        keys = [f"{m.event.channel}:{m.event.ts}" for m in included]
        omitted_total = sum(omitted_by_channel.values())
        counts: dict[str, int] = {}
        keys_by_monitor: dict[str, list[str]] = {}
        for m in included:
            for mid in m.monitor_ids:
                counts[mid] = counts.get(mid, 0) + 1
                keys_by_monitor.setdefault(mid, []).append(f"{m.event.channel}:{m.event.ts}")
        return await self._enqueue_prepared(
            session_id, dispatch=dispatch, summary=summary, keys=keys, monitor_ids=monitor_ids,
            cover=cover, count=len(included), omitted=omitted_total, counts=counts,
            keys_by_monitor=keys_by_monitor, mode="digest" if digest else None,
            card=("slack-digest", "Slack digest") if digest else ("slack-monitor", "Slack monitor"),
            info={"digest": True, **(watch_info or {})} if digest else {}, live=not digest,
        )

    async def _enqueue_prepared(
        self, session_id: str, *, dispatch: str, summary: str, keys: list[str], monitor_ids: list[str],
        cover: dict[str, str], count: int, omitted: int, counts: dict[str, int],
        keys_by_monitor: dict[str, list[str]], mode: str | None, card: tuple[str, str],
        info: dict[str, Any], live: bool,
    ) -> str | None:
        """Enqueue one already built envelope (live, digest or unread) and watch it."""
        attempt = 0
        comm_id = monitor_comm_id(self.relay_id, session_id, keys)
        while self.port.item_status(session_id, comm_id) not in (None, "pending") and attempt < 50:
            attempt += 1  # the earlier comm of this exact content already ended: a retry is a new comm
            comm_id = monitor_comm_id(self.relay_id, session_id, keys, attempt)
        metadata = {
            "comm": {
                "from_name": card[0], "from_display_name": card[1],
                "comm_type": "info", "summary": summary, "content": summary,
            },
            "relay_inbound": {
                "relay_id": self.relay_id, "kind": "monitor", "monitor_ids": monitor_ids,
                "count": count, "omitted": omitted, "envelope_id": comm_id,
            },
        }
        if mode:
            metadata["relay_inbound"]["mode"] = mode
        # Watched BEFORE the enqueue so a block / unmonitor that lands meanwhile can cancel it; the
        # watcher skips the entry until the enqueue has finished.
        entry = WatchEntry(
            "monitor", session_id, comm_id, self._now(), cover=cover,
            info={"counts": counts, "count": count, "omitted": omitted, "enqueuing": True,
                  "keys": keys_by_monitor, **info},
        )
        self.watcher.watch(entry)
        try:
            outcome = await self.port.enqueue(
                session_id, comm_id=comm_id, summary=summary, content=summary,
                dispatch_content=dispatch, metadata=metadata, relay_id=self.relay_id,
            )
        except Exception:
            logger.exception("Monitor delivery failed")
            outcome = DeliveryOutcome("failed", "exception")
        if outcome.status == "failed":
            self.watcher.entries.pop(comm_id, None)
            await self._monitor_failed(list(cover), comm_id, outcome.error or "enqueue_failed", count)
            return None
        if live:
            self.coalescer.envelopes.record(session_id)
        entry.info.pop("enqueuing", None)
        # a monitor removed / suspended while we were building and enqueueing: undo, do not deliver
        stale = {
            mid for mid in cover
            if (rec := self.store.get_monitor(mid)) is None or rec["status"] != ACTIVE
        }
        if stale:
            await self._cancel_pending_for(stale)
        return comm_id

    async def enqueue_unread(
        self, monitor: dict[str, Any], conversations: list, *, as_of: float, omitted: int,
        cover: dict[str, str], notice: str | None, watch_info: dict[str, Any],
        unknown: int = 0, unknown_hash: str | None = None,
    ) -> str | None:
        """ONE unread envelope (3c-ii). ``notified`` advances only when the session confirms it.
        No conversations = a notice-only envelope about ``unknown`` ones (#2374)."""
        mid = monitor["id"]
        entries = await self._build_unread_entries(conversations) if conversations else []
        dispatch = monitor_content.build_unread_dispatch(
            entries, as_of=as_of, omitted=omitted, notice=notice, unknown=unknown,
        )
        keys = [f"{c.channel}:{c.consumed_ts}" for c in conversations]
        if not conversations:  # varies per run so consecutive notices are not merged by the comm id
            keys = [f"unread-notice:{mid}:{as_of:.0f}"]
        summary = (
            monitor_content.unread_summary(len(conversations)) if conversations
            else monitor_content.unread_notice_summary(unknown)
        )
        if unknown_hash:
            watch_info = {**watch_info, "unread_unknown_hash": unknown_hash}
        return await self._enqueue_prepared(
            monitor["session_id"], dispatch=dispatch, summary=summary, keys=keys, monitor_ids=[mid],
            cover=cover, count=len(conversations), omitted=omitted, counts={mid: len(conversations)},
            keys_by_monitor={}, mode="unread", card=("slack-unread", "Slack unread"),
            info={"digest": True, "unread_notified": {c.channel: c.consumed_ts for c in conversations},
                  **watch_info},
            live=False,
        )

    async def _build_unread_entries(self, conversations: list) -> list[dict[str, Any]]:
        record = self.record
        owner = record.owner_user_id if record else None
        labels: dict[str, str] = {}
        users: dict[str, str | None] = {}
        names = self._names
        if names is not None:
            adapter = self._manager.adapter_for(self.relay_id)

            async def resolve() -> None:
                for conv in conversations:
                    labels[conv.channel] = await names.channel_label(adapter, self.relay_id, conv.channel, owner)
                users.update(await names.user_names(
                    adapter, self.relay_id, (m.user for c in conversations for m in c.messages)
                ))

            try:
                await asyncio.wait_for(resolve(), const.LABEL_TIMEOUT_SECONDS)
            except Exception:  # IDs on failure: names never block or fail a delivery
                logger.debug("Unread label resolution failed", exc_info=True)
        return [
            monitor_content.unread_entry(
                channel=c.channel, channel_label=labels.get(c.channel), kind=c.kind, count=c.count,
                count_exact=c.count_exact, newest_ts=c.newest_ts, last_read=c.last_read,
                messages=[monitor_content.unread_message(
                    ts=m.ts, thread_ts=m.thread_ts, user=m.user,
                    user_name=users.get(m.user) if m.user else None,
                    bot=bool(m.app_id or m.bot_id or m.is_agent), text=m.text, files=m.file_count,
                ) for m in c.messages],
            ) for c in conversations
        ]

    def _advance_unqueued_cover(self, cover: dict[str, str]) -> None:
        """Nothing was delivered but messages were consumed (flood-dropped / tallied): move the
        durable cursor past them, unless an earlier envelope of the monitor is still unconfirmed
        (its failure must not skip its content)."""
        outstanding = {
            mid for e in self.watcher.entries.values() if e.kind == "monitor" for mid in e.cover
        }
        for mid, ts in cover.items():
            if mid not in outstanding and mid not in self._hold:
                self.store.advance_cursor(mid, ts)

    async def _flood_windows(self, buf: SessionBuffer, monitor_ids: set[str]) -> None:
        for mid in monitor_ids:
            rec = self.store.get_monitor(mid)
            if rec is None or rec["status"] != ACTIVE:
                continue
            if mid in buf.flooded:
                windows = int(rec.get("flood_windows") or 0) + 1
                self.store.touch_monitor(mid, flood_windows=windows)
                if windows >= const.FLOOD_SUSPEND_WINDOWS:
                    await self._suspend(rec, const.SUSPEND_FLOOD)
            elif rec.get("flood_windows"):
                self.store.touch_monitor(mid, flood_windows=0)

    async def _build_entries(self, included: list[BufferedMessage]) -> list[dict[str, Any]]:
        record = self.record
        owner = record.owner_user_id if record else None
        workspace_url = getattr(record, "workspace_url", None)
        labels: dict[str, str] = {}
        users: dict[str, str | None] = {}
        names = self._names
        if names is not None:
            adapter = self._manager.adapter_for(self.relay_id)

            async def resolve() -> None:
                for channel in dict.fromkeys(m.event.channel for m in included):
                    labels[channel] = await names.channel_label(adapter, self.relay_id, channel, owner)
                users.update(await names.user_names(
                    adapter, self.relay_id, (m.event.user for m in included)
                ))

            try:
                await asyncio.wait_for(resolve(), const.LABEL_TIMEOUT_SECONDS)
            except Exception:  # IDs on failure: names never block or fail a delivery
                logger.debug("Monitor label resolution failed", exc_info=True)
        entries = []
        for m in included:
            e = m.event
            entries.append(monitor_content.entry(
                monitor_ids=list(m.monitor_ids), channel=e.channel,
                channel_label=labels.get(e.channel), ts=e.ts, thread_ts=e.thread_ts, user=e.user,
                user_name=users.get(e.user) if e.user else None,
                is_owner=bool(owner and e.user == owner),
                bot=bool(e.app_id or e.bot_id or e.is_agent), text=e.text, files=e.file_count,
                permalink=monitor_content.permalink(workspace_url, e.channel, e.ts, e.thread_ts),
            ))
        return entries

    # ------------------------------------------------- delivery outcome (cursor-on-confirm)

    async def _on_watch_outcome(self, entry: WatchEntry, status: str) -> None:
        if entry.kind == "monitor":
            await self._monitor_outcome(entry, status)
        else:
            await self._instruction_outcome(entry, status)

    async def _monitor_outcome(self, entry: WatchEntry, status: str) -> None:
        if status == "delivered":
            now = self._now()
            for mid, ts in entry.cover.items():
                if mid not in self._hold:
                    self.store.advance_cursor(mid, ts)
                self.store.touch_monitor(
                    mid, last_delivered_at=now, last_error=None, failures=0, last_activity_at=now,
                )
                self.store.bump_counters(mid, delivered=int(entry.info.get("counts", {}).get(mid, 0)))
                self.store.note_delivered_keys(mid, (entry.info.get("keys") or {}).get(mid) or [])
                if entry.info.get("unread_notified"):
                    self.store.set_notified(mid, entry.info["unread_notified"])
                if entry.info.get("unread_unknown_hash"):
                    self.store.set_unknown_notice_hash(mid, entry.info["unread_unknown_hash"])
                if entry.info.get("digest"):
                    self.store.touch_monitor(
                        mid, last_run_at=now, run_failures=0, slot_retries=0,
                        last_run={**(entry.info.get("digest_run") or {}), "outcome": "delivered"},
                    )
                    self._monitors_changed(entry.session_id)
            await self._rec(
                event="monitor_delivered", outcome="ok", session_id=entry.session_id,
                envelope_id=entry.comm_id, count=entry.info.get("count"),
                omitted=entry.info.get("omitted"),
            )
        elif status == STATUS_GONE:
            for mid in entry.cover:
                self.store.touch_monitor(mid, last_error="delivery_unknown")
        elif status == "cancelled" and entry.info.get("self_cancel"):
            # we cancelled it (block / unmonitor): not a failure. The cursor stays, the monitors that
            # are still active re-collect their content from it.
            for mid in entry.cover:
                rec = self.store.get_monitor(mid)
                if rec is not None:
                    self._hold.add(mid)
                    self._high_water[mid] = rec.get("last_seen_ts") or self._ts_str(self._now())
            self._spawn(self.backfill_monitors(entry.session_id))
        else:  # failed | cancelled
            await self._monitor_failed(
                list(entry.cover), entry.comm_id, status, int(entry.info.get("count") or 0),
                session_id=entry.session_id,
            )

    async def _monitor_failed(
        self, monitor_ids: list[str], comm_id: str, error: str, count: int, *,
        session_id: str | None = None,
    ) -> None:
        """The envelope did not reach the session: the durable cursor stays (the next backfill
        re-fetches it) and the in-memory high water drops back to it."""
        for mid in monitor_ids:
            rec = self.store.get_monitor(mid)
            if rec is None:
                continue
            failures = int(rec.get("failures") or 0) + 1
            self.store.touch_monitor(mid, failures=failures, last_error=safe_error_code(error)[:60])
            if rec.get("mode") == const.MODE_DIGEST:
                self.store.touch_monitor(
                    mid, run_failures=int(rec.get("run_failures") or 0) + 1,
                    last_run={"at": self._now(), "outcome": "failed", "messages": count, "omitted": 0,
                              "gap": False, "late": False},
                )
                self._monitors_changed(rec["session_id"])
            self._hold.add(mid)
            self._high_water[mid] = rec.get("last_seen_ts") or self._ts_str(self._now())
            if failures >= const.DELIVERY_FAILURES_TO_SUSPEND and rec["status"] == ACTIVE:
                await self._suspend(rec, const.SUSPEND_DELIVERY_FAILED)
        await self._rec(
            event="monitor_delivery_failed", outcome="error",
            code=safe_error_code(error)[:60], session_id=session_id, envelope_id=comm_id, count=count,
        )

    async def _instruction_outcome(self, entry: WatchEntry, status: str) -> None:
        """A 3a instruction that was enqueued and then failed / was cancelled: ONE marked reply."""
        if status not in ("failed", "cancelled") or entry.comm_id in self._replied:
            return
        self._replied.add(entry.comm_id)
        if len(self._replied) > 2000:
            self._replied.pop()
        info = entry.info
        code = "delivery_failed" if status == "failed" else "cancelled"
        await self._audit.record(
            self.relay_id, event="inbound_instruction", outcome=code, code=code,
            session_id=entry.session_id, handle=info.get("handle"), channel_id=info.get("channel"),
            thread_ts=info.get("thread_ts"), message_ts=info.get("message_ts"),
        )
        ts = await self._responder.reply(self.relay_id, info["channel"], info["thread_ts"], code)
        await self._audit.record(
            self.relay_id, event="inbound_reply" if ts else "inbound_reply_failed",
            outcome="ok" if ts else "error", code=code, channel_id=info["channel"],
            thread_ts=info["thread_ts"], message_ts=ts,
        )

    # ------------------------------------------------------------ monitor backfill

    async def backfill_monitors(self, session_id: str | None = None, *, rerun: bool = False) -> None:
        """Re-fetch content each active monitor missed (reconnect / session restore). Matches ONLY
        the monitor being filled; the per-monitor high water (not the ring) is the idempotence.
        Scope monitors (mentions / DMs) share one run (``backfill.py``); ``rerun`` is the delayed
        second pass for search-index lag (mentions only)."""
        if self.monitor_eligibility() is not None:
            return
        adapter = self._manager.adapter_for(self.relay_id)
        now = self._now()
        run = BackfillRun(now)
        mentions: list[dict[str, Any]] = []
        dms: list[dict[str, Any]] = []
        for m in list(self.store.monitors(session_id)):
            if m["status"] != ACTIVE or m.get("paused") or m.get("mode") == const.MODE_DIGEST:
                continue  # a digest has its own catch-up: the scheduler
            if m["kind"] in const.SCOPE_KINDS:
                self._reset_hold(m)
                (mentions if m["kind"] == const.KIND_MONITOR_MENTIONS else dms).append(m)
                continue
            if rerun:
                continue
            try:
                await self._backfill_monitor(adapter, m, now)
            except RelayError as e:
                self.store.touch_monitor(m["id"], last_error=safe_error_code(e.code)[:60])
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("Monitor backfill failed")
        try:
            if dms and not rerun:
                await backfill_dms(self, adapter, dms, run)
            if mentions:
                await backfill_mentions(self, adapter, mentions, run)
        except asyncio.CancelledError:
            raise
        except RelayError as e:
            run.counts["rate_limited" if e.code == "ratelimited" else "error"] += 1
            run.note_gap(now - const.BACKFILL_MARGIN_SECONDS)
        except Exception:
            logger.exception("Scope monitor backfill failed")
            run.counts["error"] += 1
            run.note_gap(now - const.BACKFILL_MARGIN_SECONDS)
        await self._finish_scope_run(run, [*dms, *mentions], rerun)
        if mentions and not rerun:
            self._schedule_mention_rerun(session_id)

    def _reset_hold(self, monitor: dict[str, Any]) -> None:
        """A failed / lost / cancelled envelope: re-collect from the durable cursor. The keys that were
        CONFIRMED delivered (persisted) stay known, so the re-read never repeats them."""
        mid = monitor["id"]
        if mid in self._hold:
            self._high_water[mid] = monitor.get("last_seen_ts") or self._ts_str(self._now())
            persisted = monitor.get("recent_keys") or []
            self._recent_keys[mid] = OrderedDict((k, None) for k in persisted)
        self._hold.discard(mid)

    async def _finish_scope_run(
        self, run: BackfillRun, monitors: list[dict[str, Any]], rerun: bool
    ) -> None:
        for reason, n in run.counts.items():
            self._drops[f"monitor_{reason}"] += n
        if not rerun:
            self.last_backfill = {
                "at": run.now, "gap": run.gap, "gap_from": run.gap_from,
                "truncated": bool(run.counts.get("truncated")), "counts": dict(run.counts),
            }
        if not run.counts and not run.gap:
            return
        if run.gap:
            for sid in {m["session_id"] for m in monitors}:
                prior = self._gaps.get(sid)
                start = min(run.gap_from if run.gap_from is not None else run.now, prior[0] if prior else run.now)
                self._gaps[sid] = (start, run.now)
        await self._rec(
            event="monitor_backfill", outcome="truncated" if run.gap else "ok",
            code="gap_notice" if run.gap else ("rerun" if rerun else "scope"),
            count=run.hydrations, reason_counts=dict(run.counts),
        )

    def _schedule_mention_rerun(self, session_id: str | None) -> None:
        """One delayed second pass (the search index lags): at most one pending at a time."""
        if self._stopping:
            return
        self._rerun_sessions.add(session_id)
        if self._rerun_task is not None and not self._rerun_task.done():
            return
        try:
            self._rerun_task = asyncio.get_running_loop().create_task(
                self._mention_rerun(), name=f"inbound-mention-rerun-{self.relay_id}"
            )
        except RuntimeError:
            pass

    async def _mention_rerun(self) -> None:
        try:
            await self._rerun_sleep(const.MENTION_RERUN_DELAY_SECONDS)
            sessions, self._rerun_sessions = self._rerun_sessions, set()
            for sid in (None,) if None in sessions else sorted(sessions):
                await self.backfill_monitors(sid, rerun=True)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Mentions backfill re-run failed")

    async def _backfill_monitor(self, adapter, m: dict[str, Any], now: float) -> None:
        mid = m["id"]
        durable = m.get("last_seen_ts") or self._ts_str(now)
        self._reset_hold(m)  # a failed / lost / cancelled envelope: re-collect from the durable cursor
        high = self._high_water.get(mid) or durable
        floor = now - const.MONITOR_BACKFILL_MAX_AGE_SECONDS
        older_omitted = _tsf(durable) < floor
        oldest = self._ts_str(max(_tsf(high), floor))
        messages = []
        page_cursor: str | None = None
        truncated = False
        for page_no in range(const.BACKFILL_MAX_PAGES):
            if m["kind"] == const.KIND_MONITOR_THREAD:
                page = await adapter.read_thread(
                    m["channel"], m["thread_ts"], const.BACKFILL_PAGE_SIZE, page_cursor, oldest=oldest
                )
            else:
                page = await adapter.read_history(
                    m["channel"], limit=const.BACKFILL_PAGE_SIZE, oldest=oldest, cursor=page_cursor
                )
            messages.extend(page.messages)
            page_cursor = page.next_cursor
            if not page_cursor:
                break
            truncated = page_no == const.BACKFILL_MAX_PAGES - 1
        if truncated or older_omitted:
            older_omitted = True
            await self._rec(
                event="monitor_backfill", outcome="truncated",
                code="backfill_truncated", session_id=m["session_id"], monitor_id=mid,
                monitor_kind=m["kind"], channel_id=m["channel"], count=len(messages),
            )
        ctx = self._match_context()
        for msg in sorted(messages, key=lambda x: _tsf(x.ts)):
            if _tsf(msg.ts) <= _tsf(self._high_water.get(mid) or high):
                continue
            event = event_from_message(self.relay_id, msg, m["channel"], channel_type=None)
            if isinstance(event, Drop):
                continue
            if event.thread_ts is None and m["kind"] == const.KIND_MONITOR_THREAD:
                event.thread_ts = m["thread_ts"]
            if never_content(event, ctx) or not matches_monitor(event, m, ctx.owner_user_id):
                continue
            self.coalescer.add(event, [m], older_omitted=older_omitted)  # per-monitor key dedupe
            older_omitted = False


# Suspensions that also cancel envelopes of the monitor that are queued but not yet dispatched.
_CANCELLING_REASONS = frozenset({
    const.SUSPEND_CHANNEL_BLOCKED, const.SUSPEND_POLICY_UNSET, const.SUSPEND_SESSION_INACTIVE,
})

# Ignore reasons of events that DID pass the instruction trust rule (owner, self-DM, no agent marker):
# these are remembered in the dedupe ring (3a behavior); everything else is not (stage 3b-i, M2).
# `unowned_thread` is deliberately NOT remembered (issue #2396): a reply that outruns its thread record
# (the top-level instruction was missed by the stream and is only recovered later) must stay recoverable.
_CANDIDATE_IGNORES = frozenset({"no_handle", "empty"})


def parse_connection_count(payload: Any) -> int | None:
    """`num_connections` of a Socket Mode hello: an int in 1..MAX_PLAUSIBLE_CONNECTIONS, else None
    (missing / malformed is unknown, never an attention item)."""
    value = payload.get("num_connections") if isinstance(payload, dict) else None
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value if 1 <= value <= const.MAX_PLAUSIBLE_CONNECTIONS else None


def _tsf(ts: str | None) -> float:
    try:
        return float(ts or 0)
    except ValueError:
        return 0.0
