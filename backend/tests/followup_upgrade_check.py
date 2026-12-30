"""TEST-ONLY in-place upgrade check for the follow-up files (issue #2676). Not collected by pytest.

The previous release (the commit before the turn/run records of #2670; default ``ef4906c0``) writes the follow-up files, then THIS build
starts on the same data directory:

    git worktree add --detach /tmp/fh_old_tree ef4906c0
    uv run python backend/tests/followup_upgrade_check.py run --old-tree /tmp/fh_old_tree --data-dir test_data_fh_upgrade
    git worktree remove --force /tmp/fh_old_tree

``run`` = ``generate`` (old Backend with the mock SDK, real REST: sessions with turns, follow-ups in every state, a reply that ran a
turn, a reply with mark done, a reset, a snooze; then two agent-written items are added to the files by hand, because the mock SDK
cannot call the agent tools) + ``verify`` (this build on the same directory). ``verify`` checks that every item and every history entry
survives unchanged, that new fields only add information, and that a history entry got a turn only where its time lies inside exactly
one turn of the CURRENT run (nothing is guessed: entries of a run before a reset stay without a turn). Exit code 1 on any difference.
"""

from __future__ import annotations

import argparse
import json
import os
import signal
import subprocess
import sys
import time
import uuid
from datetime import datetime
from pathlib import Path

import httpx

REPO = Path(__file__).resolve().parents[2]
TOKEN = "upgrade-check-token"
KEEP_FIELDS = ("what", "who", "why", "due", "direction", "status", "source", "created_at", "closed_at", "closed_by", "close_reason", "close_sent")


def start_backend(tree: Path, data_dir: Path, port: int, log: Path) -> subprocess.Popen:
    env = {**os.environ, "PYTHONPATH": str(tree), "PYTHONUNBUFFERED": "1",
           # headless host: no native keyring prompt (the same values the Playwright config uses)
           "PYTHON_KEYRING_BACKEND": os.environ.get("PYTHON_KEYRING_BACKEND", "keyring.backends.fail.Keyring"),
           "CC_WEBUI_KEYRING_PASSWORD": os.environ.get("CC_WEBUI_KEYRING_PASSWORD", "e2e-test-password")}
    cmd = [sys.executable, "-m", "backend.main", "--host", "127.0.0.1", "--port", str(port), "--token", TOKEN, "--data-dir", str(data_dir),
           "--mock-sdk", "--fixtures-dir", str(tree / "backend" / "tests" / "fixtures")]
    proc = subprocess.Popen(cmd, cwd=tree, env=env, stdout=open(log, "wb"), stderr=subprocess.STDOUT)  # noqa: SIM115
    deadline = time.time() + 90
    while time.time() < deadline:
        try:
            if httpx.get(f"http://127.0.0.1:{port}/ready", headers={"Authorization": f"Bearer {TOKEN}"}, timeout=2).status_code == 200:
                return proc
        except httpx.HTTPError:
            pass
        if proc.poll() is not None:
            raise SystemExit(f"Backend exited early, see {log}")
        time.sleep(0.5)
    proc.terminate()
    raise SystemExit("Backend did not become ready")


def stop(proc: subprocess.Popen) -> None:
    proc.send_signal(signal.SIGTERM)  # by PID, never by name
    try:
        proc.wait(timeout=30)
    except subprocess.TimeoutExpired:
        proc.kill()


def client(port: int) -> httpx.Client:
    return httpx.Client(base_url=f"http://127.0.0.1:{port}", headers={"Authorization": f"Bearer {TOKEN}"}, timeout=30)


def wait(cond, what: str, seconds: float = 30.0):
    end = time.time() + seconds
    while time.time() < end:
        got = cond()
        if got:
            return got
        time.sleep(0.3)
    raise SystemExit(f"timed out waiting for {what}")


def session_turns(c: httpx.Client, sid: str) -> dict:
    return c.get(f"/api/sessions/{sid}/turns", params={"limit": 50}).json()


def generate(old_tree: Path, data_dir: Path, port: int) -> dict:
    if data_dir.exists() and any(data_dir.iterdir()):
        raise SystemExit(f"{data_dir} is not empty")
    data_dir.mkdir(parents=True, exist_ok=True)
    proc = start_backend(old_tree, data_dir, port, data_dir / "upgrade_old.log")
    try:
        with client(port) as c:
            pid = c.post("/api/projects", json={"name": "Upgrade", "working_directory": "/tmp/e2e"}).json()["project"]["project_id"]

            def session(name="multi_turn") -> str:
                sid = c.post("/api/sessions", json={"project_id": pid, "name": name, "working_directory": "/tmp/e2e"}).json()["session_id"]
                c.post(f"/api/sessions/{sid}/start")
                return sid

            def turn(sid: str, text: str, n: int) -> None:
                c.post(f"/api/sessions/{sid}/messages", json={"message": text})
                wait(lambda: session_turns(c, sid).get("total_turns", 0) >= n and not c.get(f"/api/sessions/{sid}").json().get("session", {}).get("is_processing"),
                     f"turn {n} of {sid[:8]}")

            def fu(sid: str, what: str, **kw) -> str:
                r = c.post(f"/api/sessions/{sid}/followups", json={"what": what, **kw})
                assert r.status_code == 200, r.text
                return r.json()["followup"]["followup_id"]

            a, b, e = session(), session(), session()
            for sid in (a, b, e):
                turn(sid, "first message", 1)
            # A: items in every state, a reply that ran turn 2
            fu(a, "Open item with a why", why="Because of the plan")
            f_done = fu(a, "Item the owner closes")
            f_ign = fu(a, "Item the owner ignores")
            f_snz = fu(a, "Snoozed item", direction="others", who="Maya Chen", due=time.strftime("%Y-%m-%d", time.localtime(time.time() + 5 * 86400)))
            f_rep = fu(a, "Item with a reply")
            c.post(f"/api/sessions/{a}/followups/{f_done}/done", json={"reason": "Done by the owner"})
            c.post(f"/api/sessions/{a}/followups/{f_ign}/ignore", json={"reason": "Not needed"})
            c.post(f"/api/sessions/{a}/followups/{f_snz}/snooze", json={"until": time.strftime("%Y-%m-%d", time.localtime(time.time() + 3 * 86400))})
            c.post(f"/api/sessions/{a}/followups/{f_rep}/reply", json={"text": "Please go ahead"})
            wait(lambda: session_turns(c, a).get("total_turns", 0) >= 2, "reply turn")
            time.sleep(2)
            # B: reply with mark done, then a reset (the entries before the reset belong to a run that is gone from the current turns)
            f_rd = fu(b, "Reply and mark done")
            c.post(f"/api/sessions/{b}/followups/{f_rd}/reply", json={"text": "Done, thanks", "mark_done": True})
            wait(lambda: session_turns(c, b).get("total_turns", 0) >= 2, "reply turn B")
            time.sleep(2)
            f_pre = fu(b, "Open item that outlives a reset")
            c.post(f"/api/sessions/{b}/reset")
            time.sleep(4)
            turn(b, "first message after the reset", 1)
            fu(b, "Created after the reset")
            # E: a plain item that never changes
            fu(e, "Untouched owner item")
            time.sleep(1)
            snapshot = take_snapshot(c)
        stop(proc)
        proc = None
    finally:
        if proc is not None:
            stop(proc)
    # two agent-written items (what the agent tools write), added to the stopped files
    sdir = data_dir / "sessions" / a
    doc = json.loads((sdir / "followups.json").read_text())
    now = time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime())
    agent = {
        "followup_id": str(uuid.uuid4()), "direction": "others", "who": "Priya Nair", "what": "Agent item with notes", "why": "Waiting on a key",
        "due": time.strftime("%Y-%m-%d", time.localtime(time.time() + 2 * 86400)), "status": "open", "source": "agent", "closed_by": None, "close_reason": None,
        "close_sent": False, "created_at": now, "updated_at": now, "closed_at": None, "agent_updated": True, "revision": 2,
        "history": [{"at": now, "actor": "agent", "from": "open", "to": "open", "reason": "Priya moved the date", "update": True}],
    }
    closed = {**agent, "followup_id": str(uuid.uuid4()), "what": "Agent item closed by the agent", "status": "done", "closed_by": "agent", "closed_at": now,
              "close_reason": "Verified", "agent_updated": False, "history": [{"at": now, "actor": "agent", "from": "open", "to": "done", "reason": "Verified"}]}
    doc["items"] += [agent, closed]
    (sdir / "followups.json").write_text(json.dumps(doc, indent=2, sort_keys=True))
    snapshot["sessions"][a]["items"].update({agent["followup_id"]: agent, closed["followup_id"]: closed})
    snapshot["names"] = {"reset_session": b, "reply_session": a, "plain_session": e, "pre_reset_item": f_pre}
    (data_dir / "upgrade_before.json").write_text(json.dumps(snapshot, indent=2))
    n = sum(len(s["items"]) for s in snapshot["sessions"].values())
    print(f"generated with the old build: {len(snapshot['sessions'])} sessions, {n} follow-ups")
    return snapshot


def take_snapshot(c: httpx.Client) -> dict:
    sessions: dict[str, dict] = {}
    for s in c.get("/api/sessions").json()["sessions"]:
        sid = s["session_id"]
        sessions[sid] = {"items": {}, "turns": session_turns(c, sid)}
    for it in c.get("/api/followups").json()["followups"]:
        sessions.setdefault(it["session_id"], {"items": {}, "turns": {}})["items"][it["followup_id"]] = it
    for sid, s in sessions.items():
        for r in c.get(f"/api/sessions/{sid}/followups/closed").json().get("followups", []):
            s["items"][r["followup_id"]] = r
        for fid, it in list(s["items"].items()):
            it["history"] = c.get(f"/api/sessions/{sid}/followups/{fid}/history").json()["history"]
    return {"sessions": {k: v for k, v in sessions.items() if v["items"]}}


def verify(data_dir: Path, port: int) -> int:
    before = json.loads((data_dir / "upgrade_before.json").read_text())
    proc = start_backend(REPO, data_dir, port, data_dir / "upgrade_new.log")
    bad: list[str] = []
    try:
        with client(port) as c:
            # the one-time backfill places what it can; wait until it ran for every item
            def settled() -> bool:
                items = c.get("/api/followups").json()["followups"]
                return all(i.get("turn_backfill") for i in items)

            wait(settled, "the turn backfill", 90)
            after = take_snapshot(c)
            placed = unplaced = 0
            rows = []
            for sid, s in before["sessions"].items():
                for fid, old in s["items"].items():
                    new = after["sessions"].get(sid, {}).get("items", {}).get(fid)
                    if new is None:
                        bad.append(f"LOST {old['what']!r}")
                        continue
                    for k in KEEP_FIELDS:
                        if old.get(k) != new.get(k):
                            bad.append(f"CHANGED {old['what']!r}.{k}: {old.get(k)!r} -> {new.get(k)!r}")
                    if len(old["history"]) != len(new["history"]):
                        bad.append(f"HISTORY LENGTH {old['what']!r}: {len(old['history'])} -> {len(new['history'])}")
                        continue
                    turns = after["sessions"][sid]["turns"].get("turns", [])
                    for o, n in zip(old["history"], new["history"], strict=True):
                        for k in ("at", "actor", "from", "to", "reason"):
                            if o.get(k) != n.get(k):
                                bad.append(f"HISTORY ENTRY {old['what']!r}.{k}: {o.get(k)!r} -> {n.get(k)!r}")
                        if o.get("reply") and (n.get("reply") or {}).get("text") != o["reply"].get("text"):
                            bad.append(f"REPLY TEXT {old['what']!r}")
                        if n.get("turn") is not None:
                            placed += 1
                            # certain = a reply: the turn started by the queue item the reply used; an agent action: its time lies
                            # inside exactly one turn of the current run
                            qid = (n.get("reply") or {}).get("queue_id")
                            if qid:
                                inside = [t for t in turns if t.get("queue_id") == qid]
                            else:
                                at = datetime.fromisoformat(n["at"]).timestamp()
                                inside = [t for t in turns if t["started_at"] <= at <= (t.get("ended_at") or at)]
                            if len(inside) != 1 or inside[0]["number"] != n["turn"]:
                                bad.append(f"UNCERTAIN TURN {old['what']!r}: {n['turn']} (candidates {[t['number'] for t in inside]})")
                        else:
                            unplaced += 1
                        rows.append((old["what"], f"{o['actor']}:{o['to']}", n.get("turn"), n.get("run")))
            nb = len({fid for s in before["sessions"].values() for fid in s["items"]})
            na = len({fid for s in after["sessions"].values() for fid in s["items"]})
            print(f"follow-ups before {nb}, after {na}; history entries with a turn {placed}, without {unplaced}")
            for r in rows:
                print("  ", r)
            rep = c.get("/api/followups/report", params={"days": 7}).json()
            print("report after the upgrade:", rep["totals"]["new"], "new in 7 days; data_complete_from", rep["data_complete_from"] > 0)
            if na < nb:
                bad.append(f"COUNT {nb} -> {na}")
    finally:
        stop(proc)
    for b in bad:
        print("DIFF", b)
    print("UPGRADE OK" if not bad else f"UPGRADE FAILED: {len(bad)} differences")
    return 1 if bad else 0


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("generate", "verify", "run"):
        p = sub.add_parser(name)
        p.add_argument("--data-dir", required=True)
        p.add_argument("--port", type=int, default=8140)
        if name != "verify":
            p.add_argument("--old-tree", required=True)
    args = ap.parse_args()
    data_dir = Path(args.data_dir).resolve()
    if args.cmd in ("generate", "run"):
        generate(Path(args.old_tree).resolve(), data_dir, args.port)
    if args.cmd in ("verify", "run"):
        sys.exit(verify(data_dir, args.port))


if __name__ == "__main__":
    main()
