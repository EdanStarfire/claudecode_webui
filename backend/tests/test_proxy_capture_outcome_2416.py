"""Issue #2416: outcome tests for the Docker proxy's traffic capture and output, on a REAL mitmproxy.

Same harness idea as ``test_proxy_mitmproxy_outcome_2409.py``: ``mitmdump`` runs as a subprocess on
the version pinned in ``backend/docker/proxy/Dockerfile`` (via ``uv run --python 3.13``), with the
``--set`` options parsed from the shipped ``entrypoint.sh`` and the shipped ``addon.py`` loaded.
Stub upstream and WebUI servers serve known secrets. Asserts:

* capture off (default): no capture file, and mitmdump's stdout carries no header values and no
  query string (with the legacy ``-v`` as a negative control proving the harness sees the leak);
* capture on: headers / URL query / bodies (plain and gzip) / Set-Cookie are redacted, no secret
  value appears anywhere in the file or in any log, and the size cap holds with whole-flow records;
* entrypoint argument assembly (static + the extracted capture block run in bash).

Skips without ``uv`` / network; FAILS when ``PROXY_E2E_REQUIRED=1``.
"""

from __future__ import annotations

import gzip
import http.client
import json
import os
import re
import shutil
import socket
import subprocess
import tempfile
import textwrap
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

PROXY_DIR = Path(__file__).parents[1] / "docker" / "proxy"
ADDON = Path(os.environ.get("PROXY_E2E_ADDON") or PROXY_DIR / "addon.py")
ENTRYPOINT = Path(os.environ.get("PROXY_E2E_ENTRYPOINT") or PROXY_DIR / "entrypoint.sh")
REQUIRED = os.environ.get("PROXY_E2E_REQUIRED") == "1"
CAP = 8 * 1024 * 1024

BEARER = "SECRETBEARER-abc123XYZ"
QUERY = "QUERYSECRET-9f8e7d6c"
GENERIC = "GENSECRET-body-77aa"
VKEY = "VKEY-secret-5566bb"
SESSION_TOKEN = "SESSIONTOKEN-ee99"
CLIENT_AUTH = "CLIENTAUTH-1111aaaa"
CLIENT_KEY = "CLIENTKEY-2222bbbb"
CLIENT_COOKIE = "CLIENTCOOKIE-3333cccc"
SET_COOKIE = "SETCOOKIE-4444dddd"
CLIENT_BODY_SECRET = "BODYONLYSECRET-5555"  # known to the proxy (a record) AND typed by the client
ALL_SECRET_VALUES = [BEARER, QUERY, GENERIC, VKEY, SESSION_TOKEN, CLIENT_AUTH, CLIENT_KEY,
                     CLIENT_COOKIE, SET_COOKIE]

RECORDS = [
    {"placeholder": "PH_BEARER", "name": "bear", "type": "bearer", "value": BEARER,
     "target_hosts": ["127.0.0.1"]},
    {"placeholder": "PH_Q", "name": "qkey", "type": "api_key", "value": QUERY,
     "injection": {"location": "query_param"}, "target_hosts": ["127.0.0.1"]},
    {"placeholder": "PH_G", "name": "gen", "type": "generic", "value": GENERIC,
     "target_hosts": ["127.0.0.1"]},
    {"placeholder": "PH_B", "name": "bodyonly", "type": "generic", "value": CLIENT_BODY_SECRET,
     "target_hosts": ["127.0.0.1"]},
]


def pinned_mitmproxy_version() -> str:
    match = re.search(r"mitmproxy==(\d+\.\d+\.\d+)", (PROXY_DIR / "Dockerfile").read_text())
    assert match, "backend/docker/proxy/Dockerfile must pin mitmproxy==X.Y.Z"
    return match.group(1)


def _uv_cmd(uv: str, *tail: str) -> list[str]:
    return [uv, "run", "--no-project", "--python", "3.13",
            "--with", f"mitmproxy=={pinned_mitmproxy_version()}", "--with", "httpx", *tail]


def shipped_options(entrypoint: Path) -> list[str]:
    """`--set k=v` pairs of the mitmdump invocation (no capture options: those come separately)."""
    text = entrypoint.read_text()
    start = text.index("mitmdump --mode transparent")
    block = text[start:text.index("MITM_PID=$!", start)]
    out: list[str] = []
    for key, value in re.findall(r"--set\s+(\w+)=(\S+?)\s*(?:\\\n|$)", block):
        if key == "confdir":
            continue
        out += ["--set", f"{key}={value.strip(chr(34)).replace('$ROUTED_MAX_BODY_BYTES', str(CAP))}"]
    return out


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class _Echo(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def _reply(self):
        length = int(self.headers.get("content-length", 0))
        body = self.rfile.read(length) if length else b""
        if self.headers.get("content-encoding") == "gzip":
            body = gzip.decompress(body)
        out = json.dumps({"echo": body.decode(errors="replace"), "path": self.path}).encode()
        if self.path.startswith("/v1/x"):  # hosts with records scrub streamed bodies in place
            out = b'{"ok":true}'  # (existing behavior: the length would change), so no echo here
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("set-cookie", f"session={SET_COOKIE}; HttpOnly")
        self.send_header("set-cookie", "second=SETCOOKIE2-6666eeee")
        if self.path.startswith("/gz"):
            out = gzip.compress(json.dumps({"leak": VKEY, "also": CLIENT_BODY_SECRET}).encode())
            self.send_header("content-encoding", "gzip")
        self.send_header("content-length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def do_GET(self):
        self._reply()

    def do_POST(self):
        self._reply()


def _webui_handler(secrets: list[dict]):
    class Webui(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            if self.path.endswith("/secrets/resolve"):
                data = {"secrets": secrets}
            else:
                data = {"hostname_rewrites": {}, "virtual_key": VKEY, "model_map": {},
                        "default_model": None, "passthrough_models": [], "version": 1}
            body = json.dumps(data).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    return Webui


class CaptureStack:
    """mitmdump + shipped addon + stub WebUI + stub echo upstream."""

    def __init__(self, uv: str, workdir: Path, *, capture: bool = False, cap_bytes: int = 0,
                 legacy_verbose: bool = False):
        self.workdir = workdir
        self.logdir = workdir / "logs"
        self.logdir.mkdir()
        self.capture_path = self.logdir / "mitm.flows"
        self._servers = []
        self.upstream = self._serve(_Echo)
        webui = self._serve(_webui_handler(RECORDS))
        (workdir / "tok").write_text(SESSION_TOKEN)
        (workdir / "sid").write_text("S")
        (workdir / "allow.json").write_text(json.dumps({"domains": ["127.0.0.1", "localhost"]}))
        (workdir / "wrap.py").write_text(textwrap.dedent(f"""
            import importlib.util, os
            os.environ['WEBUI_BASE_URL'] = 'http://127.0.0.1:{webui.server_address[1]}'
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
        options = shipped_options(ENTRYPOINT)
        if legacy_verbose:  # the pre-#2416 invocation: -v (flow_detail 2 + debug) and no flow_detail=0
            pairs = list(zip(options[::2], options[1::2], strict=True))
            options = [x for a, b in pairs if b != "flow_detail=0" for x in (a, b)] + ["-v"]
        if capture:
            options += ["--set", f"proxy_capture_file={self.capture_path}",
                        "--set", f"proxy_capture_max_bytes={cap_bytes or 33554432}"]
        self.port = _free_port()
        self.log_path = workdir / "mitm.log"
        self._log = self.log_path.open("w")
        self.proc = subprocess.Popen(
            _uv_cmd(uv, "mitmdump", "--listen-host", "127.0.0.1", "--listen-port", str(self.port),
                    "--set", f"confdir={workdir / 'conf'}", "-s", str(workdir / "wrap.py"), *options),
            env=dict(os.environ, PYTHONUNBUFFERED="1", PROXY_ROUTED_MAX_BODY_BYTES=str(CAP)),
            stdout=self._log, stderr=subprocess.STDOUT)
        try:
            self._wait_ready()
        except BaseException:
            self.close()
            raise

    def _serve(self, handler):
        srv = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self._servers.append(srv)
        return srv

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
        for srv in self._servers:
            srv.shutdown()

    def all_log_text(self) -> str:
        parts = [self.log_text()]
        for f in self.logdir.glob("*.log"):
            parts.append(f.read_text(errors="replace"))
        return "\n".join(parts)

    def request(self, method: str, path: str, *, headers: dict | None = None, body: bytes = b"",
                host: str = "127.0.0.1"):
        url = f"http://{host}:{self.upstream.server_address[1]}{path}"
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=60)
        hdrs = {"Host": url.split("/")[2], **(headers or {})}
        if body:
            hdrs.setdefault("content-length", str(len(body)))
        conn.request(method, url, body=body or None, headers=hdrs)
        response = conn.getresponse()
        return response.status, response.read()

    def drive(self):
        """The mixed traffic every scenario uses.

        127.0.0.1 has secret records, so the addon streams its bodies through a scrub filter
        (bodies are then absent from a capture). ``localhost`` has none: its bodies are buffered
        and captured, which is where body redaction is exercised.
        """
        hdrs = {"Authorization": f"Bearer {CLIENT_AUTH}", "x-api-key": CLIENT_KEY,
                "Cookie": f"s={CLIENT_COOKIE}", "X-Custom": "PH_BEARER",
                "content-type": "application/json"}
        typed = json.dumps({"typed": CLIENT_BODY_SECRET, "vkey": VKEY, "t": GENERIC}).encode()
        assert self.request("POST", "/v1/x?api_key=PH_Q&plain=1", headers=hdrs, body=typed)[0] == 200
        hdrs.pop("X-Custom")
        assert self.request("POST", f"/v1/y?token={QUERY}&z={QUERY}&plain=1", headers=hdrs, body=typed,
                            host="localhost")[0] == 200
        assert self.request("GET", "/gz", headers={"Authorization": f"Bearer {BEARER}"},
                            host="localhost")[0] == 200
        gz = gzip.compress(json.dumps({"s": BEARER, "t": GENERIC}).encode())
        assert self.request("POST", "/gzreq", headers={"content-encoding": "gzip",
                            "content-type": "application/json"}, body=gz, host="localhost")[0] == 200


READER = """
import json, sys
from mitmproxy.io import FlowReader
out = []
with open(sys.argv[1], 'rb') as fh:
    for f in FlowReader(fh).stream():
        out.append({
            'url': f.request.url,
            'req_headers': [[k, v] for k, v in f.request.headers.fields_as_str()] if hasattr(f.request.headers, 'fields_as_str') else [[k.decode(), v.decode('utf-8', 'replace')] for k, v in f.request.headers.fields],
            'res_headers': [[k.decode(), v.decode('utf-8', 'replace')] for k, v in f.response.headers.fields] if f.response else [],
            'req_body': (f.request.get_content(strict=False) or b'').decode('utf-8', 'replace'),
            'res_body': (f.response.get_content(strict=False) or b'').decode('utf-8', 'replace') if f.response else '',
        })
print(json.dumps(out))
"""


def read_flows(uv: str, workdir: Path, path: Path) -> list[dict]:
    script = workdir / "reader.py"
    script.write_text(READER)
    done = subprocess.run(_uv_cmd(uv, "python", str(script), str(path)), capture_output=True,
                          text=True, timeout=120)
    assert done.returncode == 0, done.stderr[-1500:]
    return json.loads(done.stdout)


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
def make_stack(uv_bin, tmp_path):
    stacks = []

    def factory(**kw):
        stack = CaptureStack(uv_bin, Path(tempfile.mkdtemp(dir=tmp_path)), **kw)
        stacks.append(stack)
        return stack

    yield factory
    for s in stacks:
        s.close()


def _wait_flows(stack, timeout: float = 20.0):
    """Wait until the capture file is non-empty and has stopped growing (each response flushes)."""
    deadline, last, stable = time.time() + timeout, -1, 0
    while time.time() < deadline and stable < 5:
        size = stack.capture_path.stat().st_size if stack.capture_path.exists() else 0
        stable = stable + 1 if (size == last and size > 0) else 0
        last = size
        time.sleep(0.1)


def _assert_no_secrets(data: bytes | str, where: str):
    raw = data if isinstance(data, bytes) else data.encode()
    for secret in ALL_SECRET_VALUES + [CLIENT_BODY_SECRET, "SETCOOKIE2-6666eeee"]:
        assert secret.encode() not in raw, f"{secret} found in {where}"


# --- capture off (default) ----------------------------------------------------------------------


@pytest.mark.slow
@pytest.mark.timeout(400)
def test_issue_2416_capture_off_no_file_and_quiet_stdout(make_stack):
    stack = make_stack()
    stack.drive()
    assert not stack.capture_path.exists()
    out = stack.log_text()
    for needle in ("Authorization", "authorization", "x-api-key", "Cookie", "Set-Cookie",
                   "api_key=", "plain=1", "?"):
        assert needle not in out, f"{needle!r} leaked into mitmdump output:\n{out[-1500:]}"
    _assert_no_secrets(stack.all_log_text(), "stdout / log files")
    assert re.search(r"ALLOW .* -> 127\.0\.0\.1/v1/x \[cred:", out), out[-1500:]
    assert re.search(r"ALLOW .* -> localhost/v1/y$", out, re.M), out[-1500:]
    access = [json.loads(line) for line in (stack.logdir / "access.log").read_text().splitlines()]
    http_lines = [e for e in access if e.get("source", "http") == "http"]  # issue #1464: v2 stream
    assert http_lines and all("?" not in e["path"] for e in http_lines)
    assert any(e.get("source") == "routing" and e.get("event") == "startup" for e in access)


@pytest.mark.slow
@pytest.mark.timeout(400)
def test_issue_2416_negative_control_legacy_dash_v_leaks(make_stack):
    """The same traffic with the pre-#2416 `-v` shows headers and the injected query secret."""
    stack = make_stack(legacy_verbose=True)
    stack.drive()
    out = stack.log_text()
    assert "authorization" in out.lower()
    assert CLIENT_AUTH in out
    assert QUERY in out


# --- capture on ----------------------------------------------------------------------------------


@pytest.mark.slow
@pytest.mark.timeout(400)
def test_issue_2416_capture_redacts_headers_url_bodies(make_stack, uv_bin):
    stack = make_stack(capture=True)
    stack.drive()
    _wait_flows(stack)
    raw = stack.capture_path.read_bytes()
    assert raw, "capture file is empty"
    _assert_no_secrets(raw, "mitm.flows")
    _assert_no_secrets(stack.all_log_text(), "stdout / log files")
    flows = read_flows(uv_bin, stack.workdir, stack.capture_path)
    assert len(flows) == 4
    first = flows[0]
    req = {k.lower(): v for k, v in first["req_headers"]}
    assert req["authorization"] == "[REDACTED]"
    assert req["x-api-key"] == "[REDACTED]"
    assert req["cookie"] == "[REDACTED]"
    assert "api_key=%5BREDACTED%5D" in first["url"] or "api_key=[REDACTED" in first["url"]
    cookies = [v for k, v in first["res_headers"] if k.lower() == "set-cookie"]
    assert cookies == ["[REDACTED]", "[REDACTED]"]
    buffered = flows[1]  # localhost: no records, body buffered, URL carries a known secret
    assert "[REDACTED:bodyonly]" in buffered["req_body"]
    assert "[REDACTED:key]" in buffered["req_body"]
    assert "token=[REDACTED]" in buffered["url"]  # credential-looking query name
    assert "z=[REDACTED:qkey]" in buffered["url"]  # known value under an innocuous name
    assert "[REDACTED" in buffered["res_body"]  # the echoed request body
    assert "[REDACTED:key]" in flows[2]["res_body"]  # gzip response, decoded then redacted
    _assert_no_secrets(json.dumps(flows), "decoded flows")  # incl. the compressed bodies
    assert "[REDACTED:bear]" in flows[3]["req_body"]  # gzip request body


@pytest.mark.slow
@pytest.mark.timeout(400)
def test_issue_2416_capture_cap_whole_flows_only(make_stack, uv_bin):
    cap = 9000
    stack = make_stack(capture=True, cap_bytes=cap)
    for i in range(10):
        status, _ = stack.request("POST", f"/v1/c{i}", body=b"x" * 2000)
        assert status == 200  # traffic is never affected by the cap
    time.sleep(1.0)  # the cap makes later flows no-ops: nothing to poll for
    assert stack.capture_path.stat().st_size <= cap
    flows = read_flows(uv_bin, stack.workdir, stack.capture_path)  # parses: no partial record
    assert 0 < len(flows) < 10
    assert "capture cap reached" in (stack.logdir / "diag.log").read_text()


@pytest.mark.slow
@pytest.mark.timeout(400)
def test_issue_2416_addon_loads_when_log_dir_unwritable(tmp_path):
    """Guarded opens: a log the uid cannot open degrades to no log instead of crashing import."""
    code = textwrap.dedent(f"""
        import importlib.util, sys, types
        from pathlib import Path
        spec = importlib.util.spec_from_file_location('a', {str(ADDON)!r})
        m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(m)
        d = Path({str(tmp_path)!r}) / 'ro'
        d.mkdir()
        (d / 'access.log').mkdir()  # opening a directory for append raises OSError
        m.LOG_DIR = str(d)
        addon = m.ProxyAddon()
        assert addon._log_file is None and addon._socks5_log_file is not None
        print('ok')
    """)
    done = subprocess.run(_uv_cmd(shutil.which("uv") or "uv", "python", "-c", code),
                          capture_output=True, text=True, timeout=280)
    if done.returncode != 0 and not REQUIRED and "No solution" in done.stderr:
        pytest.skip("uv unavailable")
    assert done.stdout.strip() == "ok", done.stderr[-1500:]


# --- entrypoint argument assembly (no Docker) ----------------------------------------------------


def test_issue_2416_entrypoint_has_no_dash_v_w_and_sets_flow_detail_zero():
    text = ENTRYPOINT.read_text()
    start = text.index("mitmdump --mode transparent")
    block = text[start:text.index("MITM_PID=$!", start)]
    assert " -w " not in block and "-w $" not in text.replace("`", "")
    assert not re.search(r"\s-v(\s|\\)", block)
    assert "--set flow_detail=0" in block


def _run_capture_block(tmp_path, env: dict) -> tuple[str, Path]:
    text = ENTRYPOINT.read_text()
    block = text[text.index("# BEGIN capture-args"):text.index("# END capture-args")]
    logdir = tmp_path / "log"
    logdir.mkdir(exist_ok=True)
    script = f'chown() {{ :; }}\nLOG_DIR={logdir}\nMITM_EXTRA_ARGS=""\n{block}\necho "$MITM_EXTRA_ARGS"\n'
    done = subprocess.run(["bash", "-c", script], capture_output=True, text=True,
                          env={"PATH": os.environ["PATH"], **env})
    assert done.returncode == 0, done.stderr
    return done.stdout.strip(), logdir


def test_issue_2416_capture_block_off_removes_stale_file(tmp_path):
    (tmp_path / "log").mkdir()
    (tmp_path / "log" / "mitm.flows").write_bytes(b"stale")
    args, logdir = _run_capture_block(tmp_path, {})
    assert args == ""
    assert not (logdir / "mitm.flows").exists()


@pytest.mark.parametrize("value,expected", [
    (None, "33554432"), ("1000", "1000"), ("abc", "33554432"), ("0", "33554432"),
])
def test_issue_2416_capture_block_on(tmp_path, value, expected):
    env = {"PROXY_CAPTURE_FLOWS": "1"}
    if value is not None:
        env["PROXY_CAPTURE_MAX_BYTES"] = value
    args, logdir = _run_capture_block(tmp_path, env)
    assert f"--set proxy_capture_file={logdir}/mitm.flows" in args
    assert f"--set proxy_capture_max_bytes={expected}" in args
    assert (logdir / "mitm.flows").stat().st_mode & 0o777 == 0o644


def test_issue_2416_capture_flag_not_enabled_by_other_values(tmp_path):
    args, _ = _run_capture_block(tmp_path, {"PROXY_CAPTURE_FLOWS": "true"})
    assert args == ""
