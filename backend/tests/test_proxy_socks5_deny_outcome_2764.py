"""Issue #2764: a SOCKS5 deny must block the connection, on a REAL mitmproxy running the REAL addon.

``flow.kill()`` in ``tcp_start`` does not stop a SOCKS5 connection (measured on mitmproxy 11.0.2 and
12.3.2: the deny was logged and data still flowed). The addon enforces the allowlist in the
``server_connect`` hook instead. Same harness idea as ``test_proxy_mitmproxy_outcome_2409.py``:
``mitmdump`` on the version pinned in ``backend/docker/proxy/Dockerfile`` with the shipped
``entrypoint.sh`` options plus a SOCKS5 listener, and a local TCP listener as the "upstream".

Names ``allowed.test`` / ``blocked.test`` resolve to 127.0.0.1 inside the mitmdump process only.

Skips without ``uv`` / network; FAILS when ``PROXY_E2E_REQUIRED=1``.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import socket
import struct
import subprocess
import tempfile
import textwrap
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

PROXY_DIR = Path(__file__).parents[1] / "docker" / "proxy"
REQUIRED = os.environ.get("PROXY_E2E_REQUIRED") == "1"
ADDON = Path(os.environ.get("PROXY_E2E_ADDON") or PROXY_DIR / "addon.py")
ENTRYPOINT = Path(os.environ.get("PROXY_E2E_ENTRYPOINT") or PROXY_DIR / "entrypoint.sh")
ALLOWED, BLOCKED = "allowed.test", "blocked.test"
PING, PONG = b"SSH-2.0-ping\r\n", b"SSH-2.0-pong\r\n"


def pinned_mitmproxy_version() -> str:
    match = re.search(r"mitmproxy==(\d+\.\d+\.\d+)", (PROXY_DIR / "Dockerfile").read_text())
    assert match, "backend/docker/proxy/Dockerfile must pin mitmproxy==X.Y.Z"
    return match.group(1)


def _uv_cmd(uv: str, *tail: str) -> list[str]:
    return [uv, "run", "--no-project", "--python", "3.13",
            "--with", f"mitmproxy=={pinned_mitmproxy_version()}", "--with", "httpx", *tail]


def shipped_options(entrypoint: Path) -> list[str]:
    text = entrypoint.read_text()
    start = text.index("mitmdump --mode transparent")
    block = text[start:text.index("MITM_PID=$!", start)]
    out: list[str] = []
    for key, value in re.findall(r"--set\s+(\w+)=(\S+?)\s*(?:\\\n|$)", block):
        if key == "confdir":
            continue
        out += ["--set", f"{key}={value.strip(chr(34)).replace('$ROUTED_MAX_BODY_BYTES', '67108864')}"]
    return out


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Upstream:
    """Raw TCP listener: counts connections, records received bytes, answers PONG to PING."""

    def __init__(self):
        self.sock = socket.socket()
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(8)
        self.port = self.sock.getsockname()[1]
        self.connections = 0
        self.received = b""
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self):
        while True:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            self.connections += 1
            threading.Thread(target=self._serve, args=(conn,), daemon=True).start()

    def _serve(self, conn):
        with conn:
            conn.settimeout(5)
            try:
                while data := conn.recv(4096):
                    self.received += data
                    conn.sendall(PONG)
            except OSError:
                pass


def _webui_handler():
    class Webui(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            body = json.dumps({"secrets": []}).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    return Webui


class Socks5Stack:
    def __init__(self, uv: str, workdir: Path):
        self.workdir = workdir
        self.logdir = workdir / "logs"
        self.logdir.mkdir()
        self.upstream = Upstream()
        self._webui = ThreadingHTTPServer(("127.0.0.1", 0), _webui_handler())
        threading.Thread(target=self._webui.serve_forever, daemon=True).start()
        (workdir / "tok").write_text("t")
        (workdir / "sid").write_text("S")
        (workdir / "allow.json").write_text(json.dumps({"domains": [ALLOWED]}))
        (workdir / "wrap.py").write_text(textwrap.dedent(f"""
            import importlib.util, os, socket
            _real = socket.getaddrinfo
            def _gai(host, *a, **k):
                if host in ({ALLOWED!r}, {BLOCKED!r}):
                    host = '127.0.0.1'
                return _real(host, *a, **k)
            socket.getaddrinfo = _gai
            os.environ['WEBUI_BASE_URL'] = 'http://127.0.0.1:{self._webui.server_address[1]}'
            spec = importlib.util.spec_from_file_location('addon_under_test', {str(ADDON)!r})
            m = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(m)
            m.LOG_DIR = {str(self.logdir)!r}
            m.ALLOWLIST_PATH = {str(workdir / 'allow.json')!r}
            m.SESSION_TOKEN_PATH = {str(workdir / 'tok')!r}
            m.SESSION_ID_PATH = {str(workdir / 'sid')!r}
            m.WEBUI_BASE_URL = os.environ['WEBUI_BASE_URL']
            addons = [m.ProxyAddon()]
        """))
        self.port = _free_port()
        self.tcp_port = _free_port()
        self.log_path = workdir / "mitm.log"
        self._log = self.log_path.open("w")
        self.proc = subprocess.Popen(
            _uv_cmd(uv, "mitmdump", "--mode", f"socks5@127.0.0.1:{self.port}",
                    "--mode", f"regular@127.0.0.1:{self.tcp_port}",
                    "--set", f"confdir={workdir / 'conf'}", "-s", str(workdir / "wrap.py"),
                    *shipped_options(ENTRYPOINT)),
            env=dict(os.environ, PYTHONUNBUFFERED="1"), stdout=self._log,
            stderr=subprocess.STDOUT)
        try:
            self._wait_ready()
        except BaseException:
            self.close()
            raise

    def _wait_ready(self):
        deadline = time.time() + 240
        while time.time() < deadline:
            if self.proc.poll() is not None:
                raise RuntimeError(f"mitmdump exited early:\n{self.log_text()[-2000:]}")
            try:
                socket.create_connection(("127.0.0.1", self.port), timeout=0.2).close()
                break
            except OSError:
                time.sleep(0.2)
        else:
            raise RuntimeError("mitmdump did not start")
        deadline = time.time() + 20
        while time.time() < deadline and not (self.logdir / "startup.log").exists():
            time.sleep(0.2)

    def log_text(self) -> str:
        self._log.flush()
        return self.log_path.read_text(errors="replace")

    def close(self):
        self.proc.terminate()
        try:
            self.proc.wait(10)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        self._log.close()
        self.upstream.sock.close()
        self._webui.shutdown()

    def connect(self, host: str, port: int | None = None) -> tuple[int | None, bytes]:
        """One SOCKS5 CONNECT then PING. Returns (SOCKS reply code or None, bytes read back)."""
        port = port or self.upstream.port
        sock = socket.create_connection(("127.0.0.1", self.port), timeout=10)
        sock.settimeout(10)
        try:
            sock.sendall(b"\x05\x01\x00")
            if sock.recv(2) != b"\x05\x00":
                return None, b""
            try:
                addr = b"\x01" + socket.inet_aton(host)
            except OSError:
                addr = b"\x03" + bytes([len(host)]) + host.encode()
            sock.sendall(b"\x05\x01\x00" + addr + struct.pack(">H", port))
            reply = sock.recv(10)
            if len(reply) < 2 or reply[1] != 0:
                return (reply[1] if len(reply) > 1 else None), b""
            sock.sendall(PING)
            try:
                return 0, sock.recv(4096)
            except OSError:
                return 0, b""
        except OSError:
            return None, b""
        finally:
            sock.close()

    def connect_tunnel(self, host: str, port: int) -> bytes:
        """Non-SOCKS5 TCP flow (stand-in for a transparent non-HTTP flow): CONNECT, raw PING."""
        sock = socket.create_connection(("127.0.0.1", self.tcp_port), timeout=10)
        sock.settimeout(5)
        try:
            sock.sendall(f"CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n\r\n".encode())
            head = sock.recv(4096)
            if b" 200" not in head.split(b"\r\n")[0]:
                return b""
            sock.sendall(PING)
            return sock.recv(4096)
        except OSError:
            return b""
        finally:
            sock.close()

    def socks5_log(self) -> list[dict]:
        path = self.logdir / "socks5.log"
        return [json.loads(x) for x in path.read_text().splitlines()] if path.exists() else []

    def socks5_events(self) -> list[dict]:
        path = self.logdir / "access.log"
        rows = [json.loads(x) for x in path.read_text().splitlines()] if path.exists() else []
        return [r for r in rows if r.get("source") == "socks5"]

    def settle(self, want: int, timeout: float = 10.0) -> None:
        end = time.time() + timeout
        while time.time() < end and len(self.socks5_log()) < want:
            time.sleep(0.1)
        time.sleep(0.5)  # a duplicate line, if any, would land here


@pytest.fixture(scope="module")
def uv_bin():
    uv = shutil.which("uv")
    reason = None if uv else "uv not found"
    if uv:
        try:
            probe = subprocess.run(_uv_cmd(uv, "mitmdump", "--version"), capture_output=True,
                                   text=True, timeout=280)
            if probe.returncode != 0:
                reason = f"mitmproxy {pinned_mitmproxy_version()} on Python 3.13 unavailable: " \
                         f"{probe.stderr[-300:]}"
        except subprocess.TimeoutExpired:
            reason = "uv timed out preparing mitmproxy (network?)"
    if reason:
        if REQUIRED:
            pytest.fail(reason)
        pytest.skip(reason)
    return uv


@pytest.fixture
def stack(uv_bin, tmp_path):
    try:
        s = Socks5Stack(uv_bin, Path(tempfile.mkdtemp(dir=tmp_path)))
    except Exception as exc:  # noqa: BLE001 - environment problems skip, a required run fails
        if REQUIRED:
            raise
        pytest.skip(f"real mitmproxy harness unavailable: {exc}")
    yield s
    s.close()


@pytest.mark.slow
@pytest.mark.timeout(400)
def test_issue_2764_allowlisted_socks5_destination_connects_and_transfers(stack):
    code, data = stack.connect(ALLOWED)
    assert (code, data) == (0, PONG)
    assert stack.upstream.received == PING
    stack.settle(1)
    assert [(r["host"], r["allowed"], r["reason"]) for r in stack.socks5_log()] == [
        (ALLOWED, True, "ok")]
    assert [(e["event"], e["original_host"]) for e in stack.socks5_events()] == [("allow", ALLOWED)]


@pytest.mark.slow
@pytest.mark.timeout(400)
@pytest.mark.parametrize("host,reason", [(BLOCKED, "not_allowlisted"), ("127.0.0.1", "ip_literal")])
def test_issue_2764_denied_socks5_destination_is_blocked(stack, host, reason):
    code, data = stack.connect(host)
    time.sleep(1.0)
    assert data == b"", "a denied SOCKS5 connection transferred data back"
    # connection_strategy=lazy: mitmproxy may answer the CONNECT before dialling, so the reply
    # code is not the signal; the upstream is never dialled and the client gets no data.
    assert stack.upstream.connections == 0, "the denied destination was connected to"
    assert stack.upstream.received == b"", "data reached the denied destination"
    stack.settle(1)
    assert [(r["host"], r["allowed"], r["reason"]) for r in stack.socks5_log()] == [
        (host, False, reason)]
    assert [(e["event"], e["deny_reason"]) for e in stack.socks5_events()] == [("deny", reason)]


@pytest.mark.slow
@pytest.mark.timeout(400)
def test_issue_2764_deny_then_allow_on_same_proxy_logs_once_each(stack):
    assert stack.connect(BLOCKED)[1] == b""
    assert stack.connect(ALLOWED) == (0, PONG)
    stack.settle(2)
    assert [(r["host"], r["allowed"]) for r in stack.socks5_log()] == [
        (BLOCKED, False), (ALLOWED, True)]
    assert stack.upstream.received == PING


@pytest.mark.slow
@pytest.mark.timeout(400)
def test_issue_2764_non_socks5_tcp_flow_denied_transfers_nothing(stack):
    """tcp_start path (transparent-mode non-HTTP flows): an IP-literal destination is denied."""
    assert stack.connect_tunnel("127.0.0.1", stack.upstream.port) == b""
    time.sleep(1.0)
    assert stack.upstream.received == b"", "data reached a denied non-SOCKS5 TCP destination"
    stack.settle(1)
    assert [(r["host"], r["allowed"], r["reason"]) for r in stack.socks5_log()] == [
        ("127.0.0.1", False, "ip_literal")]
