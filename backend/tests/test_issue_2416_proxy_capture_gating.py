"""Issue #2416: gating, launcher script and reset behavior of the Docker proxy traffic capture.

No Docker needed. The real-mitmproxy behavior lives in ``test_proxy_capture_outcome_2416.py``.
"""

from __future__ import annotations

import os
import re
import subprocess
from pathlib import Path
from unittest.mock import Mock

import pytest

from backend import docker_utils
from backend.session_launcher import SessionLauncher

ROOT = Path(__file__).parents[2]
CLAUDE_DOCKER = ROOT / "backend" / "docker" / "claude-docker"


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    monkeypatch.delenv(docker_utils.PROXY_CAPTURE_ENV, raising=False)


def _env(**kw):
    return docker_utils.resolve_docker_cli_path(session_data_dir="/d", **kw)[1]


def test_issue_2416_capture_env_absent_by_default():
    assert not docker_utils.proxy_capture_enabled()
    assert "CLAUDE_DOCKER_PROXY_CAPTURE" not in _env(proxy_image="claude-proxy:local")


def test_issue_2416_capture_env_emitted_with_flag_and_proxy_image(monkeypatch):
    monkeypatch.setenv(docker_utils.PROXY_CAPTURE_ENV, "1")
    assert _env(proxy_image="claude-proxy:local")["CLAUDE_DOCKER_PROXY_CAPTURE"] == "1"
    assert "CLAUDE_DOCKER_PROXY_CAPTURE" not in _env()  # no proxy image: nothing to capture


@pytest.mark.parametrize("value", ["", "0", "true", "yes"])
def test_issue_2416_only_exact_one_enables(monkeypatch, value):
    monkeypatch.setenv(docker_utils.PROXY_CAPTURE_ENV, value)
    assert not docker_utils.proxy_capture_enabled()


def test_issue_2416_flag_forwarded_but_not_implied_by_debug_all():
    import main as frontend_main

    assert "proxy-capture" in frontend_main._BACKEND_DEBUG_FLAGS
    text = (ROOT / "backend" / "main.py").read_text()
    assert "--debug-proxy-capture" in text
    # --debug-all is forwarded as its own flag and never expands to the capture flag
    assert "debug_all" not in text[text.index("PROXY_CAPTURE_ENV] = "):][:200]
    assert "--debug-proxy-capture" in (ROOT / "main.py").read_text() or "proxy-capture" in (
        ROOT / "main.py").read_text()


# --- claude-docker ---------------------------------------------------------------------------


def test_issue_2416_claude_docker_dir_mode_and_prestaged_logs():
    text = CLAUDE_DOCKER.read_text()
    assert "chmod 777" not in text
    assert 'chmod 0711 "$PROXY_LOG_DIR"' in text
    assert "for _f in access.log diag.log startup.log socks5.log" in text
    assert "-e PROXY_CAPTURE_FLOWS=1" in text


def test_issue_2416_claude_docker_never_dumps_raw_logs():
    text = CLAUDE_DOCKER.read_text()
    assert not re.search(r'docker logs "\$PROXY_NAME" >&2', text)
    assert "tail -n 200" in text
    assert text.count("dump_proxy_logs") >= 3  # definition + readiness + post-ready


def _dump_filter() -> str:
    text = CLAUDE_DOCKER.read_text()
    body = text[text.index("dump_proxy_logs() {"):text.index("\n}\n", text.index("dump_proxy_logs() {"))]
    return body


def test_issue_2416_dump_filter_redacts_headers_and_bearer_tokens(tmp_path):
    sample = (
        "ok line\nAuthorization: Bearer abc.def-123\nX-API-Key: sk-secret\nproxy-authorization=Basic xyz\n"
        "api-key: k1\nCOOKIE: a=b\nSet-Cookie: s=1\nmsg Bearer tok_9.8/7+= end\n"
    )
    script = f"""
docker() {{ printf '%s' "$SAMPLE"; }}
PROXY_NAME=x
{_dump_filter()}
}}
dump_proxy_logs
"""
    done = subprocess.run(["bash", "-c", script], capture_output=True, text=True,
                          env={"PATH": os.environ["PATH"], "SAMPLE": sample})
    assert done.returncode == 0, done.stderr
    out = done.stderr
    for secret in ("abc.def-123", "sk-secret", "xyz", "k1", "a=b", "s=1", "tok_9.8/7+="):
        assert secret not in out
    assert "ok line" in out and out.count("[REDACTED]") >= 7
    assert "Bearer [REDACTED]" in out


def test_issue_2416_dump_limited_to_200_lines():
    script = f"""
docker() {{ seq 1 1000; }}
PROXY_NAME=x
{_dump_filter()}
}}
dump_proxy_logs
"""
    done = subprocess.run(["bash", "-c", script], capture_output=True, text=True)
    assert done.stderr.split() == [str(i) for i in range(801, 1001)]


def test_issue_2416_dir_mode_fragment_bash(tmp_path):
    text = CLAUDE_DOCKER.read_text()
    start = text.index('        mkdir -p "$PROXY_LOG_DIR"')
    end = text.index("\n    fi\n", text.index("for _f in access.log"))
    fragment = text[start:end]
    d = tmp_path / "proxy"
    d.mkdir()
    d.chmod(0o777)
    (d / "access.log").write_text("keep")
    (d / "access.log").chmod(0o600)  # pre-existing file is left untouched
    done = subprocess.run(["bash", "-ec", f'PROXY_LOG_DIR={d}\n{fragment}\n'],
                          capture_output=True, text=True)
    assert done.returncode == 0, done.stderr
    assert (d.stat().st_mode & 0o777) == 0o711
    for name in ("diag.log", "startup.log", "socks5.log"):
        assert (d / name).stat().st_mode & 0o777 == 0o666
    assert (d / "access.log").read_text() == "keep"
    assert (d / "access.log").stat().st_mode & 0o777 == 0o600
    assert not (d / "mitm.flows").exists()


def test_issue_2416_bash_syntax():
    for script in (CLAUDE_DOCKER, ROOT / "backend" / "docker" / "proxy" / "entrypoint.sh"):
        assert subprocess.run(["bash", "-n", str(script)]).returncode == 0


# --- reset (T4) ------------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_issue_2416_reset_rotation_handles_capture_file(tmp_path):
    sessions = tmp_path / "sessions"
    present = sessions / "p" / "docker_claude_data" / "proxy"
    absent = sessions / "a" / "docker_claude_data" / "proxy"
    present.mkdir(parents=True)
    absent.mkdir(parents=True)
    (present / "mitm.flows").write_bytes(b"flows")
    launcher = Mock(spec=SessionLauncher)
    launcher.session_manager = Mock()
    launcher.session_manager.sessions_dir = sessions
    launcher._rotate_proxy_logs = SessionLauncher._rotate_proxy_logs.__get__(launcher)
    await launcher._rotate_proxy_logs("p")
    assert (present / "mitm.flows").read_bytes() == b""
    await launcher._rotate_proxy_logs("a")  # no mitm.flows (capture off): no error
    assert not (absent / "mitm.flows").exists()
