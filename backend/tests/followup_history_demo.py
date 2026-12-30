"""TEST-ONLY demo data for the Follow-ups page (issue #2675, H6). Not collected by pytest.

    uv run python backend/tests/followup_history_demo.py seed  --data-dir test_data_fh            # empty dir, app STOPPED
    uv run python backend/tests/followup_history_demo.py seed  --data-dir test_data_fh_partial --since-days 10
    uv run python backend/tests/followup_history_demo.py seed  --data-dir test_data_fh_empty --empty
    uv run python backend/tests/followup_history_demo.py seed  --data-dir test_data_fh_year --days 365   # a year of data (acceptance, #2676)
    uv run python backend/tests/followup_history_demo.py seed  --data-dir test_data_fh_known --known     # hand-checkable report numbers
    uv run python backend/tests/followup_history_demo.py serve --data-dir test_data_fh --port 8130 --token T
    uv run python backend/tests/followup_report_oracle.py --data-dir test_data_fh_known --url http://127.0.0.1:8001 [--token T]

``seed`` writes through the real managers: 100 sessions in 4 projects, about 150 follow-ups acted on over the last 35 days (owner and
agent actions, closes, ignores, snoozes, markup in some titles), 3 deleted sessions whose follow-ups stay as records, and the
``owner_actions`` rows of the report. ``--since-days N`` says recording began N days ago (a period that starts earlier shows the notice),
``--empty`` seeds the sessions and nothing else. ``--days N`` spreads the data over N days (default 35; 365 = a year, about 1,200
follow-ups and 1,800 owner actions). ``--known`` writes the fixed data set of ``KNOWN_RULES`` (hand-checkable, 45 days; the table is in
``portfolio_proposal/followup-history-h7-acceptance-report.md``); ``followup_report_oracle.py`` recomputes the report from the raw files. ``serve`` is the real Backend (mock SDK); it raises one permission
prompt for each of the two sessions named ``prompt-*`` (prompts live in memory, so answering one counts as a prompt answered and a new one is raised).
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


async def seed(data_dir: Path, since_days: int | None, empty: bool, days: int = 35, known: bool = False) -> dict:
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
            name=f"prompt-{i}" if i >= N_SESSIONS - 2 else f"{TOPICS[i % len(TOPICS)]}-{i:02d}", project_id=pid,
        )
        if pid:
            await projects.add_session_to_project(pid, sid)
        ids.append(sid)
    out = {"sessions": N_SESSIONS}
    db = AnalyticsDB(data_dir / "analytics.db")
    await db.initialize()
    since = now - timedelta(days=since_days if since_days is not None else (45 if known else days + 5))
    await db.execute_write("INSERT OR REPLACE INTO digest_meta (key, value) VALUES ('owner_actions_since', ?)", (since.timestamp(),))
    if empty:
        await db.close()
        return out

    if known:
        out.update(await seed_known(data_dir, sessions, ids, db, now))
        await db.close()
        return out

    clock = [now]
    svc = FollowUpService(sessions.sessions_dir, sessions.get_session_info, now_fn=lambda: clock[0])
    svc.bind_reply_port(_Port(rng))
    pool = ids[:40] if days <= 60 else ids[:90]
    deleted_ids = ids[90:93] if days > 60 else ids[40:43]
    created = 0
    for back in range(days - 1, -1, -1):
        day = (now - timedelta(days=back)).replace(hour=9, minute=0, second=0, microsecond=0)
        for k in range(rng.choice([2, 3, 4, 5])):
            clock[0] = min(now, day + timedelta(minutes=17 * k))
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
            if back > 20 and rng.random() < 0.8:
                roll *= 0.55  # older items are mostly closed: a year of use leaves a modest open backlog
            try:
                if roll < 0.45:
                    clock[0] = min(now, clock[0] + timedelta(hours=rng.randint(1, 70)))  # nothing happens in the future
                    await svc.complete(sid, fid, actor="owner" if rng.random() < 0.6 else "agent", reason=rng.choice(REASONS))
                    if rng.random() < 0.12:
                        clock[0] = min(now, clock[0] + timedelta(hours=2))  # nothing happens in the future
                        await svc.reopen(sid, fid, actor="owner", reason="One more check")
                elif roll < 0.55:
                    clock[0] = min(now, clock[0] + timedelta(hours=3))  # nothing happens in the future
                    await svc.ignore(sid, fid, actor="owner")
                elif roll < 0.7 and item.get("due"):
                    clock[0] = min(now, clock[0] + timedelta(hours=5))  # nothing happens in the future
                    await svc.snooze(sid, fid, actor="owner", until=(clock[0] + timedelta(days=3)).date().isoformat())
                elif roll < 0.85:
                    clock[0] = min(now, clock[0] + timedelta(hours=rng.randint(4, 30)))  # nothing happens in the future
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
    for back in range(days - 1, -1, -1):
        for _ in range(rng.randint(2, 9)):
            ts = (now - timedelta(days=back, hours=rng.randint(0, 11), minutes=rng.randint(0, 59))).timestamp()
            if ts < since.timestamp() or ts > now.timestamp():
                continue
            sid = rng.choice(pool[:(14 if days <= 60 else 60)] + deleted_ids[:1])
            cls = rng.choices(["turn_started", "followup_response", "prompt_answered"], weights=[5, 3, 2])[0]
            n += 1
            rows.append((ts, sid, None, cls, f"demo:{n}", "live"))
    await db.execute_write_many("INSERT INTO owner_actions (ts, session_id, project_id, class, key, source) VALUES (?,?,?,?,?,?)", rows)
    await db.close()
    out.update(followups=created, owner_actions=len(rows), deleted_sessions=len(deleted_ids))
    return out


KNOWN_DAYS = 45  # days 0 (today) .. 44 back
KNOWN_RULES = """For every day d = 0 .. 44 back (session = ids[d % 30]; times are local):
  A  you, created by the agent 10:00, done by the owner 15:00 (5 h)                      every day
  B  others, created by the owner 11:00, 16:00 by d % 3: 0 done by the agent (5 h) | 1 ignored by the owner | 2 stays open
  owner actions: followup_response 1; turn_started 2 + (d % 2); prompt_answered 1 when d % 3 == 0
Extra items: E1 reopened then closed again (created d=2 09:00 agent, done by the owner 10:00, reopened 11:00, done again d=1 12:00);
  E2 on a session that is deleted afterwards (created d=3 10:00 by the agent, done by the owner 14:00);
  E3 open, created d=40 (no action in any period); E4 open, created d=1 and updated by the agent d=0 (no close)."""


class _KnownPort:
    async def position(self, session_id: str):
        return (3, 1)


async def seed_known(data_dir: Path, sessions, ids: list[str], db, now: datetime) -> dict:
    """The fixed data set of ``KNOWN_RULES`` through the real service with a controlled clock."""
    from backend.followups import FollowUpService

    clock = [now]
    svc = FollowUpService(sessions.sessions_dir, sessions.get_session_info, now_fn=lambda: clock[0])
    svc.bind_reply_port(_KnownPort())

    due = (now + timedelta(days=5)).date().isoformat()

    def at(back: int, hour: int, minute: int = 0) -> datetime:
        t = (now - timedelta(days=back)).replace(hour=hour, minute=minute, second=0, microsecond=0)
        # today's events never lie in the future (the run may start before 16:00)
        return min(t, now - timedelta(minutes=1))

    for d in range(KNOWN_DAYS - 1, -1, -1):
        sid = ids[d % 30]
        clock[0] = at(d, 10)
        a = await svc.create(sid, actor="agent", direction="you", what=f"Known A{d}", why="Known data set")
        clock[0] = at(d, 11)
        b = await svc.create(sid, actor="owner", direction="others", who="Maya Chen", due=due, what=f"Known B{d}")
        clock[0] = at(d, 15)
        await svc.complete(sid, a["followup_id"], actor="owner")
        clock[0] = at(d, 16)
        if d % 3 == 0:
            await svc.complete(sid, b["followup_id"], actor="agent")
        elif d % 3 == 1:
            await svc.ignore(sid, b["followup_id"], actor="owner")
    sid = ids[31]
    clock[0] = at(2, 9)
    e1 = await svc.create(sid, actor="agent", direction="you", what="Known E1 reopened")
    clock[0] = at(2, 10)
    await svc.complete(sid, e1["followup_id"], actor="owner")
    clock[0] = at(2, 11)
    await svc.reopen(sid, e1["followup_id"], actor="owner")
    clock[0] = at(1, 12)
    await svc.complete(sid, e1["followup_id"], actor="owner")
    doomed = ids[40]
    clock[0] = at(3, 10)
    e2 = await svc.create(doomed, actor="agent", direction="you", what="Known E2 deleted session")
    clock[0] = at(3, 14)
    await svc.complete(doomed, e2["followup_id"], actor="owner")
    clock[0] = at(40, 10)
    await svc.create(ids[32], actor="agent", direction="you", what="Known E3 old and open")
    clock[0] = at(1, 10)
    e4 = await svc.create(ids[33], actor="agent", direction="others", who="Priya Nair", due=due, what="Known E4 open and updated")
    clock[0] = at(0, 9)
    await svc.agent_update(ids[33], e4["followup_id"], changes={"why": "Updated by the agent"}, note="Known update")
    clock[0] = now
    await svc.drain()
    name = sessions.peek_session(doomed).name
    await svc.preserve_for_delete(doomed, session_name=name, project_id=None, project_name=None)
    await svc.on_session_deleted(doomed, session_name=name)
    shutil.rmtree(sessions.sessions_dir / doomed, ignore_errors=True)

    rows = []
    for d in range(KNOWN_DAYS):
        base = at(d, 12).timestamp()
        classes = ["followup_response"] + ["turn_started"] * (2 + d % 2) + (["prompt_answered"] if d % 3 == 0 else [])
        for k, cls in enumerate(classes):
            rows.append((base + k, ids[d % 30], None, cls, f"known:{d}:{k}", "live"))
    await db.execute_write_many("INSERT INTO owner_actions (ts, session_id, project_id, class, key, source) VALUES (?,?,?,?,?,?)", rows)
    return {"known": True, "owner_actions": len(rows), "deleted_sessions": 1}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("seed")
    p.add_argument("--data-dir", required=True)
    p.add_argument("--since-days", type=int, default=None)
    p.add_argument("--empty", action="store_true")
    p.add_argument("--days", type=int, default=35)
    p.add_argument("--known", action="store_true")
    p = sub.add_parser("serve")
    p.add_argument("--data-dir", required=True)
    p.add_argument("--port", type=int, default=8130)
    p.add_argument("--token", required=True)
    args = parser.parse_args()
    if args.cmd == "seed":
        print(json.dumps(asyncio.run(seed(Path(args.data_dir), args.since_days, args.empty, args.days, args.known)), indent=2))
    else:
        # the same real Backend with the mock SDK; it raises a prompt for each "prompt-*" session
        from backend.tests.at_a_glance_demo import serve

        serve(args)


if __name__ == "__main__":
    main()
