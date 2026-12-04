"""Docker container-host reachability preflight (issue #2392).

In proxy-sidecar mode the only container -> Backend traffic is the sidecar addon calling
``WEBUI_BASE_URL`` (``http://cc-webui.internal:<port>``), where ``cc-webui.internal`` is a
``--add-host`` alias that ``claude-docker`` pins to the host address a throwaway probe
container resolves for ``host.docker.internal``. Nothing used to verify that address, so a
dead container-runtime network made the session hang until the SDK ``initialize`` timeout.

``check_container_host_reachable`` verifies, from a container's point of view, that the
address answers the Backend's ``/health``. It fails only on a positive negative: anything
inconclusive (docker missing, probe container cannot start, wget missing, ...) is
``skipped`` and the launch proceeds with the script's own probe and ``host-gateway`` fallback.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from collections.abc import Callable
from dataclasses import dataclass
from urllib.parse import urlparse

logger = logging.getLogger(__name__)

HOST_ALIAS = "cc-webui.internal"
HOST_GATEWAY = "host-gateway"
DEFAULT_BUDGET_SECONDS = 10.0  # verification stage; the host-address resolve has its own cap
RESOLVE_TIMEOUT_SECONDS = 4.0
VERIFY_TIMEOUT_SECONDS = 5.0
# A step given less than this is never trusted to produce a negative (container start alone
# can take seconds on Docker Desktop / WSL2), and is not started below MIN_STEP_SECONDS.
MIN_STEP_SECONDS = 3.0
FULL_STEP_SLACK = 0.5
# Upper bound for the whole check: resolve + verification + bridge lookup + kill slack.
TOTAL_TIMEOUT_SECONDS = RESOLVE_TIMEOUT_SECONDS + DEFAULT_BUDGET_SECONDS + 5.0
OK_TTL_SECONDS = 30.0
FAILURE_TTL_SECONDS = 10.0

_IPV4 = re.compile(r"^\d{1,3}(\.\d{1,3}){3}$")
_RESOLVE_SCRIPT = "getent hosts host.docker.internal 2>/dev/null | awk '{print $1}'"

# Outcomes of one verification attempt.
_OK = "ok"
_NEGATIVE = "unreachable"
_REFUSED = "callback_refused"
_INCONCLUSIVE = "inconclusive"


@dataclass(frozen=True)
class HostCheckResult:
    status: str  # "ok" | "skipped" | "unreachable"
    address: str | None = None
    reason: str = ""
    detail: str = ""


async def _run(args: list[str], timeout: float) -> tuple[int, str, str] | None:
    """Run a command, returning (rc, stdout, stderr), or None when it timed out.

    Raises FileNotFoundError/OSError when the executable cannot be started.
    """
    proc = await asyncio.create_subprocess_exec(
        *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
    )
    try:
        out, err = await asyncio.wait_for(proc.communicate(), timeout=max(timeout, 0.1))
    except (TimeoutError, asyncio.CancelledError) as exc:
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        try:
            await asyncio.wait_for(proc.wait(), timeout=2)
        except Exception:
            pass
        if isinstance(exc, asyncio.CancelledError):
            raise
        return None
    return (
        proc.returncode if proc.returncode is not None else -1,
        out.decode(errors="replace").strip(),
        err.decode(errors="replace").strip(),
    )


def _classify_wget(rc: int, stderr: str) -> str:
    if rc == 0:
        return _OK
    low = stderr.lower()
    # docker itself failed (125 daemon error, 126/127 command not invokable / not found).
    if rc in (125, 126, 127) or "wget: not found" in low or "unable to find image" in low:
        return _INCONCLUSIVE
    # Any HTTP status (404/503/...) proves something answered at the address, but not that it
    # is our Backend (or that it is healthy): neither a failure nor a verified address.
    if "server returned error" in low:
        return _INCONCLUSIVE
    if "refused" in low:
        return _REFUSED
    if rc == 1:
        return _NEGATIVE
    return _INCONCLUSIVE


async def _verify(docker_cli: str, address: str, port: int, timeout: float) -> tuple[str, str]:
    """Ask a plain container whether ``address`` answers the Backend /health."""
    try:
        res = await _run(
            [
                docker_cli, "run", "--rm", f"--add-host={HOST_ALIAS}:{address}",
                # A Docker-config proxy would be injected into the container and wget
                # honours it; the Backend callback must be probed directly.
                "-e", "http_proxy=", "-e", "HTTP_PROXY=", "-e", "https_proxy=",
                "-e", "HTTPS_PROXY=", "-e", "no_proxy=*", "-e", "NO_PROXY=*", "alpine",
                "wget", "-q", "-T3", "-O-", f"http://{HOST_ALIAS}:{port}/health",
            ],
            timeout,
        )
    except OSError as exc:
        return _INCONCLUSIVE, f"docker unavailable: {exc}"
    if res is None:
        if timeout < VERIFY_TIMEOUT_SECONDS - FULL_STEP_SLACK:
            # Truncated step: slow container start, not evidence of a dead route.
            return _INCONCLUSIVE, f"step cut short at {timeout:.1f}s"
        return _NEGATIVE, f"no answer within {timeout:.1f}s"
    rc, _out, err = res
    return _classify_wget(rc, err), (err.splitlines()[-1] if err else f"exit {rc}")


async def _resolve_host_ip(docker_cli: str, timeout: float) -> tuple[bool, str | None]:
    """Same probe as claude-docker. Returns (ran, ip); ran is False when inconclusive."""
    try:
        res = await _run(
            [docker_cli, "run", "--rm", "--pull=missing", "alpine", "sh", "-c", _RESOLVE_SCRIPT],
            timeout,
        )
    except OSError:
        return False, None
    if res is None or res[0] != 0:
        return False, None
    # getent may list IPv6 first; only a plain IPv4 is usable for the pin (else: fallbacks).
    for line in res[1].splitlines():
        if _IPV4.match(line.strip()):
            return True, line.strip()
    return True, None


async def _bridge_gateway() -> str | None:
    from backend.docker_utils import detect_docker_bridge_gateway

    try:
        return await detect_docker_bridge_gateway(timeout=2.0)
    except Exception:
        return None


async def _check(webui_url: str | None, docker_cli: str, budget: float) -> HostCheckResult:
    if not webui_url:
        return HostCheckResult("skipped", reason="WEBUI_BASE_URL not set")
    try:
        parsed = urlparse(webui_url)
        port = parsed.port
    except ValueError:
        return HostCheckResult("skipped", reason="WEBUI_BASE_URL unparseable")
    if parsed.scheme != "http" or parsed.hostname != HOST_ALIAS or not port:
        return HostCheckResult("skipped", reason="WEBUI_BASE_URL is not http://cc-webui.internal:<port>")

    ran, ip = await _resolve_host_ip(docker_cli, RESOLVE_TIMEOUT_SECONDS)
    if not ran:
        return HostCheckResult("skipped", reason="host address probe could not run")

    # The budget covers verification only, so a slow resolve cannot starve the verify steps.
    deadline = time.monotonic() + budget

    def remaining() -> float:
        return deadline - time.monotonic()


    candidates: list[str] = list(dict.fromkeys([*([ip] if ip else []), HOST_GATEWAY]))
    verdict: HostCheckResult | None = None
    tried: set[str] = set()
    gateway_looked_up = False
    while True:
        pending = [c for c in candidates if c not in tried]
        if not pending and not gateway_looked_up:
            # Only after the other addresses failed: ask the host for the bridge gateway.
            gateway_looked_up = True
            gateway = await _bridge_gateway() if remaining() > MIN_STEP_SECONDS else None
            if gateway and gateway not in tried:
                candidates.append(gateway)
            continue
        if not pending or remaining() < MIN_STEP_SECONDS:
            break
        addr = pending[0]
        tried.add(addr)
        outcome, detail = await _verify(
            docker_cli, addr, port, min(VERIFY_TIMEOUT_SECONDS, remaining())
        )
        if outcome == _OK:
            return HostCheckResult("ok", address=addr, reason="callback answered")
        if outcome in (_NEGATIVE, _REFUSED) and verdict is None:
            verdict = HostCheckResult("unreachable", address=addr, reason=outcome, detail=detail)
    return verdict or HostCheckResult("skipped", address=ip, reason="inconclusive")


class _HostCheckCache:
    """Single-flight + short-TTL cache keyed by (docker_cli, webui_url)."""

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self.clock = clock
        self._results: dict[tuple, tuple[float, HostCheckResult]] = {}
        self._inflight: dict[tuple, asyncio.Future] = {}

    async def get(self, key: tuple, run: Callable[[], object]) -> HostCheckResult:
        now = self.clock()
        cached = self._results.get(key)
        if cached and cached[0] > now:
            return cached[1]
        fut = self._inflight.get(key)
        if fut is not None:
            return await asyncio.shield(fut)
        fut = asyncio.get_running_loop().create_future()
        self._inflight[key] = fut
        try:
            result = await run()  # type: ignore[misc]
            ttl = OK_TTL_SECONDS if result.status == "ok" else FAILURE_TTL_SECONDS
            self._results[key] = (self.clock() + ttl, result)
            fut.set_result(result)
            return result
        except BaseException as exc:
            fut.set_exception(exc if isinstance(exc, Exception) else RuntimeError("cancelled"))
            fut.exception()  # mark retrieved when nobody else awaits
            raise
        finally:
            self._inflight.pop(key, None)


_cache = _HostCheckCache()


async def check_container_host_reachable(
    webui_url: str | None,
    *,
    docker_cli: str = "docker",
    budget: float = DEFAULT_BUDGET_SECONDS,
    cache: _HostCheckCache | None = None,
) -> HostCheckResult:
    """Verify containers can reach the Backend callback address (proxy-sidecar mode)."""
    use = cache or _cache
    try:
        return await use.get(
            (docker_cli, webui_url), lambda: _check(webui_url, docker_cli, budget)
        )
    except Exception as exc:  # never let the preflight itself break a launch
        logger.warning("docker host preflight error (treated as skipped): %s", exc)
        return HostCheckResult("skipped", reason=f"preflight error: {exc}")
