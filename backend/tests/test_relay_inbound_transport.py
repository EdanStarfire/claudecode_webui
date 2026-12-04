"""Real Socket Mode transport wiring, without network (issue #2103 stage 3a, D1)."""

from __future__ import annotations

import asyncio
import inspect
import logging
import sys

import pytest

from backend.relay.adapter import RelayError
from backend.relay.inbound import constants as const
from backend.relay.inbound.slack_socket import SlackSocketTransport
from backend.relay.inbound.transport import (
    RawEnvelope,
    TransportAuthError,
    TransportUnavailableError,
)

SECRET = "xapp-1-SECRETVALUE-do-not-leak"


def transport(token=SECRET):
    def provider():
        if token is None:
            raise RelayError("not_authed", "token")
        return token

    t = SlackSocketTransport(provider)
    states: list[str] = []
    envs: list[RawEnvelope] = []

    async def on_env(env):
        envs.append(env)

    t.set_handlers(on_env, states.append)
    return t, states, envs


async def test_missing_library_reports_unavailable(monkeypatch):
    monkeypatch.setitem(sys.modules, "slack_sdk.socket_mode.aiohttp", None)
    t, _, _ = transport()
    with pytest.raises(TransportUnavailableError) as exc:
        await t.connect()
    assert exc.value.code == "slack_sdk_missing"


async def test_absent_secret_is_an_auth_error():
    t, _, _ = transport(token=None)
    with pytest.raises(TransportAuthError):
        await t.connect()


@pytest.mark.parametrize("error,expected", [
    ("invalid_auth", TransportAuthError),
    ("token_revoked", TransportAuthError),
    ("account_inactive", TransportAuthError),
    ("internal_error", TransportUnavailableError),
])
async def test_wss_url_failure_stops_sdk_retry_loop(monkeypatch, caplog, error, expected):
    from slack_sdk.errors import SlackApiError
    from slack_sdk.web.async_client import AsyncWebClient

    calls = []

    async def failing(self, *, app_token, **kw):
        calls.append(app_token)
        raise SlackApiError("failed", {"error": error})

    monkeypatch.setattr(AsyncWebClient, "apps_connections_open", failing)
    t, states, _ = transport()
    with caplog.at_level(logging.DEBUG):
        with pytest.raises(expected) as exc:
            await t.connect()
    assert len(calls) == 1  # the SDK's endless every-few-seconds retry is not allowed to start
    assert SECRET not in str(exc.value) and SECRET not in caplog.text
    assert exc.value.code == error or expected is TransportUnavailableError
    await t.disconnect()


async def test_network_error_is_unavailable_not_a_retry_storm(monkeypatch):
    from slack_sdk.web.async_client import AsyncWebClient

    calls = []

    async def failing(self, *, app_token, **kw):
        calls.append(1)
        raise OSError("connection refused")

    monkeypatch.setattr(AsyncWebClient, "apps_connections_open", failing)
    t, _, _ = transport()
    with pytest.raises(TransportUnavailableError) as exc:
        await t.connect()
    assert exc.value.code == "network_error" and len(calls) == 1
    await t.disconnect()


class FakeClient:
    def __init__(self):
        self.responses = []

    async def send_socket_mode_response(self, response):
        self.responses.append(response)


async def test_listener_acks_after_handler_and_reports_hello():
    t, states, envs = transport()
    client = FakeClient()
    await t._listener(client, {"type": "hello"}, "{}")
    assert states == ["connected"] and envs[0].type == "hello" and not client.responses
    msg = {"type": "events_api", "envelope_id": "E1", "payload": {"event": {}}, "retry_attempt": 2}
    await t._listener(client, msg, "{}")
    assert envs[1].envelope_id == "E1" and envs[1].retry_attempt == 2
    assert client.responses == [{"envelope_id": "E1"}]
    await t._listener(client, {"type": "slash_commands", "envelope_id": "E2"}, "{}")
    assert client.responses[-1] == {"envelope_id": "E2"} and len(envs) == 2  # acked, not processed


async def test_handler_failure_skips_the_ack():
    t, _, _ = transport()

    async def boom(env):
        raise RuntimeError("disk full")

    t.set_handlers(boom, lambda s: None)
    client = FakeClient()
    with pytest.raises(RuntimeError):
        await t._listener(
            client, {"type": "events_api", "envelope_id": "E1", "payload": {}}, "{}"
        )
    assert client.responses == []


# ------------------------------------------------------------ liveness watchdog (issue #2390)



class FakeSdkClient:
    def __init__(self, *, hang_close=False):
        self.last_ping_pong_time = 1.0
        self.connected = True
        self.closed_calls = 0
        self.hang_close = hang_close
        self.current_session_monitor = None
        self.message_receiver = None
        self.message_processor = None
        self.aiohttp_client_session = None

    async def is_connected(self):
        return self.connected

    async def close(self):
        self.closed_calls += 1
        if self.hang_close:
            await asyncio.Event().wait()


class Rig:
    """Fake monotonic clock + gated sleep: the watchdog advances only when the test steps a tick."""

    def __init__(self):
        self.t = 0.0
        self.go = asyncio.Event()

    def mono(self):
        return self.t

    async def sleep(self, seconds):
        await self.go.wait()
        self.go.clear()


async def rig_transport(client, rig, **kw):
    t = SlackSocketTransport(lambda: "x", mono=rig.mono, sleep=rig.sleep, **kw)
    states: list[str] = []
    t.set_handlers(None, states.append)
    t._client = client
    t._watchdog.reset()
    t._watch_task = asyncio.get_running_loop().create_task(t._watch(client))
    return t, states


async def run_ticks(rig, n):
    for _ in range(n):
        rig.t += const.WATCHDOG_INTERVAL_SECONDS
        rig.go.set()
        for _ in range(8):
            await asyncio.sleep(0)


async def test_frozen_pong_and_no_events_stalls_once_and_close_is_bounded():
    rig, client = Rig(), FakeSdkClient(hang_close=True)
    t, states = await rig_transport(client, rig, close_timeout=0.05)
    stalled_at = None
    for _ in range(40):
        await run_ticks(rig, 1)
        if states and stalled_at is None:
            stalled_at = rig.t
    assert states.count("stalled") == 1
    # the first tick registers the initial pong stamp as proof (t=5), so the stall lands at 5 + 60
    assert const.STALL_THRESHOLD_SECONDS <= stalled_at <= (
        const.STALL_THRESHOLD_SECONDS + 2 * const.WATCHDOG_INTERVAL_SECONDS)
    assert t._watch_task is None or t._watch_task.done()
    await asyncio.wait_for(t.disconnect(), 2)  # hung close() is abandoned, not awaited forever
    assert client.closed_calls == 1 and t._client is None


async def test_wedged_sdk_monitor_task_is_cancelled_on_abandon():
    rig, client = Rig(), FakeSdkClient(hang_close=True)
    client.current_session_monitor = asyncio.get_running_loop().create_task(asyncio.Event().wait())
    t, _ = await rig_transport(client, rig, close_timeout=0.05)
    await run_ticks(rig, 40)
    await asyncio.wait_for(t.disconnect(), 2)
    await asyncio.sleep(0)
    assert client.current_session_monitor.cancelled()


async def test_quiet_connection_with_advancing_pongs_never_stalls():
    rig, client = Rig(), FakeSdkClient()
    t, states = await rig_transport(client, rig)
    for _ in range(120):  # 10 minutes of 5 s ticks, no events at all
        client.last_ping_pong_time += 5.0
        await run_ticks(rig, 1)
    assert states == [] and client.closed_calls == 0
    await t.disconnect()


async def test_events_without_pongs_count_as_proof():
    rig, client = Rig(), FakeSdkClient()
    t, states = await rig_transport(client, rig)
    for _ in range(60):
        await t._listener(FakeClient(), {"type": "slash_commands"}, "{}")
        await run_ticks(rig, 1)
    assert states == []
    await t.disconnect()


async def test_sdk_not_connected_two_samples_reports_reconnecting_then_connected():
    rig, client = Rig(), FakeSdkClient()
    t, states = await rig_transport(client, rig)
    client.connected = False
    await run_ticks(rig, 1)
    assert states == []  # a single bad sample is ignored
    client.connected = True
    await run_ticks(rig, 1)
    client.connected = False
    await run_ticks(rig, 3)
    assert states == ["reconnecting"]
    client.connected = True
    client.last_ping_pong_time += 1
    await run_ticks(rig, 1)
    assert states == ["reconnecting", "connected"]
    await t.disconnect()


async def test_installed_sdk_exposes_the_attributes_the_watchdog_reads():
    from slack_sdk.socket_mode.aiohttp import SocketModeClient
    from slack_sdk.web.async_client import AsyncWebClient

    c = SocketModeClient(app_token="xapp-test", web_client=AsyncWebClient())
    for attr in ("last_ping_pong_time", "current_session", "current_session_monitor",
                 "message_receiver", "message_processor", "aiohttp_client_session", "closed"):
        assert hasattr(c, attr), attr
    await c.aiohttp_client_session.close()
    assert inspect.iscoroutinefunction(SocketModeClient.is_connected)
    assert inspect.iscoroutinefunction(SocketModeClient.close)


async def test_disconnect_joins_the_watch_task_and_auth_failure_is_not_a_stall():
    rig, client = Rig(), FakeSdkClient()
    t, states = await rig_transport(client, rig)
    task = t._watch_task
    t._fail("invalid_auth")  # reported as auth_failed; the sampler must not turn it into a stall
    for _ in range(30):
        await run_ticks(rig, 1)
    assert states == ["auth_failed"]
    await t.disconnect()
    assert task.done() and t._watch_task is None


async def test_watch_task_joined_on_plain_disconnect():
    rig, client = Rig(), FakeSdkClient()
    t, _ = await rig_transport(client, rig)
    task = t._watch_task
    await t.disconnect()
    assert task.done() and client.closed_calls == 1


async def test_watch_survives_a_failing_check():
    rig, client = Rig(), FakeSdkClient()
    t, states = await rig_transport(client, rig)
    client.last_ping_pong_time = "garbage"  # observe_pong must not kill the sampler
    t._watchdog.observe_pong = lambda v: (_ for _ in ()).throw(ValueError("boom"))
    await run_ticks(rig, 3)
    assert not t._watch_task.done()
    await t.disconnect()
