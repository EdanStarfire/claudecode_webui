"""Issue #1464 (PR 3): LiteLLM access-log callback, writer and the real-proxy contract."""

from __future__ import annotations

import asyncio
import importlib.metadata
import json
import socket
from datetime import datetime, timedelta
from unittest.mock import AsyncMock, MagicMock

import httpx

from backend.litellm_access_log import (
    AccessLogCallback,
    AccessLogWriter,
    event_from_kwargs,
    set_active_writer,
)

SECRET = "SECRET-PROMPT-AND-KEY-4242"
T0 = datetime(2027, 1, 1, 12, 0, 0)


def _kwargs(session="sess-1", model="cat--opus", exc=None):
    return {
        "model": model,
        "messages": [{"role": "user", "content": SECRET}],
        "litellm_params": {"metadata": {"user_api_key_user_id": session,
                                        "user_api_key": SECRET}, "api_key": SECRET},
        "standard_logging_object": {"metadata": {"user_api_key_user_id": session},
                                    "error_str": SECRET},
        **({"exception": exc} if exc else {}),
    }


class _RateLimitError(Exception):
    status_code = 429


def test_success_event_fields():
    sid, ev = event_from_kwargs(_kwargs(), T0, T0 + timedelta(milliseconds=1500))
    assert sid == "sess-1"
    assert ev["v"] == 2 and ev["source"] == "litellm" and ev["event"] == "allow"
    assert ev["status"] == 200 and ev["latency_ms"] == 1500
    assert ev["litellm_model"] == "cat--opus" and ev["catalog_entry"] == "cat"
    assert ev["routed_via_litellm"] is True


def test_failure_logs_class_name_not_message():
    exc = _RateLimitError(f"rate limited {SECRET}")
    _, ev = event_from_kwargs(_kwargs(exc=exc), T0, T0)
    assert ev["event"] == "error" and ev["error_code"] == "_RateLimitError" and ev["status"] == 429
    assert SECRET not in json.dumps(ev)


def test_session_fallback_and_unknown_dropped():
    kw = _kwargs()
    kw["litellm_params"]["metadata"].pop("user_api_key_user_id")
    assert event_from_kwargs(kw, T0, T0)[0] == "sess-1"  # standard_logging_object fallback
    kw["standard_logging_object"] = {}
    assert event_from_kwargs(kw, T0, T0) is None
    assert event_from_kwargs(_kwargs(session="../evil"), T0, T0) is None


async def test_callback_never_raises_and_is_queue_only():
    writer = MagicMock()
    cb = AccessLogCallback(get_writer=lambda: writer)
    await cb.async_log_success_event(_kwargs(), None, T0, T0)
    writer.submit.assert_called_once()
    writer.submit.side_effect = RuntimeError("boom")
    await cb.async_log_failure_event(_kwargs(), None, T0, T0)  # swallowed
    await cb.async_log_success_event({}, None, None, None)  # garbage kwargs
    await AccessLogCallback(get_writer=lambda: None).async_log_success_event(_kwargs(), None, T0, T0)


async def test_writer_appends_valid_jsonl_host_owned(tmp_path):
    (tmp_path / "sess-1").mkdir()
    w = AccessLogWriter(tmp_path)
    w.start()
    for _ in range(3):
        w.submit(*event_from_kwargs(_kwargs(), T0, T0))
    await w.stop()
    log = tmp_path / "sess-1" / "docker_claude_data" / "proxy" / "litellm.log"
    lines = [json.loads(x) for x in log.read_text().splitlines()]
    assert len(lines) == 3 and all(x["source"] == "litellm" for x in lines)
    assert log.stat().st_uid == (tmp_path / "sess-1").stat().st_uid
    assert SECRET not in log.read_text()


async def test_writer_does_not_recreate_deleted_session(tmp_path):
    w = AccessLogWriter(tmp_path)
    w.start()
    w.submit(*event_from_kwargs(_kwargs(session="gone"), T0, T0))
    await w.stop()
    assert not (tmp_path / "gone").exists()


async def test_queue_overflow_drops_and_never_blocks(tmp_path):
    w = AccessLogWriter(tmp_path, queue_size=2)
    w.start()
    w._task.cancel()  # consumer stopped: the queue fills
    for _ in range(5):
        w.submit(*event_from_kwargs(_kwargs(), T0, T0))
    assert w.dropped == 3


async def test_cap_marker_once_and_reset_lifts_it(tmp_path):
    (tmp_path / "sess-1").mkdir()
    w = AccessLogWriter(tmp_path, max_bytes=600)
    log = tmp_path / "sess-1" / "docker_claude_data" / "proxy" / "litellm.log"
    for _ in range(8):
        w._append(*event_from_kwargs(_kwargs(), T0, T0))
    events = [json.loads(x)["event"] for x in log.read_text().splitlines()]
    assert events.count("log_capped") == 1 and events[-1] == "log_capped"
    log.write_bytes(b"")  # reset truncates the file
    w._append(*event_from_kwargs(_kwargs(), T0, T0))
    assert json.loads(log.read_text().splitlines()[-1])["event"] == "allow"


async def test_write_errors_do_not_kill_the_writer(tmp_path):
    (tmp_path / "sess-1").mkdir()
    w = AccessLogWriter(tmp_path)
    calls = []
    orig = w._append

    def flaky(sid, ev):
        calls.append(sid)
        if len(calls) == 1:
            raise OSError(28, "No space left on device")
        orig(sid, ev)

    w._append = flaky
    w.start()
    for _ in range(2):
        w.submit(*event_from_kwargs(_kwargs(), T0, T0))
    await w.stop()
    assert w.dropped == 1
    assert (tmp_path / "sess-1/docker_claude_data/proxy/litellm.log").exists()


# ── Contract with the installed LiteLLM (real proxy app, mocked upstream) ────────────────────

PINNED_LITELLM_SERIES = "1.109."


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def test_contract_pinned_to_the_verified_litellm_series():
    version = importlib.metadata.version("litellm")
    assert version.startswith(PINNED_LITELLM_SERIES), (
        f"litellm {version}: re-verify the callback kwargs contract (test below) and the "
        "access-log event mapping, then update PINNED_LITELLM_SERIES"
    )


async def test_contract_real_proxy_fires_callback_with_session_and_alias(tmp_path):
    import litellm

    from backend.litellm_proxy_manager import LiteLLMProxyManager

    (tmp_path / "sess-real").mkdir()
    port = _free_port()
    mgr = LiteLLMProxyManager(MagicMock(), AsyncMock(), port=port, sessions_dir=tmp_path)
    key = mgr.register_session_key("sess-real")
    model_list = [
        {"model_name": "cat--good", "litellm_params": {
            "model": "openai/x", "api_key": "k", "mock_response": "MODEL-OUTPUT-CANARY"}},
        {"model_name": "cat--bad", "litellm_params": {
            "model": "openai/x", "api_key": "k", "mock_response": "litellm.RateLimitError"}},
    ]
    try:
        await mgr._launch_server(model_list)
        assert sum(isinstance(c, AccessLogCallback) for c in litellm.callbacks) == 1
        async with httpx.AsyncClient(timeout=30) as c:
            for model in ("cat--good", "cat--bad"):
                r = await c.post(
                    f"http://127.0.0.1:{port}/v1/messages",
                    headers={"x-api-key": key, "anthropic-version": "2023-06-01"},
                    json={"model": model, "max_tokens": 5,
                          "messages": [{"role": "user", "content": SECRET}]},
                )
                assert r.status_code in (200, 429)
        log = tmp_path / "sess-real" / "docker_claude_data" / "proxy" / "litellm.log"
        for _ in range(100):
            await asyncio.sleep(0.05)
            if log.exists() and len(log.read_text().splitlines()) >= 2:
                break
        lines = [json.loads(x) for x in log.read_text().splitlines()]
    finally:
        await mgr.stop()
        set_active_writer(None)
    by_model = {x["litellm_model"]: x for x in lines}
    assert by_model["cat--good"]["event"] == "allow" and by_model["cat--good"]["status"] == 200
    assert by_model["cat--bad"]["event"] == "error"
    assert by_model["cat--bad"]["error_code"] == "RateLimitError"
    assert by_model["cat--bad"]["status"] == 429
    assert all(x["session_id"] == "sess-real" and x["catalog_entry"] == "cat" for x in lines)
    assert all(isinstance(x["latency_ms"], int) for x in lines)
    text = log.read_text()
    for canary in (SECRET, key, "MODEL-OUTPUT-CANARY", "mock rate limit", "Bearer"):
        assert canary not in text


def test_archive_and_reset_rotation_know_litellm_log():
    from backend.legion.archive_manager import _PROXY_LOG_NAMES
    from backend.session_launcher import _PROXY_ROTATE_LOG_NAMES

    assert "litellm.log" in _PROXY_LOG_NAMES and "litellm.log" in _PROXY_ROTATE_LOG_NAMES
