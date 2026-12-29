"""TEST-ONLY acceptance data set for At a Glance (issue #2640, AG12).

Not collected by pytest (no ``test_`` prefix). Nothing is added to production code. One command each::

    uv run python backend/tests/at_a_glance_demo.py seed  --data-dir test_data_aag      # app STOPPED, empty dir
    uv run python backend/tests/at_a_glance_demo.py serve --data-dir test_data_aag --port 8120 --token T
    uv run python backend/tests/at_a_glance_demo.py churn --url http://127.0.0.1:8120 --token T --minutes 10

``seed`` writes only inside ``--data-dir`` through the real managers and prints the expected numbers (also saved as
``<data-dir>/aag_expected.json``): 100 sessions (20 will hold an open prompt, 40 unread, 6 errored, 4 named after mock
fixtures so they can really run), 300 follow-ups, schedules in every health state, and the digest rows.
``serve`` is the real Backend (mock SDK) with the 20 prompts raised through ``PermissionService.request_decision``
(prompts live in memory only, so ``serve`` raises them at every start) and refills a prompt whenever one is answered.
Point a Frontend at it with ``--remote-backend-url http://127.0.0.1:8120 --remote-backend-token T``.
``churn`` is a REST client that answers prompts and flips read state / follow-ups for ``--minutes`` minutes.
Refuses to seed a directory that already holds sessions.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import random
import sys
import time
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO))

N_SESSIONS = 100
N_PROMPTS = 20
N_UNREAD = 40
N_ERRORS = 6
N_FOLLOWUPS = 300
PROJECTS = ["Platform", "Billing", "Research", "Operations", "Mobile"]
MOCK_NAMES = ["single_turn", "permission_flow", "multi_turn", "tool_use"]  # fixture dirs: these can really run
TOPICS = [
    "api-migration", "invoice-ui", "ledger-sync", "release-notes", "flaky-tests", "docs-rewrite", "schema-review",
    "cache-warmup", "auth-hardening", "cost-report", "onboarding-flow", "search-index", "export-job", "pricing-spike",
    "log-cleanup", "mobile-push", "retry-policy", "perf-baseline", "dependency-bump", "incident-review",
]
SENTINELS = ("ZZ-SECRET-9931", "ZZ-LINK-9931")  # in session config / links of three sessions: no fleet response may carry them
MARKUP = "<img src=x onerror=alert(1)> <b>bold</b> **md** [link](javascript:alert(1)) `code`"


def _now_local() -> datetime:
    return datetime.now().astimezone()


def _session_names() -> list[str]:
    names = [f"prompt-{i:02d}-{TOPICS[i % len(TOPICS)]}" for i in range(N_PROMPTS)]
    names += [f"unread-{i:02d}-{TOPICS[(i * 3) % len(TOPICS)]}" for i in range(N_UNREAD)]
    names += [f"error-{i:02d}-{TOPICS[(i * 5) % len(TOPICS)]}" for i in range(N_ERRORS)]
    rest = N_SESSIONS - len(names) - len(MOCK_NAMES)
    names += [f"idle-{i:02d}-{TOPICS[(i * 7) % len(TOPICS)]}" for i in range(rest)]
    return names + MOCK_NAMES


async def seed(data_dir: Path, now: datetime | None = None) -> dict:
    """Create the acceptance data set; returns (and saves) the expected numbers."""
    from backend.analytics.database import AnalyticsDB
    from backend.followups import FollowUpService
    from backend.models.schedule_models import Schedule, ScheduleStatus
    from backend.project_manager import ProjectManager
    from backend.session_config import SessionConfig
    from backend.session_lifecycle import SessionState
    from backend.session_manager import SessionManager

    now = now or _now_local()
    data_dir = Path(data_dir)
    data_dir.mkdir(parents=True, exist_ok=True)
    if (data_dir / "sessions").is_dir() and any((data_dir / "sessions").iterdir()):
        raise SystemExit(f"{data_dir} already holds sessions: use an empty --data-dir")

    projects = ProjectManager(data_dir)
    await projects.initialize()
    sessions = SessionManager(data_dir)
    await sessions.initialize()
    work = data_dir / "demo_work"
    work.mkdir(exist_ok=True)
    project_ids = []
    for name in PROJECTS:
        project_ids.append((await projects.create_project(name, str(work))).project_id)

    # ---- sessions
    names = _session_names()
    ids: dict[str, str] = {}
    for i, name in enumerate(names):
        sid = str(uuid.uuid4())
        pid = project_ids[i % len(PROJECTS)] if i % 10 != 9 else None  # 10 % project-less
        await sessions.create_session(
            session_id=sid, config=SessionConfig(working_directory=str(work)), name=name, project_id=pid,
        )
        if pid:
            await projects.add_session_to_project(pid, sid)
        ids[name] = sid
    for i, name in enumerate(("single_turn", "single_turn")):  # ephemeral sessions of ephemeral schedules (not in the 100)
        sid = str(uuid.uuid4())
        await sessions.create_session(
            session_id=sid, config=SessionConfig(working_directory=str(work)), name=name, project_id=project_ids[0],
        )
        sessions.peek_session(sid).is_ephemeral = True
        await sessions._persist_session_state(sid)
        ids[f"eph-{i}"] = sid

    for name in (names[0], names[N_PROMPTS], names[N_PROMPTS + N_UNREAD + N_ERRORS]):
        info = sessions.peek_session(ids[name])
        info.config = {**info.config, "extra_env": {"AAG_SENTINEL": SENTINELS[0]}}
        info.links = [{"url": f"https://example.invalid/{SENTINELS[1]}", "title": SENTINELS[1]}]
        await sessions._persist_session_state(ids[name])

    unread_names = [n for n in names if n.startswith("unread-")]
    for k, name in enumerate(unread_names):
        info = sessions.peek_session(ids[name])
        info.finished_turn_count = 3 + k % 5
        info.read_up_to = info.finished_turn_count - 1 - (k % 3 if k % 3 < info.finished_turn_count - 1 else 0)
        info.last_counted_result_id = f"r{k}"
        info.state = SessionState.TERMINATED
        done = now - timedelta(minutes=7 + 11 * k)
        info.last_completion_at = done.astimezone(UTC)
        # a few headlines carry markup (shown as text), a few are missing (the catch-up fills them)
        if k % 8 == 5:
            info.finished_headline = None
        else:
            text = f"{MARKUP} release {k}" if k % 8 == 0 else f"{TOPICS[k % len(TOPICS)]}: step {k} finished"
            info.finished_headline = {
                "text": text, "rule": "heading", "finished_at": done.timestamp(),
                "turn": info.finished_turn_count, "result_id": f"r{k}",
            }
        await sessions._persist_session_state(ids[name])
    error_names = [n for n in names if n.startswith("error-")]
    for k, name in enumerate(error_names):
        info = sessions.peek_session(ids[name])
        info.state = SessionState.ERROR
        info.error_message = f"Command timed out after {600 + k} s: pytest tests/integration --count 50" if k else MARKUP
        info.error_at = None if k == 5 else (now - timedelta(minutes=25 + 40 * k)).astimezone(UTC)
        await sessions._persist_session_state(ids[name])

    # ---- follow-ups (300): created and closed in the past through a movable clock
    clock = [now]
    service = FollowUpService(sessions.sessions_dir, sessions.get_session_info, now_fn=lambda: clock[0])
    pool = [n for n in names if n.startswith(("idle-", "unread-", "error-")) or n in MOCK_NAMES]  # not the prompt sessions
    today = now.date()
    exp_due = exp_asks = 0
    counts: dict[str, int] = {}
    for i in range(N_FOLLOWUPS):
        name = pool[i % len(pool)]
        sid = ids[name]
        direction = "others" if i % 3 == 0 else "you"
        bucket = i % 10
        what = f"{MARKUP} {TOPICS[i % len(TOPICS)]} #{i}" if i % 40 == 0 else f"Follow-up {i}: {TOPICS[i % len(TOPICS)]}"
        kwargs = {"direction": direction, "what": what, "why": f"Because of {TOPICS[(i + 3) % len(TOPICS)]}"}
        if direction == "others":
            kwargs["who"] = f"Person {i % 9}"
        due = None
        if bucket in (0, 1):
            due = today - timedelta(days=1 + i % 4)  # overdue
        elif bucket == 2:
            due = today + timedelta(days=1 + i % 6)  # not due yet
        elif bucket == 4:
            due = today + timedelta(days=1)  # snoozed below
        elif bucket == 8:
            due = today  # came due in the window (created before today's midnight)
        if direction == "others" and due is None:
            due = today + timedelta(days=2)
        if due:
            kwargs["due"] = due.isoformat()
        actor = "agent" if i % 4 else "owner"
        if bucket == 7 and direction == "you":
            clock[0] = now  # an ask recorded now: counts as a new ask
            exp_asks += actor == "agent"
        else:
            clock[0] = now - timedelta(days=3)
        item = await service.create(sid, actor=actor, **kwargs)
        status = "open"
        clock[0] = now - timedelta(days=2)
        if bucket == 4:
            await service.snooze(sid, item["followup_id"], actor="owner", until=(today + timedelta(days=2)).isoformat())
            status = "snoozed"
        elif bucket == 5:
            await service.complete(sid, item["followup_id"], actor="owner" if i % 2 else "agent", reason="Done earlier")
            status = "done"
        elif bucket == 6:
            await service.ignore(sid, item["followup_id"], actor="owner")
            status = "ignored"
            if i % 20 == 6:  # ignored, then updated by the agent: listed under "Ignored but updated"
                clock[0] = now - timedelta(hours=5)
                await service.agent_update(
                    sid, item["followup_id"], changes={"what": f"Update on {i}: needs a look"})
        if bucket == 8 and status == "open" and due == today:
            exp_due += 1
        counts[status] = counts.get(status, 0) + 1
    clock[0] = now
    await service.drain()

    # ---- schedules (one file per project/legion)
    ts = now.timestamp()
    legion = project_ids[0]

    def sched(name, **kw):
        base = dict(
            schedule_id=str(uuid.uuid4()), legion_id=legion, name=name, cron_expression="0 0 1 1 *",  # yearly: nothing fires during a pass
            prompt="Run the check", minion_id=ids["single_turn"], minion_name="single_turn",
            next_run=ts + 1800, created_at=ts - 86400 * 5, updated_at=ts - 600,
        )
        base.update(kw)
        return Schedule(**base)

    paused = ScheduleStatus.PAUSED
    schedules = [
        sched("Healthy nightly report"),
        sched("Healthy weekly sync", minion_id=ids["permission_flow"], minion_name="permission_flow"),
        sched("Paused by the owner", status=paused, paused_reason="owner", paused_at=ts - 7200, next_run=None),
        sched("Paused by an agent", status=paused, paused_reason="agent", paused_at=ts - 3600, next_run=None),
        sched("Auto-paused after failures", status=paused, paused_reason="failures", paused_at=ts - 1800, next_run=None,
              failure_count=4, last_status="failed", last_failure_at=ts - 1800, last_failure_message="could not queue"),
        # saved before the pause reason existed: read as owner-paused, unless the failure count proves a failure pause
        sched("Legacy paused, no failures", status=paused, paused_at=None, next_run=None),
        sched("Legacy paused, failed out", status=paused, paused_at=None, next_run=None, failure_count=4, last_status="failed"),
        sched("Failing, retrying", failure_count=2, last_status="failed", last_failure_at=ts - 300,
              last_failure_message=MARKUP, next_run=ts + 120),
        sched("Failing script", schedule_type="script", script_command="./check.sh", minion_id=None, minion_name=None,
              failure_count=1, last_status="failed", last_failure_at=ts - 600, last_failure_message="exit 3",
              last_exit_code=3),
        sched("Missed: server was down", next_run=ts - 5400),  # recorded as missed when the Backend loads it
        sched("Missed: still queued", missed_at=ts - 900, missed_cause="still_queued", missed_count=1),
        sched("Missed: still running", missed_at=ts - 1500, missed_cause="still_running", missed_count=2),
        sched("Missed: ephemeral busy", minion_id=None, minion_name=None, session_config={"working_directory": str(work)},
              ephemeral_agent_id=ids["eph-0"], missed_at=ts - 2100, missed_cause="session_busy", missed_count=1),
        sched("Missed: ephemeral waiting", minion_id=None, minion_name=None,
              session_config={"working_directory": str(work)}, ephemeral_agent_id=ids["eph-1"],
              missed_at=ts - 2700, missed_cause="session_waiting", missed_count=1),
        sched("Missed: ephemeral error", minion_id=None, minion_name=None,
              session_config={"working_directory": str(work)}, ephemeral_agent_id=ids["eph-1"],
              missed_at=ts - 3300, missed_cause="session_error", missed_count=3),
        sched("Internal auto-resume", schedule_type="auto_resume", next_run=ts + 4000),  # never listed or counted
    ]
    legion_dir = data_dir / "legions" / legion
    legion_dir.mkdir(parents=True, exist_ok=True)
    (legion_dir / "schedules.json").write_text(json.dumps([s.to_dict() for s in schedules], indent=2))

    # ---- digest rows (analytics.db), all inside the last 24 h unless noted
    db = AnalyticsDB(data_dir / "analytics.db")
    await db.initialize()
    wait_sessions = [ids[n] for n in names if n.startswith("prompt-")][:12]
    audit = []

    def audit_row(offset_s, sid, etype, status, eph=0):
        audit.append((ts - offset_s, sid, etype, status, json.dumps({"eph": 1}) if eph else None))

    for k, sid in enumerate(wait_sessions):
        audit_row(600 + 900 * k, sid, "permission", "requested")
    audit_row(300, wait_sessions[0], "permission", "requested")  # asked again: counts once
    audit_row(100000, ids[pool[3]], "permission", "requested")  # outside the window
    audit_row(200, ids[names[0]], "permission", "requested", eph=1)  # ephemeral: not counted
    for k, name in enumerate(error_names):
        audit_row(1500 + 2400 * k, ids[name], "lifecycle", "error")
    audit_row(200000, ids[error_names[0]], "lifecycle", "error")  # outside the window
    audit_row(500, ids["eph-0"], "lifecycle", "error", eph=1)
    await db.execute_write_many(
        "INSERT INTO audit_events (timestamp, session_id, event_type, status, extra_json) VALUES (?,?,?,?,?)", audit
    )
    unread_rows = [(ts - 1200 * k - 60, ids[unread_names[k % len(unread_names)]]) for k in range(25)]
    unread_rows += [(ts - 90000 - 10 * k, ids[unread_names[0]]) for k in range(10)]  # outside the window
    await db.execute_write_many("INSERT INTO unread_turns (ts, session_id) VALUES (?, ?)", unread_rows)
    await db.execute_write(
        "INSERT OR REPLACE INTO digest_meta (key, value) VALUES ('unread_tracking_since', ?)", (ts - 3 * 86400,)
    )
    await db.execute_write_many(
        "INSERT INTO turn_usage (session_id, turn_seq, model, input_tokens, output_tokens, ts) VALUES (?,?,?,?,?,?)",
        [(ids[pool[k]], 1, "claude-sonnet-4-5-20250929", 10000, 2000, ts - 1000 * k - 10) for k in range(4)]
        + [(ids[pool[9]], 1, "no-such-model-x", 5000, 500, ts - 50)],
    )
    await db.close()

    expected = {
        "sessions": len(names), "prompt_sessions": N_PROMPTS, "unread_sessions": len(unread_names),
        "error_sessions": len(error_names), "followups": N_FOLLOWUPS, "followup_status": counts,
        "schedule_total": len(schedules) - 1, "schedule_problems": {"auto_paused": 2, "failing": 2, "missed": 6},
        "digest": {"turns_to_review": 25, "turns_to_review_complete": True, "sessions_waited": 12,  # + 8 prompt sessions that `serve` raises (20 live)
                    "errors": len(error_names),
                   "followups_due": exp_due, "new_asks": exp_asks, "spend_usd": 0.2625, "spend_turns": 5, "turns_without_cost": 0},
        "sentinels": list(SENTINELS), "ids": ids, "project_ids": project_ids,
    }
    (data_dir / "aag_expected.json").write_text(json.dumps(expected, indent=2))
    return expected


def serve(args: argparse.Namespace) -> None:
    """The real Backend with the mock SDK; raises and refills the open prompts."""
    import uvicorn

    from backend.config_manager import ensure_config_file
    from backend.tenant_context import TenantContext
    from backend.web_server import BackendApp
    from shared.logging_config import configure_logging

    data_dir = Path(args.data_dir).resolve()
    configure_logging(debug_all=True, log_dir=str(data_dir / "logs" / "backend"))  # the most verbose logging
    fixtures = REPO / "backend" / "tests" / "fixtures"
    available = sorted(d.name for d in fixtures.iterdir() if d.is_dir())
    tenant = TenantContext(data_dir=data_dir, config_file=ensure_config_file(), host="127.0.0.1")
    be = BackendApp(
        data_dir, mock_sdk=True, fixtures_dir=fixtures, available_fixtures=available, auth_token=args.token,
        host="127.0.0.1", port=args.port, tenant_context=tenant,
    )
    holders: dict[str, str] = {}  # session id -> open request id

    async def raise_one(sid: str, k: int) -> None:
        ps = be.coordinator.permission_service
        question = k % 5 == 4
        tool = "AskUserQuestion" if question else ("Edit" if k % 2 else "Bash")
        params = (
            {"questions": [{"question": f"Which option for task {k}? {MARKUP}", "header": "Option", "multiSelect": False,
                            "options": [{"label": "A", "description": "first"}, {"label": "B", "description": "second"}]}]}
            if question else
            ({"file_path": f"/srv/app/file{k}.py", "old_string": "a", "new_string": "b"} if tool == "Edit"
             else {"command": f"./scripts/step{k}.sh --apply {MARKUP}"})
        )
        rid = str(uuid.uuid4())
        holders[sid] = rid
        sm = be.coordinator.session_manager
        await sm.start_session(sid)
        await sm.mark_session_active(sid)  # ACTIVE, so the prompt pauses it
        await ps.request_decision(sid, tool, params, request_id=rid, allow_standalone_card=True)
        if holders.get(sid) == rid:
            holders.pop(sid, None)

    async def keeper() -> None:
        await asyncio.sleep(2)
        sm = be.coordinator.session_manager
        prompt_ids = [s.session_id for s in await sm.list_sessions() if (s.name or "").startswith("prompt-")]
        k = 0
        tasks: set[asyncio.Task] = set()
        while True:
            for sid in prompt_ids:
                if sid not in holders:
                    k += 1
                    task = asyncio.create_task(raise_one(sid, k))
                    tasks.add(task)
                    task.add_done_callback(tasks.discard)
                    await asyncio.sleep(0.05)
            await asyncio.sleep(1.0)

    from contextlib import asynccontextmanager

    @asynccontextmanager
    async def lifespan(app):
        await be.initialize()
        task = asyncio.create_task(keeper())
        try:
            yield
        finally:
            task.cancel()
            await be.cleanup()

    be.app.router.lifespan_context = lifespan
    uvicorn.run(be.app, host="127.0.0.1", port=args.port, log_level="warning")


async def churn(args: argparse.Namespace) -> None:
    """Answer prompts, flip read state and edit follow-ups for ``--minutes`` minutes over REST."""
    import httpx

    rng = random.Random(7)
    headers = {"Authorization": f"Bearer {args.token}"}
    end = time.time() + args.minutes * 60
    stats = {"answered": 0, "read": 0, "unread": 0, "followup_new": 0, "followup_done": 0, "errors": 0}
    async with httpx.AsyncClient(base_url=args.url, headers=headers, timeout=20) as c:
        while time.time() < end:
            try:
                att = (await c.get("/api/attention")).json()["sessions"]
                for entry in rng.sample(att, min(len(att), 3)):
                    if entry["prompts"]:
                        p = rng.choice(entry["prompts"])
                        r = await c.post(f"/api/sessions/{entry['session_id']}/permission/{p['request_id']}",
                                         json={"decision": rng.choice(["allow", "deny"])})
                        stats["answered"] += r.status_code == 200
                    elif entry["unread"]:
                        r = await c.post(f"/api/sessions/{entry['session_id']}/mark-read")
                        stats["read"] += r.status_code == 200
                everything = (await c.get("/api/sessions")).json()["sessions"]
                for s in rng.sample(everything, 3):
                    if (s.get("finished_turn_count") or 0) > 0:
                        r = await c.post(f"/api/sessions/{s['session_id']}/mark-unread")
                        stats["unread"] += r.status_code == 200
                fu = (await c.get("/api/followups")).json()["followups"]
                target = rng.choice(everything)["session_id"]
                r = await c.post(f"/api/sessions/{target}/followups", json={"what": f"Churn {int(time.time())}"})
                stats["followup_new"] += r.status_code == 200
                open_items = [f for f in fu if f["status"] == "open"]
                if open_items:
                    f = rng.choice(open_items)
                    r = await c.post(f"/api/sessions/{f['session_id']}/followups/{f['followup_id']}/done", json={})
                    stats["followup_done"] += r.status_code == 200
            except Exception as e:  # keep churning; the count is part of the report
                stats["errors"] += 1
                print("churn error:", type(e).__name__, file=sys.stderr)
            await asyncio.sleep(args.interval)
    print(json.dumps(stats))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("seed")
    p.add_argument("--data-dir", required=True)
    p = sub.add_parser("serve")
    p.add_argument("--data-dir", required=True)
    p.add_argument("--port", type=int, default=8120)
    p.add_argument("--token", required=True)
    p = sub.add_parser("churn")
    p.add_argument("--url", required=True)
    p.add_argument("--token", required=True)
    p.add_argument("--minutes", type=float, default=10)
    p.add_argument("--interval", type=float, default=2.0)
    args = parser.parse_args()
    if args.cmd == "seed":
        out = asyncio.run(seed(Path(args.data_dir)))
        print(json.dumps({k: v for k, v in out.items() if k not in ("ids", "project_ids")}, indent=2))
    elif args.cmd == "serve":
        serve(args)
    else:
        asyncio.run(churn(args))


if __name__ == "__main__":
    main()
