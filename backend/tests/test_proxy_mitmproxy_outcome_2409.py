"""Issue #2409: outcome test against a REAL mitmproxy process running the REAL proxy addon.

#2405 shipped green tests against stubs and a different mitmproxy than the image runs. This test
starts `mitmdump` as a subprocess (own interpreter, so the `sys.modules` stubs other proxy tests
install cannot interfere) on the version pinned in `backend/docker/proxy/Dockerfile`, with the
`--set` options parsed from the shipped `entrypoint.sh`, loads the shipped `addon.py`, and drives
HTTP requests through it against stub upstreams (a "LiteLLM" and a non-routed server).

Needs `uv`, network access to PyPI (first run only) and a Python 3.11 that uv can provide. When
they are unavailable the module skips with a reason, unless `PROXY_E2E_REQUIRED=1` (then it fails).

Points the test at other files (used to prove it fails on the PR #2407 code):
  PROXY_E2E_ADDON=/path/addon.py  PROXY_E2E_ENTRYPOINT=/path/entrypoint.sh
"""

from __future__ import annotations

import hashlib
import http.client
import json
import os
import re
import shutil
import socket
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

PROXY_DIR = Path(__file__).parents[1] / "docker" / "proxy"
MIB = 1024 * 1024
CAP = 8 * MIB
PAUSE = 1.5  # slow stub: first 100 KB, pause, rest
FAST, BUFFERED = 0.75, 1.4  # first-byte thresholds (measured 0.00-0.01 vs 1.51-1.54)
RAW = "claude-sonnet-4-5"
ALIAS = "alias-x"
TIER_MAP = {"haiku": "alias-haiku", "sonnet": "alias-sonnet", "opus": "alias-opus",
            "default": "alias-sonnet"}
ROUTED = "http://api.anthropic.com/v1/messages"
REQUIRED = os.environ.get("PROXY_E2E_REQUIRED") == "1"
ADDON = Path(os.environ.get("PROXY_E2E_ADDON") or PROXY_DIR / "addon.py")
ENTRYPOINT = Path(os.environ.get("PROXY_E2E_ENTRYPOINT") or PROXY_DIR / "entrypoint.sh")


def pinned_mitmproxy_version() -> str:
    match = re.search(r"mitmproxy==(\d+\.\d+\.\d+)", (PROXY_DIR / "Dockerfile").read_text())
    assert match, "backend/docker/proxy/Dockerfile must pin mitmproxy==X.Y.Z (issue #2409)"
    return match.group(1)


def shipped_mitmdump_options(entrypoint: Path, cap: int) -> list[str]:
    """`--set k=v` pairs of the mitmdump invocation in entrypoint.sh, variables expanded."""
    text = entrypoint.read_text()
    start = text.index("mitmdump --mode transparent")
    block = text[start:text.index("MITM_PID=$!", start)]
    out: list[str] = []
    for key, value in re.findall(r"--set\s+(\w+)=(\S+?)\s*(?:\\\n|$)", block):
        if key == "confdir":
            continue
        value = value.strip('"').replace("$ROUTED_MAX_BODY_BYTES", str(cap))
        assert "$" not in value, f"unexpanded variable in entrypoint option {key}={value}"
        out += ["--set", f"{key}={value}"]
    return out


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class _Upstream(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def _body_pieces(self):
        if self.headers.get("transfer-encoding", "").lower() == "chunked":
            while True:
                n = int(self.rfile.readline().strip() or b"0", 16)
                if n == 0:
                    self.rfile.readline()
                    return
                yield self.rfile.read(n)
                self.rfile.readline()
        else:
            left = int(self.headers.get("content-length", 0))
            while left > 0:
                piece = self.rfile.read(min(65536, left))
                if not piece:
                    return
                left -= len(piece)
                yield piece

    def do_POST(self):
        digest, total, pieces = hashlib.sha256(), 0, []
        for piece in self._body_pieces():
            self.server.first_bytes.set()
            digest.update(piece)
            total += len(piece)
            pieces.append(piece)
        try:
            model = json.loads(b"".join(pieces)).get("model")
        except ValueError:
            model = None
        self.server.hits.append({"len": total, "sha": digest.hexdigest(), "model": model,
                                 "path": self.path})
        out = b'{"ok":true}'
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def do_GET(self):
        if self.path.startswith("/slow/"):
            _, _, n, mode = self.path.split("/")
            n = int(n)
            ctype = "application/json" if mode.endswith("json") else "application/octet-stream"
            chunked = mode.startswith("chunked")
            self.send_response(200)
            self.send_header("content-type", ctype)
            self.send_header("transfer-encoding" if chunked else "content-length",
                             "chunked" if chunked else str(n))
            self.end_headers()

            def write(data: bytes):
                self.wfile.write(f"{len(data):x}\r\n".encode() + data + b"\r\n" if chunked else data)

            write(b"y" * 100_000)
            self.wfile.flush()
            time.sleep(PAUSE)
            write(b"y" * (n - 100_000))
            if chunked:
                self.wfile.write(b"0\r\n\r\n")
            return
        n = int(self.path.rsplit("/", 1)[-1]) if self.path.startswith("/download/") else 0
        self.send_response(200)
        self.send_header("content-length", str(n))
        self.end_headers()
        self.wfile.write(b"y" * n)


def _webui_handler(routing: dict):
    class Webui(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            data = {"secrets": []} if self.path.endswith("/secrets/resolve") else routing
            body = json.dumps(data).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    return Webui


class Stack:
    """One mitmdump + addon + stub webui + two stub upstreams."""

    def __init__(self, uv: str, workdir: Path, *, model_map: dict, env: dict | None = None):
        self.workdir = workdir
        self.litellm = self._serve(_Upstream)
        self.other = self._serve(_Upstream)
        routing = {"hostname_rewrites": {"api.anthropic.com": f"127.0.0.1:{self.litellm.port}"},
                   "virtual_key": "vk", "model_map": model_map, "default_model": ALIAS,
                   "passthrough_models": [], "version": 1}
        webui = self._serve(_webui_handler(routing))
        for name, content in (("tok", "t"), ("sid", "S")):
            (workdir / name).write_text(content)
        (workdir / "allow.json").write_text(json.dumps({"domains": ["api.anthropic.com",
                                                                    "127.0.0.1"]}))
        (workdir / "wrap.py").write_text(
            "import importlib.util, os\n"
            f"os.environ['WEBUI_BASE_URL'] = 'http://127.0.0.1:{webui.port}'\n"
            f"spec = importlib.util.spec_from_file_location('addon_under_test', {str(ADDON)!r})\n"
            "m = importlib.util.module_from_spec(spec)\n"
            "spec.loader.exec_module(m)\n"
            f"m.ALLOWLIST_PATH = {str(workdir / 'allow.json')!r}\n"
            f"m.SESSION_TOKEN_PATH = {str(workdir / 'tok')!r}\n"
            f"m.SESSION_ID_PATH = {str(workdir / 'sid')!r}\n"
            "m.WEBUI_BASE_URL = os.environ['WEBUI_BASE_URL']\n"
            "addons = m.addons\n"
        )
        self.port = _free_port()
        self.log_path = workdir / "mitm.log"
        self._log = self.log_path.open("w")
        child_env = dict(os.environ, PYTHONUNBUFFERED="1",
                         PROXY_ROUTED_MAX_BODY_BYTES=str(CAP), **(env or {}))
        self.proc = subprocess.Popen(
            [uv, "run", "--no-project", "--python", "3.11",
             "--with", f"mitmproxy=={pinned_mitmproxy_version()}", "--with", "httpx",
             "mitmdump", "--listen-host", "127.0.0.1", "--listen-port", str(self.port),
             "--set", f"confdir={workdir / 'conf'}", "-s", str(workdir / "wrap.py"),
             *shipped_mitmdump_options(ENTRYPOINT, CAP)],
            env=child_env, stdout=self._log, stderr=subprocess.STDOUT)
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
        deadline = time.time() + 20  # running() fetches the routing config
        while time.time() < deadline and "Routing enabled" not in self.log_text():
            time.sleep(0.2)

    def _serve(self, handler):
        srv = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        srv.port = srv.server_address[1]
        srv.hits, srv.first_bytes = [], threading.Event()
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.__dict__.setdefault("_servers", []).append(srv)
        return srv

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
        for srv in self._servers:
            srv.shutdown()

    # -- client helpers (the proxy is an explicit HTTP proxy: absolute request URI) ------------
    @property
    def non_routed(self) -> str:
        return f"http://127.0.0.1:{self.other.port}"

    def post(self, url: str, body: bytes, *, chunked: bool = False, ctype: str = "application/json"):
        host = url.split("/")[2]
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=120)
        conn.putrequest("POST", url, skip_host=True)
        conn.putheader("Host", host)
        conn.putheader("content-type", ctype)
        try:
            if chunked:
                conn.putheader("transfer-encoding", "chunked")
                conn.endheaders()
                for i in range(0, len(body), 65536):
                    piece = body[i:i + 65536]
                    conn.send(f"{len(piece):x}\r\n".encode() + piece + b"\r\n")
                conn.send(b"0\r\n\r\n")
            else:
                conn.putheader("content-length", str(len(body)))
                conn.endheaders()
                conn.send(body)
        except OSError:
            pass  # the proxy may answer (413) and close before the body is fully sent
        response = conn.getresponse()
        return response.status, response.read()

    def get_timed(self, url: str):
        """(status, bytes received, seconds to the first body byte)."""
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=120)
        start = time.time()
        conn.request("GET", url, headers={"Host": url.split("/")[2]})
        response = conn.getresponse()
        first = response.read(1)
        ttfb = time.time() - start
        return response.status, len(first + response.read()), ttfb


def payload(size: int, model: str = RAW) -> bytes:
    pad = "x" * max(0, size - 64)
    return json.dumps({"model": model, "messages": [{"role": "user", "content": pad}]}).encode()


def _stack_or_skip(uv, tmp_path_factory, name, **kw):
    try:
        stack = Stack(uv, Path(tempfile.mkdtemp(dir=tmp_path_factory.getbasetemp(), prefix=name)),
                      **kw)
    except Exception as exc:  # noqa: BLE001 - environment problems skip, a required run fails
        if REQUIRED:
            raise
        pytest.skip(f"real mitmproxy harness unavailable: {exc}")
    return stack


@pytest.fixture(scope="module")
def uv_bin():
    uv = shutil.which("uv")
    reason = None
    if not uv:
        reason = "uv not found"
    else:
        try:
            probe = subprocess.run(
                [uv, "run", "--no-project", "--python", "3.11",
                 "--with", f"mitmproxy=={pinned_mitmproxy_version()}", "--with", "httpx",
                 "mitmdump", "--version"], capture_output=True, text=True, timeout=280)
            if probe.returncode != 0:
                reason = f"mitmproxy {pinned_mitmproxy_version()} on Python 3.11 unavailable: " \
                         f"{probe.stderr[-300:]}"
        except subprocess.TimeoutExpired:
            reason = "uv timed out preparing mitmproxy (network?)"
    if reason:
        if REQUIRED:
            pytest.fail(reason)
        pytest.skip(reason)
    return uv


@pytest.fixture(scope="module")
def single(uv_bin, tmp_path_factory):
    stack = _stack_or_skip(uv_bin, tmp_path_factory, "single", model_map={})
    yield stack
    stack.close()


@pytest.fixture(scope="module")
def tier(uv_bin, tmp_path_factory):
    stack = _stack_or_skip(uv_bin, tmp_path_factory, "tier", model_map=TIER_MAP)
    yield stack
    stack.close()


@pytest.fixture(scope="module")
def slots(uv_bin, tmp_path_factory):
    stack = _stack_or_skip(uv_bin, tmp_path_factory, "slots", model_map={},
                           env={"PROXY_ROUTED_BUFFER_CONCURRENCY": "1",
                                "PROXY_ROUTED_BUFFER_WAIT_SECONDS": "1"})
    yield stack
    stack.close()


def _count(stack: Stack, needle: str) -> int:
    return stack.log_text().count(needle)


def _assert_routed_ok(stack, body, *, chunked, expected_model):
    stack.litellm.hits.clear()
    streamed_before = _count(stack, "Streaming request")
    status, out = stack.post(ROUTED, body, chunked=chunked)
    assert status == 200, out[:300]
    assert [h["model"] for h in stack.litellm.hits] == [expected_model]  # AC6: never the raw name
    assert _count(stack, "Streaming request") == streamed_before, "routed body was streamed"


# --- routed requests (AC1-AC4, AC6) -----------------------------------------------------------


@pytest.mark.slow
@pytest.mark.timeout(300)
@pytest.mark.parametrize("size,chunked", [
    (500_000, False), (3 * MIB, False), (3 * MIB, True), (100_000, True), (CAP - 1000, False),
])
def test_issue_2409_routed_request_rewritten_single(single, size, chunked):
    _assert_routed_ok(single, payload(size), chunked=chunked, expected_model=ALIAS)


@pytest.mark.slow
@pytest.mark.timeout(300)
@pytest.mark.parametrize("raw,alias", [
    ("claude-sonnet-4-5", "alias-sonnet"), ("claude-opus-4-7", "alias-opus"),
    ("claude-haiku-4-5", "alias-haiku"),
])
def test_issue_2409_routed_request_rewritten_tier_mode(tier, raw, alias):
    _assert_routed_ok(tier, payload(3 * MIB, raw), chunked=False, expected_model=alias)
    _assert_routed_ok(tier, payload(3 * MIB, raw), chunked=True, expected_model=alias)


@pytest.mark.slow
@pytest.mark.timeout(300)
def test_issue_2409_routed_content_length_over_cap_is_413(single):
    single.litellm.hits.clear()
    status, out = single.post(ROUTED, payload(CAP + MIB))
    assert status == 413
    assert json.loads(out)["code"] == "body_too_large"
    assert single.litellm.hits == []


# --- non-routed traffic keeps streaming (US3, AC5) ---------------------------------------------


@pytest.mark.slow
@pytest.mark.timeout(300)
@pytest.mark.parametrize("chunked", [False, True])
def test_issue_2409_non_routed_upload_forwarded_identical_and_streamed(single, chunked):
    body = payload(3 * MIB)
    single.other.hits.clear()
    streamed_before = _count(single, "Streaming request")
    status, _ = single.post(f"{single.non_routed}/upload", body, chunked=chunked)
    assert status == 200
    assert [(h["len"], h["sha"]) for h in single.other.hits] == [
        (len(body), hashlib.sha256(body).hexdigest())]
    assert _count(single, "Streaming request") == streamed_before + 1


@pytest.mark.slow
@pytest.mark.timeout(300)
@pytest.mark.parametrize("chunked", [False, True])
def test_issue_2409_non_routed_upload_reaches_upstream_before_client_finishes(single, chunked):
    """The stub sees the first bytes while the client still holds the rest: not buffered."""
    body = payload(3 * MIB)
    single.other.first_bytes.clear()
    host = f"127.0.0.1:{single.other.port}"
    sock = socket.create_connection(("127.0.0.1", single.port), timeout=60)
    head = (f"POST http://{host}/upload HTTP/1.1\r\nHost: {host}\r\n"
            "content-type: application/json\r\n")
    if chunked:
        sock.sendall((head + "transfer-encoding: chunked\r\n\r\n").encode())
        first = body[:512 * 1024]
        sock.sendall(f"{len(first):x}\r\n".encode() + first + b"\r\n")
    else:
        sock.sendall((head + f"content-length: {len(body)}\r\n\r\n").encode())
        sock.sendall(body[:1_500_000])
    try:
        assert single.other.first_bytes.wait(5), "upstream saw nothing: the upload is buffered"
        if chunked:
            rest = body[512 * 1024:]
            sock.sendall(f"{len(rest):x}\r\n".encode() + rest + b"\r\n0\r\n\r\n")
        else:
            sock.sendall(body[1_500_000:])
        assert sock.recv(4096).startswith(b"HTTP/1.1 200")
    finally:
        sock.close()


@pytest.mark.slow
@pytest.mark.timeout(300)
@pytest.mark.parametrize("path,fast,streamed", [
    (f"/slow/{12 * MIB}/cl-bin", True, True),
    (f"/slow/{500_000}/cl-bin", False, False),
    (f"/slow/{12 * MIB}/chunked-bin", True, True),
    (f"/slow/{500_000}/chunked-bin", True, True),
    (f"/slow/{500_000}/chunked-json", False, False),
])
def test_issue_2409_non_routed_response_streaming(single, path, fast, streamed):
    before = _count(single, "Streaming response")
    status, received, ttfb = single.get_timed(single.non_routed + path)
    assert status == 200
    assert received == int(path.split("/")[2])
    if fast:
        assert ttfb < FAST, f"first byte after {ttfb:.2f}s: response was buffered"
    else:
        assert ttfb >= BUFFERED, f"first byte after {ttfb:.2f}s: response was streamed"
    assert (_count(single, "Streaming response") - before == 1) == streamed


@pytest.mark.slow
@pytest.mark.timeout(300)
@pytest.mark.parametrize("size", [3 * MIB, CAP + 4 * MIB])
def test_issue_2409_non_routed_download_above_cap_succeeds(single, size):
    status, received, _ = single.get_timed(f"{single.non_routed}/download/{size}")
    assert status == 200
    assert received == size


# --- buffer slots (AC7) --------------------------------------------------------------------------


@pytest.mark.slow
@pytest.mark.timeout(300)
def test_issue_2409_buffer_slot_busy_released_and_aborted(slots):
    body = payload(3 * MIB)
    request = (b"POST http://api.anthropic.com/v1/messages HTTP/1.1\r\nHost: api.anthropic.com\r\n"
               b"content-type: application/json\r\ncontent-length: %d\r\n\r\n" % len(body))
    slots.litellm.hits.clear()
    held = socket.create_connection(("127.0.0.1", slots.port), timeout=60)
    held.sendall(request + body[:1_500_000])
    time.sleep(0.5)
    start = time.time()
    status, out = slots.post(ROUTED, payload(3 * MIB))
    assert status == 503 and json.loads(out)["code"] == "buffer_capacity"
    assert 0.8 <= time.time() - start < 5
    held.sendall(body[1_500_000:])
    assert held.recv(4096).startswith(b"HTTP/1.1 200")
    held.close()
    assert slots.post(ROUTED, payload(3 * MIB))[0] == 200  # slot released after completion
    aborted = socket.create_connection(("127.0.0.1", slots.port), timeout=60)
    aborted.sendall(request + body[:1_500_000])
    time.sleep(0.5)
    aborted.close()
    time.sleep(0.5)
    assert slots.post(ROUTED, payload(3 * MIB))[0] == 200  # slot released through error()
    assert {h["model"] for h in slots.litellm.hits} == {ALIAS}


# --- cheap, always-on guards (AC8) ---------------------------------------------------------------


def test_issue_2409_pin_and_shipped_options_are_what_the_test_runs():
    assert re.fullmatch(r"\d+\.\d+\.\d+", pinned_mitmproxy_version())
    options = shipped_mitmdump_options(PROXY_DIR / "entrypoint.sh", CAP)
    assert f"stream_large_bodies={CAP}" in options
    assert not any(o.startswith("body_size_limit") for o in options)
