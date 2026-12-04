"""claude-proxy sidecar lifecycle: per-session reap and orphan reconciliation sweep (issue #2391).

`backend/docker/claude-docker` starts one `claude-proxy-*` sidecar per Docker session and
removes it in an EXIT trap, which never runs when the launcher is SIGKILLed or Backend dies
abruptly. This module is the Backend-side safety net:

- `reap_session_sidecars`: on session teardown, remove every sidecar labelled with that session.
- `SidecarSweeper`: at startup and then periodically, remove orphaned sidecars.

The sweep deletes containers, so every deletion must satisfy the FULL predicate documented on
`SidecarSweeper`. When in doubt (a failed listing, an unreadable inspect) nothing is removed.
"""

import asyncio
import contextlib
import json
import re
import time
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass
from datetime import UTC, datetime

from shared.logging_config import get_logger

logger = get_logger("coordinator", category="PROXY")

ROLE_LABEL = "cc-webui-role"
ROLE_VALUE = "proxy-sidecar"
SESSION_LABEL = "cc-webui-proxy-session-id"
DEFAULT_PROXY_IMAGE = "claude-proxy:local"

# `claude-proxy-<launcher pid>` (legacy) or `claude-proxy-<pid>-<8 hex>` (issue #2391).
SIDECAR_NAME_RE = re.compile(r"^/?claude-proxy-\d+(-[0-9a-f]{8})?$")

SWEEP_INTERVAL_SECONDS = 30 * 60
DEFAULT_GRACE_SECONDS = 180.0
LIST_TIMEOUT = 15.0
INSPECT_CHUNK = 50
INSPECT_TIMEOUT = 30.0
REMOVE_CHUNK = 25
REMOVE_TIMEOUT = 30.0
REMOVE_BUDGET_SECONDS = 120.0
REAP_TIMEOUT = 10.0
UNKNOWN_DAEMON_TIME_GRACE_SECONDS = 3600.0

# (argv after "docker", timeout seconds) -> (returncode, stdout, stderr)
Runner = Callable[[list[str], float], Awaitable[tuple[int, str, str]]]


async def default_runner(argv: list[str], timeout: float) -> tuple[int, str, str]:
    """Run `docker <argv>`; missing binary -> rc 127, timeout -> rc 124 (process killed)."""
    try:
        proc = await asyncio.create_subprocess_exec(
            "docker", *argv,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
    except (FileNotFoundError, PermissionError):
        return 127, "", "docker executable not found"
    try:
        out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except (TimeoutError, asyncio.CancelledError) as exc:
        # Also on cancellation (Backend stop): never leave a docker child behind.
        with contextlib.suppress(ProcessLookupError):
            proc.kill()
        with contextlib.suppress(Exception):
            await proc.wait()
        if isinstance(exc, asyncio.CancelledError):
            raise
        return 124, "", f"timed out after {timeout}s"
    return (
        proc.returncode if proc.returncode is not None else 1,
        out.decode(errors="replace"),
        err.decode(errors="replace"),
    )


def _chunks(items: list[str], size: int) -> Iterable[list[str]]:
    for i in range(0, len(items), size):
        yield items[i:i + size]


def _parse_created(value: str) -> float | None:
    """Docker `Created` (RFC 3339, nanoseconds) -> epoch seconds, None if unparseable."""
    if not value:
        return None
    m = re.match(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$", value)
    if not m:
        return None
    frac = (m.group(2) or "")[:7]
    tz = "+00:00" if m.group(3) == "Z" else m.group(3)
    try:
        return datetime.fromisoformat(f"{m.group(1)}{frac}{tz}").astimezone(UTC).timestamp()
    except ValueError:
        return None


def _is_daemon_down(rc: int, err: str) -> bool:
    return rc == 127 or "cannot connect to the docker daemon" in err.lower()


async def _inspect(runner: Runner, ids: list[str]) -> tuple[list[dict], bool]:
    """`docker inspect` in chunks -> (containers, complete).

    `complete` is False if any chunk timed out or returned unparseable output; callers that
    need EVERY container (the attachment scan) must abandon the run then, because a missing
    entry there means a sidecar in use could look unattached.
    """
    result: list[dict] = []
    complete = True
    for chunk in _chunks(ids, INSPECT_CHUNK):
        # rc != 0 with valid JSON is fine (a container may have vanished meanwhile).
        rc, out, _err = await runner(["inspect", "--type", "container", *chunk], INSPECT_TIMEOUT)
        try:
            parsed = json.loads(out) if out.strip() else []
        except ValueError:
            complete = False
            continue
        if rc == 124 or (rc != 0 and not parsed):
            complete = False
        result.extend(c for c in parsed if isinstance(c, dict))
    return result, complete


@dataclass
class SweepResult:
    listed: int = 0
    removed: int = 0
    attached: int = 0
    live: int = 0
    young: int = 0
    foreign: int = 0
    failed: int = 0
    deferred: int = 0
    skipped: str = ""  # non-empty when the whole run was skipped, with the reason


class SidecarSweeper:
    """Removes orphaned `claude-proxy-*` sidecar containers.

    A container C is removed only if ALL of these hold:
      1. It appears in `docker ps -a --filter name=claude-proxy-` and is inspectable.
      2. Its name matches SIDECAR_NAME_RE (`claude-proxy-<pid>[-<8 hex>]`).
      3. It is ours: label `cc-webui-role=proxy-sidecar`, OR (legacy, unlabelled) its
         `Config.Image` is a known proxy image ref (default, app config, any session config).
      4. No RUNNING container has NetworkMode `container:<C name or id>` (not in use).
      5. If running, its `cc-webui-proxy-session-id` label is not a live session.
      6. Settled: not "created"/"restarting", and `now - Created >= grace` (a sidecar that is
         mid-launch, or started by a launch racing this sweep, is never touched).
    If the running-container listing fails the run is abandoned (attachment unknown).
    """

    def __init__(
        self,
        runner: Runner | None = None,
        live_session_ids: Callable[[], Iterable[str]] = lambda: (),
        known_images: Callable[[], Iterable[str]] = lambda: (),
        grace_s: float = DEFAULT_GRACE_SECONDS,
        interval_s: float = SWEEP_INTERVAL_SECONDS,
        clock: Callable[[], float] = time.time,
    ):
        self._runner: Runner = runner or default_runner
        self._live_session_ids = live_session_ids
        self._known_images = known_images
        self._grace_s = grace_s
        self._interval_s = interval_s
        self._clock = clock
        self._lock = asyncio.Lock()
        self._task: asyncio.Task | None = None

    # -- lifecycle -------------------------------------------------------------------------

    def start(self) -> None:
        """Start the startup + periodic sweep as a background task. Returns immediately."""
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._loop(), name="docker-sidecar-sweep")

    async def stop(self) -> None:
        task, self._task = self._task, None
        if task is not None:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task

    async def _loop(self) -> None:
        while True:
            try:
                await self.run_once()
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("Docker sidecar sweep failed")
            await asyncio.sleep(self._interval_s)

    # -- sweep -----------------------------------------------------------------------------

    async def run_once(self) -> SweepResult:
        if self._lock.locked():
            return SweepResult(skipped="in_progress")
        async with self._lock:
            return await self._sweep()

    async def _sweep(self) -> SweepResult:
        res = SweepResult()
        rc, out, err = await self._runner(
            ["ps", "-a", "--filter", "name=claude-proxy-", "--format", "{{.ID}}"], LIST_TIMEOUT
        )
        if rc != 0:
            res.skipped = "docker_unavailable" if _is_daemon_down(rc, err) else "list_failed"
            if res.skipped == "docker_unavailable":
                logger.debug("Docker sidecar sweep skipped: docker unavailable")
            else:
                logger.warning(f"Docker sidecar sweep skipped: docker ps failed: {err.strip()[:200]}")
            return res
        ids = [line.strip() for line in out.splitlines() if line.strip()]
        if not ids:
            return res

        containers, _ = await _inspect(self._runner, ids)  # fewer candidates = fewer deletions
        res.listed = len(containers)
        if not containers:
            return res

        # Attachment snapshot: every running container's NetworkMode. Unknown -> abandon.
        rc, out, err = await self._runner(["ps", "-q"], LIST_TIMEOUT)
        if rc != 0:
            res.skipped = "attach_scan_failed"
            logger.warning(f"Docker sidecar sweep skipped: cannot list running containers: {err.strip()[:200]}")
            return res
        running_ids = [line.strip() for line in out.splitlines() if line.strip()]
        attached_to: set[str] = set()
        running, complete = await _inspect(self._runner, running_ids)
        if not complete:
            res.skipped = "attach_scan_failed"
            logger.warning("Docker sidecar sweep skipped: could not inspect every running container")
            return res
        for c in running:
            mode = (c.get("HostConfig") or {}).get("NetworkMode") or ""
            if mode.startswith("container:"):
                attached_to.add(mode[len("container:"):])

        try:
            known = set(self._known_images()) | {DEFAULT_PROXY_IMAGE}
        except Exception:
            logger.exception("Docker sidecar sweep: could not resolve known proxy images")
            known = {DEFAULT_PROXY_IMAGE}
        try:
            live = set(self._live_session_ids())
        except Exception:
            res.skipped = "live_sessions_unknown"
            logger.exception("Docker sidecar sweep skipped: could not read live sessions")
            return res

        # "Now" comes from the daemon (its clock stamps `Created`; a VM clock behind ours would
        # make a fresh sidecar look old). Unknown -> a much longer grace instead.
        now, grace = await self._daemon_now()
        victims: list[tuple[str, str]] = []  # (id, name)
        for c in containers:
            cid = str(c.get("Id") or "")
            name = str(c.get("Name") or "")
            cfg = c.get("Config") or {}
            labels = cfg.get("Labels") or {}
            state = c.get("State") or {}
            if not cid or not SIDECAR_NAME_RE.match(name):
                res.foreign += 1
                continue
            ours = labels.get(ROLE_LABEL) == ROLE_VALUE or cfg.get("Image") in known
            if not ours:
                res.foreign += 1
                continue
            bare = name.lstrip("/")
            if bare in attached_to or cid in attached_to or any(
                a and cid.startswith(a) and len(a) >= 12 for a in attached_to
            ):
                res.attached += 1
                continue
            running = bool(state.get("Running"))
            if running and labels.get(SESSION_LABEL) in live:
                res.live += 1
                continue
            created = _parse_created(str(c.get("Created") or ""))
            status = state.get("Status")
            if created is None or now - created < grace or status in ("created", "restarting"):
                res.young += 1
                continue
            victims.append((cid, bare))

        await self._remove(victims, res)
        if res.listed:
            logger.info(
                f"Docker sidecar sweep: removed {res.removed} of {res.listed} claude-proxy containers "
                f"(attached={res.attached} live={res.live} young={res.young} foreign={res.foreign} "
                f"failed={res.failed} deferred={res.deferred})"
            )
        return res

    async def _daemon_now(self) -> tuple[float, float]:
        rc, out, _err = await self._runner(["info", "--format", "{{.SystemTime}}"], LIST_TIMEOUT)
        parsed = _parse_created(out.strip()) if rc == 0 else None
        if parsed is None:
            return self._clock(), max(self._grace_s, UNKNOWN_DAEMON_TIME_GRACE_SECONDS)
        return parsed, self._grace_s

    async def _remove(self, victims: list[tuple[str, str]], res: SweepResult) -> None:
        deadline = self._clock() + REMOVE_BUDGET_SECONDS
        ids = [v[0] for v in victims]
        for i, chunk in enumerate(_chunks(ids, REMOVE_CHUNK)):
            if self._clock() >= deadline:
                res.deferred += len(ids) - i * REMOVE_CHUNK
                return
            rc, _out, err = await self._runner(["rm", "-f", *chunk], REMOVE_TIMEOUT)
            if rc == 0:
                res.removed += len(chunk)
                continue
            # Chunk failed (one bad container fails the CLI call but removes the rest):
            # settle per container so the count is exact and nothing is retried blindly.
            logger.warning(f"Docker sidecar sweep: rm of {len(chunk)} containers failed: {err.strip()[:200]}")
            for cid in chunk:
                if self._clock() >= deadline:
                    res.deferred += 1
                    continue
                rc1, _o, e1 = await self._runner(["rm", "-f", cid], REMOVE_TIMEOUT)
                if rc1 == 0 or "no such container" in e1.lower():
                    res.removed += 1
                else:
                    res.failed += 1


async def reap_session_sidecars(session_id: str, runner: Runner | None = None) -> int:
    """Remove every sidecar labelled with `session_id`. Bounded, never raises; returns count removed."""
    if not session_id:
        return 0
    run = runner or default_runner
    try:
        rc, out, _err = await run(
            ["ps", "-aq", "--filter", f"label={SESSION_LABEL}={session_id}"], REAP_TIMEOUT
        )
        if rc != 0:
            return 0
        ids = [line.strip() for line in out.splitlines() if line.strip()]
        if not ids:
            return 0
        rc, _out, err = await run(["rm", "-f", *ids], REAP_TIMEOUT)
        if rc != 0 and "no such container" not in err.lower():
            logger.warning(f"Sidecar reap for session {session_id}: docker rm failed: {err.strip()[:200]}")
            return 0
        logger.info(f"Reaped {len(ids)} claude-proxy sidecar(s) for session {session_id}")
        return len(ids)
    except asyncio.CancelledError:
        raise
    except Exception:
        logger.exception(f"Sidecar reap for session {session_id} failed")
        return 0
