"""Issue #2391: claude-proxy sidecar reap + reconciliation sweep, against an in-memory FakeDocker."""

import asyncio
import hashlib
import json
import time
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, patch

import pytest

from backend.docker_sidecar import (
    ROLE_LABEL,
    SESSION_LABEL,
    SidecarSweeper,
    reap_session_sidecars,
)

NOW = time.time()


def _iso(age_s: float) -> str:
    return (datetime.fromtimestamp(NOW - age_s, UTC)).strftime("%Y-%m-%dT%H:%M:%S.123456789Z")


class FakeDocker:
    """Implements the docker CLI subset the sweeper uses over a container table."""

    def __init__(self):
        self.containers: dict[str, dict] = {}
        self.calls: list[list[str]] = []
        self.rm_fail: set[str] = set()
        self.down = False
        self.no_info = False
        self.daemon_skew = 0.0  # seconds the daemon clock runs AHEAD of ours
        self._n = 0

    def add(self, name, *, image="claude-proxy:local", running=False, age=3600.0,
            labels=None, network_mode="default", status=None):
        self._n += 1
        cid = hashlib.sha256(str(self._n).encode()).hexdigest()
        self.containers[cid] = {
            "Id": cid,
            "Name": f"/{name}",
            "Created": _iso(age),
            "State": {"Running": running, "Status": status or ("running" if running else "exited")},
            "Config": {"Image": image, "Labels": labels or {}},
            "HostConfig": {"NetworkMode": network_mode},
        }
        return cid

    def names(self):
        return {c["Name"].lstrip("/") for c in self.containers.values()}

    def _resolve(self, ref):
        for cid, c in self.containers.items():
            if cid.startswith(ref) or c["Name"].lstrip("/") == ref:
                return cid
        return None

    async def __call__(self, argv, timeout):
        self.calls.append(list(argv))
        if self.down:
            return 1, "", "Cannot connect to the Docker daemon at unix:///var/run/docker.sock"
        cmd = argv[0]
        if cmd == "ps":
            running_only = "-a" not in argv and "-aq" not in argv
            sel = list(self.containers.values())
            if running_only:
                sel = [c for c in sel if c["State"]["Running"]]
            if "--filter" in argv:
                flt = argv[argv.index("--filter") + 1]
                key, _, val = flt.partition("=")
                if key == "name":
                    sel = [c for c in sel if val in c["Name"]]
                elif key == "label":
                    k, _, v = val.partition("=")
                    sel = [c for c in sel if c["Config"]["Labels"].get(k) == v]
            return 0, "\n".join(c["Id"][:12] for c in sel) + "\n", ""
        if cmd == "inspect":
            refs = [a for a in argv[1:] if a not in ("--type", "container")]
            found = [self.containers[i] for r in refs if (i := self._resolve(r))]
            rc = 0 if len(found) == len(refs) else 1
            return rc, json.dumps(found), ""
        if cmd == "info":
            if self.no_info:
                return 1, "", "boom"
            return 0, _iso(-self.daemon_skew) + "\n", ""
        if cmd == "rm":
            refs = [a for a in argv[1:] if not a.startswith("-")]
            bad = [r for r in refs if self._resolve(r) in self.rm_fail]
            for r in refs:
                cid = self._resolve(r)
                if cid and cid not in self.rm_fail:
                    del self.containers[cid]
            if bad:
                return 1, "", "Error: removal in progress"
            return 0, "\n".join(refs), ""
        return 1, "", f"unsupported {argv}"


def sweeper(fake, live=(), known=(), grace=180.0, clock=None):
    return SidecarSweeper(
        runner=fake, live_session_ids=lambda: set(live), known_images=lambda: set(known),
        grace_s=grace, clock=clock or (lambda: NOW),
    )


async def test_stopped_leftovers_removed():
    d = FakeDocker()
    for i in range(3):
        d.add(f"claude-proxy-{1000 + i}", labels={ROLE_LABEL: "proxy-sidecar"})
    res = await sweeper(d).run_once()
    assert res.removed == 3
    assert d.containers == {}


async def test_running_attached_sidecar_kept():
    d = FakeDocker()
    d.add("claude-proxy-1-aaaaaaaa", running=True, age=86400, labels={ROLE_LABEL: "proxy-sidecar"})
    d.add("claude-code-1-bbbbbbbb", running=True, network_mode="container:claude-proxy-1-aaaaaaaa")
    res = await sweeper(d).run_once()
    assert res.removed == 0 and res.attached == 1
    assert "claude-proxy-1-aaaaaaaa" in d.names()


async def test_attached_by_container_id_kept_even_if_stopped():
    d = FakeDocker()
    sid = d.add("claude-proxy-2", running=False, age=86400, labels={ROLE_LABEL: "proxy-sidecar"})
    d.add("agent", running=True, network_mode=f"container:{sid}")
    assert (await sweeper(d).run_once()).removed == 0
    assert "claude-proxy-2" in d.names()


async def test_stopped_agent_attachment_does_not_protect():
    d = FakeDocker()
    d.add("claude-proxy-3", age=86400, labels={ROLE_LABEL: "proxy-sidecar"})
    d.add("claude-code-3", running=False, network_mode="container:claude-proxy-3")
    assert (await sweeper(d).run_once()).removed == 1


async def test_young_running_unattached_kept_inside_grace():
    d = FakeDocker()
    d.add("claude-proxy-4-0000abcd", running=True, age=30, labels={ROLE_LABEL: "proxy-sidecar"})
    res = await sweeper(d).run_once()
    assert res.removed == 0 and res.young == 1


async def test_young_stopped_or_created_kept_inside_grace():
    d = FakeDocker()
    d.add("claude-proxy-5", age=10, labels={ROLE_LABEL: "proxy-sidecar"})
    d.add("claude-proxy-6", age=10, status="created", labels={ROLE_LABEL: "proxy-sidecar"})
    assert (await sweeper(d).run_once()).removed == 0


async def test_old_running_unattached_removed():
    d = FakeDocker()
    d.add("claude-proxy-7-0000abcd", running=True, age=600, labels={ROLE_LABEL: "proxy-sidecar"})
    assert (await sweeper(d).run_once()).removed == 1


async def test_live_session_labelled_running_sidecar_kept_even_if_old():
    d = FakeDocker()
    d.add("claude-proxy-8", running=True, age=9999,
          labels={ROLE_LABEL: "proxy-sidecar", SESSION_LABEL: "sess-live"})
    res = await sweeper(d, live={"sess-live"}).run_once()
    assert res.removed == 0 and res.live == 1
    # Once the session is gone it is an ordinary orphan.
    assert (await sweeper(d, live=set()).run_once()).removed == 1


async def test_unrelated_names_never_touched():
    d = FakeDocker()
    for n in ("claude-proxy-test", "claude-proxy-", "my-claude-proxy-123", "claude-proxy-12x",
              "claude-proxy-1-ZZZZZZZZ", "claude-proxy-1-abc", "claude-code-123", "nginx"):
        d.add(n, labels={ROLE_LABEL: "proxy-sidecar"})
    before = d.names()
    res = await sweeper(d).run_once()
    assert res.removed == 0 and d.names() == before


async def test_wrong_image_without_label_untouched():
    d = FakeDocker()
    d.add("claude-proxy-20", image="someone/else:latest")
    res = await sweeper(d).run_once()
    assert res.removed == 0 and res.foreign == 1


async def test_wrong_image_with_label_removed_but_unlabelled_unknown_not():
    d = FakeDocker()
    d.add("claude-proxy-21", image="custom:1", labels={ROLE_LABEL: "proxy-sidecar"})
    d.add("claude-proxy-22", image="custom:1")
    await sweeper(d).run_once()
    assert d.names() == {"claude-proxy-22"}


async def test_other_role_label_value_is_not_ours():
    d = FakeDocker()
    d.add("claude-proxy-23", image="x:1", labels={ROLE_LABEL: "something-else"})
    assert (await sweeper(d).run_once()).removed == 0


async def test_legacy_unlabelled_with_known_image_removed():
    d = FakeDocker()
    d.add("claude-proxy-30")  # default image, no labels
    d.add("claude-proxy-31", image="team/proxy:v2")
    res = await sweeper(d, known={"team/proxy:v2"}).run_once()
    assert res.removed == 2


async def test_retagged_image_uses_config_image():
    d = FakeDocker()
    cid = d.add("claude-proxy-32", image="claude-proxy:local")
    d.containers[cid]["Image"] = "sha256:" + "ab" * 32  # runtime image id differs; Config.Image decides
    assert (await sweeper(d).run_once()).removed == 1


async def test_many_leftovers_chunked():
    d = FakeDocker()
    for i in range(600):
        d.add(f"claude-proxy-{i}", labels={ROLE_LABEL: "proxy-sidecar"})
    keep = d.add("claude-proxy-9999-deadbeef", running=True, age=9999, labels={ROLE_LABEL: "proxy-sidecar"})
    d.add("agent", running=True, network_mode=f"container:{keep}")
    res = await sweeper(d).run_once()
    assert res.removed == 600
    assert d.names() == {"claude-proxy-9999-deadbeef", "agent"}
    rms = [c for c in d.calls if c[0] == "rm"]
    assert all(len(c) - 2 <= 25 for c in rms)
    assert all(len(c) - 3 <= 50 for c in d.calls if c[0] == "inspect")


async def test_time_budget_defers_remainder():
    d = FakeDocker()
    for i in range(60):
        d.add(f"claude-proxy-{i}", labels={ROLE_LABEL: "proxy-sidecar"})
    t = [NOW]

    def clock():
        t[0] += 50.0  # every clock read burns 50s
        return t[0]

    res = await sweeper(d, clock=clock).run_once()
    assert res.removed < 60 and res.deferred > 0
    assert res.removed + res.deferred + res.failed == 60
    assert len(d.containers) == 60 - res.removed


async def test_daemon_down_quiet_skip_and_docker_missing():
    d = FakeDocker()
    d.add("claude-proxy-1")
    d.down = True
    res = await sweeper(d).run_once()
    assert res.skipped == "docker_unavailable" and res.removed == 0

    async def missing(argv, timeout):
        return 127, "", "docker executable not found"

    res = await SidecarSweeper(runner=missing).run_once()
    assert res.skipped == "docker_unavailable"


async def test_running_listing_failure_abandons_without_removal():
    d = FakeDocker()
    d.add("claude-proxy-40", labels={ROLE_LABEL: "proxy-sidecar"})
    orig = d.__call__

    async def flaky(argv, timeout):
        if argv == ["ps", "-q"]:
            return 1, "", "boom"
        return await orig(argv, timeout)

    res = await SidecarSweeper(runner=flaky, grace_s=1, clock=lambda: NOW).run_once()
    assert res.skipped == "attach_scan_failed" and res.removed == 0
    assert "claude-proxy-40" in d.names()


async def test_live_sessions_error_abandons():
    d = FakeDocker()
    d.add("claude-proxy-41", labels={ROLE_LABEL: "proxy-sidecar"})

    def boom():
        raise RuntimeError("x")

    s = SidecarSweeper(runner=d, live_session_ids=boom, clock=lambda: NOW)
    res = await s.run_once()
    assert res.skipped == "live_sessions_unknown" and d.names() == {"claude-proxy-41"}


async def test_rm_failure_counted_others_continue():
    d = FakeDocker()
    bad = d.add("claude-proxy-50", labels={ROLE_LABEL: "proxy-sidecar"})
    d.add("claude-proxy-51", labels={ROLE_LABEL: "proxy-sidecar"})
    d.add("claude-proxy-52", labels={ROLE_LABEL: "proxy-sidecar"})
    d.rm_fail.add(bad)
    res = await sweeper(d).run_once()
    assert res.failed == 1 and res.removed == 2
    assert d.names() == {"claude-proxy-50"}


async def test_single_flight():
    gate = asyncio.Event()
    d = FakeDocker()
    d.add("claude-proxy-60", labels={ROLE_LABEL: "proxy-sidecar"})
    orig = d.__call__

    async def slow(argv, timeout):
        await gate.wait()
        return await orig(argv, timeout)

    s = SidecarSweeper(runner=slow, clock=lambda: NOW)
    first = asyncio.create_task(s.run_once())
    await asyncio.sleep(0)
    second = await s.run_once()
    assert second.skipped == "in_progress"
    gate.set()
    assert (await first).removed == 1


async def test_start_returns_immediately_and_stop_cancels():
    gate = asyncio.Event()

    async def hang(argv, timeout):
        await gate.wait()
        return 0, "", ""

    s = SidecarSweeper(runner=hang)
    t0 = time.monotonic()
    s.start()
    assert time.monotonic() - t0 < 0.5
    await asyncio.sleep(0)
    await s.stop()
    assert s._task is None


async def test_periodic_loop_runs_repeatedly():
    d = FakeDocker()
    s = SidecarSweeper(runner=d, interval_s=0.01, clock=lambda: NOW)
    s.start()
    await asyncio.sleep(0.15)
    await s.stop()
    assert sum(1 for c in d.calls if c[0] == "ps") >= 2


async def test_unparseable_created_is_treated_as_young():
    d = FakeDocker()
    cid = d.add("claude-proxy-70", labels={ROLE_LABEL: "proxy-sidecar"})
    d.containers[cid]["Created"] = "garbage"
    assert (await sweeper(d).run_once()).removed == 0


async def test_created_timestamp_with_offset_parsed():
    d = FakeDocker()
    cid = d.add("claude-proxy-71", labels={ROLE_LABEL: "proxy-sidecar"})
    d.containers[cid]["Created"] = (datetime.now(UTC) - timedelta(hours=1)).isoformat()
    s = SidecarSweeper(runner=d, grace_s=180)
    assert (await s.run_once()).removed == 1


# -- reap by session ------------------------------------------------------------------------

async def test_reap_hits_only_that_session_label():
    d = FakeDocker()
    d.add("claude-proxy-80", running=True, labels={SESSION_LABEL: "s1", ROLE_LABEL: "proxy-sidecar"})
    d.add("claude-proxy-81", labels={SESSION_LABEL: "s1", ROLE_LABEL: "proxy-sidecar"})
    d.add("claude-proxy-82", running=True, labels={SESSION_LABEL: "s2", ROLE_LABEL: "proxy-sidecar"})
    d.add("claude-code-83", running=True, labels={"cc-webui-session-id": "s1"})
    d.add("claude-proxy-84")  # legacy unlabelled: never touched by reap
    assert await reap_session_sidecars("s1", d) == 2
    assert d.names() == {"claude-proxy-82", "claude-code-83", "claude-proxy-84"}


async def test_reap_empty_session_id_is_noop_and_never_raises():
    d = FakeDocker()
    assert await reap_session_sidecars("", d) == 0
    assert d.calls == []

    async def boom(argv, timeout):
        raise RuntimeError("docker exploded")

    assert await reap_session_sidecars("s1", boom) == 0
    d.down = True
    assert await reap_session_sidecars("s1", d) == 0


# -- teardown hook --------------------------------------------------------------------------

@pytest.fixture
async def coordinator():
    import tempfile
    from pathlib import Path

    from backend.session_coordinator import SessionCoordinator

    with tempfile.TemporaryDirectory() as d:
        c = SessionCoordinator(Path(d))
        await c.initialize()
        yield c
        await c.cleanup()


async def _make_session(coordinator, docker_enabled):
    import uuid

    from backend.session_config import SessionConfig

    project = await coordinator.project_manager.create_project(name="P", working_directory="/tmp/p")
    sid = str(uuid.uuid4())
    await coordinator.session_manager.create_session(
        sid, SessionConfig(docker_enabled=docker_enabled), project_id=project.project_id
    )
    return sid


async def test_teardown_reaps_only_docker_sessions(coordinator):
    launcher = coordinator._session_launcher
    for enabled, expected in ((True, 1), (False, 0)):
        sid = await _make_session(coordinator, enabled)
        with patch("backend.docker_sidecar.reap_session_sidecars", new=AsyncMock()) as reap:
            await launcher._reap_docker_sidecars(sid)
            assert reap.await_count == expected


async def test_teardown_survives_reap_failure(coordinator):
    sid = await _make_session(coordinator, True)
    with patch("backend.docker_sidecar.reap_session_sidecars", new=AsyncMock(side_effect=RuntimeError("x"))):
        await coordinator._session_launcher._reap_docker_sidecars(sid)  # must not raise


@pytest.mark.parametrize("graceful", [True, False])
async def test_teardown_active_sdk_calls_reap_before_removal(coordinator, graceful):
    launcher = coordinator._session_launcher
    sdk = type("S", (), {"disconnect": AsyncMock(), "terminate": AsyncMock()})()
    coordinator._active_sdks["s1"] = sdk
    seen = []

    async def fake_reap(sid):
        seen.append((sid, "s1" in coordinator._active_sdks))

    with patch.object(launcher, "_reap_docker_sidecars", new=fake_reap):
        assert await launcher.teardown_active_sdk("s1", graceful=graceful) is True
    assert seen == [("s1", True)]
    assert "s1" not in coordinator._active_sdks


async def test_inspect_failure_of_running_chunk_abandons_run():
    d = FakeDocker()
    d.add("claude-proxy-90", age=86400, labels={ROLE_LABEL: "proxy-sidecar"})
    for i in range(60):  # two inspect chunks of running containers
        d.add(f"other-{i}", running=True)
    orig = d.__call__
    n = {"inspect": 0}

    async def flaky(argv, timeout):
        if argv[0] == "inspect":
            n["inspect"] += 1
            if n["inspect"] == 3:  # candidate inspect=1, running chunks=2,3
                return 124, "", "timed out"
        return await orig(argv, timeout)

    res = await SidecarSweeper(runner=flaky, clock=lambda: NOW).run_once()
    assert res.skipped == "attach_scan_failed" and res.removed == 0
    assert "claude-proxy-90" in d.names()


async def test_daemon_clock_behind_does_not_age_fresh_sidecar():
    d = FakeDocker()
    # Daemon clock is 1h behind ours: Created (daemon time) looks 1h old to the local clock.
    d.daemon_skew = -3600.0
    d.add("claude-proxy-91", running=True, age=5, labels={ROLE_LABEL: "proxy-sidecar"})
    d.containers[next(iter(d.containers))]["Created"] = _iso(3605)  # 5 s old in daemon time
    res = await SidecarSweeper(runner=d, clock=lambda: NOW).run_once()
    assert res.removed == 0 and res.young == 1


async def test_unknown_daemon_time_uses_long_grace():
    d = FakeDocker()
    d.no_info = True
    d.add("claude-proxy-92", age=600, labels={ROLE_LABEL: "proxy-sidecar"})
    d.add("claude-proxy-93", age=7200, labels={ROLE_LABEL: "proxy-sidecar"})
    res = await sweeper(d).run_once()
    assert res.removed == 1 and d.names() == {"claude-proxy-92"}


async def test_cancel_kills_docker_child():
    from backend.docker_sidecar import default_runner

    t = asyncio.create_task(default_runner(["--version"], 30))
    t.cancel()
    with pytest.raises(asyncio.CancelledError):
        await t
