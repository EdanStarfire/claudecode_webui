"""Issue #1464 (PR 1): unified v2 ``http`` access events written by the proxy addon."""

from __future__ import annotations

import io
import json
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from backend.docker.proxy import access_events as ev
from backend.tests.test_socks5_addon import _load_addon

SECRET = "sk-live-SUPERSECRET-12345"
VKEY = "sk-virtual-KEY-98765"


class _Headers(dict):
    def get(self, key, default=""):
        for k, v in self.items():
            if k.lower() == key.lower():
                return v
        return default


def _flow(*, host="api.example.com", path="/v1/x?token=" + SECRET, status=200, content=b"hello",
          headers=None, routed=False, stream=False, with_response=True, metadata=None):
    request = SimpleNamespace(
        pretty_host=host, host=host, port=443, scheme="https", method="POST", path=path,
        timestamp_start=100.0,
    )
    response = None
    if with_response:
        response = SimpleNamespace(
            status_code=status, content=None if stream else content,
            headers=_Headers(headers or {}), timestamp_end=100.25,
        )
    meta = {"original_host": host}
    if routed:
        request.host, request.port = "cc-webui.internal", 4000
        meta.update(routed_via_litellm=True, original_host="api.anthropic.com")
    meta.update(metadata or {})
    return SimpleNamespace(request=request, response=response, metadata=meta)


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
    a._routing = {}
    a.allowed_domains = {"api.example.com"}
    a.logger = MagicMock()
    a._log_file = io.StringIO()
    a._socks5_log_file = None
    a._log_cap = None
    a._log_errors = 0
    return a


def _lines(addon):
    return [json.loads(x) for x in addon._log_file.getvalue().splitlines()]


def test_allow_line_has_v2_and_legacy_fields(addon):
    addon._write_access_log(_flow(), allowed=True, credential_used="github-token")
    (line,) = _lines(addon)
    assert line["v"] == 2 and line["source"] == "http" and line["event"] == "allow"
    assert line["ts"].endswith("+00:00") and "." in line["ts"]
    assert line["status"] == 200 and line["bytes"] == 5 and line["latency_ms"] == 250
    assert line["credential_used"] == "github-token"
    assert line["routed_via_litellm"] is False and line["rewritten_host"] is None
    assert line["deny_reason"] is None
    # legacy v1 fields keep old readers working
    assert line["host"] == "api.example.com" and line["allowed"] is True
    assert line["path"] == "/v1/x"


def test_streamed_response_bytes_null_or_content_length(addon):
    addon._write_access_log(_flow(stream=True), allowed=True)
    addon._write_access_log(_flow(stream=True, headers={"content-length": "777"}), allowed=True)
    a, b = _lines(addon)
    assert a["bytes"] is None and b["bytes"] == 777


def test_deny_line_carries_reason(addon):
    addon._write_access_log(
        _flow(host="evil.test", status=403, content=b"{}"), allowed=False,
        event="deny", deny_reason="not_allowlisted",
    )
    (line,) = _lines(addon)
    assert line["event"] == "deny" and line["deny_reason"] == "not_allowlisted"
    assert line["allowed"] is False and line["status"] == 403


def test_routed_line_and_alias(addon):
    flow = _flow(routed=True, metadata={"model_rewrite": ("claude-opus-4-7", "bedrock--opus")})
    addon._write_access_log(flow, allowed=True)
    (line,) = _lines(addon)
    assert line["routed_via_litellm"] is True
    assert line["original_host"] == "api.anthropic.com"
    assert line["rewritten_host"] == "cc-webui.internal:4000"
    assert line["litellm_model"] == "bedrock--opus" and line["catalog_entry"] == "bedrock"


def test_rewrite_failure_is_an_error_event(addon):
    flow = _flow(routed=True, status=400, metadata={"rewrite_failed": "invalid_json"})
    addon._write_access_log(flow, allowed=True, event="error", error_code="invalid_json")
    (line,) = _lines(addon)
    assert line["event"] == "error" and line["error_code"] == "invalid_json"
    assert line["rewrite_failed"] == "invalid_json" and line["allowed"] is True


def test_error_hook_logs_once_without_message(addon):
    flow = _flow(with_response=False)
    flow.error = SimpleNamespace(msg=f"boom {SECRET}")
    flow.request.stream = False
    addon._release_buffer_slot = lambda f: None
    addon._capture_flow = lambda f: None
    addon.error(flow)
    addon.error(flow)  # already logged: no duplicate
    (line,) = _lines(addon)
    assert line["event"] == "error" and line["error_code"] == "flow_error"
    assert line["status"] is None and line["bytes"] is None
    assert SECRET not in json.dumps(line)


def test_canary_no_secret_query_or_header_on_any_line(addon):
    addon._routing = {"virtual_key": VKEY}
    flow = _flow(path=f"/v1/x/{SECRET}?api_key={SECRET}&q=prompt-text#frag", routed=True,
                 metadata={"model_rewrite": ("m", "cat--model")})
    flow.request.headers = {"Authorization": f"Bearer {VKEY}", "x-api-key": SECRET}
    flow.response.content = f"model output {SECRET}".encode()
    addon._write_access_log(flow, allowed=True)
    addon._write_access_log(flow, allowed=False, event="deny", deny_reason="not_allowlisted")
    text = addon._log_file.getvalue()
    for forbidden in (SECRET, VKEY, "Bearer", "api_key", "prompt-text", "frag", "model output"):
        assert forbidden not in text


def test_line_is_bounded(addon):
    addon._write_access_log(_flow(path="/" + "a" * 20000, host="h" * 5000), allowed=True)
    raw = addon._log_file.getvalue()
    assert len(raw.encode()) <= ev.MAX_LINE_BYTES and raw.count("\n") == 1
    json.loads(raw)


def test_cap_writes_one_marker_then_stops(addon):
    addon._log_cap = ev.LogCap(initial_size=0, max_bytes=900)
    for _ in range(20):
        addon._write_access_log(_flow(), allowed=True)
    lines = _lines(addon)
    assert [x["event"] for x in lines].count("log_capped") == 1
    assert lines[-1]["event"] == "log_capped" and lines[-1]["allowed"] is True
    assert addon._log_cap.dropped >= 1
    size = len(addon._log_file.getvalue())
    addon._write_access_log(_flow(), allowed=True)
    assert len(addon._log_file.getvalue()) == size


def test_cap_counts_existing_file_size(tmp_path):
    p = tmp_path / "access.log"
    p.write_text("x" * 100)
    mod = _load_addon()
    with open(p, "a") as fh:
        assert mod._file_size(fh) == 100


@pytest.mark.parametrize("exc", [OSError(28, "No space left on device"), ValueError("closed")])
def test_write_failure_never_raises(addon, exc, capsys):
    class _Bad:
        def write(self, _):
            raise exc

    addon._log_file = _Bad()
    addon._write_access_log(_flow(), allowed=True)
    addon._write_access_log(_flow(), allowed=True)
    assert addon._log_errors == 2
    assert capsys.readouterr().err.count("access.log write failed") == 1


def test_build_event_whitelists_and_validates():
    event = ev.build_event(source="http", event="deny", deny_reason="bogus", authorization="x",
                           body="secret", port="443", detail={"secret_count": 2, "token": "t"})
    assert "authorization" not in event and "body" not in event
    assert event["deny_reason"] is None and event["port"] is None  # not an int: dropped
    assert event["detail"] == {"secret_count": 2}
    with pytest.raises(ValueError):
        ev.build_event(source="nope", event="allow")


def test_log_max_bytes_env():
    assert ev.log_max_bytes({}) == ev.DEFAULT_LOG_MAX_BYTES
    assert ev.log_max_bytes({"PROXY_ACCESS_LOG_MAX_BYTES": "1000"}) == 1000
    assert ev.log_max_bytes({"PROXY_ACCESS_LOG_MAX_BYTES": "-1"}) == ev.DEFAULT_LOG_MAX_BYTES
    assert ev.log_max_bytes({"PROXY_ACCESS_LOG_MAX_BYTES": "abc"}) == ev.DEFAULT_LOG_MAX_BYTES
