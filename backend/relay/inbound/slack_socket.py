"""Real SocketTransport on ``slack_sdk``'s aiohttp SocketModeClient (issue #2103 stage 3a, D1).

``slack_sdk`` is imported lazily inside ``connect()``: a missing library makes the service report
``transport_unavailable`` instead of breaking Backend start. The app-level token is read at
connect time only, handed to the client and never logged; errors are reduced to sanitised codes.

The SDK's own reconnect loop retries every few seconds forever, including on a revoked token, so
the client subclass takes ``issue_new_wss_url`` failures out of its hands: the client is closed
and the failure reported, and the supervisor (``service.py``) applies the backoff policy.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable
from typing import Any

from ..adapter import RelayError
from ..safety import safe_error_code
from . import constants as const
from .liveness import LivenessWatchdog
from .transport import (
    EnvelopeHandler,
    RawEnvelope,
    StateHandler,
    TransportAuthError,
    TransportUnavailableError,
)

logger = logging.getLogger(__name__)

AUTH_ERROR_CODES = frozenset({
    "invalid_auth", "not_authed", "token_revoked", "token_expired", "account_inactive",
    "invalid_token", "missing_scope", "no_permission", "not_allowed_token_type",
})


class SlackSocketTransport:
    def __init__(
        self, token_provider: Callable[[], str], *,
        mono: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        close_timeout: float = const.CLIENT_CLOSE_TIMEOUT_SECONDS,
    ) -> None:
        self._mono, self._sleep, self._close_timeout = mono, sleep, close_timeout
        self._watchdog = LivenessWatchdog(mono, const.STALL_THRESHOLD_SECONDS)
        self._watch_task: asyncio.Task | None = None
        self._cleanup_tasks: set[asyncio.Task] = set()
        self._token_provider = token_provider  # sync; runs in a thread (keyring can block)
        self._on_envelope: EnvelopeHandler | None = None
        self._on_state: StateHandler | None = None
        self._client: Any = None
        self._fatal: str | None = None

    def set_handlers(self, on_envelope: EnvelopeHandler, on_state: StateHandler) -> None:
        self._on_envelope = on_envelope
        self._on_state = on_state

    def _emit(self, state: str) -> None:
        if self._on_state is not None:
            self._on_state(state)

    async def connect(self) -> None:
        try:
            from slack_sdk.errors import SlackApiError
            from slack_sdk.socket_mode.aiohttp import SocketModeClient
            from slack_sdk.web.async_client import AsyncWebClient
        except ImportError:
            raise TransportUnavailableError("slack_sdk_missing") from None
        try:
            token = await asyncio.to_thread(self._token_provider)
        except RelayError:
            raise TransportAuthError("not_authed") from None
        transport = self

        class _GuardedClient(SocketModeClient):
            async def issue_new_wss_url(self) -> str:
                try:
                    return await super().issue_new_wss_url()
                except SlackApiError as e:
                    code = safe_error_code((getattr(e, "response", None) or {}).get("error"))
                except Exception:
                    code = "network_error"
                self.closed = True  # stop the SDK's endless retry loop; the supervisor decides
                transport._fail(code)
                raise TransportUnavailableError(code)

        sdk_logger = logging.getLogger("backend.relay.inbound.slack_sdk")
        sdk_logger.setLevel(logging.WARNING)
        client = _GuardedClient(
            app_token=token, web_client=AsyncWebClient(), logger=sdk_logger,
            auto_reconnect_enabled=True,
        )
        del token
        client.message_listeners.append(self._listener)
        self._client = client
        self._fatal = None
        try:
            await client.connect()
        except TransportUnavailableError:
            pass
        except Exception:
            self._fatal = self._fatal or "network_error"
        if self._fatal is not None or client.closed:
            code = self._fatal or "network_error"
            await self._close_client()
            if code in AUTH_ERROR_CODES:
                raise TransportAuthError(code)
            raise TransportUnavailableError(code)
        self._watchdog.reset()
        self._watch_task = asyncio.get_running_loop().create_task(
            self._watch(client), name="inbound-liveness-watchdog",
        )

    async def _watch(self, client: Any) -> None:
        """Liveness watchdog (issue #2390): no network calls, only the SDK's own transport state.

        The SDK's recovery (ping, reconnect) all runs in one task of its own that can wedge or retry
        forever without reporting anything, so this loop judges the connection from outside."""
        bad = 0
        degraded = False
        while self._client is client and self._fatal is None:
            await self._sleep(const.WATCHDOG_INTERVAL_SECONDS)
            if self._client is not client or self._fatal is not None:
                return  # closed, or already reported as dropped / auth_failed: never a stall
            try:
                self._watchdog.observe_pong(getattr(client, "last_ping_pong_time", None))
                try:
                    sdk_ok = bool(await client.is_connected())
                except Exception:
                    sdk_ok = False
                if self._watchdog.stalled():
                    logger.warning(
                        "Socket Mode connection stalled (no proof of life for %.0f s)",
                        self._watchdog.idle_seconds(),
                    )
                    self._emit("stalled")
                    return  # one `stalled` per transport instance; the supervisor builds a new one
                if sdk_ok:
                    bad = 0
                    if degraded:
                        degraded = False
                        self._emit("connected")
                else:
                    bad += 1
                    if bad >= const.SDK_RECONNECTING_SAMPLES and not degraded:
                        degraded = True
                        self._emit("reconnecting")
            except Exception:  # a dead watchdog would silently disable detection: keep sampling
                logger.exception("Socket Mode liveness check failed")

    def _fail(self, code: str) -> None:
        self._fatal = code
        self._emit("auth_failed" if code in AUTH_ERROR_CODES else "dropped")

    async def _listener(self, client: Any, message: dict, raw: str) -> None:
        self._watchdog.proof()  # any received Slack message proves the transport is alive
        handler = self._on_envelope
        if handler is None:
            return
        kind = message.get("type")
        if kind == "hello":
            self._emit("connected")
            await handler(RawEnvelope("", "hello", message))
            return
        envelope_id = message.get("envelope_id")
        if kind == "events_api" and envelope_id:
            payload = message.get("payload")
            await handler(RawEnvelope(
                str(envelope_id), "events_api", payload if isinstance(payload, dict) else {},
                int(message.get("retry_attempt") or 0),
            ))
        # ack after the handler returned (it raising skips the ack: Slack redelivers, dedupe absorbs)
        if envelope_id:
            await client.send_socket_mode_response({"envelope_id": envelope_id})

    async def _close_client(self) -> None:
        client, self._client = self._client, None
        task, self._watch_task = self._watch_task, None
        if task is not None and task is not asyncio.current_task():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)  # joined: no sampler outlives the close
        if client is None:
            return
        try:
            await asyncio.wait_for(client.close(), self._close_timeout)
        except TimeoutError:
            # SDK close() can hang on a dead peer and never reaches its own task cancellation: abandon
            # the client, cancelling its tasks (a wedged monitor included) ourselves.
            logger.warning("Socket client close timed out; abandoning the connection")
            self._abandon(client)
        except asyncio.CancelledError:
            self._abandon(client)  # stop() cancelled us mid-close: still release the SDK tasks
            raise
        except Exception:
            logger.debug("Socket client close failed", exc_info=True)
            self._abandon(client)  # SDK close() raised before cancelling its own tasks

    def _abandon(self, client: Any) -> None:
        for name in ("current_session_monitor", "message_receiver", "message_processor"):
            sdk_task = getattr(client, name, None)
            if sdk_task is not None:
                sdk_task.cancel()
        http = getattr(client, "aiohttp_client_session", None)
        if http is not None:
            cleanup = asyncio.get_running_loop().create_task(self._close_http(http))
            self._cleanup_tasks.add(cleanup)
            cleanup.add_done_callback(self._cleanup_tasks.discard)

    async def _close_http(self, http: Any) -> None:
        try:
            await asyncio.wait_for(http.close(), self._close_timeout)
        except Exception:
            logger.debug("Abandoned aiohttp session close failed", exc_info=True)

    async def disconnect(self) -> None:
        await self._close_client()
