"""Issue #1464 (PR 2): socks5 and routing events in the unified v2 stream (access.log)."""

from __future__ import annotations

import io
import json
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from backend.tests.test_socks5_addon import _load_addon

SECRET = "sk-live-SUPERSECRET-12345"
VKEY = "sk-virtual-KEY-98765"
ROUTING = {
    "hostname_rewrites": {"api.anthropic.com": "cc-webui.internal:4000"},
    "virtual_key": VKEY, "model_map": {}, "default_model": "bedrock--opus", "version": 3,
}


@pytest.fixture
def addon():
    mod = _load_addon()
    a = mod.ProxyAddon.__new__(mod.ProxyAddon)
    a._session_id = "sess-1464"
    a._session_token = "tok"
    a._records = {}
    a._known_secrets = {SECRET.encode(): b"<PH>"}
    a._pairs_key = None
    a._pairs_cache = []
    a._routing = {"hostname_rewrites": {}, "virtual_key": None, "model_map": {}, "default_model": None}
    a.allowed_domains = {"github.com"}
    a.logger = MagicMock()
    a._log_file = io.StringIO()
    a._socks5_log_file = io.StringIO()
    a._log_cap = None
    a._log_errors = 0
    a._routing_checked_at = 0.0
    a._routing_refresh_warned = False
    a._routing_refresh_lock = None
    a._diag_log_file = None
    return a


def _lines(addon):
    return [json.loads(x) for x in addon._log_file.getvalue().splitlines()]


_TRANSPARENT = SimpleNamespace(proxy_mode=SimpleNamespace(type_name="transparent"))
_SOCKS = SimpleNamespace(proxy_mode=SimpleNamespace(type_name="socks5"))


def _tcp(host, port=22):
    return SimpleNamespace(server_conn=SimpleNamespace(address=(host, port)), kill=MagicMock(),
                           client_conn=_TRANSPARENT, metadata={})


def _connect(host, port=22, client=_SOCKS):
    return SimpleNamespace(client=client, server=SimpleNamespace(address=(host, port), error=None))


def test_socks5_allow_and_every_deny_reason(addon):
    addon.tcp_start(_tcp("github.com"))
    addon.tcp_start(_tcp("evil.test"))
    addon.tcp_start(_tcp("10.0.0.1"))
    addon.tcp_start(SimpleNamespace(server_conn=SimpleNamespace(address=None), kill=MagicMock(),
                                    client_conn=_TRANSPARENT, metadata={}))
    addon.tcp_start(SimpleNamespace(server_conn=SimpleNamespace(), kill=MagicMock(),
                                    client_conn=_TRANSPARENT, metadata={}))
    lines = _lines(addon)
    assert [x["event"] for x in lines] == ["allow", "deny", "deny", "deny", "deny"]
    assert [x["deny_reason"] for x in lines] == [
        None, "not_allowlisted", "ip_literal", "empty_address", "no_address"]
    assert all(x["source"] == "socks5" and x["v"] == 2 for x in lines)
    assert lines[0]["original_host"] == "github.com" and lines[0]["port"] == 22
    assert lines[1]["status"] is None if "status" in lines[1] else True
    # legacy fields + the legacy socks5.log keep working
    assert lines[1]["allowed"] is False and lines[1]["reason"] == "not_allowlisted"
    legacy = [json.loads(x) for x in addon._socks5_log_file.getvalue().splitlines()]
    assert [x["reason"] for x in legacy] == ["ok", "not_allowlisted", "ip_literal",
                                             "empty_address", "no_address"]


def test_socks5_server_connect_blocks_denies_once_each(addon):
    """Issue #2764: SOCKS5 is decided in server_connect (one line per attempt, error set on deny)."""
    results = {h: _connect(h) for h in ("github.com", "evil.test", "10.0.0.1")}
    for data in results.values():
        addon.server_connect(data)
        addon.tcp_start(_tcp_socks(data))  # the tcp_start that follows must not log again
    assert results["github.com"].server.error is None
    assert "not_allowlisted" in results["evil.test"].server.error
    assert "ip_literal" in results["10.0.0.1"].server.error
    assert [(x["event"], x["deny_reason"]) for x in _lines(addon)] == [
        ("allow", None), ("deny", "not_allowlisted"), ("deny", "ip_literal")]


def test_server_connect_ignores_non_socks5_modes(addon):
    data = _connect("evil.test", client=_TRANSPARENT)
    addon.server_connect(data)
    assert data.server.error is None and _lines(addon) == []


def _tcp_socks(data):
    return SimpleNamespace(server_conn=SimpleNamespace(address=data.server.address),
                           kill=MagicMock(), client_conn=_SOCKS, metadata={})


def test_socks5_unified_stream_appends_and_legacy_failure_is_survivable(addon):
    class _Bad:
        def write(self, _):
            raise OSError(28, "full")

    addon._socks5_log_file = _Bad()
    addon.tcp_start(_tcp("evil.test"))  # must not raise
    assert _lines(addon)[0]["deny_reason"] == "not_allowlisted"


async def test_startup_event_success(addon):
    async def fetch_resolve():
        return {"ph1": {"name": "n"}, "ph2": {"name": "m"}}

    async def fetch_routing(timeout=10.0):
        return dict(ROUTING)

    addon._fetch_resolve, addon._fetch_routing = fetch_resolve, fetch_routing
    await addon.running()
    (line,) = _lines(addon)
    assert line["source"] == "routing" and line["event"] == "startup"
    assert line["detail"] == {
        "routing_enabled": True, "rewrite_hosts": ["api.anthropic.com"], "has_virtual_key": True,
        "secret_count": 2, "default_model": "bedrock--opus", "fetch_error_class": None}
    assert line.get("error_code") is None
    assert VKEY not in json.dumps(line)


async def test_startup_event_routing_fetch_failure_is_persisted(addon):
    async def fetch_resolve():
        return {}

    async def fetch_routing(timeout=10.0):
        raise ConnectionError(f"cannot reach backend with {SECRET}")

    addon._fetch_resolve, addon._fetch_routing = fetch_resolve, fetch_routing
    await addon.running()
    (line,) = _lines(addon)
    assert line["event"] == "startup" and line["error_code"] == "routing_fetch_failed"
    assert line["detail"]["fetch_error_class"] == "ConnectionError"
    assert line["detail"]["routing_enabled"] is False and line["detail"]["has_virtual_key"] is False
    assert SECRET not in json.dumps(line) and "cannot reach" not in json.dumps(line)


async def test_startup_event_routing_disabled(addon):
    async def fetch_resolve():
        return {}

    async def fetch_routing(timeout=10.0):
        return {"hostname_rewrites": {}, "virtual_key": None, "model_map": {},
                "default_model": None, "version": 1}

    addon._fetch_resolve, addon._fetch_routing = fetch_resolve, fetch_routing
    await addon.running()
    (line,) = _lines(addon)
    assert line["detail"]["routing_enabled"] is False and line["detail"]["rewrite_hosts"] == []


async def test_route_event_only_when_version_changes(addon):
    addon._routing = dict(ROUTING)
    fresh = {**ROUTING, "version": 4, "default_model": "openai--gpt"}

    async def fetch_routing(timeout=1.0):
        return dict(fresh)

    addon._fetch_routing = fetch_routing
    await addon._refresh_routing()
    (line,) = _lines(addon)
    assert line["event"] == "route" and line["litellm_model"] == "openai--gpt"
    assert line["catalog_entry"] == "openai" and line["detail"]["default_model"] == "openai--gpt"
    assert VKEY not in json.dumps(line)
    addon._routing_checked_at = 0.0
    await addon._refresh_routing()  # same version again: no second event
    assert len(_lines(addon)) == 1


async def test_refresh_failure_logged_once(addon):
    addon._routing = dict(ROUTING)

    async def fetch_routing(timeout=1.0):
        raise TimeoutError("slow")

    addon._fetch_routing = fetch_routing
    await addon._refresh_routing()
    addon._routing_checked_at = 0.0
    await addon._refresh_routing()
    (line,) = _lines(addon)
    assert line["event"] == "error" and line["error_code"] == "routing_fetch_failed"
    assert line["detail"]["fetch_error_class"] == "TimeoutError"


def test_socks5_events_share_the_cap(addon):
    from backend.docker.proxy import access_events as ev

    addon._log_cap = ev.LogCap(initial_size=0, max_bytes=700)
    for _ in range(10):
        addon.tcp_start(_tcp("evil.test"))
    events = [x["event"] for x in _lines(addon)]
    assert events.count("log_capped") == 1 and events[-1] == "log_capped"
