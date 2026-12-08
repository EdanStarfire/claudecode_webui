"""
SharedMcpConnectionManager — Issue #1484

Owns one upstream mcp.client.session.ClientSession per shared-enabled
McpServerConfig.id. Lazily opened on first session attach, kept alive for the
process lifetime (or until config delete with refcount==0). OAuth tokens are
read from oauth_manager and refreshed via oauth_refresh_manager. On token
refresh the upstream connection is torn down and re-opened with the new token.

Issue #1505 fix (Approach B): a per-connection owner asyncio.Task holds the
AsyncExitStack for the connection's entire lifetime.  Foreign tasks signal
close via asyncio.Event and await a closed_future — never calling
exit_stack.aclose() directly.  This avoids the anyio cancel-scope task-affinity
violation that previously caused RuntimeError on OAuth token refresh.

Issue #2234: resource subscriptions (notifications/resources/updated) are
deferred, not implemented. The decisive blocker is one layer above this
module: claude_agent_sdk's own bridge (_internal/sdk_mcp_bridge.py::_Session
._deliver()) drops every server-initiated notification unconditionally,
regardless of what capability advertised it — so even a flawless
subscribe/fan-out implementation here would have its update notifications
vanish before reaching the CLI/agent. Separately, this manager has no
per-session identity to build a subscriber map on (connections are tracked
purely by integer refcount). Revisit once claude_agent_sdk forwards
server-initiated notifications.
"""

import asyncio
import time
from contextlib import AsyncExitStack
from dataclasses import dataclass, field
from typing import Any

import anyio
import httpx
from mcp import ClientSession
from mcp.client.sse import sse_client
from mcp.client.stdio import StdioServerParameters, stdio_client
from mcp.client.streamable_http import streamable_http_client
from mcp.shared._httpx_utils import create_mcp_http_client
from mcp.types import (
    CallToolResult,
    CompleteResult,
    EmptyResult,
    GetPromptResult,
    LoggingLevel,
    Prompt,
    PromptReference,
    ReadResourceResult,
    Resource,
    ResourceTemplate,
    ResourceTemplateReference,
    TextContent,
    Tool,
)

from shared.logging_config import get_logger

from ..task_utils import task_done_log_exception
from .user_agent import apply_user_agent, log_user_agent, user_agent_for

_logger = get_logger("mcp_shared", category="MCP_SHARED")


class _CachedOpenError(RuntimeError):
    """Raised by _open_locked()'s cooldown fast-fail (see OPEN_RETRY_COOLDOWN_SECONDS).

    Its message is already a finished, human-readable reason (produced by a prior
    _describe_open_failure() call) — _describe_open_failure() returns it verbatim
    instead of re-wrapping it as "_CachedOpenError: <reason>", so a fast-failed
    retry within the cooldown window reports the identical clean text as the
    original failure, not a doubled/prefixed version of it.
    """


def _describe_open_failure(exc: BaseException) -> str:
    """Unwrap (Base)ExceptionGroup to the first leaf cause and format it concisely.

    anyio surfaces transport failures (401, DNS, TLS, refused connection) as
    ExceptionGroup wrappers; str(exc) on those yields only the opaque
    "unhandled errors in a TaskGroup (1 sub-exception)" — never the real cause.
    """
    leaf = exc
    while isinstance(leaf, ExceptionGroup | BaseExceptionGroup) and leaf.exceptions:
        leaf = leaf.exceptions[0]
    if isinstance(leaf, _CachedOpenError):
        return str(leaf)
    if isinstance(leaf, httpx.HTTPStatusError):
        response = leaf.response
        return f"{response.status_code} {response.reason_phrase}".strip()
    return f"{type(leaf).__name__}: {leaf}"


@dataclass
class _SharedConn:
    cfg_id: str
    session: ClientSession | None = None
    # Stale tools are retained across reconnect; refreshed on initialize().
    cached_tools: list[Tool] = field(default_factory=list)
    reconnect_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    refcount: int = 0
    draining: bool = False
    # Owner-task fields (Approach B, issue #1505)
    owner_task: asyncio.Task | None = None
    ready_future: asyncio.Future | None = None
    close_event: asyncio.Event | None = None
    closed_future: asyncio.Future | None = None
    generation: int = 0
    last_close_error: Exception | None = None
    # Set on every failed open attempt (distinct from last_close_error, which is
    # close-path only and typed as an exception); human-readable for direct display.
    last_open_error: str | None = None
    last_open_attempt_at: float | None = None


class SharedMcpConnectionManager:
    # Max time a tool call waits for reconnect_lock before failing
    RECONNECT_WAIT_SECONDS = 5.0
    # Max time to wait for the owner task to finish closing
    CLOSE_TIMEOUT_SECONDS = 10.0
    # After a failed open, skip re-attempting the transport for this long and
    # raise the cached reason instead — avoids reconnect storms against a down host.
    OPEN_RETRY_COOLDOWN_SECONDS = 15.0

    def __init__(self, oauth_manager, oauth_refresh_manager, credential_vault):
        self._oauth_manager = oauth_manager
        self._oauth_refresh_manager = oauth_refresh_manager
        self._vault = credential_vault
        self._conns: dict[str, _SharedConn] = {}
        self._open_locks: dict[str, asyncio.Lock] = {}
        self._pending_drains: set[str] = set()
        oauth_refresh_manager.add_broadcast_subscriber(self._on_token_refreshed)
        self._cfg_lookup = None

    # ---- public API --------------------------------------------------------

    async def get_or_open(self, cfg) -> _SharedConn:
        """Return the live shared connection for cfg.id, opening it on first call.

        Raises RuntimeError if the connection has been marked draining.
        """
        conn = self._conns.get(cfg.id)
        if conn and conn.draining:
            raise RuntimeError(
                f"MCP config '{cfg.name}' is being drained; cannot attach new sessions"
            )
        async with self._get_open_lock(cfg.id):
            conn = self._conns.get(cfg.id)
            if conn is not None and conn.draining:
                raise RuntimeError(
                    f"MCP config '{cfg.name}' is being drained; cannot attach new sessions"
                )
            if cfg.id in self._pending_drains:
                # Do not discard here: with multiple concurrent callers racing
                # a mark_draining() on a never-opened config, discarding on the
                # first match would let a later caller fall through and open a
                # real connection. Only clear_pending_drain() (re-enable) may
                # remove this marker.
                raise RuntimeError(
                    f"MCP config '{cfg.name}' is being drained; cannot attach new sessions"
                )
            if conn is None:
                conn = _SharedConn(cfg_id=cfg.id)
                self._conns[cfg.id] = conn
                await self._open_locked(cfg, conn)
            elif conn.session is None:
                await self._open_locked(cfg, conn)
            conn.refcount += 1
        _logger.info("shared MCP attach cfg=%s refcount=%d", cfg.id, conn.refcount)
        return conn

    async def release(self, cfg_id: str) -> None:
        """Decrement refcount; close upstream when refcount==0 AND draining."""
        conn = self._conns.get(cfg_id)
        if conn is None:
            return
        conn.refcount -= 1
        _logger.info(
            "shared MCP release cfg=%s refcount=%d draining=%s",
            cfg_id,
            conn.refcount,
            conn.draining,
        )
        if conn.refcount <= 0 and conn.draining:
            await self._close(cfg_id)

    async def mark_draining(self, cfg_id: str) -> None:
        """Called from config delete/disable. Close immediately if no refs.

        Serialized through the per-config open-lock so a drain that arrives
        during a first-ever open is either applied to the in-flight
        connection or recorded in _pending_drains before get_or_open can
        create a new _SharedConn — never lost to a bare `conn is None` race.
        """
        async with self._get_open_lock(cfg_id):
            conn = self._conns.get(cfg_id)
            if conn is None:
                self._pending_drains.add(cfg_id)
                return
            conn.draining = True
            if conn.refcount <= 0:
                await self._close(cfg_id)

    def clear_pending_drain(self, cfg_id: str) -> None:
        """Called on config re-enable to undo a mark_draining() recorded while
        the config had never been opened (no _SharedConn to mark). No-op if
        cfg_id has a real (possibly draining) connection — this only clears
        the no-conn-yet marker.
        """
        self._pending_drains.discard(cfg_id)

    async def list_tools(self, cfg) -> list[Tool]:
        """Return cached tools, opening the connection if needed.

        Raises on failure — used by direct callers (e.g. the Library "Show tools"
        diagnostic in application_service.get_mcp_config_tools()) that need to
        distinguish a genuine connection failure from an empty tool list. Use
        list_tools_or_cached() instead for a caller that must never raise.
        """
        conn = await self._ensure_open(cfg)
        return list(conn.cached_tools)

    async def list_tools_or_cached(self, cfg) -> list[Tool]:
        """Like list_tools(), but degrades to the last-known cached tools (empty if
        never populated) instead of raising — mirrors call_tool()'s "degrade, don't
        raise" contract. Used by the in-process SDK proxy server (build_proxy_server),
        since the SDK calls list_tools() on every attached server at its own connect
        time — a proxy that failed once must not take down the SDK's own connection
        to it (unlike the Library diagnostic path, which needs list_tools()'s raise).
        """
        try:
            return await self.list_tools(cfg)
        except Exception:
            _logger.warning(
                "shared MCP list_tools failed cfg=%s — returning cached tools", cfg.id
            )
            conn = self._conns.get(cfg.id)
            return list(conn.cached_tools) if conn else []

    async def list_resources(self, cfg) -> list[Resource]:
        """Return the upstream server's resources, degrading to an empty list on
        failure rather than raising — mirrors list_tools_or_cached()'s contract.
        Unlike cached_tools, no persisted cache field exists here: there's no
        existing direct caller needing last-known-good data across a reconnect
        window, so a fresh call is made every time.
        """
        try:
            conn = await self._ensure_open(cfg)
            result = await conn.session.list_resources()
            return list(result.resources)
        except Exception:
            _logger.warning(
                "shared MCP list_resources failed cfg=%s — returning empty list", cfg.id
            )
            return []

    async def list_resource_templates(self, cfg) -> list[ResourceTemplate]:
        """Like list_resources(), for resource templates."""
        try:
            conn = await self._ensure_open(cfg)
            result = await conn.session.list_resource_templates()
            return list(result.resource_templates)
        except Exception:
            _logger.warning(
                "shared MCP list_resource_templates failed cfg=%s — returning empty list",
                cfg.id,
            )
            return []

    async def list_prompts(self, cfg) -> list[Prompt]:
        """Like list_resources(), for prompts."""
        try:
            conn = await self._ensure_open(cfg)
            result = await conn.session.list_prompts()
            return list(result.prompts)
        except Exception:
            _logger.warning(
                "shared MCP list_prompts failed cfg=%s — returning empty list", cfg.id
            )
            return []

    async def call_tool(self, cfg, name: str, arguments: dict[str, Any]) -> CallToolResult:
        """Forward a tool call to the upstream session.

        If a reconnect is in progress, wait up to RECONNECT_WAIT_SECONDS on
        reconnect_lock, then either retry or return a structured error.

        A failed (re)open attempt raises out of _ensure_open() itself — caught
        here and unwrapped via _describe_open_failure() so a fresh/lapsed-cooldown
        reattach failure is reported with the same human-readable reason as the
        already-registered-conn case, never the raw opaque ExceptionGroup text.
        """
        try:
            conn = await self._ensure_open(cfg)
        except Exception as exc:
            return _disconnect_error_result_named(cfg.id, _describe_open_failure(exc))
        try:
            return await asyncio.wait_for(
                self._call_tool_locked(conn, name, arguments),
                timeout=self.RECONNECT_WAIT_SECONDS + 30.0,
            )
        except TimeoutError:
            return _disconnect_error_result_named(cfg.id)
        except Exception as exc:
            _logger.exception("shared MCP call_tool failed cfg=%s tool=%s", cfg.id, name)
            return _internal_error_result(cfg, exc)

    async def read_resource(self, cfg, uri: str) -> ReadResourceResult:
        """Forward a resource read to the upstream session.

        Explicit, caller-triggered action — unlike call_tool()'s degrade-and-
        return-a-result contract, this raises a descriptive exception on
        disconnect/failure rather than returning a stub result (a silent empty
        resource would look like a successful one). Safe to raise: the SDK's
        per-request exception handling (claude_agent_sdk's SdkMcpBridge runs
        Server.run(raise_exceptions=False)) converts this into a clean
        JSON-RPC error without crashing the session's connection to this proxy.
        See _call_locked().
        """
        return await self._call_locked(cfg, lambda session: session.read_resource(uri))

    async def get_prompt(
        self, cfg, name: str, arguments: dict[str, str] | None = None
    ) -> GetPromptResult:
        """Forward a prompt retrieval to the upstream session. See read_resource()."""
        return await self._call_locked(cfg, lambda session: session.get_prompt(name, arguments))

    async def complete(
        self,
        cfg,
        ref: ResourceTemplateReference | PromptReference,
        argument: dict[str, str],
        context_arguments: dict[str, str] | None = None,
    ) -> CompleteResult:
        """Forward an argument-completion request to the upstream session.
        See read_resource()."""
        return await self._call_locked(
            cfg, lambda session: session.complete(ref, argument, context_arguments)
        )

    async def set_logging_level(self, cfg, level: LoggingLevel) -> EmptyResult:
        """Forward a logging-level change to the upstream session. See read_resource()."""
        return await self._call_locked(cfg, lambda session: session.set_logging_level(level))

    async def shutdown(self) -> None:
        """Close every upstream connection. Called from SessionCoordinator.cleanup()."""
        for cfg_id in list(self._conns):
            try:
                await self._close(cfg_id)
            except Exception:
                _logger.exception("Error closing shared MCP cfg=%s", cfg_id)

    def set_cfg_lookup(self, fn) -> None:
        """Inject a coroutine that resolves a server_id to McpServerConfig."""
        self._cfg_lookup = fn

    # ---- private -----------------------------------------------------------

    def _get_open_lock(self, cfg_id: str) -> asyncio.Lock:
        lock = self._open_locks.get(cfg_id)
        if lock is None:
            lock = asyncio.Lock()
            self._open_locks[cfg_id] = lock
        return lock

    async def _ensure_open(self, cfg) -> _SharedConn:
        conn = self._conns.get(cfg.id)
        if conn is None or conn.session is None:
            conn = await self.get_or_open(cfg)
            # get_or_open() incremented refcount; _ensure_open is not a lifecycle
            # call — compensate so caller's refcount stays correct.
            conn.refcount -= 1
        return conn

    async def _call_tool_locked(
        self, conn: _SharedConn, name: str, arguments: dict
    ) -> CallToolResult:
        try:
            await asyncio.wait_for(
                conn.reconnect_lock.acquire(),
                timeout=self.RECONNECT_WAIT_SECONDS,
            )
        except TimeoutError:
            return _disconnect_error_result_named(conn.cfg_id)
        try:
            session = conn.session
            if session is None:
                reason = conn.last_open_error or (
                    str(conn.last_close_error) if conn.last_close_error else None
                )
                return _disconnect_error_result_named(conn.cfg_id, reason)
            try:
                return await session.call_tool(name, arguments)
            except (anyio.ClosedResourceError, anyio.BrokenResourceError):
                _logger.warning(
                    "shared MCP upstream closed during call cfg=%s tool=%s — marking disconnected",
                    conn.cfg_id,
                    name,
                )
                await self._mark_disconnected_locked(conn)
                return _disconnect_error_result_named(conn.cfg_id)
        finally:
            conn.reconnect_lock.release()

    async def _call_locked(self, cfg, coro_fn):
        """Shared lock-acquire/timeout/session-None-check boilerplate for the 4
        single-item methods (read_resource, get_prompt, complete,
        set_logging_level). Opens the connection if needed, acquires
        conn.reconnect_lock with the same RECONNECT_WAIT_SECONDS timeout as
        _call_tool_locked(), then runs coro_fn(session) against the live
        upstream session — bounding the whole operation (lock wait + upstream
        call) the same way call_tool() bounds _call_tool_locked(), so a hung
        upstream call can't monopolize reconnect_lock and starve call_tool().

        Raises a descriptive RuntimeError (reusing _describe_open_failure for
        an open failure, or the cached last_open_error/last_close_error for an
        already-registered disconnected conn) rather than degrading to a stub
        result — callers of these 4 methods are explicit, caller-triggered
        actions where a silent empty/stub result would be misleading. Mirrors
        _call_tool_locked()'s anyio.ClosedResourceError/BrokenResourceError
        handling: marks the conn disconnected so the next call reopens it,
        rather than leaving conn.session pointed at a dead session forever.
        Any other exception from coro_fn itself propagates unchanged.
        """

        async def _run():
            try:
                conn = await self._ensure_open(cfg)
            except Exception as exc:
                raise RuntimeError(
                    f"Upstream MCP server (config={cfg.id}) is disconnected "
                    f"({_describe_open_failure(exc)}); try again in a few seconds."
                ) from exc
            try:
                await asyncio.wait_for(
                    conn.reconnect_lock.acquire(),
                    timeout=self.RECONNECT_WAIT_SECONDS,
                )
            except TimeoutError:
                raise RuntimeError(
                    f"Upstream MCP server (config={cfg.id}) is disconnected; "
                    "try again in a few seconds."
                ) from None
            try:
                session = conn.session
                if session is None:
                    reason = conn.last_open_error or (
                        str(conn.last_close_error) if conn.last_close_error else None
                    )
                    detail = f" ({reason})" if reason else ""
                    raise RuntimeError(
                        f"Upstream MCP server (config={cfg.id}) is disconnected{detail}; "
                        "try again in a few seconds."
                    )
                try:
                    return await coro_fn(session)
                except (anyio.ClosedResourceError, anyio.BrokenResourceError):
                    _logger.warning(
                        "shared MCP upstream closed during call cfg=%s — marking disconnected",
                        cfg.id,
                    )
                    await self._mark_disconnected_locked(conn)
                    raise RuntimeError(
                        f"Upstream MCP server (config={cfg.id}) is disconnected; "
                        "try again in a few seconds."
                    ) from None
            finally:
                conn.reconnect_lock.release()

        try:
            return await asyncio.wait_for(_run(), timeout=self.RECONNECT_WAIT_SECONDS + 30.0)
        except TimeoutError:
            raise RuntimeError(
                f"Upstream MCP server (config={cfg.id}) is disconnected; "
                "try again in a few seconds."
            ) from None

    async def _run_connection(
        self,
        cfg,
        conn: _SharedConn,
        generation: int,
        ready_fut: asyncio.Future,
        close_event: asyncio.Event,
        closed_fut: asyncio.Future,
    ) -> None:
        """Owner coroutine: holds AsyncExitStack for the connection lifetime.

        Parks on close_event after the session is initialised, then exits the
        stack from inside this task — avoiding any cross-task cancel-scope violation.
        """
        stack = AsyncExitStack()
        try:
            try:
                async with stack:
                    read, write = await self._enter_transport(cfg, stack)
                    session = await stack.enter_async_context(ClientSession(read, write))
                    await session.initialize()
                    list_result = await session.list_tools()
                    if generation == conn.generation:
                        conn.session = session
                        conn.cached_tools = list(list_result.tools)
                        _logger.info(
                            "shared MCP opened cfg=%s tools=%d",
                            cfg.id,
                            len(conn.cached_tools),
                        )
                    if not ready_fut.done():
                        ready_fut.set_result(None)
                    # Park here; the stack exits cleanly when we return.
                    await close_event.wait()
                # Stack closed cleanly inside this task.
                closed_fut.set_result(None)
            except BaseException as exc:
                if not ready_fut.done():
                    ready_fut.set_exception(exc)
                closed_fut.set_result(exc if isinstance(exc, Exception) else None)
                if not isinstance(exc, Exception):
                    raise
        finally:
            if generation == conn.generation:
                conn.session = None
                conn.owner_task = None
                conn.close_event = None
                conn.ready_future = None
                conn.closed_future = None

    async def _open_locked(self, cfg, conn: _SharedConn) -> None:
        """Spawn an owner task that opens the transport and parks until close_event.

        If the previous attempt failed within OPEN_RETRY_COOLDOWN_SECONDS, skip the
        real transport attempt and raise the cached reason immediately — avoids a
        reconnect storm against a host that's still down.
        """
        now = time.monotonic()
        if (
            conn.last_open_error is not None
            and conn.last_open_attempt_at is not None
            and (now - conn.last_open_attempt_at) < self.OPEN_RETRY_COOLDOWN_SECONDS
        ):
            raise _CachedOpenError(conn.last_open_error)

        loop = asyncio.get_running_loop()
        ready_fut: asyncio.Future = loop.create_future()
        close_event = asyncio.Event()
        closed_fut: asyncio.Future = loop.create_future()

        conn.generation += 1
        generation = conn.generation
        conn.close_event = close_event
        conn.closed_future = closed_fut
        conn.ready_future = ready_fut

        task = asyncio.create_task(
            self._run_connection(cfg, conn, generation, ready_fut, close_event, closed_fut),
            name=f"shared-mcp-owner-{cfg.id}-{generation}",
        )
        task.add_done_callback(task_done_log_exception)
        conn.owner_task = task

        conn.last_open_attempt_at = now
        try:
            await asyncio.wait_for(
                asyncio.shield(ready_fut),
                timeout=self.RECONNECT_WAIT_SECONDS + 30.0,
            )
        except (TimeoutError, Exception) as exc:
            # Wait for the owner to finish cleanup before re-raising.
            try:
                await asyncio.wait_for(asyncio.shield(closed_fut), timeout=5.0)
            except Exception:
                pass
            conn.last_open_error = _describe_open_failure(exc)
            raise
        else:
            conn.last_open_error = None
            conn.last_open_attempt_at = None

    async def _close_owner_locked(self, conn: _SharedConn) -> Exception | None:
        """Signal the owner task to close and await its completion.

        Safe to call from any task — never touches the AsyncExitStack directly.
        Returns the cleanup exception (if any), or None on clean close.
        """
        if conn.owner_task is None:
            return None
        close_event = conn.close_event
        closed_fut = conn.closed_future
        owner_task = conn.owner_task
        if close_event is not None:
            close_event.set()
        if closed_fut is None:
            return None
        try:
            result = await asyncio.wait_for(
                asyncio.shield(closed_fut), timeout=self.CLOSE_TIMEOUT_SECONDS
            )
        except TimeoutError:
            _logger.error(
                "shared MCP owner close timed out cfg=%s — cancelling owner task",
                conn.cfg_id,
            )
            owner_task.cancel()
            try:
                await owner_task
            except BaseException:
                pass
            err = TimeoutError("shared MCP owner close timed out")
            conn.last_close_error = err
            return err
        try:
            await owner_task
        except BaseException:
            pass
        if result is not None:
            conn.last_close_error = result
        return result

    async def _mark_disconnected_locked(self, conn: _SharedConn) -> None:
        """Tear down the dead session via the owner task. Caller must hold conn.reconnect_lock."""
        err = await self._close_owner_locked(conn)
        if err is not None:
            _logger.exception(
                "Error closing owner on disconnect cfg=%s: %s", conn.cfg_id, err
            )
        conn.session = None

    async def _close(self, cfg_id: str) -> None:
        """Close the upstream connection and remove from _conns."""
        conn = self._conns.get(cfg_id)
        if conn is None:
            return
        err = await self._close_owner_locked(conn)
        if err is not None:
            _logger.error("Error during shared MCP close cfg=%s: %s", cfg_id, err)
        self._conns.pop(cfg_id, None)
        _logger.info("shared MCP closed cfg=%s", cfg_id)

    async def _on_token_refreshed(self, server_id: str) -> None:
        """(Re)connect upstream with the freshly refreshed token.

        Called from OAuthRefreshManager._refresh_loop after a successful refresh.
        Also handles a connection that has never successfully opened (e.g. session
        started with an expired/absent token) — not just one that was open and
        later dropped — since a fresh token is exactly the signal that a
        previously-failing open is now worth retrying.
        """
        conn = self._conns.get(server_id)
        if conn is None:
            return
        _logger.info("shared MCP token refresh — reconnecting cfg=%s", server_id)
        async with self._get_open_lock(server_id):
            async with conn.reconnect_lock:
                cfg = await self._lookup_cfg(server_id)
                if cfg is None:
                    _logger.warning(
                        "shared MCP refresh: cfg %s not found, leaving conn closed", server_id
                    )
                    return
                if conn.session is not None:
                    await self._mark_disconnected_locked(conn)
                # A token refresh is a strong signal the failure cause just
                # changed — bypass the open-retry cooldown for this attempt.
                conn.last_open_attempt_at = None
                try:
                    await self._open_locked(cfg, conn)
                except Exception:
                    _logger.exception("Reconnect after refresh failed cfg=%s", server_id)

    async def _enter_transport(self, cfg, stack: AsyncExitStack):
        """Open the right client transport based on cfg.type.

        All user-visible config fields (url, headers, command, args, env) are
        passed through secret_resolver first so any ${secret:NAME} references
        are replaced with the plaintext value from the vault.
        """
        from ..mcp_config_manager import McpServerType
        from .secret_resolver import (
            resolve_secret_refs_in_list,
            resolve_secret_refs_in_mapping,
            resolve_secret_refs_in_str,
        )

        if cfg.type == McpServerType.HTTP:
            url = await resolve_secret_refs_in_str(cfg.url or "", self._vault)
            headers = await self._build_headers(cfg)
            # mcp 2.x's streamable_http_client no longer takes a `headers` kwarg
            # directly — headers go on the httpx2.AsyncClient passed as `http_client`.
            http_client = await stack.enter_async_context(create_mcp_http_client(headers=headers))
            ctx = streamable_http_client(url=url, http_client=http_client, terminate_on_close=True)
            # mcp 2.x's streamable_http_client yields a 2-tuple (no get_session_id
            # callable like mcp 1.x did).
            read, write = await stack.enter_async_context(ctx)
            return read, write
        elif cfg.type == McpServerType.SSE:
            url = await resolve_secret_refs_in_str(cfg.url or "", self._vault)
            headers = await self._build_headers(cfg)
            ctx = sse_client(url=url, headers=headers)
            read, write = await stack.enter_async_context(ctx)
            return read, write
        elif cfg.type == McpServerType.STDIO:
            command = await resolve_secret_refs_in_str(cfg.command or "", self._vault)
            args = await resolve_secret_refs_in_list(list(cfg.args or []), self._vault)
            env = await resolve_secret_refs_in_mapping(dict(cfg.env or {}), self._vault)
            params = StdioServerParameters(
                command=command, args=args or [], env=env or None
            )
            read, write = await stack.enter_async_context(stdio_client(params))
            return read, write
        raise ValueError(f"Unsupported MCP type for shared connection: {cfg.type}")

    async def _build_headers(self, cfg) -> dict[str, str] | None:
        """Build headers dict with secret-refs resolved and OAuth Bearer token if applicable."""
        from ..mcp_config_manager import McpServerType
        from .secret_resolver import resolve_secret_refs_in_mapping

        if cfg.type not in (McpServerType.HTTP, McpServerType.SSE):
            return None
        headers = await resolve_secret_refs_in_mapping(dict(cfg.headers or {}), self._vault)
        headers = headers or {}
        if cfg.oauth_enabled:
            token = await self._oauth_manager.get_stored_token(cfg.id)
            if token:
                headers["Authorization"] = f"Bearer {token.access_token}"
        # Issue #2400: configured User-Agent wins over a `User-Agent` entry in `headers`.
        ua = user_agent_for(cfg)
        log_user_agent("shared", cfg.id, ua)
        headers = apply_user_agent(headers, ua) or {}
        return headers or None

    async def _lookup_cfg(self, server_id: str):
        if self._cfg_lookup is None:
            return None
        return await self._cfg_lookup(server_id)


def _disconnect_error_result_named(cfg_id: str, reason: str | None = None) -> CallToolResult:
    detail = f" ({reason})" if reason else ""
    return CallToolResult(
        content=[
            TextContent(
                type="text",
                text=(
                    f"Upstream MCP server (config={cfg_id}) is disconnected{detail}; "
                    "try again in a few seconds."
                ),
            )
        ],
        isError=True,
    )


def _internal_error_result(cfg, exc: Exception) -> CallToolResult:
    return CallToolResult(
        content=[
            TextContent(
                type="text",
                text=f"Shared MCP proxy error for {cfg.id}: {exc!r}",
            )
        ],
        isError=True,
    )
