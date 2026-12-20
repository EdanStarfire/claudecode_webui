"""Issue #2392: Docker container-host reachability preflight (fake docker shim, no docker)."""

import asyncio
import dataclasses
import http.server
import os
import subprocess
import threading
import time
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from backend import docker_preflight as dp
from backend.session_config import SessionConfig

SHIM = r"""#!/bin/bash
D="$(dirname "$0")"
echo "$*" >> "$D/calls.log"
rd() { [ -f "$D/$1" ] && cat "$D/$1"; }
case "$*" in
  *getent*)
    m="$(rd resolve)"
    case "$m" in
      hang) sleep 30 ;;
      error) echo "docker: error" >&2; exit 125 ;;
      empty|"") ;;
      *) echo "$m" ;;
    esac ;;
  *wget*)
    addr="$(echo "$*" | sed -n 's/.*--add-host=cc-webui.internal:\([^ ]*\).*/\1/p')"
    port="$(echo "$*" | sed -n 's/.*cc-webui.internal:\([0-9]*\)\/health.*/\1/p')"
    m="$(rd "wget_$addr")"; [ -z "$m" ] && m="$(rd wget)"
    case "$m" in
      ok) echo '{}' ;;
      real) python3 -c "import urllib.request,sys; urllib.request.urlopen('http://127.0.0.1:$port/health',timeout=3)" \
              && exit 0 || { echo "wget: can't connect to remote host: Connection refused" >&2; exit 1; } ;;
      http503) echo "wget: server returned error: HTTP/1.1 503 Service Unavailable" >&2; exit 1 ;;
      refused) echo "wget: can't connect to remote host ($addr): Connection refused" >&2; exit 1 ;;
      hang) sleep 30 ;;
      missing) echo "sh: wget: not found" >&2; exit 127 ;;
      *) echo "wget: download timed out" >&2; exit 1 ;;
    esac ;;
  *"network inspect"*) g="$(rd bridge)"; [ -n "$g" ] && echo "$g" || exit 1 ;;
esac
"""

URL = "http://cc-webui.internal:8123"


@pytest.fixture
def shim(tmp_path, monkeypatch):
    d = tmp_path / "bin"
    d.mkdir()
    f = d / "docker"
    f.write_text(SHIM)
    f.chmod(0o755)
    monkeypatch.setenv("PATH", f"{d}{os.pathsep}{os.environ['PATH']}")

    class S:
        dir = d

        def set(self, name, value):
            (d / name).write_text(value)

        def calls(self):
            p = d / "calls.log"
            return p.read_text().splitlines() if p.exists() else []

    s = S()
    s.set("resolve", "192.168.5.2")
    return s


@pytest.fixture
def cache():
    return dp._HostCheckCache()


@pytest.fixture
def scaled(monkeypatch):
    """Issue #2445: scale every preflight timeout by 0.4 so the 'hang' tests wait seconds, not
    ten; each test scales its budget and wall-clock bound by the same factor (same assertions)."""
    monkeypatch.setattr(dp, "RESOLVE_TIMEOUT_SECONDS", 4.0 * 0.4)
    monkeypatch.setattr(dp, "VERIFY_TIMEOUT_SECONDS", 5.0 * 0.4)
    monkeypatch.setattr(dp, "MIN_STEP_SECONDS", 3.0 * 0.4)
    monkeypatch.setattr(dp, "FULL_STEP_SLACK", 0.5 * 0.4)
    return 0.4


async def check(cache, **kw):
    return await dp.check_container_host_reachable(URL, cache=cache, **kw)


@pytest.mark.asyncio
async def test_reachable_ok_two_docker_calls(shim, cache):
    shim.set("wget", "ok")
    t = time.monotonic()
    r = await check(cache)
    assert (r.status, r.address) == ("ok", "192.168.5.2")
    assert time.monotonic() - t < 3
    runs = [c for c in shim.calls() if c.startswith("run")]
    assert len(runs) == 2


@pytest.mark.asyncio
async def test_unreachable_fails_within_budget(shim, cache, scaled):
    shim.set("wget", "hang")
    t = time.monotonic()
    r = await check(cache, budget=5.0 * scaled)
    assert r.status == "unreachable"
    assert r.address == "192.168.5.2"
    assert time.monotonic() - t < 9 * scaled


@pytest.mark.asyncio
async def test_timeout_message_negative(shim, cache):
    shim.set("wget", "timeout")
    r = await check(cache)
    assert r.status == "unreachable"


@pytest.mark.asyncio
async def test_alternate_host_gateway_wins(shim, cache):
    shim.set("wget", "refused")
    shim.set("wget_host-gateway", "ok")
    r = await check(cache)
    assert (r.status, r.address) == ("ok", "host-gateway")


@pytest.mark.asyncio
async def test_bridge_gateway_alternate(shim, cache):
    shim.set("wget", "timeout")
    shim.set("bridge", "172.17.0.1")
    shim.set("wget_172.17.0.1", "ok")
    r = await check(cache)
    assert (r.status, r.address) == ("ok", "172.17.0.1")


@pytest.mark.asyncio
async def test_all_bad_bounded_by_budget(shim, cache, scaled):
    shim.set("wget", "hang")
    shim.set("bridge", "172.17.0.1")
    t = time.monotonic()
    r = await check(cache, budget=5.0 * scaled)
    assert r.status == "unreachable"
    assert time.monotonic() - t < 10 * scaled


class _Handler(http.server.BaseHTTPRequestHandler):
    code = 200

    def do_GET(self):
        self.send_response(self.code)
        self.end_headers()
        self.wfile.write(b"{}")

    def log_message(self, *a):
        pass


@pytest.fixture
def fake_backend():
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield srv
    srv.shutdown()


@pytest.mark.asyncio
async def test_real_callback_answers_ok_and_refused(shim, cache, fake_backend):
    shim.set("wget", "real")
    url = f"http://cc-webui.internal:{fake_backend.server_address[1]}"
    r = await dp.check_container_host_reachable(url, cache=cache)
    assert r.status == "ok"
    fake_backend.shutdown()
    fake_backend.server_close()
    r = await dp.check_container_host_reachable(url, cache=dp._HostCheckCache())
    assert r.status == "unreachable"


@pytest.mark.asyncio
async def test_address_resolves_but_callback_refused_fails(shim, cache):
    shim.set("wget", "refused")
    r = await check(cache)
    assert r.status == "unreachable"
    assert r.reason == "callback_refused"


@pytest.mark.asyncio
@pytest.mark.parametrize("resolve", ["error", "hang"])
async def test_probe_failure_is_skipped(shim, cache, resolve, scaled):
    shim.set("resolve", resolve)
    shim.set("wget", "timeout")
    r = await check(cache, budget=6.0 * scaled)
    assert r.status == "skipped"


@pytest.mark.asyncio
async def test_empty_resolve_falls_back_to_host_gateway(shim, cache):
    shim.set("resolve", "empty")
    shim.set("wget", "ok")
    r = await check(cache)
    assert (r.status, r.address) == ("ok", "host-gateway")


@pytest.mark.asyncio
async def test_wget_missing_is_skipped(shim, cache):
    shim.set("wget", "missing")
    assert (await check(cache)).status == "skipped"


@pytest.mark.asyncio
async def test_docker_missing_is_skipped(tmp_path, monkeypatch, cache):
    monkeypatch.setenv("PATH", str(tmp_path))
    assert (await check(cache)).status == "skipped"


@pytest.mark.asyncio
async def test_unset_or_foreign_url_makes_no_docker_calls(shim, cache):
    for url in (None, "http://127.0.0.1:8000", "garbage", "https://cc-webui.internal:8123"):
        r = await dp.check_container_host_reachable(url, cache=cache)
        assert r.status == "skipped"
    assert shim.calls() == []


@pytest.mark.asyncio
async def test_single_flight_and_ttl(shim):
    now = [1000.0]
    cache = dp._HostCheckCache(clock=lambda: now[0])
    shim.set("wget", "timeout")
    results = await asyncio.gather(*(check(cache) for _ in range(5)))
    assert {r.status for r in results} == {"unreachable"}
    n = len(shim.calls())
    assert n == 4  # resolve + bridge inspect + 2 verifies (resolved ip, host-gateway), once
    await check(cache)
    assert len(shim.calls()) == n  # cached inside TTL
    # T5: runtime heals, failure TTL expires, no restart needed
    shim.set("wget", "ok")
    now[0] += dp.FAILURE_TTL_SECONDS + 1
    assert (await check(cache)).status == "ok"


@pytest.mark.asyncio
async def test_http_error_status_is_not_a_failure(shim, cache):
    shim.set("wget", "http503")
    assert (await check(cache)).status == "skipped"


@pytest.mark.asyncio
async def test_truncated_step_timeout_is_inconclusive(shim, cache, scaled):
    shim.set("wget", "hang")
    t = time.monotonic()
    r = await check(cache, budget=3.5 * scaled)  # step cut to 3.5 s (scaled): slow start, not a verdict
    assert r.status == "skipped"
    assert time.monotonic() - t < 8 * scaled


@pytest.mark.asyncio
async def test_ipv4_preferred_over_ipv6(shim, cache):
    shim.set("resolve", "::1\n192.168.5.2")
    shim.set("wget", "ok")
    assert (await check(cache)).address == "192.168.5.2"
    shim.set("resolve", "fe80::1")
    r = await check(dp._HostCheckCache())
    assert r.address == "host-gateway"


@pytest.mark.asyncio
async def test_verify_clears_proxy_env(shim, cache):
    shim.set("wget", "ok")
    await check(cache)
    wget_call = next(c for c in shim.calls() if "wget" in c)
    assert "-e http_proxy=" in wget_call and "-e no_proxy=*" in wget_call


@pytest.mark.asyncio
async def test_cancel_kills_child(shim):
    shim.set("resolve", "hang")
    task = asyncio.create_task(dp._run([str(shim.dir / "docker"), "x", "getent"], 20))
    await asyncio.sleep(0.5)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert subprocess.run(["pgrep", "-f", f"{shim.dir}/docker x getent"],
                          capture_output=True).returncode != 0


def test_failure_ttl_shorter_than_ok_ttl():
    assert dp.FAILURE_TTL_SECONDS <= 10 < dp.OK_TTL_SECONDS


# ---- launcher integration -------------------------------------------------------------


async def _start(tmp_path, preflight_result, monkeypatch):
    from backend.session_coordinator import SessionCoordinator

    monkeypatch.setenv("WEBUI_BASE_URL", URL)
    workspace = tmp_path / "ws"
    workspace.mkdir()
    coordinator = SessionCoordinator(data_dir=tmp_path)
    await coordinator.initialize()
    project = await coordinator.project_manager.create_project(
        name="P", working_directory=str(workspace)
    )
    sid = await coordinator.create_session(
        session_id="s2392",
        project_id=project.project_id,
        config=SessionConfig(docker_enabled=True, docker_proxy_enabled=True),
    )
    env: dict = {}
    sdk = MagicMock()
    sdk.is_running.return_value = False
    sdk.start = AsyncMock(return_value=True)
    sdk.auto_approval_callback = None
    coordinator._sdk_factory = lambda **kw: sdk
    err = AsyncMock()
    fail = AsyncMock()
    launcher = coordinator._session_launcher
    launcher._callbacks = dataclasses.replace(
        launcher._callbacks, transition_to_error=err, send_session_failure_message=fail
    )
    with (
        patch("backend.docker_utils.resolve_docker_cli_path", return_value=("/cli", env)),
        patch.object(dp, "check_container_host_reachable", AsyncMock(return_value=preflight_result)),
    ):
        ok = await coordinator.start_session(sid)
    return ok, env, sdk, err, fail


@pytest.mark.asyncio
async def test_launcher_unreachable_fails_fast(tmp_path, monkeypatch):
    res = dp.HostCheckResult("unreachable", address="192.168.5.2", reason="x")
    ok, env, sdk, err, fail = await _start(tmp_path, res, monkeypatch)
    assert not ok
    sdk.start.assert_not_called()
    msg = err.call_args.args[1]
    assert "networking to the backend appears down" in msg and "192.168.5.2" in msg
    fail.assert_called_once()
    assert "CLAUDE_DOCKER_HOST_IP" not in env


@pytest.mark.asyncio
async def test_launcher_ok_sets_host_ip(tmp_path, monkeypatch):
    res = dp.HostCheckResult("ok", address="192.168.5.2")
    ok, env, sdk, _e, _f = await _start(tmp_path, res, monkeypatch)
    assert env["CLAUDE_DOCKER_HOST_IP"] == "192.168.5.2"
    sdk.start.assert_called()


@pytest.mark.asyncio
async def test_launcher_skipped_leaves_env_unset(tmp_path, monkeypatch):
    ok, env, sdk, _e, _f = await _start(tmp_path, dp.HostCheckResult("skipped"), monkeypatch)
    assert "CLAUDE_DOCKER_HOST_IP" not in env
    sdk.start.assert_called()


# ---- claude-docker script -----------------------------------------------------------------

SCRIPT = Path(__file__).resolve().parents[1] / "docker" / "claude-docker"

SCRIPT_SHIM = r"""#!/bin/bash
D="$(dirname "$0")"
echo "$*" >> "$D/calls.log"
case "$*" in
  *getent*) echo 10.9.9.9 ;;
  *"run -d"*) for t in "$TMPDIR"/*/; do touch "$t/.ready"; done ;;
  *inspect*) echo true ;;
esac
exit 0
"""


def _run_script(tmp_path, host_ip):
    d = tmp_path / "sbin"
    d.mkdir(exist_ok=True)
    (tmp_path / "tmp").mkdir(exist_ok=True)
    (d / "docker").write_text(SCRIPT_SHIM)
    (d / "docker").chmod(0o755)
    env = {
        "PATH": f"{d}{os.pathsep}{os.environ['PATH']}",
        "HOME": str(tmp_path),
        "TMPDIR": str(tmp_path / "tmp"),
        "CLAUDE_DOCKER_PROXY_IMAGE": "proxy:latest",
        "CLAUDE_DOCKER_SESSION_ID": "s",
    }
    if host_ip:
        env["CLAUDE_DOCKER_HOST_IP"] = host_ip
    subprocess.run(["bash", str(SCRIPT), "--version"], env=env, cwd=tmp_path,
                   capture_output=True, timeout=30, stdin=subprocess.DEVNULL)
    return (d / "calls.log").read_text() if (d / "calls.log").exists() else ""


def test_script_skips_probe_when_host_ip_given(tmp_path):
    calls = _run_script(tmp_path, "10.1.2.3")
    assert "alpine" not in calls
    assert "--add-host=cc-webui.internal:10.1.2.3" in calls


def test_script_probes_when_host_ip_unset(tmp_path):
    calls = _run_script(tmp_path, None)
    assert "getent" in calls
    assert "--add-host=cc-webui.internal:10.9.9.9" in calls
