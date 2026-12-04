"""Issue #2391: real `claude-docker` launcher run against a fake `docker` shim on PATH.

The shim records every call, rejects duplicate `--name`s like the real daemon, marks the
sidecar ready, and keeps a foreground agent "running" until it is `docker rm -f`'d.
"""

import os
import signal
import stat
import subprocess
import time
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "docker" / "claude-docker"

SHIM = r'''#!/usr/bin/env python3
import os, sys, time
d = os.environ["FAKE_DOCKER_DIR"]
argv = sys.argv[1:]
with open(os.path.join(d, "calls.log"), "a") as f:
    f.write("\t".join(argv) + "\n")
names_path = os.path.join(d, "names")

def names():
    try:
        return set(open(names_path).read().split())
    except FileNotFoundError:
        return set()

def save(s):
    open(names_path, "w").write("\n".join(sorted(s)))

def opt(flag):
    return argv[argv.index(flag) + 1] if flag in argv else None

cmd = argv[0] if argv else ""
if cmd == "image":
    sys.exit(0)
if cmd == "inspect":
    print("true"); sys.exit(0)
if cmd == "rm":
    s = names()
    for a in argv[1:]:
        s.discard(a)
    save(s)
    sys.exit(0)
if cmd == "run":
    name = opt("--name")
    if name is None:          # host-IP probe
        sys.exit(0)
    s = names()
    if name in s:
        sys.stderr.write("docker: Error response from daemon: Conflict. The container name is already in use\n")
        sys.exit(125)
    s.add(name); save(s)
    if "-d" in argv:
        for i, a in enumerate(argv):
            if a == "-v" and argv[i + 1].endswith(":/var/lib/mitmproxy"):
                open(os.path.join(argv[i + 1].split(":")[0], ".ready"), "w").close()
        print("fakeid"); sys.exit(0)
    if os.environ.get("FAKE_AGENT_EXIT_FAST"):
        s = names(); s.discard(name); save(s); sys.exit(0)
    while name in names():
        time.sleep(0.2)
    sys.exit(137)
sys.exit(0)
'''


@pytest.fixture
def env(tmp_path):
    bindir = tmp_path / "bin"
    bindir.mkdir()
    shim = bindir / "docker"
    shim.write_text(SHIM)
    shim.chmod(shim.stat().st_mode | stat.S_IEXEC)
    state = tmp_path / "state"
    state.mkdir()
    home = tmp_path / "home"
    (home / ".claude").mkdir(parents=True)
    (home / ".claude" / "settings.json").write_text("{}")
    ws = tmp_path / "ws"
    ws.mkdir()
    e = {
        "PATH": f"{bindir}:{os.environ['PATH']}",
        "HOME": str(home),
        "FAKE_DOCKER_DIR": str(state),
        "CLAUDE_DOCKER_PROXY_IMAGE": "claude-proxy:local",
        "CLAUDE_DOCKER_SESSION_ID": "sess-2391",
        "TMPDIR": str(tmp_path),
    }
    return e, state, ws


def _calls(state):
    p = state / "calls.log"
    return [line.split("\t") for line in p.read_text().splitlines()] if p.exists() else []


def _sidecar_run(state):
    return next(c for c in _calls(state) if c[:2] == ["run", "-d"])


def _agent_run(state):
    return next(c for c in _calls(state) if c[0] == "run" and "-d" not in c and "--name" in c)


def _opt(argv, flag):
    return argv[argv.index(flag) + 1]


def _launch(env, ws, **extra):
    e, state, _ = env
    return subprocess.Popen(
        ["bash", str(SCRIPT), "--version"], cwd=ws, env={**e, **extra},
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        start_new_session=False,
    )


def _wait(pred, timeout=15.0):
    end = time.time() + timeout
    while time.time() < end:
        if pred():
            return True
        time.sleep(0.1)
    return False


def test_sidecar_flags_and_labels(env):
    e, state, ws = env
    p = _launch(env, ws, FAKE_AGENT_EXIT_FAST="1")
    assert p.wait(timeout=30) == 0
    run = _sidecar_run(state)
    assert "--rm" in run
    labels = [run[i + 1] for i, a in enumerate(run) if a == "--label"]
    assert "cc-webui-role=proxy-sidecar" in labels
    assert "cc-webui-proxy-session-id=sess-2391" in labels
    assert not any(label.startswith("cc-webui-session-id=") for label in labels)
    # The agent keeps ITS label key; the sidecar must not take it.
    assert "cc-webui-session-id=sess-2391" in _agent_run(state)


def test_normal_exit_trap_removes_sidecar_and_watcher_stops(env):
    e, state, ws = env
    p = _launch(env, ws, FAKE_AGENT_EXIT_FAST="1")
    assert p.wait(timeout=30) == 0
    sidecar = _opt(_sidecar_run(state), "--name")
    assert ["rm", "-f", sidecar] in _calls(state)
    # Watcher was killed by the trap: it must not issue its own `rm -f <agent> <proxy>` later.
    time.sleep(3)
    assert not any(c[:2] == ["rm", "-f"] and len(c) == 4 for c in _calls(state))


def test_names_unique_even_with_leftovers(env):
    e, state, ws = env
    names = []
    for _ in range(2):
        p = _launch(env, ws, FAKE_AGENT_EXIT_FAST="1")
        assert p.wait(timeout=30) == 0
    for c in _calls(state):
        if c[0] == "run" and "--name" in c:
            names.append(_opt(c, "--name"))
    assert len(names) == 4 and len(set(names)) == 4
    import re
    proxies = [n for n in names if n.startswith("claude-proxy-")]
    assert all(re.fullmatch(r"claude-proxy-\d+-[0-9a-f]{8}", n) for n in proxies)
    assert all(re.fullmatch(r"claude-code-\d+-[0-9a-f]{8}", n) for n in names if n.startswith("claude-code-"))


def test_leftover_with_same_pid_name_does_not_block_launch(env):
    """AC6: a legacy `claude-proxy-<pid>` leftover must not collide with the new unique name."""
    e, state, ws = env
    (state / "names").write_text("\n".join(f"claude-proxy-{n}" for n in range(1, 2000)))
    p = _launch(env, ws, FAKE_AGENT_EXIT_FAST="1")
    assert p.wait(timeout=30) == 0


def test_sigkill_launcher_watcher_removes_agent_and_sidecar(env):
    e, state, ws = env
    p = _launch(env, ws)
    assert _wait(lambda: any(c[0] == "run" and "-d" not in c and "--name" in c for c in _calls(state)))
    agent = _opt(_agent_run(state), "--name")
    sidecar = _opt(_sidecar_run(state), "--name")
    os.kill(p.pid, signal.SIGKILL)  # single-pid kill: the EXIT trap cannot run
    p.wait(timeout=5)
    assert _wait(lambda: ["rm", "-f", agent, sidecar] in _calls(state), timeout=10)
    assert (state / "names").read_text().split() == []
    # cleanup: nothing should linger (the shim's agent loop exits once its name is removed)
    _wait(lambda: subprocess.run(["pgrep", "-f", str(state)], capture_output=True).returncode != 0, 5)
