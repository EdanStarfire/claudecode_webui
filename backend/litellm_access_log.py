"""Per-session LiteLLM access log (issue #1464).

``AccessLogCallback`` is registered with the embedded LiteLLM proxy and turns every finished
request into one ``source=litellm`` v2 event (schema: ``docker/proxy/access_events.py``) in
``sessions/<id>/docker_claude_data/proxy/litellm.log``. That file is created and written by the
Backend (host user) only; the sidecar's ``access.log`` stays uid 9999's (issue #2416), and the
reader merges both.

Hard rules:
- The callback never raises and never blocks: it builds the event and ``put_nowait``s it on a
  bounded queue; a single writer task does the file I/O in a thread.
- Only enum, alias and numeric fields are logged, plus the exception CLASS name: never messages,
  prompts, model output, headers or keys (LiteLLM kwargs carry all of them; none is read).
- A full queue, a full disk or a permission error drops events and is counted; it never reaches
  the request.
"""

from __future__ import annotations

import asyncio
import os
import re
import time
from pathlib import Path

from litellm.integrations.custom_logger import CustomLogger

from backend.docker.proxy import access_events
from shared.logging_config import get_logger

logger = get_logger("litellm_access_log", category="LEGION")

LOG_NAME = "litellm.log"
QUEUE_SIZE = 1000
_WARN_EVERY_SECONDS = 60.0
_SAFE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")


def _ms_between(start, end) -> int | None:
    try:
        return max(0, round((end - start).total_seconds() * 1000))
    except Exception:
        return None


def event_from_kwargs(kwargs: dict, start_time, end_time) -> tuple[str, dict] | None:
    """``(session_id, event)`` for one LiteLLM callback, or None when the session is unknown.

    Reads only ``model``, the virtual key's ``user_api_key_user_id`` (our ``auth_callback``
    sets it to the session id) and, on failure, the exception's class name and status code.
    """
    params = kwargs.get("litellm_params") or {}
    session_id = (params.get("metadata") or {}).get("user_api_key_user_id")
    if not session_id:
        session_id = ((kwargs.get("standard_logging_object") or {}).get("metadata") or {}).get(
            "user_api_key_user_id"
        )
    if not isinstance(session_id, str) or not _SAFE_ID.match(session_id):
        return None
    alias = kwargs.get("model")
    alias = alias if isinstance(alias, str) else None
    exc = kwargs.get("exception")
    fields = {
        "source": "litellm",
        "event": "error" if exc is not None else "allow",
        "session_id": session_id,
        "routed_via_litellm": True,
        "status": getattr(exc, "status_code", None) if exc is not None else 200,
        "latency_ms": _ms_between(start_time, end_time),
        "litellm_model": alias,
        "catalog_entry": access_events.catalog_entry_of(alias),
    }
    if exc is not None:
        fields["error_code"] = type(exc).__name__
    return session_id, access_events.build_event(**fields)


class AccessLogCallback(CustomLogger):
    """LiteLLM custom logger: queue-only, exceptions swallowed."""

    def __init__(self, get_writer=None):
        super().__init__()
        self._get_writer = get_writer or get_active_writer

    async def async_log_success_event(self, kwargs, response_obj, start_time, end_time):
        self._record(kwargs, start_time, end_time)

    async def async_log_failure_event(self, kwargs, response_obj, start_time, end_time):
        self._record(kwargs, start_time, end_time)

    def _record(self, kwargs, start_time, end_time) -> None:
        try:
            writer = self._get_writer()
            if writer is None:
                return
            item = event_from_kwargs(kwargs, start_time, end_time)
            if item is not None:
                writer.submit(*item)
        except Exception:  # logging must never reach the request
            return


class AccessLogWriter:
    """Single writer task over a bounded queue; appends to ``litellm.log`` per session."""

    def __init__(self, sessions_dir: Path, *, queue_size: int = QUEUE_SIZE,
                 max_bytes: int | None = None):
        self._sessions_dir = Path(sessions_dir)
        self._queue: asyncio.Queue | None = None
        self._queue_size = queue_size
        self._max_bytes = max_bytes
        self._caps: dict[str, access_events.LogCap] = {}
        self._task: asyncio.Task | None = None
        self.dropped = 0
        self._warned_at = -_WARN_EVERY_SECONDS

    # -- producer side (event loop, never blocks) ------------------------------------------

    def submit(self, session_id: str, event: dict) -> None:
        if self._queue is None:
            return
        try:
            self._queue.put_nowait((session_id, event))
        except asyncio.QueueFull:
            self.dropped += 1
            now = time.monotonic()
            if now - self._warned_at >= _WARN_EVERY_SECONDS:
                self._warned_at = now
                logger.warning(f"litellm access log queue full; {self.dropped} event(s) dropped")

    # -- lifecycle ---------------------------------------------------------------------------

    def start(self) -> None:
        if self._task is not None and not self._task.done():
            return
        self._queue = asyncio.Queue(maxsize=self._queue_size)
        self._task = asyncio.create_task(self._run())

    async def stop(self, drain_timeout: float = 2.0) -> None:
        task, queue = self._task, self._queue
        self._task = None
        if task is None:
            return
        if queue is not None:
            try:
                await asyncio.wait_for(queue.join(), timeout=drain_timeout)
            except (TimeoutError, asyncio.CancelledError):
                pass
        task.cancel()
        try:
            await task
        except (asyncio.CancelledError, Exception):
            pass
        self._queue = None

    # -- consumer side -----------------------------------------------------------------------

    async def _run(self) -> None:
        queue = self._queue
        while True:
            session_id, event = await queue.get()
            try:
                await asyncio.to_thread(self._append, session_id, event)
            except Exception as exc:
                self.dropped += 1
                logger.warning(f"litellm access log write failed: {exc.__class__.__name__}")
            finally:
                queue.task_done()

    def _append(self, session_id: str, event: dict) -> None:
        """Append one line; creates ``proxy/`` (host-owned) only for a session that exists."""
        session_dir = self._sessions_dir / session_id
        if not session_dir.is_dir():
            return  # deleted session: never recreate its directory
        proxy_dir = session_dir / "docker_claude_data" / "proxy"
        proxy_dir.mkdir(parents=True, exist_ok=True, mode=0o711)
        line = access_events.serialize_event(event).encode("utf-8")
        fd = os.open(proxy_dir / LOG_NAME, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
        try:
            cap = self._caps.get(session_id)
            if cap is None:
                cap = self._caps[session_id] = access_events.LogCap(max_bytes=self._max_bytes)
            # Resync with the file: a reset truncates or unlinks it, which lifts the cap.
            cap.size = os.fstat(fd).st_size
            if cap.capped and cap.size + len(line) <= cap.max_bytes:
                cap.capped = False
            verdict = cap.admit(len(line))
            if verdict == "drop":
                return
            if verdict == "cap":
                line = access_events.serialize_event(access_events.build_event(
                    source="litellm", event="log_capped", session_id=session_id,
                )).encode("utf-8")
                cap.account(len(line))
            os.write(fd, line)
        finally:
            os.close(fd)


_active_writer: AccessLogWriter | None = None


def get_active_writer() -> AccessLogWriter | None:
    return _active_writer


def set_active_writer(writer: AccessLogWriter | None) -> None:
    global _active_writer
    _active_writer = writer
