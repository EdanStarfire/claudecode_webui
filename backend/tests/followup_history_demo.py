"""TEST-ONLY demo data for the Follow-ups page (issue #2675, H6). Not collected by pytest.

    uv run python backend/tests/followup_history_demo.py seed  --data-dir test_data_fh            # empty dir, app STOPPED
    uv run python backend/tests/followup_history_demo.py seed  --data-dir test_data_fh_partial --since-days 10
    uv run python backend/tests/followup_history_demo.py seed  --data-dir test_data_fh_empty --empty
    uv run python backend/tests/followup_history_demo.py serve --data-dir test_data_fh --port 8130 --token T

``seed`` writes through the real managers: 100 sessions in 4 projects, about 150 follow-ups acted on over the last 35 days (owner and
agent actions, closes, ignores, snoozes, markup in some titles), 3 deleted sessions whose follow-ups stay as records, and the
``owner_actions`` rows of the report. ``--since-days N`` says recording began N days ago (a period that starts earlier shows the notice),
``--empty`` seeds the sessions and nothing else. ``serve`` is the real Backend (mock SDK).
"""

from __future__ import annotations

import argparse
import asyncio
import json
import random
import shutil
import sys
import uuid
from datetime import datetime, timedelta
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO))

N_SESSIONS = 100
PROJECTS = ["Platform", "Billing", "Research", "Mobile"]
TOPICS = ["api-migration", "invoice-ui", "ledger-sync", "release-notes", "flaky-tests", "docs-rewrite", "schema-review",
          "cache-warmup", "auth-hardening", "cost-report", "onboarding-flow", "search-index"]
PEOPLE = ["Maya Chen", "Jonas Weber", "Priya Nair", "Samir Haddad", "Elena Rossi"]
REASONS = ["Confirmed in the staging run", "Handled by the new schema", "Not needed any more", "Sent the summary to the team", None]
MARKUP = "<img src=x onerror=alert(1)> **md** [link](javascript:alert(1))"


class _Port:
    """Stands in for the queue port: agent actions record a turn and a run."""

    def __init__(self, rng: random.Random):
        self.rng = rng

    async def position(self, session_id: str):
        return (self.rng.randint(1, 6), 1 if self.rng.random() < 0.8 else 2)


async def seed(data_dir: Path, since_days: int | None, empty: bool) -> dict:
    from backend.analytics.database import AnalyticsDB
    from backend.followups import FollowUpService
    from backend.project_manager import ProjectManager
    from backend.session_config import SessionConfig
    from backend.session_manager import SessionManager

    data_dir = Path(data_dir)
    data_dir.mkdir(parents=True, exist_ok=True)
    if (data_dir / "sessions").is_dir() and any((data_dir / "sessions").iterdir()):
        raise SystemExit(f"{data_dir} already holds sessions: use an empty --data-dir")
    rng = random.Random(2675)
    now = datetime.now().astimezone()
    projects = ProjectManager(data_dir)
    await projects.initialize()
    sessions = SessionManager(data_dir)
    await sessions.initialize()
    work = data_dir / "demo_work"
    work.mkdir(exist_ok=True)
    pids = [(await projects.create_project(n, str(work))).project_id for n in PROJECTS]
    ids: list[str] = []
    for i in range(N_SESSIONS):
        sid = str(uuid.uuid4())
        pid = pids[i % len(pids)] if i % 10 != 9 else None
        await sessions.create_session(
            session_id=sid, config=SessionConfig(working_directory=str(work)),
            name=f"{TOPICS[i % len(TOPICS)]}-{i:02d}", project_id=pid,
        )
        if pid:
            await projects.add_session_to_project(pid, sid)
        ids.append(sid)
    out = {"sessions": N_SESSIONS}
    db = AnalyticsDB(data_dir / "analytics.db")
    await db.initialize()
    since = now - timedelta(days=since_days if since_days is not None else 40)
    await db.execute_write("INSERT OR REPLACE INTO digest_meta (key, value) VALUES ('owner_actions_since', ?)", (since.timestamp(),))
    if empty:
        await db.close()
        return out

    clock = [now]
    svc = FollowUpService(sessions.sessions_dir, sessions.get_session_info, now_fn=lambda: clock[0])
    svc.bind_reply_port(_Port(rng))
    pool = ids[:40]
    deleted_ids = ids[40:43]
    created = 0
    for back in range(34, -1, -1):
        day = (now - timedelta(days=back)).replace(hour=9, minute=0, second=0, microsecond=0)
        for k in range(rng.choice([2, 3, 4, 5])):
            clock[0] = day + timedelta(minutes=17 * k)
            sid = rng.choice(pool + deleted_ids * 2)
            others = rng.random() < 0.4
            what = f"{MARKUP} {TOPICS[created % len(TOPICS)]}" if created % 37 == 5 else f"{rng.choice(['Review', 'Confirm', 'Send', 'Decide on', 'Check'])} {TOPICS[created % len(TOPICS)]} #{created}"
            kw = {"direction": "others" if others else "you", "what": what, "why": f"Needed for {rng.choice(TOPICS)}"}
            if others:
                kw["who"] = rng.choice(PEOPLE)
                kw["due"] = (clock[0] + timedelta(days=rng.randint(1, 9))).date().isoformat()
            item = await svc.create(sid, actor="agent" if rng.random() < 0.65 else "owner", **kw)
            created += 1
            fid = item["followup_id"]
            roll = rng.random()
            try:
                if roll < 0.45:
                    clock[0] += timedelta(hours=rng.randint(1, 70))
                    await svc.complete(sid, fid, actor="owner" if rng.random() < 0.6 else "agent", reason=rng.choice(REASONS))
                    if rng.random() < 0.12:
                        clock[0] += timedelta(hours=2)
                        await svc.reopen(sid, fid, actor="owner", reason="One more check")
                elif roll < 0.55:
                    clock[0] += timedelta(hours=3)
                    await svc.ignore(sid, fid, actor="owner")
                elif roll < 0.7 and item.get("due"):
                    clock[0] += timedelta(hours=5)
                    await svc.snooze(sid, fid, actor="owner", until=(clock[0] + timedelta(days=3)).date().isoformat())
                elif roll < 0.85:
                    clock[0] += timedelta(hours=rng.randint(4, 30))
                    await svc.agent_update(sid, fid, changes={"why": f"Updated: {rng.choice(TOPICS)} changed"}, note=f"Status check {rng.randint(1, 9)}")
            except Exception as exc:  # a rule refused the action: the item stays as it is
                print("skipped:", type(exc).__name__, file=sys.stderr)
    clock[0] = now
    await svc.drain()
    for sid in deleted_ids:
        name = sessions.peek_session(sid).name
        await svc.preserve_for_delete(sid, session_name=name, project_id=None, project_name=None)
        await svc.on_session_deleted(sid, session_name=name)
        shutil.rmtree(sessions.sessions_dir / sid, ignore_errors=True)

    # owner actions: turns started, follow-up responses and answered prompts per day and session (never before the recording started)
    rows = []
    n = 0
    for back in range(34, -1, -1):
        for _ in range(rng.randint(2, 9)):
            ts = (now - timedelta(days=back, hours=rng.randint(0, 11), minutes=rng.randint(0, 59))).timestamp()
            if ts < since.timestamp() or ts > now.timestamp():
                continue
            sid = rng.choice(pool[:14] + deleted_ids[:1])
            cls = rng.choices(["turn_started", "followup_response", "prompt_answered"], weights=[5, 3, 2])[0]
            n += 1
            rows.append((ts, sid, None, cls, f"demo:{n}", "live"))
    await db.execute_write_many("INSERT INTO owner_actions (ts, session_id, project_id, class, key, source) VALUES (?,?,?,?,?,?)", rows)
    await db.close()
    out.update(followups=created, owner_actions=len(rows), deleted_sessions=len(deleted_ids))
    return out


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("seed")
    p.add_argument("--data-dir", required=True)
    p.add_argument("--since-days", type=int, default=None)
    p.add_argument("--empty", action="store_true")
    p = sub.add_parser("serve")
    p.add_argument("--data-dir", required=True)
    p.add_argument("--port", type=int, default=8130)
    p.add_argument("--token", required=True)
    args = parser.parse_args()
    if args.cmd == "seed":
        print(json.dumps(asyncio.run(seed(Path(args.data_dir), args.since_days, args.empty)), indent=2))
    else:
        # the same real Backend with the mock SDK (no "prompt-" sessions, so no prompts)
        from backend.tests.at_a_glance_demo import serve

        serve(args)


if __name__ == "__main__":
    main()
