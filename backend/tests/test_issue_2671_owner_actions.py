"""Issue #2671 (H2): owner actions recorded once (follow-up response / prompt answered / turn
started), the chat reclassification, exclusions, retention, backfill and its dry run."""
import asyncio
import json
import time
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.analytics.audit_writer import AuditWriter
from backend.analytics.database import AnalyticsDB
from backend.analytics.owner_actions import (
    owner_actions_status,
)
from backend.analytics.owner_actions_backfill import (
    OwnerActionBackfill,
    derive_rows,
    dry_run,
)
from backend.analytics.retention import AnalyticsRetentionService
from backend.followups import FollowUpService
from backend.message_history_reader import FileMessageHistoryReader


@pytest.fixture
async def db(tmp_path):
    d = AnalyticsDB(tmp_path / "a.db")
    await d.initialize()
    yield d
    await d.close()


def user(mid, ts, meta=None, content="hi"):
    rec = {"type": "user", "message_id": mid, "timestamp": ts, "content": content}
    if meta is not None:
        rec["metadata"] = meta
    return rec


async def rows(db):
    return {
        r["key"]: r["class"]
        for r in await db.execute_read("SELECT key, class FROM owner_actions")
    }


async def make_writer(db, finished=0, open_ids=None, ephemeral=()):
    w = AuditWriter(db)
    oa = w.owner_actions
    oa.finished_turns = lambda sid: finished
    oa.open_followups = lambda sid: set(open_ids or ())
    w.set_ephemeral_lookup(lambda sid: sid in ephemeral)
    return w


async def append(w, sid, rec):
    await w.on_message_append(sid, "p1", rec)


async def settle(w):
    await w.owner_actions.flush()


async def test_classes_and_exclusions(db):
    w = await make_writer(db, ephemeral={"eph"})
    await append(w, "s", user("first", 1.0))  # first turn of the run: excluded
    await append(w, "s", user("chat", 2.0))
    await append(w, "s", user("sched", 3.0, {"schedule_id": "x"}))
    await append(w, "s", user("agent", 4.0, {"comm": {"from_name": "bob"}}))
    await append(w, "s", user("mon", 5.0, {"relay_inbound": {"kind": "monitor"}}))
    await append(w, "s", user("slack", 6.0, {"relay_inbound": {"kind": "instruction"}}))
    await append(w, "s", user("q-agent", 7.0, {"queue": {"queue_id": "1"}}))
    await append(w, "s", user("q-owner", 8.0, {"queue": {"queue_id": "2", "owner": True}}))
    await append(w, "s", user("reply", 9.0, {"followup_reply": {"reply_id": "r"}, "queue": {}}))
    await append(w, "s", user("tool", 10.0, {"parent_tool_use_id": "t1"}))
    await append(w, "s", user(
        "cont", 11.0, content="This session is being continued from a previous conversation"))
    await append(w, "eph", user("e1", 1.0))
    await append(w, "eph", user("e2", 2.0))
    await settle(w)
    assert await rows(db) == {
        "msg:chat": "turn_started", "msg:slack": "turn_started", "msg:q-owner": "turn_started",
    }
    got = await db.execute_read("SELECT project_id, source FROM owner_actions LIMIT 1")
    assert got == [{"project_id": None, "source": "live"}]  # no lookup wired: project is optional


async def test_no_text_is_stored(db):
    w = await make_writer(db)
    await append(w, "s", user("first", 1.0))
    await append(w, "s", user("m", 2.0, content="SECRET-TEXT"))
    await settle(w)
    dump = json.dumps(await db.execute_read("SELECT * FROM owner_actions"))
    assert "SECRET-TEXT" not in dump


async def test_idempotent_same_message(db):
    w = await make_writer(db)
    await append(w, "s", user("first", 1.0))
    await append(w, "s", user("m", 2.0))
    await append(w, "s", user("m", 2.0))
    await settle(w)
    assert await db.execute_scalar("SELECT COUNT(*) FROM owner_actions") == 1


async def test_first_turn_after_reset_and_restart(db):
    w = await make_writer(db)
    await append(w, "s", user("a", 1.0))
    await append(w, "s", user("b", 2.0))
    w.record_reset("s", None, "reset", "queue")  # automated: not a run boundary
    await append(w, "s", user("c", 3.0))
    w.record_reset("s", None, "reset", "owner")
    await append(w, "s", user("d", 4.0))  # first turn of the new run
    await append(w, "s", user("e", 5.0))
    await settle(w)
    assert set(await rows(db)) == {"msg:b", "msg:c", "msg:e"}
    # a restarted Backend knows the run from the table
    w2 = await make_writer(db)
    await append(w2, "s", user("f", 6.0))
    await settle(w2)
    assert "msg:f" in await rows(db)
    # a session with finished turns before recording began is not at its first turn
    w3 = await make_writer(db, finished=4)
    await append(w3, "old", user("g", 7.0))
    await settle(w3)
    assert "msg:g" in await rows(db)


async def test_owner_reset_deleted_row_is_seen_by_next_boot(db):
    w = await make_writer(db)
    await append(w, "s", user("a", 1.0))
    w.record_reset("s", None, "reset", "owner")
    await settle(w)
    w2 = await make_writer(db)  # restart right after the reset
    await append(w2, "s", user("b", 2.0))  # first turn of the new run
    await settle(w2)
    assert await rows(db) == {}


async def test_chat_becomes_followup_response_when_agent_changes_open_followup(db):
    w = await make_writer(db, open_ids={"f1", "f2"})
    await append(w, "s", user("first", 1.0))
    await append(w, "s", user("m1", 2.0))
    w.owner_actions.on_followup_event("agent_change", "s", followup_id="f1")
    w.owner_actions.on_followup_event("agent_change", "s", followup_id="f2")  # counted once
    await append(w, "s", {"type": "result", "timestamp": 3.0})
    await append(w, "s", user("m2", 4.0))
    await append(w, "s", {"type": "result", "timestamp": 5.0})
    w.owner_actions.on_followup_event("agent_change", "s", followup_id="f1")  # after the turn
    await settle(w)
    assert await rows(db) == {"msg:m1": "followup_response", "msg:m2": "turn_started"}


async def test_followup_not_open_at_message_time_does_not_reclassify(db):
    w = await make_writer(db, open_ids={"f1"})
    await append(w, "s", user("first", 1.0))
    await append(w, "s", user("m", 2.0))
    w.owner_actions.on_followup_event("agent_change", "s", followup_id="created-later")
    await settle(w)
    assert await rows(db) == {"msg:m": "turn_started"}


async def test_interrupt_ends_the_turn_for_reclassification(db):
    w = await make_writer(db, open_ids={"f1"})
    await append(w, "s", user("first", 1.0))
    await append(w, "s", user("m", 2.0))
    await w.on_session_processing_change("s", False)
    w.owner_actions.on_followup_event("agent_change", "s", followup_id="f1")
    await settle(w)
    assert await rows(db) == {"msg:m": "turn_started"}


async def test_prompt_answered_once_and_failures_never_raise(db):
    w = await make_writer(db)
    w.record_prompt_answered("s", "req-1")
    w.record_prompt_answered("s", "req-1")
    w.record_prompt_answered("eph", "req-2")
    w2 = await make_writer(db, ephemeral={"eph"})
    w2.record_prompt_answered("eph", "req-3")
    await settle(w)
    await settle(w2)
    assert set(await rows(db)) == {"prompt:req-1", "prompt:req-2"}  # w had no ephemeral lookup

    broken = AuditWriter(db)
    broken.owner_actions.is_ephemeral = lambda sid: 1 / 0
    broken.record_prompt_answered("s", "x")  # must not raise
    await broken.owner_actions.on_user_record("s", user("m", 1.0), 1.0)
    none_writer = AuditWriter(None)
    none_writer.record_prompt_answered("s", "x")
    await none_writer.on_message_append("s", None, user("m", 1.0))


async def test_flush_failure_is_contained(db):
    w = await make_writer(db)
    w.record_prompt_answered("s", "a")

    async def boom(_ops):
        raise RuntimeError("disk")

    w.owner_actions._db = SimpleNamespace(execute_transaction=boom)
    await w.owner_actions.flush()  # logged, not raised
    assert w.owner_actions._ops == []


# ---------------------------------------------------------------- follow-up service events


@pytest.fixture
def fsvc(tmp_path):
    sessions = tmp_path / "sessions"
    (sessions / "s1").mkdir(parents=True)

    async def lookup(sid):
        return SimpleNamespace(is_ephemeral=False)

    svc = FollowUpService(sessions, lookup, lambda: datetime(2026, 12, 28, 10, 0).astimezone())
    events = []
    svc.owner_observer = lambda kind, sid, **info: events.append((kind, sid, info))

    class Port:
        async def session_status(self, sid):
            return {"error": False}

        async def is_processing(self, sid):
            return True

        async def enqueue(self, sid, content, stamp, queue_id):
            self.stamp, self.qid = stamp, queue_id

        def running_sessions(self):
            return []

    port = Port()
    svc.bind_reply_port(port)
    return SimpleNamespace(svc=svc, events=events, port=port)


async def test_followup_events(fsvc):
    svc = fsvc.svc
    a = await svc.create("s1", actor="agent", what="a")
    b = await svc.create("s1", actor="agent", what="b")
    assert svc.open_ids("s1") == {a["followup_id"], b["followup_id"]}
    await svc.complete("s1", a["followup_id"], actor="owner")
    await svc.complete("s1", a["followup_id"], actor="owner")  # repeated: no-op, no event
    await svc.ignore("s1", b["followup_id"], actor="owner")  # not a response
    kinds = [e[0] for e in fsvc.events]
    assert kinds == ["owner_done"]
    assert fsvc.events[0][2]["followup_id"] == a["followup_id"]
    assert svc.open_ids("s1") == set()

    c = await svc.create("s1", actor="owner", what="c")
    await svc.agent_update("s1", c["followup_id"], changes={"why": "x"})
    await svc.complete("s1", c["followup_id"], actor="agent")
    assert [e[0] for e in fsvc.events][1:] == ["agent_change", "agent_change"]

    d = await svc.create("s1", actor="agent", what="d")
    item = await svc.reply("s1", d["followup_id"], text="ok", mark_done=True)
    assert [e[0] for e in fsvc.events][3:] == []  # queued, not yet delivered
    svc.queue_event("delivered", "s1", fsvc.port.qid, fsvc.port.stamp, None)
    await svc.drain()
    last = fsvc.events[-1]
    assert last[0] == "reply_delivered" and last[2]["reply_id"] == item["reply"]["reply_id"]
    assert [e[0] for e in fsvc.events].count("owner_done") == 1  # reply+done: one response


async def test_observer_errors_do_not_break_the_service(fsvc):
    def boom(*a, **k):
        raise RuntimeError("x")

    fsvc.svc.owner_observer = boom
    a = await fsvc.svc.create("s1", actor="agent", what="a")
    out, changed = await fsvc.svc.complete("s1", a["followup_id"], actor="owner")
    assert changed and out["status"] == "done"


# ---------------------------------------------------------------- retention / status


async def test_retention_prunes_owner_actions_and_status(db):
    now = time.time()
    old, new = now - 400 * 86400, now - 86400
    for key, ts in (("a", old), ("b", new)):
        await db.execute_write(
            "INSERT INTO owner_actions (ts, session_id, class, key) VALUES (?, 's', "
            "'turn_started', ?)", (ts, key))
    await AnalyticsRetentionService(db, lambda: 365).run_once()
    assert set(await rows(db)) == {"b"}
    st = await owner_actions_status(db, 365, now)
    assert st["retention_days"] == 365
    assert st["recording_since"] <= now + 1
    assert st["complete_from"] == max(st["recording_since"], now - 365 * 86400)
    assert st["backfill"] == {"sessions_complete": 0, "sessions_unrebuildable": 0,
                              "sessions_total": 0}


# ---------------------------------------------------------------- backfill


def history(path: Path, records):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(r) + "\n" for r in records), encoding="utf-8")


def perm(request_id, ts, decision="allow", clar=None):
    tm = {"type": "permission_response", "request_id": request_id, "decision": decision,
          "timestamp": ts}
    if clar:
        tm["clarification_message"] = clar
    return {"type": "tool_call", "timestamp": ts, "status": "running", "_triggering_message": tm}


RECORDS = [
    user("first", 1.0),
    user("chat", 2.0),
    perm("p-allow", 2.5),
    perm("p-deny-interrupt", 2.6, "deny"),
    perm("p-deny-text", 2.7, "deny", "do it differently"),
    user("sched", 3.0, {"schedule_id": "x"}),
    user("reply", 4.0, {"followup_reply": {"reply_id": "r1"}, "queue": {}}),
    user("q", 5.0, {"queue": {"queue_id": "1"}}),
    user("late", 500.0),
]


def derive(path, first_fu=None, start=0.0, before=100.0):
    return sorted(derive_rows(FileMessageHistoryReader(path), first_fu, start=start, before=before))


def test_derive_certain_classes_only(tmp_path):
    p = tmp_path / "messages.jsonl"
    history(p, RECORDS)
    assert derive(p) == [
        (2.0, "turn_started", "msg:chat"),
        (2.5, "prompt_answered", "prompt:p-allow"),
        (2.7, "prompt_answered", "prompt:p-deny-text"),
        (4.0, "followup_response", "reply:r1"),
    ]
    # window: nothing at or after the recording start, nothing before retention
    assert derive(p, before=2.5) == [(2.0, "turn_started", "msg:chat")]
    assert [r[1] for r in derive(p, start=4.0)] == ["followup_response"]


def test_derive_chat_uncertain_when_followups_existed(tmp_path):
    p = tmp_path / "messages.jsonl"
    history(p, RECORDS)
    assert all(r[1] != "turn_started" for r in derive(p, first_fu=1.5))
    assert all(r[1] != "turn_started" for r in derive(p, first_fu=False))
    # the follow-up appeared only after the message's turn ended (next record at 3.0)
    assert any(r[1] == "turn_started" for r in derive(p, first_fu=3.5))


class FakeSM:
    def __init__(self, sessions_dir, infos):
        self.sessions_dir = sessions_dir
        self._active_sessions = infos


def info(created=1.0, eph=False):
    return SimpleNamespace(
        created_at=datetime.fromtimestamp(created), is_ephemeral=eph, project_id="p1")


async def test_backfill_idempotent_resume_and_dry_run(db, tmp_path):
    sessions = tmp_path / "sessions"
    history(sessions / "s1" / "messages.jsonl", RECORDS)
    history(sessions / "eph" / "messages.jsonl", RECORDS)
    history(sessions / "new" / "messages.jsonl", RECORDS)
    await db.execute_write("UPDATE digest_meta SET value=100.0 WHERE key='owner_actions_since'")
    # a live row for the same reply: the backfill must not add a second one
    await db.execute_write(
        "INSERT INTO owner_actions (ts, session_id, class, key) VALUES (1,'s1','followup_response','reply:r1')")
    sm = FakeSM(sessions, {
        "s1": info(), "eph": info(eph=True), "new": info(created=time.time() + 10)})
    bf = OwnerActionBackfill(db, sm, lambda: 100000, clock=lambda: 150.0, throttle=0, pause=0)
    await bf.run_once()
    first = await rows(db)
    assert set(first) == {
        "msg:chat", "prompt:p-allow", "prompt:p-deny-text", "reply:r1"}
    assert await db.execute_scalar("SELECT COUNT(*) FROM owner_actions") == 4
    cov = {r["session_id"]: r["status"] for r in await db.execute_read(
        "SELECT session_id, status FROM owner_action_backfill")}
    assert cov == {"s1": "complete"}
    # rerun: nothing changes
    await OwnerActionBackfill(
        db, sm, lambda: 100000, clock=lambda: 150.0, throttle=0, pause=0).run_once()
    assert await rows(db) == first
    st = await owner_actions_status(db, 365, 200.0)
    assert st["backfill"]["sessions_complete"] == 1


async def test_backfill_stop_leaves_session_unmarked_and_rerun_completes(db, tmp_path):
    sessions = tmp_path / "sessions"
    history(sessions / "s1" / "messages.jsonl", RECORDS)
    await db.execute_write("UPDATE digest_meta SET value=100.0 WHERE key='owner_actions_since'")
    sm = FakeSM(sessions, {"s1": info()})
    bf = OwnerActionBackfill(db, sm, lambda: 100000, clock=lambda: 150.0, throttle=0, pause=0)
    bf._cancel.set()
    await bf.run_once()
    assert await db.execute_scalar("SELECT COUNT(*) FROM owner_action_backfill") == 0
    await OwnerActionBackfill(
        db, sm, lambda: 100000, clock=lambda: 150.0, throttle=0, pause=0).run_once()
    assert await db.execute_scalar("SELECT COUNT(*) FROM owner_actions") == 4


async def test_dry_run_reads_only_and_counts(db, tmp_path):
    data = tmp_path / "data"
    sessions = data / "sessions"
    history(sessions / "s1" / "messages.jsonl", RECORDS)
    (sessions / "s1" / "state.json").write_text("{}")
    history(sessions / "eph" / "messages.jsonl", RECORDS)
    (sessions / "eph" / "state.json").write_text('{"is_ephemeral": true}')
    import shutil
    await db.execute_write("UPDATE digest_meta SET value=100.0 WHERE key='owner_actions_since'")
    await db.execute_write("PRAGMA wal_checkpoint(TRUNCATE)")
    shutil.copy(tmp_path / "a.db", data / "analytics.db")
    import io
    out = io.StringIO()
    totals = dry_run(data, out)
    assert totals["sessions"] == 1 and totals["would_insert"] == 4
    assert "TOTALS" in out.getvalue() and "chat" not in out.getvalue()
    before = (data / "analytics.db").read_bytes()
    dry_run(data, io.StringIO())
    assert (data / "analytics.db").read_bytes() == before


async def test_background_task_is_cancellable(db, tmp_path):
    bf = OwnerActionBackfill(db, FakeSM(tmp_path, {}), lambda: 365)
    bf.start()
    await asyncio.sleep(0)
    await bf.stop()


# ---------------------------------------------------------------- permission route / queue stamp


async def test_permission_route_records_only_owner_answers(db):
    from unittest.mock import patch

    import httpx
    from fastapi import FastAPI

    from backend.application_service import ApplicationService
    from backend.permission_service import PermissionService
    from backend.routers import session_runtime
    from backend.tests.test_permission_service_session_grouping import (
        _make_context,
        _make_coordinator,
        _make_tool_call,
    )

    coord = _make_coordinator()
    writer = await make_writer(db)
    with (
        patch("backend.permission_service.PermissionRequestMessage"),
        patch("backend.permission_service.PermissionInfo"),
    ):
        svc = PermissionService(coordinator=coord, session_queues={})
        service = object.__new__(ApplicationService)
        service.coordinator = SimpleNamespace(permission_service=svc)
        app = FastAPI()
        app.include_router(
            session_runtime.build_router(SimpleNamespace(service=service, audit_writer=writer))
        )
        client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t")
        coord._tool_calls["Bashsess-a"] = _make_tool_call("sess-a", "Bash", {"command": "ls"})
        task = asyncio.create_task(
            svc.create_permission_callback("sess-a")("Bash", {"command": "ls"}, _make_context("Bash"))
        )
        for _ in range(50):
            await asyncio.sleep(0.01)
            if svc.pending_by_session.get("sess-a"):
                break
        rid = next(iter(svc.pending_by_session["sess-a"]))
        wrong = await client.post(f"/api/sessions/other/permission/{rid}", json={"decision": "allow"})
        assert wrong.status_code == 404
        ok = await client.post(f"/api/sessions/sess-a/permission/{rid}", json={"decision": "allow"})
        again = await client.post(f"/api/sessions/sess-a/permission/{rid}", json={"decision": "allow"})
        await task
    assert ok.status_code == 200 and again.status_code in (404, 409)
    await settle(writer)
    assert await rows(db) == {f"prompt:{rid}": "prompt_answered"}


def test_queue_stamp_marks_owner_queued_only():
    from backend.queue_processor import queue_stamp

    assert queue_stamp("q", {"owner_sent": True}) == {"queue_id": "q", "owner": True}
    assert queue_stamp("q", {"schedule_id": "s"}) == {"queue_id": "q", "schedule_id": "s"}
    assert queue_stamp("q", None) == {"queue_id": "q"}
