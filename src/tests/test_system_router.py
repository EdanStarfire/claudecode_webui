"""Tests for src/routers/system.py's /api/system/restart (issue #498) and the
Frontend-side git-status/branches/commits endpoints (issue #1847).

Regression coverage for the bug found in manual testing: POST /api/system/restart
lived only in backend/routers/system.py after the split (a straight relocation of
the pre-#498 unified router), so the browser's "Restart Server" button restarted
Backend only via os.execv — Frontend kept running its old process image forever,
silently never applying pulled changes to src/, main.py, or shared/. Frontend now
intercepts this one route itself instead of falling through to the generic relay.

The git-status/branches/commits endpoints (issue #1847) close a related gap: those
routes had no Frontend-side handler at all and fell through to the generic relay,
so they always described Backend's repo, never Frontend's own — in embedded mode
this happened to look correct only because it's the same checkout.
"""

import asyncio
import logging
import subprocess
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from shared.event_queue import EventQueue
from src.poll_relay import PollRelay
from src.routers.system import _finish_restart, build_router


def _make_webui(backend_supervisor=None):
    webui = MagicMock()
    webui.app = FastAPI()
    webui.app.include_router(build_router(webui))
    webui._last_restart_time = 0
    webui._oauth_resync_task = None
    webui.backend_supervisor = backend_supervisor
    # Issue #2268 AC5: restart_server()/get_frontend_mode() now read
    # webui.backend_binding.is_embedded/.supervisor/.stop_supervisor() directly —
    # mirror backend_supervisor onto a MagicMock binding so these tests exercise
    # the real decision logic instead of an auto-generated (always-truthy) mock.
    webui.backend_binding.supervisor = backend_supervisor
    webui.backend_binding.is_embedded = backend_supervisor is not None
    # Mirrors BackendBinding.degraded's own real logic — only meaningful for
    # tests that explicitly set a `degraded` attribute on their supervisor mock
    # (e.g. MagicMock(degraded=True)); harmless (unread) for the rest.
    webui.backend_binding.degraded = (
        backend_supervisor is not None and bool(backend_supervisor.degraded)
    )

    async def _stop_supervisor():
        if backend_supervisor is not None:
            await backend_supervisor.stop()

    webui.backend_binding.stop_supervisor = AsyncMock(side_effect=_stop_supervisor)
    webui.poll_relay.stop = AsyncMock()
    webui.backend_client.aclose = AsyncMock()
    # Remote-mode Backend orchestration defaults (#1847) — sane "everything's fine"
    # mocks so pre-existing tests exercising remote mode (backend_supervisor=None)
    # without caring about Backend orchestration don't need to know about it.
    webui.backend_client.health = AsyncMock(return_value=True)
    webui.backend_client.ready = AsyncMock(return_value=True)
    webui.backend_client.request_json = AsyncMock(return_value={"status": "restarting"})
    webui.ui_queue.append = MagicMock()
    # emit() now reads current_cursor (a plain int on a real EventQueue) before
    # appending — a bare MagicMock attribute here would make `current_cursor + 1`
    # itself a MagicMock, which asdict()'s recursive deepcopy then can't handle.
    webui.ui_queue.current_cursor = 0
    return webui


def _fake_completed(returncode=0, stdout="", stderr=""):
    return subprocess.CompletedProcess(args=[], returncode=returncode, stdout=stdout, stderr=stderr)


class TestRestartDefaultPath:
    @pytest.mark.asyncio
    async def test_default_pull_succeeds_and_broadcasts(self):
        webui = _make_webui()

        def run_side_effect(cmd, **kwargs):
            if cmd == ["git", "pull"]:
                return _fake_completed(stdout="Already up to date.\n")
            if cmd == ["uv", "sync"]:
                return _fake_completed(stdout="Synced\n")
            raise AssertionError(f"Unexpected subprocess.run call: {cmd}")

        with patch("src.routers.system.subprocess.run", side_effect=run_side_effect):
            async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
                resp = await client.post("/api/system/restart")

        assert resp.status_code == 202
        body = resp.json()
        assert body["pull_output"] == "Already up to date."
        assert body["sync_output"] == "Synced"
        webui.ui_queue.append.assert_called_once()
        assert webui.ui_queue.append.call_args[0][0]["type"] == "server_restarting"

    @pytest.mark.asyncio
    async def test_git_pull_failure_returns_500(self):
        webui = _make_webui()

        def run_side_effect(cmd, **kwargs):
            if cmd == ["git", "pull"]:
                return _fake_completed(returncode=1, stderr="fatal: conflict")
            raise AssertionError(f"Unexpected subprocess.run call: {cmd}")

        with patch("src.routers.system.subprocess.run", side_effect=run_side_effect):
            async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
                resp = await client.post("/api/system/restart")

        assert resp.status_code == 500

    @pytest.mark.asyncio
    async def test_rate_limited_on_rapid_repeat_call(self):
        webui = _make_webui()

        def run_side_effect(cmd, **kwargs):
            if cmd == ["git", "pull"]:
                return _fake_completed(stdout="Already up to date.\n")
            if cmd == ["uv", "sync"]:
                return _fake_completed(stdout="Synced\n")
            raise AssertionError(f"Unexpected subprocess.run call: {cmd}")

        with patch("src.routers.system.subprocess.run", side_effect=run_side_effect):
            async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
                first = await client.post("/api/system/restart")
                second = await client.post("/api/system/restart")

        assert first.status_code == 202
        assert second.status_code == 429


class TestRestartNoticeAgainstLiveQueue:
    """Issue #1890: every other test in this file mocks webui.ui_queue.append
    entirely (see _make_webui), so the restart-notice write never touches real
    EventQueue state — exactly how the original ui_queue local-write/relay-cursor
    collision shipped untested. This exercises the real EventQueue plus a running
    (mocked-backend) UI relay task sharing that same instance."""

    @pytest.mark.asyncio
    async def test_restart_notice_survives_concurrent_relay_delivery(self):
        # Embedded mode: skips _restart_remote_backend's health()/ready()/
        # request_json() awaits entirely, so restart_server's own body runs with
        # no internal await before its ui_queue.append call — needed so the
        # relay's release below deterministically lands AFTER the restart
        # notice, not racing it via an unrelated await point.
        webui = _make_webui(backend_supervisor=MagicMock(stop=AsyncMock()))
        webui.ui_queue = EventQueue()

        release_relay = asyncio.Event()
        delivered = asyncio.Event()

        async def request_json_side_effect(*args, **kwargs):
            await release_relay.wait()
            if not delivered.is_set():
                delivered.set()
                # Chosen so pre-#1890-fix cursor-adoption arithmetic would land
                # exactly on the cursor the restart notice's auto-increment write
                # already bumped ui_queue to (1), triggering the old dedup-skip
                # branch instead of appending this event.
                return {"ui": {"events": [{"type": "message", "n": "relay-1"}], "next_cursor": 1}}
            await asyncio.sleep(100)

        backend_client = MagicMock()
        backend_client.request_json = AsyncMock(side_effect=request_json_side_effect)
        relay = PollRelay(backend_client, webui.ui_queue, {})
        relay.start_ui_relay()

        def run_side_effect(cmd, **kwargs):
            if cmd == ["git", "pull"]:
                return _fake_completed(stdout="Already up to date.\n")
            if cmd == ["uv", "sync"]:
                return _fake_completed(stdout="Synced\n")
            raise AssertionError(f"Unexpected subprocess.run call: {cmd}")

        finish_restart_task = None
        try:
            with (
                patch("src.routers.system.subprocess.run", side_effect=run_side_effect),
                patch("src.routers.system.os.execv"),
            ):
                async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
                    resp = await client.post("/api/system/restart")

                assert resp.status_code == 202
                assert webui.ui_queue.current_cursor == 1  # restart notice landed via auto-increment

                # restart_server() scheduled _finish_restart fire-and-forget — it's
                # irrelevant to this test's ui_queue collision scenario, and letting
                # its background 0.5s-later real-os.execv call race this test's own
                # polling below (rather than being cancelled outright) would make
                # safety depend on incidental timing instead of being deterministic.
                for task in asyncio.all_tasks():
                    if getattr(task.get_coro(), "__name__", "") == "_finish_restart":
                        finish_restart_task = task
                        task.cancel()

                # Only now let the relay deliver its event, guaranteeing the collision
                # ordering: local write first, adopted-cursor-shaped relay write second.
                release_relay.set()

                for _ in range(300):
                    events, _, _ = webui.ui_queue.events_since(0)
                    if len(events) >= 2:
                        break
                    await asyncio.sleep(0.01)

            events, _, _ = webui.ui_queue.events_since(0)
            markers = [(e.get("type"), e.get("n")) for e in events]
            assert ("server_restarting", None) in markers
            assert ("message", "relay-1") in markers
            assert len(events) == 2  # neither writer's event was dropped or wiped
        finally:
            await relay.stop()
            if finish_restart_task is not None:
                try:
                    await finish_restart_task
                except asyncio.CancelledError:
                    pass


class TestRestartCustomTarget:
    @pytest.mark.asyncio
    async def test_rejects_flag_like_branch(self):
        webui = _make_webui()

        async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
            resp = await client.post("/api/system/restart", json={"branch": "--upload-pack=/bin/sh"})

        assert resp.status_code == 400
        # Malformed Frontend target must be rejected before Backend is touched at
        # all (issue #1847 review finding) — not just before Frontend's own git ops.
        webui.backend_client.health.assert_not_awaited()
        webui.backend_client.request_json.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_uncommitted_changes_returns_409(self):
        webui = _make_webui()

        async def run_git_command_side_effect(args, cwd, allow_nonzero=False):
            if args == ["git", "status", "--porcelain"]:
                return " M some_file.py"
            raise AssertionError(f"Unexpected run_git_command call: {args}")

        with patch("src.routers.system.run_git_command", AsyncMock(side_effect=run_git_command_side_effect)):
            async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
                resp = await client.post("/api/system/restart", json={"branch": "other-branch"})

        assert resp.status_code == 409

    @pytest.mark.asyncio
    async def test_switch_branch_succeeds(self):
        webui = _make_webui()

        async def run_git_command_side_effect(args, cwd, allow_nonzero=False):
            if args == ["git", "status", "--porcelain"]:
                return ""
            if args == ["git", "rev-parse", "--abbrev-ref", "HEAD"]:
                return "main"
            if args == ["git", "rev-parse", "--verify", "--quiet", "refs/heads/feature-x"]:
                return "abc123"
            if args == ["git", "rev-parse", "--short", "HEAD"]:
                return "def4567"
            raise AssertionError(f"Unexpected run_git_command call: {args}")

        def run_side_effect(cmd, **kwargs):
            if cmd == ["git", "checkout", "feature-x"]:
                return _fake_completed()
            if cmd == ["git", "reset", "--hard", "origin/feature-x"]:
                return _fake_completed()
            if cmd == ["uv", "sync"]:
                return _fake_completed(stdout="Synced\n")
            raise AssertionError(f"Unexpected subprocess.run call: {cmd}")

        with (
            patch("src.routers.system.run_git_command", AsyncMock(side_effect=run_git_command_side_effect)),
            patch("src.routers.system.subprocess.run", side_effect=run_side_effect),
            patch("src.routers.system.asyncio.create_subprocess_exec", AsyncMock()),
        ):
            async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
                resp = await client.post("/api/system/restart", json={"branch": "feature-x"})

        assert resp.status_code == 202
        assert "Switched to feature-x @ def4567" in resp.json()["pull_output"]


class TestFinishRestart:
    """Regression coverage for the actual bug: Frontend must restart itself, and
    must only touch Backend when it owns Backend's lifecycle (embedded mode)."""

    @pytest.mark.asyncio
    async def test_embedded_mode_stops_backend_before_reexec(self):
        webui = _make_webui(backend_supervisor=MagicMock(stop=AsyncMock()))

        with (
            patch("src.routers.system.asyncio.sleep", AsyncMock()),
            patch("src.routers.system.os.execv") as mock_execv,
        ):
            await _finish_restart(webui)

        webui.backend_supervisor.stop.assert_awaited_once()
        webui.poll_relay.stop.assert_awaited_once()
        webui.backend_client.aclose.assert_awaited_once()
        mock_execv.assert_called_once()

    @pytest.mark.asyncio
    async def test_remote_mode_never_touches_backend(self):
        """Remote mode (no backend_supervisor): Frontend restarts itself only —
        a remote Backend is a separate deployment this action must not manage."""
        webui = _make_webui(backend_supervisor=None)

        with (
            patch("src.routers.system.asyncio.sleep", AsyncMock()),
            patch("src.routers.system.os.execv") as mock_execv,
        ):
            await _finish_restart(webui)

        webui.poll_relay.stop.assert_awaited_once()
        webui.backend_client.aclose.assert_awaited_once()
        mock_execv.assert_called_once()

    @pytest.mark.asyncio
    async def test_backend_stop_failure_does_not_block_frontend_reexec(self):
        """A failure stopping the old Backend must not prevent Frontend's own
        restart — an orphaned old Backend is a lesser problem than Frontend
        refusing to apply newly-pulled code at all."""
        supervisor = MagicMock(stop=AsyncMock(side_effect=RuntimeError("boom")))
        webui = _make_webui(backend_supervisor=supervisor)

        with (
            patch("src.routers.system.asyncio.sleep", AsyncMock()),
            patch("src.routers.system.os.execv") as mock_execv,
        ):
            await _finish_restart(webui)

        mock_execv.assert_called_once()

    @pytest.mark.asyncio
    async def test_reexec_preserves_original_argv(self):
        webui = _make_webui()

        with (
            patch("src.routers.system.asyncio.sleep", AsyncMock()),
            patch("src.routers.system.os.execv") as mock_execv,
            patch("src.routers.system.sys.argv", ["main.py", "--port", "8000"]),
            patch("src.routers.system.sys.executable", "/usr/bin/python3"),
        ):
            await _finish_restart(webui)

        mock_execv.assert_called_once_with(
            "/usr/bin/python3", ["/usr/bin/python3", "main.py", "--port", "8000"]
        )


class TestFinishRestartClosesReadyRace:
    """Issue #1977: a tab polling /ready during _finish_restart()'s teardown window
    (sleep, poll_relay stop, backend_client close, Backend stop) must never see
    ready:true, or it can reload onto a server that is mid-death. webui._ready must
    flip to False as the very first action, before any other teardown step runs."""

    @pytest.mark.asyncio
    async def test_ready_flag_false_before_any_teardown_step(self):
        webui = _make_webui(backend_supervisor=MagicMock(stop=AsyncMock()))
        webui._ready = True

        # Records webui._ready's value at the moment each teardown step is invoked, so
        # we can assert it was already False before the *first* one — not merely by the
        # time os.execv is reached.
        ready_at_call = []

        async def record_sleep(*_args, **_kwargs):
            ready_at_call.append(("sleep", webui._ready))

        webui.poll_relay.stop = AsyncMock(
            side_effect=lambda: ready_at_call.append(("poll_relay.stop", webui._ready))
        )
        webui.backend_client.aclose = AsyncMock(
            side_effect=lambda: ready_at_call.append(("backend_client.aclose", webui._ready))
        )
        webui.backend_supervisor.stop = AsyncMock(
            side_effect=lambda: ready_at_call.append(("backend_supervisor.stop", webui._ready))
        )

        with (
            patch("src.routers.system.asyncio.sleep", AsyncMock(side_effect=record_sleep)),
            patch("src.routers.system.os.execv") as mock_execv,
        ):
            await _finish_restart(webui)

        assert webui._ready is False
        assert ready_at_call, "expected at least one teardown step to run"
        assert all(ready is False for _step, ready in ready_at_call), ready_at_call
        # The sleep (the very first teardown step) must already have seen it False.
        assert ready_at_call[0][0] == "sleep"
        mock_execv.assert_called_once()


def _http_status_error(status_code, detail):
    request = httpx.Request("POST", "http://backend/api/system/restart")
    response = httpx.Response(status_code, json={"detail": detail}, request=request)
    return httpx.HTTPStatusError(str(status_code), request=request, response=response)


def _default_run_side_effect(cmd, **kwargs):
    if cmd == ["git", "pull"]:
        return _fake_completed(stdout="Already up to date.\n")
    if cmd == ["uv", "sync"]:
        return _fake_completed(stdout="Synced\n")
    raise AssertionError(f"Unexpected subprocess.run call: {cmd}")


def _no_subprocess_expected(cmd, **kwargs):
    raise AssertionError(f"Frontend must not touch its own git state: {cmd}")


class TestRestartRemoteBackendOrchestration:
    """Remote mode (webui.backend_supervisor is None) Backend-orchestration step (#1847)."""

    @pytest.mark.asyncio
    async def test_no_explicit_targets_both_tiers_restart(self):
        webui = _make_webui(backend_supervisor=None)
        # health/ready/request_json defaults ("everything's fine") come from _make_webui.

        with (
            patch("src.routers.system._BACKEND_RESTART_GRACE_SECONDS", 0),
            patch("src.routers.system.subprocess.run", side_effect=_default_run_side_effect),
        ):
            async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
                resp = await client.post("/api/system/restart")

        assert resp.status_code == 202
        body = resp.json()
        assert body["backend"] == {"status": "restarted", "detail": "Backend restarted and is ready."}
        assert body["pull_output"] == "Already up to date."
        webui.backend_client.request_json.assert_awaited_once_with(
            "POST", "/api/system/restart", json={"branch": None, "commit": None}, timeout=210.0,
        )

    @pytest.mark.asyncio
    async def test_independent_per_tier_targets(self):
        webui = _make_webui(backend_supervisor=None)
        # health/ready/request_json defaults ("everything's fine") come from _make_webui.

        async def run_git_command_side_effect(args, cwd, allow_nonzero=False):
            if args == ["git", "status", "--porcelain"]:
                return ""
            if args == ["git", "rev-parse", "--abbrev-ref", "HEAD"]:
                return "main"
            if args == ["git", "rev-parse", "--verify", "--quiet", "refs/heads/frontend-branch"]:
                return "abc123"
            if args == ["git", "rev-parse", "--short", "HEAD"]:
                return "def4567"
            raise AssertionError(f"Unexpected run_git_command call: {args}")

        def run_side_effect(cmd, **kwargs):
            if cmd == ["git", "checkout", "frontend-branch"]:
                return _fake_completed()
            if cmd == ["git", "reset", "--hard", "origin/frontend-branch"]:
                return _fake_completed()
            if cmd == ["uv", "sync"]:
                return _fake_completed(stdout="Synced\n")
            raise AssertionError(f"Unexpected subprocess.run call: {cmd}")

        with (
            patch("src.routers.system.run_git_command", AsyncMock(side_effect=run_git_command_side_effect)),
            patch("src.routers.system.subprocess.run", side_effect=run_side_effect),
            patch("src.routers.system.asyncio.create_subprocess_exec", AsyncMock()),
            patch("src.routers.system._BACKEND_RESTART_GRACE_SECONDS", 0),
        ):
            async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
                resp = await client.post(
                    "/api/system/restart",
                    json={"branch": "frontend-branch", "backend_branch": "backend-branch"},
                )

        assert resp.status_code == 202
        assert "Switched to frontend-branch" in resp.json()["pull_output"]
        webui.backend_client.request_json.assert_awaited_once_with(
            "POST", "/api/system/restart", json={"branch": "backend-branch", "commit": None}, timeout=210.0,
        )

    @pytest.mark.asyncio
    async def test_backend_rejects_target_synchronously(self):
        webui = _make_webui(backend_supervisor=None)
        webui.backend_client.health = AsyncMock(return_value=True)
        webui.backend_client.request_json = AsyncMock(
            side_effect=_http_status_error(409, "Uncommitted changes present.")
        )

        with patch("src.routers.system.subprocess.run", side_effect=_no_subprocess_expected):
            async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
                resp = await client.post("/api/system/restart")

        assert resp.status_code == 502
        assert "Uncommitted changes present." in resp.json()["detail"]

    @pytest.mark.asyncio
    async def test_backend_already_unreachable_fails_fast(self):
        webui = _make_webui(backend_supervisor=None)
        webui.backend_client.health = AsyncMock(return_value=False)
        webui.backend_client.request_json = AsyncMock()

        with patch("src.routers.system.subprocess.run", side_effect=_no_subprocess_expected):
            async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
                resp = await client.post("/api/system/restart")

        assert resp.status_code == 502
        assert "already unreachable" in resp.json()["detail"]
        webui.backend_client.request_json.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_backend_never_becomes_healthy_times_out(self):
        webui = _make_webui(backend_supervisor=None)

        # health() is called once for the initial "already unreachable?" fail-fast
        # check (must be True/reachable here) and then repeatedly inside the poll
        # loop (must stay False forever to exercise the timeout path).
        calls = {"n": 0}

        async def health_side_effect():
            calls["n"] += 1
            return calls["n"] == 1

        webui.backend_client.health = AsyncMock(side_effect=health_side_effect)
        webui.backend_client.request_json = AsyncMock(return_value={"status": "restarting"})

        with (
            patch("src.routers.system._BACKEND_RESTART_TIMEOUT", 0.2),
            patch("src.routers.system._BACKEND_RESTART_POLL_INTERVAL", 0.05),
            patch("src.routers.system._BACKEND_RESTART_GRACE_SECONDS", 0),
            patch("src.routers.system.subprocess.run", side_effect=_no_subprocess_expected),
        ):
            async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
                resp = await client.post("/api/system/restart")

        assert resp.status_code == 502
        assert "did not become healthy" in resp.json()["detail"]

    @pytest.mark.asyncio
    async def test_health_and_ready_each_get_independent_timeout_budget(self):
        """Regression guard (#1847 review finding): health and ready must each get
        their OWN full timeout budget, not one shared deadline split between them —
        mirrors the bug BackendSupervisor.wait_ready() already fixed for startup."""
        webui = _make_webui(backend_supervisor=None)
        # First health() call is the initial "already unreachable?" fail-fast check
        # (True/reachable); the next 4 are the health-poll phase, taking ~4 polls
        # (~0.2s) to succeed — enough to exhaust a *shared* 0.3s deadline before
        # ready() ever got a turn under the old (buggy) design.
        webui.backend_client.health = AsyncMock(side_effect=[True, False, False, False, True])
        webui.backend_client.ready = AsyncMock(side_effect=[False, False, True])
        webui.backend_client.request_json = AsyncMock(return_value={"status": "restarting"})

        with (
            patch("src.routers.system._BACKEND_RESTART_TIMEOUT", 0.3),
            patch("src.routers.system._BACKEND_RESTART_POLL_INTERVAL", 0.05),
            patch("src.routers.system._BACKEND_RESTART_GRACE_SECONDS", 0),
            patch("src.routers.system.subprocess.run", side_effect=_default_run_side_effect),
        ):
            async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
                resp = await client.post("/api/system/restart")

        assert resp.status_code == 202
        assert resp.json()["backend"] == {"status": "restarted", "detail": "Backend restarted and is ready."}

    @pytest.mark.asyncio
    async def test_embedded_mode_regression_unaffected(self):
        """Regression: embedded mode must not execute any of the new remote-mode
        orchestration code — no Backend health/ready/request_json calls at all."""
        webui = _make_webui(backend_supervisor=MagicMock(stop=AsyncMock()))
        webui.backend_client.health = AsyncMock()
        webui.backend_client.ready = AsyncMock()
        webui.backend_client.request_json = AsyncMock()

        with patch("src.routers.system.subprocess.run", side_effect=_default_run_side_effect):
            async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
                resp = await client.post("/api/system/restart")

        assert resp.status_code == 202
        assert resp.json()["backend"] is None
        webui.backend_client.health.assert_not_awaited()
        webui.backend_client.ready.assert_not_awaited()
        webui.backend_client.request_json.assert_not_awaited()


class TestRestartLogging:
    """Regression coverage for the observability gap (#1847 finding 4): before this,
    restart_server() never logged what was requested or, in remote mode, what Backend
    reported back — that information only ever reached the HTTP response body."""

    @pytest.mark.asyncio
    async def test_embedded_mode_logs_requested_target(self, caplog):
        webui = _make_webui()

        with (
            patch("src.routers.system.subprocess.run", side_effect=_default_run_side_effect),
            caplog.at_level(logging.INFO, logger="src.routers.system"),
        ):
            async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
                resp = await client.post("/api/system/restart")

        assert resp.status_code == 202
        assert any(
            "Restart requested" in r.message and "branch=None commit=None" in r.message
            for r in caplog.records
        )

    @pytest.mark.asyncio
    async def test_remote_mode_success_logs_backend_outcome(self, caplog):
        webui = _make_webui(backend_supervisor=None)

        with (
            patch("src.routers.system._BACKEND_RESTART_GRACE_SECONDS", 0),
            patch("src.routers.system.subprocess.run", side_effect=_default_run_side_effect),
            caplog.at_level(logging.INFO, logger="src.routers.system"),
        ):
            async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
                resp = await client.post("/api/system/restart")

        assert resp.status_code == 202
        assert any(
            "backend outcome" in r.message and "'status': 'restarted'" in r.message
            for r in caplog.records
        )

    @pytest.mark.asyncio
    async def test_remote_mode_failure_still_logs_backend_outcome(self, caplog):
        webui = _make_webui(backend_supervisor=None)
        webui.backend_client.health = AsyncMock(return_value=True)
        webui.backend_client.request_json = AsyncMock(
            side_effect=_http_status_error(409, "Uncommitted changes present.")
        )

        with (
            patch("src.routers.system.subprocess.run", side_effect=_no_subprocess_expected),
            caplog.at_level(logging.INFO, logger="src.routers.system"),
        ):
            async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
                resp = await client.post("/api/system/restart")

        assert resp.status_code == 502
        assert any(
            "backend outcome" in r.message and "'status': 'failed'" in r.message
            for r in caplog.records
        )


def _fake_async_proc(returncode=0):
    proc = AsyncMock()
    proc.communicate = AsyncMock(return_value=(b"", b""))
    proc.returncode = returncode
    return proc


class TestFrontendGitStatusEndpoints:
    """Frontend's own git-status/branches/commits (issue #1847) — distinct from the
    relayed /api/system/git-status etc., which describe Backend's repo instead."""

    @pytest.mark.asyncio
    async def test_frontend_git_status_shape(self):
        webui = _make_webui()

        async def run_git_command_side_effect(args, cwd, allow_nonzero=False):
            if args == ["git", "rev-parse", "--abbrev-ref", "HEAD"]:
                return "main"
            if args == ["git", "log", "-1", "--format=%H"]:
                return "abc123fullhash"
            if args == ["git", "log", "-1", "--format=%s"]:
                return "Local commit subject"
            if args == ["git", "status", "--porcelain"]:
                return ""
            if args == ["git", "rev-parse", "--verify", "origin/main"]:
                return "def456"
            if args == ["git", "log", "-1", "--format=%H", "origin/main"]:
                return "def456fullhash"
            if args == ["git", "log", "-1", "--format=%s", "origin/main"]:
                return "Remote commit subject"
            if args == ["git", "rev-list", "--count", "HEAD..origin/main"]:
                return "2"
            raise AssertionError(f"Unexpected run_git_command call: {args}")

        with (
            patch("shared.git_restart.run_git_command", AsyncMock(side_effect=run_git_command_side_effect)),
            patch(
                "shared.git_restart.asyncio.create_subprocess_exec",
                AsyncMock(return_value=_fake_async_proc()),
            ),
        ):
            async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
                resp = await client.get("/api/system/frontend-git-status")

        assert resp.status_code == 200
        body = resp.json()
        assert body["branch"] == "main"
        assert body["last_commit_hash"] == "abc123fullhash"
        assert body["has_uncommitted_changes"] is False
        assert body["remote_commit_hash"] == "def456fullhash"
        assert body["commits_behind"] == 2
        assert body["remote_fetch_failed"] is False

    @pytest.mark.asyncio
    async def test_frontend_git_branches_shape(self):
        webui = _make_webui()

        async def run_git_command_side_effect(args, cwd, allow_nonzero=False):
            if args == ["git", "rev-parse", "--abbrev-ref", "HEAD"]:
                return "main"
            if args == ["git", "for-each-ref", "refs/heads", "--format=%(refname)\t%(symref)"]:
                return "refs/heads/main\t\nrefs/heads/feature-x\t"
            if args == ["git", "for-each-ref", "refs/remotes/origin", "--format=%(refname)\t%(symref)"]:
                return (
                    "refs/remotes/origin/HEAD\trefs/remotes/origin/main\n"
                    "refs/remotes/origin/main\t\nrefs/remotes/origin/remote-only\t"
                )
            raise AssertionError(f"Unexpected run_git_command call: {args}")

        with (
            patch("shared.git_restart.run_git_command", AsyncMock(side_effect=run_git_command_side_effect)),
            patch("shared.git_restart.asyncio.create_subprocess_exec", AsyncMock()),
        ):
            async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
                resp = await client.get("/api/system/frontend-git-branches")

        assert resp.status_code == 200
        body = resp.json()
        names = {b["name"] for b in body["branches"]}
        assert names == {"main", "feature-x", "remote-only"}
        current = next(b for b in body["branches"] if b["name"] == "main")
        assert current["is_current"] is True
        assert current["is_local"] is True
        remote_only = next(b for b in body["branches"] if b["name"] == "remote-only")
        assert remote_only["is_remote_only"] is True
        assert remote_only["is_local"] is False

    @pytest.mark.asyncio
    async def test_frontend_git_commits_shape(self):
        webui = _make_webui()

        async def run_git_command_side_effect(args, cwd, allow_nonzero=False):
            if args == ["git", "rev-parse", "--verify", "--quiet", "refs/heads/main"]:
                return "abc123"
            if args[:3] == ["git", "rev-parse", "--verify"]:
                return None  # no origin/main, HEAD unreadable
            if args[:2] == ["git", "log"]:
                return "hash1\x1fh1\x1fSubject one\x1fauthor\x1f2026-01-01T00:00:00+00:00"
            raise AssertionError(f"Unexpected run_git_command call: {args}")

        with patch("shared.git_restart.run_git_command", AsyncMock(side_effect=run_git_command_side_effect)):
            async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
                resp = await client.get("/api/system/frontend-git-commits", params={"branch": "main"})

        assert resp.status_code == 200
        body = resp.json()
        assert body["branch"] == "main"
        assert len(body["commits"]) == 1
        assert body["commits"][0]["short_hash"] == "h1"
        assert body["truncated"] is False

    @pytest.mark.asyncio
    async def test_frontend_git_commits_missing_branch_param(self):
        webui = _make_webui()

        async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
            resp = await client.get("/api/system/frontend-git-commits")

        assert resp.status_code == 422

    @pytest.mark.asyncio
    async def test_frontend_git_commits_unknown_branch(self):
        webui = _make_webui()

        async def run_git_command_side_effect(args, cwd, allow_nonzero=False):
            if args[0:4] == ["git", "rev-parse", "--verify", "--quiet"]:
                return None
            raise AssertionError(f"Unexpected run_git_command call: {args}")

        with patch("shared.git_restart.run_git_command", AsyncMock(side_effect=run_git_command_side_effect)):
            async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
                resp = await client.get(
                    "/api/system/frontend-git-commits", params={"branch": "definitely-not-a-real-branch"}
                )

        assert resp.status_code == 404


class TestFrontendModeEndpoint:
    """Authoritative embedded-vs-remote signal (issue #1847 review finding): reflects live
    wiring (webui.backend_supervisor), not config.json alone — CLI-only --remote-backend-url
    never persists to config.json, so a config-based check would misreport such a deployment."""

    @pytest.mark.asyncio
    async def test_embedded_mode_reports_false(self):
        webui = _make_webui(backend_supervisor=MagicMock())

        async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
            resp = await client.get("/api/system/frontend-mode")

        assert resp.status_code == 200
        assert resp.json() == {"remote_mode": False}

    @pytest.mark.asyncio
    async def test_remote_mode_reports_true(self):
        webui = _make_webui(backend_supervisor=None)

        async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
            resp = await client.get("/api/system/frontend-mode")

        assert resp.status_code == 200
        assert resp.json() == {"remote_mode": True}


class TestReadyEndpointShortCircuitsDuringTeardown:
    """Issue #1977: /ready (src/routers/core.py) must short-circuit to ready:false the
    instant webui._ready is False, without ever calling backend_client.ready() — this is
    what makes it safe to flip webui._ready = False as _finish_restart()'s very first
    step even though backend_client gets closed later in that same teardown (closes a
    latent RuntimeError-on-closed-client edge case)."""

    @pytest.mark.asyncio
    async def test_ready_false_short_circuits_without_touching_backend_client(self):
        from src.routers.core import build_router as build_core_router

        webui = _make_webui(backend_supervisor=MagicMock(stop=AsyncMock()))
        webui._ready = False
        webui.backend_client.ready = AsyncMock(side_effect=RuntimeError("client closed"))
        webui.app.include_router(build_core_router(webui))

        async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
            resp = await client.get("/ready")

        assert resp.status_code == 200
        body = resp.json()
        assert body["ready"] is False
        assert body["degraded"] is False
        webui.backend_client.ready.assert_not_called()

    @pytest.mark.asyncio
    async def test_ready_true_when_ready_flag_set_and_backend_healthy(self):
        from src.routers.core import build_router as build_core_router

        webui = _make_webui(backend_supervisor=MagicMock(stop=AsyncMock(), degraded=False))
        webui._ready = True
        webui.app.include_router(build_core_router(webui))

        async with AsyncClient(transport=ASGITransport(app=webui.app), base_url="http://test") as client:
            resp = await client.get("/ready")

        assert resp.status_code == 200
        body = resp.json()
        assert body["ready"] is True
        webui.backend_client.ready.assert_awaited_once()
