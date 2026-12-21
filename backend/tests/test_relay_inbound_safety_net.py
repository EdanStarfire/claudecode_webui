"""Self-DM safety-net poll, forced reconnect and connection count (issue #2396). Fake transport only."""

from __future__ import annotations

import asyncio
import inspect

import pytest

from backend.relay.adapter import RelayError, RelayMessage
from backend.relay.inbound import constants as const
from backend.relay.inbound.health import build_health
from backend.relay.inbound.service import comm_id_for, parse_connection_count
from backend.tests.relay_inbound_support import (
    CHANNEL,
    OWNER,
    RELAY_ID,
    SELF_DM,
    SESSION,
    audit_events,
    envelope,
    make_inbound,
    message_payload,
    settle,
    started,
)
from backend.tests.relay_monitor_support import monitor, wait_for
from backend.tests.test_relay_inbound_health import NOW, scan


@pytest.fixture
async def env(tmp_path):
    e = make_inbound(tmp_path)
    yield e
    await e.service.stop()


def post(env, text, *, seq=1, offset=1.0, thread_ts=None, **kw) -> RelayMessage:
    """A self-DM message that exists only in Slack's history (the live stream never saw it)."""
    msg = RelayMessage(
        ts=env.clock.ts(offset=offset, seq=seq), text=text, user=OWNER, thread_ts=thread_ts,
        channel=SELF_DM, **kw,
    )
    env.adapter.history.append(msg)
    return msg


async def live(env, transport, msg: RelayMessage, eid="E1") -> None:
    await transport.emit(envelope(message_payload(
        msg.text, msg.ts, thread_ts=msg.thread_ts), eid))
    await settle(env)


async def tick(env) -> None:
    await env.service.safety_net.tick()
    await settle(env)


def rows(env, event="inbound_safety_net", **match):
    return [r for r in audit_events(env, event) if all(r.get(k) == v for k, v in match.items())]


async def reconnected(env, n=2) -> None:
    await settle(env, until=lambda: len(env.transports) >= n and env.transports[-1].connected)
    await settle(env)


class TestRecovery:
    async def test_event_dead_stream_is_recovered_once_with_one_reconnect(self, env):
        t = await started(env)
        msg = post(env, "!my-agent run the checks")
        env.clock.advance(30)
        await tick(env)
        assert [c["comm_id"] for c in env.sink.calls] == [comm_id_for(RELAY_ID, SELF_DM, msg.ts)]
        assert [r[0] for r in env.adapter.reactions] == ["add"]
        delivered = rows(env, "inbound_instruction", outcome="delivered")
        assert [r["via"] for r in delivered] == ["safety_net"]
        rec = rows(env, outcome="recovered")
        assert len(rec) == 1 and rec[0]["count"] == 1 and rec[0]["code"] == "top_level"
        await reconnected(env)
        assert len(env.transports) == 2 and t.disconnect_count == 1
        assert [r["code"] for r in rows(env, "inbound_connection", inbound_status="backoff")] == ["safety_net"]
        assert not rows(env, "inbound_connection", code="stall")
        await env.transports[-1].hello()
        # the audit row is written through asyncio.to_thread: wait for it (flaky under parallel load)
        await settle(env, until=lambda: rows(env, "inbound_connection", code="hello"))
        await settle(env)
        hello = rows(env, "inbound_connection", code="hello")
        assert hello[-1]["reconnect_reason"] == "safety_net"
        await tick(env)  # nothing more: no duplicate
        assert len(env.sink.calls) == 1 and len(env.adapter.reactions) == 1
        assert len(rows(env, outcome="recovered")) == 1

    async def test_burst_is_one_row_one_reconnect(self, env):
        await started(env)
        for i in range(3):
            post(env, f"!my-agent job {i}", seq=i + 1)
        env.clock.advance(30)
        await tick(env)
        assert len(env.sink.calls) == 3
        rec = rows(env, outcome="recovered")
        assert len(rec) == 1 and rec[0]["count"] == 3
        await reconnected(env)
        assert len(env.transports) == 2

    async def test_healthy_live_then_poll_is_a_duplicate(self, env):
        t = await started(env)
        msg = post(env, "!my-agent go")
        await live(env, t, msg)
        env.clock.advance(30)
        await tick(env)
        assert len(env.sink.calls) == 1 and len(env.adapter.reactions) == 1
        assert not rows(env, outcome="recovered") and len(env.transports) == 1

    async def test_poll_then_live_is_a_duplicate(self, env):
        t = await started(env)
        msg = post(env, "!my-agent go")
        env.clock.advance(30)
        await tick(env)
        await reconnected(env)
        await live(env, env.transports[-1], msg)
        assert len(env.sink.calls) == 1 and len(env.adapter.reactions) == 1
        assert t is not env.transports[-1]

    async def test_young_message_is_not_a_recovery(self, env):
        await started(env)
        post(env, "!my-agent go")
        env.clock.advance(5)  # younger than the grace: the live event may still arrive
        await tick(env)
        assert len(env.sink.calls) == 1
        assert not rows(env, outcome="recovered") and len(env.transports) == 1
        assert rows(env, "inbound_instruction", outcome="delivered")[0].get("via") is None

    async def test_live_and_poll_in_one_loop_turn_make_one_entry(self, env):
        t = await started(env)
        msg = post(env, "!my-agent go")
        env.clock.advance(30)
        await asyncio.gather(live(env, t, msg), env.service.safety_net.tick())
        await settle(env)
        assert len(env.sink.calls) == 1 and len(env.adapter.reactions) == 1

    async def test_stale_message_gets_one_late_reply_and_counts_as_recovery(self, env):
        await started(env)
        post(env, "!my-agent old", offset=1.0)
        env.clock.advance(const.INSTRUCTION_MAX_AGE_SECONDS + 300)
        await tick(env)
        await reconnected(env)
        await env.transports[-1].hello()  # backfill sees it again
        await settle(env)
        await tick(env)
        assert not env.sink.calls and not env.adapter.reactions
        assert len(rows(env, "inbound_instruction", outcome="late")) == 1
        assert len(env.adapter.posts) == 1  # the single "received late" reply
        assert "received late" in env.adapter.posts[0]["text"]
        assert len(rows(env, "inbound_reply")) + len(rows(env, "inbound_reply_failed")) == 1
        assert len(rows(env, outcome="recovered")) == 1

    async def test_ignored_message_is_not_a_recovery(self, env):
        await started(env)
        post(env, "just a note without a handle")
        env.clock.advance(30)
        await tick(env)
        assert not rows(env, outcome="recovered") and len(env.transports) == 1


class TestCursor:
    async def test_newer_live_event_does_not_hide_an_older_missed_one(self, env):
        t = await started(env)
        a = post(env, "!my-agent first", seq=1)
        b = post(env, "!my-agent second", seq=2, offset=2.0)
        await live(env, t, b, "E2")  # only B arrives on the stream
        assert env.service.state.cursors[SELF_DM] < a.ts
        env.clock.advance(30)
        await tick(env)
        assert [c["comm_id"] for c in env.sink.calls] == [
            comm_id_for(RELAY_ID, SELF_DM, b.ts), comm_id_for(RELAY_ID, SELF_DM, a.ts)]
        assert env.service.state.cursors[SELF_DM] == b.ts

    async def test_hello_backfill_also_finds_the_missed_one(self, env):
        t = await started(env)
        a = post(env, "!my-agent first", seq=1)
        b = post(env, "!my-agent second", seq=2, offset=2.0)
        await live(env, t, b, "E2")
        await env.service.run_backfill()
        await settle(env)
        assert {c["comm_id"] for c in env.sink.calls} == {
            comm_id_for(RELAY_ID, SELF_DM, a.ts), comm_id_for(RELAY_ID, SELF_DM, b.ts)}
        assert env.service.state.cursors[SELF_DM] == b.ts

    async def test_live_thread_reply_does_not_move_the_cursor(self, env):
        t = await started(env)
        before = env.service.state.cursors[SELF_DM]
        reply = post(env, "ok", thread_ts=env.clock.ts(offset=0.5))
        await live(env, t, reply)
        assert env.service.state.cursors[SELF_DM] == before


class TestBoundedReconnect:
    async def test_second_recovery_inside_the_window_is_delivered_not_reconnected(self, env):
        await started(env)
        post(env, "!my-agent one", seq=1)
        env.clock.advance(30)
        await tick(env)
        await reconnected(env)
        post(env, "!my-agent two", seq=2, offset=40.0)
        env.clock.advance(200)
        await tick(env)
        assert len(env.sink.calls) == 2
        assert len(rows(env, outcome="recovered")) == 2
        assert len(rows(env, outcome="reconnect_suppressed", code="bounded")) == 1
        await asyncio.sleep(0.05)
        assert len(env.transports) == 2
        post(env, "!my-agent three", seq=3, offset=400.0)
        env.clock.advance(const.SAFETY_NET_RECONNECT_MIN_INTERVAL_SECONDS)
        await tick(env)
        await reconnected(env, 3)
        assert len(env.transports) == 3 and len(env.sink.calls) == 3

    async def test_force_reconnect_noops_unless_connected(self, env):
        assert env.service.force_reconnect("safety_net") is False  # not started
        t = await started(env)
        t.on_state("reconnecting")  # status connecting
        assert env.service.force_reconnect("safety_net") is False
        t.on_state("connected")
        assert env.service.force_reconnect("safety_net") is True
        assert env.service.force_reconnect("safety_net") is False  # already closing

    async def test_stopping_service_ignores_it(self, env):
        await started(env)
        env.service._stopping = True
        assert env.service.force_reconnect("safety_net") is False

    async def test_no_reconnect_when_message_predates_the_connection(self, env):
        post(env, "!my-agent typed while down", offset=-100.0)
        await started(env)
        env.service.state.cursors[SELF_DM] = env.clock.ts(offset=-200.0)
        env.clock.advance(30)
        await tick(env)  # delivered (backfill would too) but not evidence of a dead stream
        assert len(env.sink.calls) == 1
        assert not rows(env, outcome="recovered") and len(env.transports) == 1


class TestThreads:
    async def _thread(self, env, t):
        parent = post(env, "!my-agent start", seq=1)
        await live(env, t, parent)
        return parent

    async def test_missed_thread_reply_is_delivered_via_safety_net(self, env):
        t = await started(env)
        parent = await self._thread(env, t)
        reply = RelayMessage(ts=env.clock.ts(offset=3.0, seq=9), text="and also this", user=OWNER,
                             thread_ts=parent.ts, channel=SELF_DM)
        env.adapter.threads[parent.ts] = [reply]
        parent.latest_reply, parent.reply_count = reply.ts, 1
        env.clock.advance(30)
        await tick(env)
        assert len(env.sink.calls) == 2
        assert env.sink.calls[1]["comm_id"] == comm_id_for(RELAY_ID, SELF_DM, reply.ts)
        rec = rows(env, outcome="recovered")
        assert len(rec) == 1 and rec[0]["code"] == "thread"
        await reconnected(env)
        await tick(env)
        assert len(env.sink.calls) == 2 and len(env.adapter.thread_calls) == 1

    async def test_agent_reply_costs_one_read_and_delivers_nothing(self, env):
        t = await started(env)
        parent = await self._thread(env, t)
        own = RelayMessage(ts=env.clock.ts(offset=3.0, seq=9), text=":robot_face: [cc-agent] done",
                           user=OWNER, thread_ts=parent.ts, channel=SELF_DM, app_id="A1")
        env.adapter.threads[parent.ts] = [own]
        parent.latest_reply = own.ts
        env.clock.advance(30)
        await tick(env)
        await tick(env)
        assert len(env.adapter.thread_calls) == 1 and len(env.sink.calls) == 1
        assert not rows(env, outcome="recovered")

    async def test_thread_outside_the_window_is_not_polled(self, env):
        t = await started(env)
        parent = await self._thread(env, t)
        parent.latest_reply = env.clock.ts(offset=5.0)
        env.adapter.history.remove(parent)  # fell out of the newest-100 window
        env.clock.advance(30)
        await tick(env)
        assert not env.adapter.thread_calls

    async def test_thread_reads_are_capped_per_tick(self, env):
        t = await started(env)
        parents = []
        for i in range(7):
            p = post(env, f"!my-agent t{i}", seq=i + 1, offset=1.0 + i)
            await live(env, t, p, f"E{i}")
            p.latest_reply = env.clock.ts(offset=20.0, seq=i)
            parents.append(p)
        env.clock.advance(60)
        await tick(env)
        assert len(env.adapter.thread_calls) == const.SAFETY_NET_THREAD_READS_PER_TICK
        await tick(env)
        assert len(env.adapter.thread_calls) == 7
        assert all(c["retry"] is False for c in env.adapter.thread_calls)


class TestUnownedThreadReply:
    async def test_reply_that_outruns_its_missed_instruction_is_still_recovered(self, env):
        t = await started(env)
        parent = post(env, "!my-agent start", seq=1)  # the stream never delivers it
        reply = RelayMessage(ts=env.clock.ts(offset=3.0, seq=9), text="and this", user=OWNER,
                             thread_ts=parent.ts, channel=SELF_DM)
        await live(env, t, reply, "E9")  # live reply arrives first: no thread record yet
        assert not env.sink.calls
        env.adapter.threads[parent.ts] = [reply]
        parent.latest_reply = reply.ts
        env.clock.advance(30)
        await tick(env)  # the instruction; its thread record exists only once the worker has run
        await tick(env)  # the reply
        assert [c["comm_id"] for c in env.sink.calls] == [
            comm_id_for(RELAY_ID, SELF_DM, parent.ts), comm_id_for(RELAY_ID, SELF_DM, reply.ts)]


class TestRateLimitAndEligibility:
    async def test_ratelimited_backs_off_without_touching_the_connection(self, env):
        await started(env)
        loop_task = env.service.safety_net._task
        env.service.safety_net._sleep = lambda s: asyncio.sleep(0)  # not used by direct ticks
        env.adapter.fail_methods["read_history"] = "ratelimited"
        net = env.service.safety_net
        with pytest.raises(RelayError):
            await net.tick()
        await net._on_error("ratelimited")
        assert net._delay == 2 * const.SAFETY_NET_INTERVAL_SECONDS
        await settle(env)
        assert len(rows(env, outcome="rate_limited")) == 1
        assert env.service.status == const.STATUS_CONNECTED and len(env.transports) == 1
        assert env.adapter.history_calls[-1]["retry"] is False
        for _ in range(6):
            await net._on_error("ratelimited")
        assert net._delay == const.SAFETY_NET_BACKOFF_MAX_SECONDS
        await settle(env)
        assert len(rows(env, outcome="rate_limited")) == 1  # throttled while it persists
        assert loop_task is not None

    async def test_loop_resets_interval_after_a_clean_tick_and_audits_errors_once(self, tmp_path):
        env = make_inbound(tmp_path)
        gate = asyncio.Event()
        slept: list[float] = []

        async def sleep(s):
            slept.append(s)
            await gate.wait()
            gate.clear()

        env.service.safety_net._sleep = sleep
        await started(env)
        env.adapter.fail_methods["read_history"] = "network_error"
        for _ in range(3):
            await wait_for(lambda: len(slept) > 0)
            gate.set()
            await asyncio.sleep(0.05)
        await settle(env)
        assert len(rows(env, outcome="error", code="network_error")) == 1  # once per code per 10 min
        assert slept[0] == const.SAFETY_NET_INTERVAL_SECONDS and slept[1] == 2 * slept[0]
        env.adapter.fail_methods.clear()
        gate.set()
        await asyncio.sleep(0.05)
        gate.set()
        await asyncio.sleep(0.05)
        assert slept[-1] == const.SAFETY_NET_INTERVAL_SECONDS
        await env.service.stop()

    @pytest.mark.parametrize("breaker", ["disabled", "no_token", "no_self_dm", "no_owner"])
    async def test_ineligible_relay_makes_no_calls(self, env, breaker):
        await started(env)
        rec = env.manager.relays[RELAY_ID]
        if breaker == "disabled":
            rec.inbound_enabled = False
        elif breaker == "no_token":
            env.manager.tokens["user"] = False
        elif breaker == "no_self_dm":
            rec.self_dm_channel_id = None
        else:
            rec.owner_user_id = None
        post(env, "!my-agent x")
        env.clock.advance(30)
        before = len(env.adapter.call_log)
        await tick(env)
        assert len(env.adapter.call_log) == before and not env.sink.calls

    async def test_more_than_a_page_since_cursor_falls_back_to_the_paged_read(self, env):
        await started(env)
        for i in range(const.SAFETY_NET_HISTORY_LIMIT + 5):
            post(env, f"chatter {i}", seq=i + 1, offset=1.0 + i / 1000)
        env.clock.advance(30)
        await tick(env)
        calls = env.adapter.history_calls
        assert calls[-1]["oldest"] is not None and calls[-1]["retry"] is False


class TestRestart:
    async def test_via_persists_and_a_restart_neither_reacts_nor_redelivers(self, tmp_path):
        env = make_inbound(tmp_path)
        await started(env)
        post(env, "!my-agent go")
        env.clock.advance(30)
        await tick(env)
        await env.service.stop()
        env2 = make_inbound(tmp_path)  # same data dir, same Slack history
        env2.adapter.history = env.adapter.history
        env2.clock.t = env.clock.t
        await started(env2)
        await env2.service.run_backfill()
        await settle(env2)
        await tick(env2)
        assert not env2.sink.calls and not env2.adapter.reactions
        await env2.service.stop()


class TestConnectionCount:
    def test_parser_is_defensive(self):
        assert parse_connection_count({"num_connections": 2}) == 2
        for bad in ({}, {"num_connections": "2"}, {"num_connections": 0}, {"num_connections": True},
                    {"num_connections": 99999}, {"num_connections": None}, None):
            assert parse_connection_count(bad) is None

    async def test_hello_count_audit_health_and_clear(self, env):
        t = await started(env)
        await t.hello({"type": "hello", "num_connections": 2})
        await settle(env)
        assert rows(env, "inbound_connection", code="hello")[-1]["connection_count"] == 2
        health = await env.service.health()
        item = next(a for a in health["attention"] if a["code"] == "multiple_connections")
        assert item["count"] == 2 and item["severity"] == "attention"
        await t.hello({"num_connections": 1})
        await settle(env)
        assert "multiple_connections" not in [a["code"] for a in (await env.service.health())["attention"]]

    @pytest.mark.parametrize("payload", [{}, {"num_connections": "x"}, {"num_connections": -1}])
    async def test_malformed_or_missing_is_unknown_without_attention(self, env, payload):
        t = await started(env)
        await t.hello(payload)
        await settle(env)
        assert env.service.connection_count is None
        assert rows(env, "inbound_connection", code="hello")[-1]["connection_count"] is None
        assert "multiple_connections" not in [a["code"] for a in (await env.service.health())["attention"]]

    async def test_leaving_connected_clears_the_count(self, env):
        t = await started(env)
        await t.hello({"num_connections": 3})
        assert env.service.connection_count == 3
        t.on_state("reconnecting")
        assert env.service.connection_count is None

    async def test_chip_lights_only_for_sessions_with_live_monitors(self, env):
        env.sessions.add("s2")
        env.sessions.add("s3")
        env.relay_service.policies[CHANNEL] = "auto"
        await monitor(env, session=SESSION)
        t = await started(env)
        await t.hello({"num_connections": 2})
        assert env.service.session_monitor_summary(SESSION)["attention"] is True
        assert env.service.session_monitor_summary("s2")["attention"] is False  # instruction-only
        await t.hello({"num_connections": 1})
        assert env.service.session_monitor_summary(SESSION)["attention"] is False

    async def test_count_change_refreshes_the_chips(self, env):
        env.relay_service.policies[CHANNEL] = "auto"
        await monitor(env)
        t = await started(env)
        await settle(env)
        env.service._start_backfill = lambda: None  # a backfill refreshes on its own
        env.relay_service.refreshed.clear()
        await t.hello({"num_connections": 2})
        await settle(env)
        assert SESSION in env.relay_service.refreshed
        env.relay_service.refreshed.clear()
        await t.hello({"num_connections": 2})  # unchanged
        await settle(env)
        assert SESSION not in env.relay_service.refreshed

    def test_scheduled_only_relay_is_not_flagged(self):
        sched = {"id": "m", "kind": "monitor_channel", "session_id": "s", "status": "active",
                 "paused": False, "mode": "digest", "schedule": {"every_minutes": 60}}
        p = build_health(
            relay_id="r", enabled=True, status="connected", detail=None, status_since=NOW,
            connected_at=NOW, inflight=0, monitors=[sched], last_backfill=None, scan=scan(),
            now=NOW + 10, connection_count=2)
        assert all(a["code"] != "multiple_connections" for a in p["attention"])

    def test_recoveries_info_item(self):
        s = scan([{"event": "inbound_safety_net", "outcome": "recovered", "count": 1}])
        p = build_health(
            relay_id="r", enabled=True, status="connected", detail=None, status_since=NOW,
            connected_at=NOW, inflight=0, monitors=[], last_backfill=None, scan=s, now=NOW)
        item = next(a for a in p["attention"] if a["code"] == "safety_net_recoveries_24h")
        assert item["severity"] == "info" and p["window_24h"]["safety_net_recoveries"] == 1


class TestSdkContract:
    def test_installed_sdk_hands_the_whole_hello_dict_to_listeners(self):
        """The SDK does not special-case hello: listeners get the raw dict (`num_connections` included)."""
        from slack_sdk.socket_mode.aiohttp import SocketModeClient
        from slack_sdk.socket_mode.async_client import AsyncBaseSocketModeClient

        assert "hello" not in inspect.getsource(SocketModeClient)
        src = inspect.getsource(AsyncBaseSocketModeClient.run_message_listeners)
        assert "listener(self, message, raw_message)" in src

    async def test_real_listener_forwards_a_fake_hello_with_its_count(self):
        from backend.relay.inbound.slack_socket import SlackSocketTransport

        got = []

        async def handler(env):
            got.append(env)

        tr = SlackSocketTransport.__new__(SlackSocketTransport)
        tr._on_envelope = handler
        tr._emit = lambda s: None

        class _W:
            def proof(self):
                pass

        tr._watchdog = _W()
        hello = {"type": "hello", "num_connections": 2,
                 "connection_info": {"app_id": "A1"}, "debug_info": {"host": "x"}}
        await tr._listener(None, hello, "{}")
        assert got[0].type == "hello" and parse_connection_count(got[0].payload) == 2


class TestAdapterRetryFlag:
    async def test_retry_false_raises_ratelimited_at_once_for_history_and_replies(self):
        import httpx

        from backend.relay.slack_adapter import SlackAdapter

        calls = []
        slept = []

        def handler(request):
            calls.append(str(request.url))
            return httpx.Response(429, headers={"Retry-After": "5"})

        async def token():
            return "xoxp-test"

        async def sleep(s):
            slept.append(s)

        adapter = SlackAdapter(token, transport=httpx.MockTransport(handler), sleep=sleep)
        for call in (
            adapter.read_history("D1", retry=False), adapter.read_thread("D1", "1.0", retry=False),
        ):
            with pytest.raises(RelayError) as e:
                await call
            assert e.value.code == "ratelimited"
        assert len(calls) == 2 and slept == []
