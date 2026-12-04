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
import time
from collections.abc import Callable
from dataclasses import dataclass
from urllib.parse import urlparse

logger = logging.getLogger(__name__)

HOST_ALIAS = "cc-webui.internal"
HOST_GATEWAY = "host-gateway"
DEFAULT_BUDGET_SECONDS = 8.0
RESOLVE_TIMEOUT_SECONDS = 4.0
VERIFY_TIMEOUT_SECONDS = 6.0
MIN_STEP_SECONDS = 0.5
OK_TTL_SECONDS = 30.0
FAILURE_TTL_SECONDS = 10.0

_RESOLVE_SCRIPT = "getent hosts host.docker.internal 2>/dev/null | awk 'NR==1{print $1}'"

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
    except TimeoutError:
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        try:
            await asyncio.wait_for(proc.wait(), timeout=2)
        except Exception:
            pass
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
    if rc in (125, 126, 127) or "not found" in low or "unable to find image" in low:
        return _INCONCLUSIVE
    if "refused" in low or "server returned error" in low:
        return _REFUSED
    if rc == 1:
        return _NEGATIVE
    return _INCONCLUSIVE


async def _verify(docker_cli: str, address: str, port: int, timeout: float) -> tuple[str, str]:
    """Ask a plain container whether ``address`` answers the Backend /health."""
    try:
        res = await _run(
            [
                docker_cli, "run", "--rm", f"--add-host={HOST_ALIAS}:{address}", "alpine",
                "wget", "-q", "-T3", "-O-", f"http://{HOST_ALIAS}:{port}/health",
            ],
            timeout,
        )
    except OSError as exc:
        return _INCONCLUSIVE, f"docker unavailable: {exc}"
    if res is None:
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
    return True, (res[1].splitlines()[0].strip() if res[1] else None) or None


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
    if parsed.hostname != HOST_ALIAS or not port:
        return HostCheckResult("skipped", reason="WEBUI_BASE_URL is not the cc-webui.internal alias")

    deadline = time.monotonic() + budget

    def remaining() -> float:
        return deadline - time.monotonic()

    ran, ip = await _resolve_host_ip(docker_cli, min(RESOLVE_TIMEOUT_SECONDS, remaining()))
    if not ran:
        return HostCheckResult("skipped", reason="host address probe could not run")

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
