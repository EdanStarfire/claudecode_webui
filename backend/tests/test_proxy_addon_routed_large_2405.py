"""Issue #2405: LiteLLM-routed request bodies are always buffered and the model rewrite is mandatory.

mitmproxy is not installed in the dev environment, so the addon is driven through hand-made flow
stubs (same pattern as test_docker_proxy_addon_1469.py). ``_FakeRequest`` mirrors mitmproxy's
``content`` semantics: decoded by Content-Encoding on get, re-encoded on set, ValueError on an
undecodable / unknown encoding. A real-mitmproxy test at the bottom runs only where it is installed.
"""

from __future__ import annotations

import asyncio
import gzip
import json
import zlib
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from backend.tests.test_docker_proxy_addon_1469 import _install_mitmproxy_stubs

MIB = 1024 * 1024
RAW = "claude-sonnet-4-6"
ALIAS = "bedrock--sonnet-balanced"
HOST_REWRITES = {"api.anthropic.com": "cc-webui.internal:4000"}
TIER_MAP = {
    "haiku": "bedrock--haiku-fast", "sonnet": ALIAS, "opus": "bedrock--opus-power", "default": ALIAS,
}


def routing(**kw):
    base = {
        "hostname_rewrites": HOST_REWRITES, "virtual_key": "lc-vkey", "model_map": {},
        "default_model": ALIAS, "passthrough_models": [], "version": 1,
    }
    base.update(kw)
    return base


class _Headers(dict):
    def get(self, key, default=""):
        for k, v in self.items():
            if k.lower() == key.lower():
                return v
        return default

    def __contains__(self, key):
        return any(k.lower() == str(key).lower() for k in self)


def _encode(data: bytes, enc: str) -> bytes:
    if enc == "gzip":
        return gzip.compress(data)
    if enc == "deflate":
        return zlib.compress(data)
    return data


class _FakeRequest:
    """Mirrors mitmproxy.http.Request content/stream semantics (stored raw, decoded on read)."""

    def __init__(self, raw: bytes | None, headers, host="api.anthropic.com"):
        self.pretty_host = host
        self._host = host
        self.path = "/v1/messages"
        self.method = "POST"
        self.scheme = "https"
        self.port = 443
        self.url = f"https://{host}/v1/messages"
        self.headers = _Headers(headers)
        self.query = MagicMock()
        self.raw = raw
        self.stream = None
        self.reads = 0

    @property
    def host(self):
        return self._host

    @host.setter
    def host(self, value):  # mitmproxy also updates the Host header, so pretty_host follows
        self._host = self.pretty_host = value

    @property
    def content(self):
        if self.raw is None:
            return None
        self.reads += 1
        enc = self.headers.get("content-encoding", "").strip().lower()
        if enc in ("", "identity"):
            return self.raw
        try:
            if enc == "gzip":
                return gzip.decompress(self.raw)
            if enc == "deflate":
                return zlib.decompress(self.raw)
        except (OSError, zlib.error) as exc:
            raise ValueError(f"corrupt {enc}") from exc
        raise ValueError(f"unknown encoding {enc}")

    @content.setter
    def content(self, value: bytes):
        enc = self.headers.get("content-encoding", "").strip().lower()
        self.raw = _encode(value, enc)
        self.headers["content-length"] = str(len(self.raw))


class _Flow:
    def __init__(self, request):
        self.request = request
        self.response = None
        self.client_conn = MagicMock()
        self.client_conn.peername = ("127.0.0.1", 1)
        self.metadata = {}
        self.error = None


def make_flow(body=None, *, raw=None, ctype="application/json", enc=None, content_length="auto",
              chunked=False, host="api.anthropic.com"):
    """body: dict -> JSON; raw: exact decoded bytes (wins); enc: Content-Encoding to apply."""
    if raw is None and body is not None:
        raw = json.dumps(body).encode()
    wire = _encode(raw, enc) if (raw is not None and enc in ("gzip", "deflate")) else raw
    headers = {}
    if ctype is not None:
        headers["content-type"] = ctype
    if enc:
        headers["content-encoding"] = enc
    if chunked:
        headers["transfer-encoding"] = "chunked"
    elif content_length == "auto" and wire is not None:
        headers["content-length"] = str(len(wire))
    elif content_length not in ("auto", None):
        headers["content-length"] = str(content_length)
    return _Flow(_FakeRequest(wire, headers, host=host))


def make_addon(routing_cfg=None, records=None):
    _install_mitmproxy_stubs()
    from backend.docker.proxy import addon as addon_mod

    a = addon_mod.ProxyAddon.__new__(addon_mod.ProxyAddon)
    a.allowed_domains = {"api.anthropic.com", "cc-webui.internal", "files.example.com"}
    a._records = records or {}
    a._refresh_locks = {ph: asyncio.Lock() for ph in a._records}
    a._routing = routing_cfg if routing_cfg is not None else routing()
    a._routing_checked_at = float("inf")  # no live routing refetch in these tests
    a._session_id = "test-2405"
    a._session_token = "t"
    a._log_file = None
    a._socks5_log_file = None
    a._diag_log_file = MagicMock()
    a.logger = MagicMock()
    a._mod = addon_mod
    return a


def diag_lines(addon):
    return [json.loads(c.args[0])["msg"] for c in addon._diag_log_file.write.call_args_list]


async def send(addon, flow, *, builtin_streams=False):
    """requestheaders then request; builtin_streams simulates mitmproxy streaming a body over the cap."""
    if builtin_streams:
        flow.request.stream = True
    await addon.requestheaders(flow)
    if flow.response is None:
        await addon.request(flow)
    return flow


def model_of(flow):
    return json.loads(flow.request.content)["model"]


def payload(n: int, **extra) -> dict:
    """A body whose serialised size is at least n bytes."""
    return {"model": RAW, "messages": [{"role": "user", "content": "x" * n}], **extra}


def err(flow):
    return json.loads(flow.response.content)


# ---------------------------------------------------------------------------
# T1/T9 size sweep: every routed body is buffered and rewritten
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("size,chunked", [
    (10_000, False), (MIB - 1000, False), (MIB, False), (MIB + 1000, False), (5 * MIB, False),
    (50 * MIB, False), (10_000, True), (MIB + 1000, True), (5 * MIB, True),
])
async def test_issue_2405_routed_body_buffered_and_rewritten(size, chunked):
    addon = make_addon()
    f = make_flow(payload(size), chunked=chunked, content_length=None if chunked else "auto")
    await send(addon, f)
    assert not f.request.stream  # buffered: mitmproxy streams only above the cap (#2409)
    assert f.response is None
    assert model_of(f) == ALIAS
    assert f.metadata["model_rewrite"] == (RAW, ALIAS)


# ---------------------------------------------------------------------------
# T2 tier mode, passthrough
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("raw,alias", [
    ("claude-opus-4-7", "bedrock--opus-power"),
    ("claude-sonnet-4-6", ALIAS),
    ("claude-haiku-4-5", "bedrock--haiku-fast"),
])
async def test_issue_2405_tier_models_large_body(raw, alias):
    addon = make_addon(routing(model_map=TIER_MAP))
    body = payload(2 * MIB)
    body["model"] = raw
    f = await send(addon, make_flow(body))
    assert model_of(f) == alias


@pytest.mark.asyncio
async def test_issue_2405_passthrough_model_untouched_large_body():
    addon = make_addon(routing(passthrough_models=["claude-haiku-4-5"]))
    body = payload(2 * MIB)
    body["model"] = "claude-haiku-4-5"
    f = await send(addon, make_flow(body))
    assert f.response is None
    assert model_of(f) == "claude-haiku-4-5"
    assert not f.request.stream  # buffered: mitmproxy streams only above the cap (#2409)


# ---------------------------------------------------------------------------
# T4 non-routed flows are untouched
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_issue_2405_non_routed_large_body_stays_streamed():
    addon = make_addon()
    f = make_flow(payload(3 * MIB), host="files.example.com")
    await send(addon, f)
    assert f.request.stream is True  # whatever the built-in addon set is left alone
    assert addon._buffer_slots is None
    assert "buffer_slot" not in f.metadata
    assert f.response is None
    assert model_of(f) == RAW


@pytest.mark.asyncio
async def test_issue_2405_non_routed_invalid_json_untouched():
    addon = make_addon()
    f = make_flow(raw=b"{bad", host="files.example.com")
    await send(addon, f)
    assert f.response is None
    assert f.request.raw == b"{bad"


@pytest.mark.asyncio
async def test_issue_2405_routing_without_virtual_key_not_routed():
    addon = make_addon(routing(virtual_key=None))
    f = await send(addon, make_flow(payload(2 * MIB)))
    assert "routed_via_litellm" not in f.metadata
    assert f.request.stream is True
    assert model_of(f) == RAW


# ---------------------------------------------------------------------------
# T5 body credential injection on a large routed body
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_issue_2405_body_injection_with_buffered_routed_body():
    rec = {
        "name": "tok", "type": "generic", "value": "REAL-SECRET", "placeholder": "PLACEHOLDER-1",
        "target_hosts": ["cc-webui.internal"], "injection": {"body": True}, "scrub": {},
    }
    addon = make_addon(records={"PLACEHOLDER-1": rec})
    body = payload(2 * MIB)
    body["extra"] = "PLACEHOLDER-1"
    f = await send(addon, make_flow(body))
    assert not f.request.stream  # buffered: mitmproxy streams only above the cap (#2409)
    out = json.loads(f.request.content)
    assert out["model"] == ALIAS
    assert out["extra"] == "REAL-SECRET"


# ---------------------------------------------------------------------------
# T7 encoded bodies
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("enc", ["gzip", "deflate"])
async def test_issue_2405_encoded_body_rewritten_and_reencoded(enc):
    addon = make_addon()
    f = await send(addon, make_flow(payload(2 * MIB), enc=enc))
    assert f.response is None
    assert f.request.headers.get("content-encoding") == enc
    assert model_of(f) == ALIAS
    assert f.request.headers.get("content-length") == str(len(f.request.raw))


@pytest.mark.asyncio
async def test_issue_2405_encoded_openai_alias_drops_temperature():
    addon = make_addon(routing(default_model="openai--gpt-5"))
    f = await send(addon, make_flow(payload(10, temperature=0), enc="gzip"))
    out = json.loads(f.request.content)
    assert out["model"] == "openai--gpt-5"
    assert "temperature" not in out


@pytest.mark.asyncio
@pytest.mark.parametrize("raw,enc,code", [
    (b"not gzip at all", "gzip", None),  # corrupt body below
    (b"{}", "br", None),
])
async def test_issue_2405_undecodable_encoding_415(raw, enc, code):
    addon = make_addon()
    f = make_flow(raw=raw, enc=None)
    f.request.headers["content-encoding"] = enc
    await send(addon, f)
    assert f.response.status_code == 415
    assert err(f)["code"] == "unsupported_encoding"


# ---------------------------------------------------------------------------
# JSON scope rule
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("ctype", ["application/json; charset=utf-8", "application/vnd.x+json",
                                   "APPLICATION/JSON"])
async def test_issue_2405_json_content_type_variants_are_strict(ctype):
    addon = make_addon()
    f = await send(addon, make_flow(payload(10), ctype=ctype))
    assert model_of(f) == ALIAS
    f2 = await send(addon, make_flow(raw=b"{bad", ctype=ctype))
    assert f2.response.status_code == 400


@pytest.mark.asyncio
@pytest.mark.parametrize("ctype", ["multipart/form-data; boundary=x", "application/octet-stream",
                                   "text/plain", None, ""])
async def test_issue_2405_non_json_body_forwarded_untouched_with_diag(ctype):
    addon = make_addon()
    raw = b'{"model": "claude-sonnet-4-6"} not json framing'
    f = await send(addon, make_flow(raw=raw, ctype=ctype))
    assert f.response is None
    assert f.request.raw == raw
    assert not f.request.stream  # buffered: mitmproxy streams only above the cap (#2409)
    lines = [m for m in diag_lines(addon) if "routed non-JSON body forwarded without rewrite" in m]
    assert len(lines) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("raw,code", [
    (b"{bad", "invalid_json"),
    (b"[1, 2]", "invalid_json"),
    (b'"str"', "invalid_json"),
    (b"\xff\xfe\x00", "invalid_json"),
    (b'{"messages": []}', "model_missing"),
    (b'{"model": ""}', "model_missing"),
    (b'{"model": 5}', "model_missing"),
    (b'{"model": null}', "model_missing"),
])
async def test_issue_2405_declared_json_unrewritable_is_refused(raw, code):
    addon = make_addon()
    f = await send(addon, make_flow(raw=raw))
    assert f.response.status_code == 400
    body = err(f)
    assert body["error"] == "proxy_model_rewrite_failed"
    assert body["code"] == code
    assert f.metadata["rewrite_failed"] == code
    assert any(code in m for m in diag_lines(addon))
    # no request content echoed anywhere in the error or the diag log
    assert raw.decode("latin-1") not in f.response.content.decode()


@pytest.mark.asyncio
async def test_issue_2405_error_body_and_diag_do_not_leak_content():
    addon = make_addon()
    f = await send(addon, make_flow(raw=b'{"messages": "sk-ant-SECRET-VALUE"}'))
    assert "SECRET" not in f.response.content.decode()
    assert all("SECRET" not in m for m in diag_lines(addon))


@pytest.mark.asyncio
async def test_issue_2405_empty_body_forwarded():
    addon = make_addon()
    f = make_flow(raw=b"", content_length=None)
    f.request.method = "GET"
    await send(addon, f)
    assert f.response is None


@pytest.mark.asyncio
async def test_issue_2405_no_default_model_forwarded_with_diag():
    addon = make_addon(routing(default_model=None))
    f = await send(addon, make_flow(payload(2 * MIB)))
    assert f.response is None
    assert model_of(f) == RAW
    assert any("no default_model" in m for m in diag_lines(addon))


@pytest.mark.asyncio
async def test_issue_2405_denied_flow_not_buffered():
    addon = make_addon()
    addon.allowed_domains = set()
    f = await send(addon, make_flow(payload(2 * MIB)))
    assert f.response.status_code == 403
    assert "buffer_slot" not in f.metadata


# ---------------------------------------------------------------------------
# T6 memory controls
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_issue_2405_content_length_over_cap_413_before_body_read(monkeypatch):
    addon = make_addon()
    monkeypatch.setitem(addon._mod.__dict__, "ROUTED_MAX_BODY_BYTES", 1000)
    f = make_flow(raw=b"x" * 10, content_length=1001)
    await addon.requestheaders(f)
    assert f.response.status_code == 413
    body = err(f)
    assert body["code"] == "body_too_large"
    assert "PROXY_ROUTED_MAX_BODY_BYTES" in body["message"]
    assert "1001" in body["message"] and "1000" in body["message"]
    assert f.request.reads == 0
    assert "buffer_slot" not in f.metadata


@pytest.mark.asyncio
async def test_issue_2405_semaphore_limits_large_routed_flows(monkeypatch):
    addon = make_addon()
    monkeypatch.setitem(addon._mod.__dict__, "ROUTED_BUFFER_CONCURRENCY", 2)
    big = lambda: make_flow(payload(2 * MIB))  # noqa: E731
    a, b, c = big(), big(), big()
    await addon.requestheaders(a)
    await addon.requestheaders(b)
    third = asyncio.ensure_future(addon.requestheaders(c))
    await asyncio.sleep(0.05)
    assert not third.done()  # waits for a slot
    await addon.request(a)  # body complete -> slot released
    await asyncio.wait_for(third, 1)
    assert c.metadata.get("buffer_slot") is True
    # a small request never waits, even with every slot taken
    small = make_flow(payload(100))
    await asyncio.wait_for(addon.requestheaders(small), 1)
    assert "buffer_slot" not in small.metadata
    assert not small.request.stream


@pytest.mark.asyncio
async def test_issue_2405_slot_released_by_error_and_idempotent(monkeypatch):
    addon = make_addon()
    monkeypatch.setitem(addon._mod.__dict__, "ROUTED_BUFFER_CONCURRENCY", 1)
    a = make_flow(payload(2 * MIB))
    await addon.requestheaders(a)
    addon.error(a)  # client disconnected mid-upload
    addon.error(a)
    await addon.request(a)
    await addon.response(a)
    b = make_flow(payload(2 * MIB))
    await asyncio.wait_for(addon.requestheaders(b), 1)  # slot free exactly once, no over-release
    c = make_flow(payload(2 * MIB))
    monkeypatch.setitem(addon._mod.__dict__, "ROUTED_BUFFER_WAIT_SECONDS", 0.05)
    await addon.requestheaders(c)
    assert c.response.status_code == 503


@pytest.mark.asyncio
async def test_issue_2405_buffer_wait_timeout_503(monkeypatch):
    addon = make_addon()
    monkeypatch.setitem(addon._mod.__dict__, "ROUTED_BUFFER_CONCURRENCY", 1)
    monkeypatch.setitem(addon._mod.__dict__, "ROUTED_BUFFER_WAIT_SECONDS", 0.05)
    await addon.requestheaders(make_flow(payload(2 * MIB)))
    f = make_flow(payload(2 * MIB))
    await addon.requestheaders(f)
    assert f.response.status_code == 503
    body = err(f)
    assert body["code"] == "buffer_capacity"
    assert "PROXY_ROUTED_BUFFER_CONCURRENCY" in body["message"]
    assert "buffer_slot" not in f.metadata  # a refused flow holds no slot


@pytest.mark.asyncio
async def test_issue_2405_failed_rewrite_releases_slot(monkeypatch):
    addon = make_addon()
    monkeypatch.setitem(addon._mod.__dict__, "ROUTED_BUFFER_CONCURRENCY", 1)
    bad = make_flow(raw=b"{" + b" " * (2 * MIB))
    await send(addon, bad)
    assert bad.response.status_code == 400
    ok = make_flow(payload(2 * MIB))
    await asyncio.wait_for(addon.requestheaders(ok), 1)


@pytest.mark.asyncio
async def test_issue_2405_cancelled_wait_does_not_leak(monkeypatch):
    addon = make_addon()
    monkeypatch.setitem(addon._mod.__dict__, "ROUTED_BUFFER_CONCURRENCY", 1)
    holder = make_flow(payload(2 * MIB))
    await addon.requestheaders(holder)
    waiter = asyncio.ensure_future(addon.requestheaders(make_flow(payload(2 * MIB))))
    await asyncio.sleep(0.02)
    waiter.cancel()  # client went away while queued
    with pytest.raises(asyncio.CancelledError):
        await waiter
    await addon.request(holder)
    nxt = make_flow(payload(2 * MIB))
    await asyncio.wait_for(addon.requestheaders(nxt), 1)
    assert nxt.metadata.get("buffer_slot") is True


# ---------------------------------------------------------------------------
# Routing refresh mid-request keeps one snapshot (issue #2333 contract)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_issue_2405_large_body_uses_one_routing_snapshot():
    addon = make_addon(routing(default_model="catA--m"))
    f = make_flow(payload(2 * MIB))
    await addon.requestheaders(f)
    addon._routing = routing(default_model="catB--m", version=2)  # live switch after headers
    await addon.request(f)
    assert model_of(f) == "catB--m"  # whole request rewritten with one coherent snapshot


# ---------------------------------------------------------------------------
# Ordering pin, entrypoint, access log
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_issue_2409_routed_flow_stream_flag_untouched_non_routed_streams():
    addon = make_addon()
    routed = make_flow(payload(10))
    await addon.requestheaders(routed)
    assert routed.request.stream is None  # the addon never forces the flag on routed flows
    big = make_flow(payload(2 * MIB))
    await addon.requestheaders(big)
    assert big.request.stream is None  # mitmproxy (threshold = cap) buffers it; no addon streaming
    other = make_flow(payload(10), host="files.example.com")
    await addon.requestheaders(other)
    assert other.request.stream is None  # small non-routed: buffered as before


@pytest.mark.asyncio
@pytest.mark.parametrize("chunked,size", [(False, 3 * MIB), (True, 100)])
async def test_issue_2409_non_routed_large_or_chunked_request_streams(chunked, size):
    addon = make_addon()
    f = make_flow(payload(size), host="files.example.com", chunked=chunked,
                  content_length=None if chunked else "auto")
    await addon.requestheaders(f)
    assert f.request.stream is True


@pytest.mark.asyncio
async def test_issue_2409_chunk_filter_only_for_non_routed():
    rec = {
        "name": "tok", "type": "generic", "value": "REAL-SECRET", "placeholder": "PLACEHOLDER-1",
        "target_hosts": ["cc-webui.internal", "files.example.com", "api.anthropic.com"],
        "injection": {"body": True}, "scrub": {},
    }
    addon = make_addon(records={"PLACEHOLDER-1": rec})
    routed = make_flow(payload(2 * MIB))
    await addon.requestheaders(routed)
    assert not callable(routed.request.stream) and not routed.request.stream
    other = make_flow(payload(2 * MIB), host="files.example.com")
    await addon.requestheaders(other)
    assert callable(other.request.stream)


@pytest.mark.parametrize("length,ctype,expected", [
    ("12582912", "application/octet-stream", True),
    ("500000", "application/octet-stream", False),
    (None, "application/octet-stream", True),
    (None, "image/png", True),
    (None, "application/json", False),
    (None, "application/problem+json; charset=utf-8", False),
    (None, "text/html", False),
    ("500000", "application/json", False),
    ("12582912", "application/json", True),
    (None, "text/event-stream", True),
])
def test_issue_2409_response_streaming_rule(length, ctype, expected):
    addon = make_addon()
    headers = {"content-type": ctype}
    if length:
        headers["content-length"] = length
    flow = MagicMock()
    flow.metadata = {}
    flow.request.pretty_host = "files.example.com"
    flow.response.headers = _Headers(headers)
    flow.response.stream = None
    addon.responseheaders(flow)
    assert (flow.response.stream is True) == expected


@pytest.mark.asyncio
async def test_issue_2409_routed_flow_without_rewrite_keeps_streaming_rule():
    """Routed but nothing to rewrite (no default_model): behaves like non-routed (streams > 1 MiB)."""
    addon = make_addon(routing(default_model=None))
    f = make_flow(payload(3 * MIB))
    await addon.requestheaders(f)
    assert f.request.stream is True
    assert addon._buffer_slots is None


@pytest.mark.asyncio
async def test_issue_2409_small_encoded_chunked_request_with_secrets_stays_buffered():
    rec = {
        "name": "tok", "type": "generic", "value": "REAL-SECRET", "placeholder": "PLACEHOLDER-1",
        "target_hosts": ["files.example.com"], "injection": {"body": True}, "scrub": {},
    }
    addon = make_addon(records={"PLACEHOLDER-1": rec})
    f = make_flow(payload(100), host="files.example.com", chunked=True, content_length=None,
                  enc="gzip")
    await addon.requestheaders(f)
    assert not f.request.stream


def test_issue_2409_entrypoint_stream_threshold_is_the_cap_and_no_body_size_limit():
    text = (Path(__file__).parents[1] / "docker" / "proxy" / "entrypoint.sh").read_text()
    assert '--set stream_large_bodies="$ROUTED_MAX_BODY_BYTES"' in text
    assert "--set stream_large_bodies=1m" not in text
    assert "--set body_size_limit" not in text
    assert "PROXY_ROUTED_MAX_BODY_BYTES" in text


def test_issue_2409_dockerfile_pins_mitmproxy_for_python_313():
    text = (Path(__file__).parents[1] / "docker" / "proxy" / "Dockerfile").read_text()
    assert "pipx install mitmproxy==12.3.2" in text
    assert "pipx inject mitmproxy httpx==0.29.0" in text


def test_issue_2763_entrypoint_does_not_store_streamed_bodies():
    text = (Path(__file__).parents[1] / "docker" / "proxy" / "entrypoint.sh").read_text()
    assert "--set store_streamed_bodies" not in text


def test_issue_2405_launcher_passes_env_through_to_sidecar():
    text = (Path(__file__).parents[1] / "docker" / "claude-docker").read_text()
    for name in ("PROXY_ROUTED_MAX_BODY_BYTES", "PROXY_ROUTED_BUFFER_CONCURRENCY",
                 "PROXY_ROUTED_BUFFER_WAIT_SECONDS"):
        assert name in text
    assert "$PROXY_ROUTED_FLAGS" in text


@pytest.mark.asyncio
async def test_issue_2405_access_log_records_rewrite_failure(tmp_path):
    addon = make_addon()
    addon._log_file = open(tmp_path / "access.log", "w", buffering=1)  # noqa: SIM115
    f = await send(addon, make_flow(raw=b"{bad"))
    await addon.response(f)  # synthetic response: no scrub, no second row
    addon._log_file.close()
    rows = [json.loads(line) for line in (tmp_path / "access.log").read_text().splitlines()]
    assert len(rows) == 1
    assert rows[0]["status"] == 400 and rows[0]["rewrite_failed"] == "invalid_json"


def test_issue_2405_env_parsing_falls_back_on_bad_values(monkeypatch):
    mod = make_addon()._mod
    monkeypatch.setenv("PROXY_ROUTED_MAX_BODY_BYTES", "abc")
    assert mod._env_number("PROXY_ROUTED_MAX_BODY_BYTES", 7, int, 1) == 7
    monkeypatch.setenv("PROXY_ROUTED_MAX_BODY_BYTES", "0")
    assert mod._env_number("PROXY_ROUTED_MAX_BODY_BYTES", 7, int, 1) == 7
    monkeypatch.setenv("PROXY_ROUTED_MAX_BODY_BYTES", "123")
    assert mod._env_number("PROXY_ROUTED_MAX_BODY_BYTES", 7, int, 1) == 123


# ---------------------------------------------------------------------------
# Review follow-ups
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_issue_2405_refusal_clears_stream_flag(monkeypatch):
    """mitmproxy rejects a preset response combined with streaming: refusals must clear it."""
    addon = make_addon()
    monkeypatch.setitem(addon._mod.__dict__, "ROUTED_MAX_BODY_BYTES", 1000)
    f = make_flow(raw=b"x", content_length=5000)
    f.request.stream = True  # set by the built-in addon
    await addon.requestheaders(f)
    assert f.response.status_code == 413
    assert not f.request.stream  # buffered: mitmproxy streams only above the cap (#2409)


@pytest.mark.asyncio
async def test_issue_2405_bodiless_routed_request_takes_no_slot():
    addon = make_addon()
    f = make_flow(raw=None, content_length=None)
    f.request.method = "GET"
    await addon.requestheaders(f)
    assert "buffer_slot" not in f.metadata
    assert not f.request.stream  # buffered: mitmproxy streams only above the cap (#2409)


@pytest.mark.asyncio
async def test_issue_2405_unbuffered_body_after_routing_refresh_fails_closed():
    """default_model empty at header time (body left streamed), set by the refresh before request()."""
    addon = make_addon(routing(default_model=None))
    f = make_flow(raw=None, content_length=None)  # HTTP/2-like: no length hints, content None
    f.request.stream = True
    await addon.requestheaders(f)
    assert f.request.stream is True  # nothing to rewrite at header time: left alone
    addon._routing = routing()  # refresh installed a default_model
    await addon.request(f)
    assert f.response.status_code == 502
    assert err(f)["code"] == "body_unavailable"
