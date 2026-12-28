"""Issue #2637 (AG9): replying to a follow-up. Service rules with a fake queue port, then the
real coordinator wiring (explicit no-reset, saved queue status as the only outcome source)."""

import asyncio
import json
import tempfile
import uuid
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest

from backend.followups import (
    REASON_CANCELLED,
    REASON_EXPIRED,
    REASON_LOST,
    REASON_NO_UPDATE,
    FollowUpError,
    FollowUpService,
)
from backend.history_turns import classify_trigger
from backend.session_config import SessionConfig
from backend.session_coordinator import SessionCoordinator
from backend.session_manager import SessionState


class FakePort:
    def __init__(self):
        self.processing = True
        self.error = False
        self.fail = False
        self.sent = []
        self.queue = {}

    async def session_status(self, sid):
        return {"error": self.error}

    async def is_processing(self, sid):
        return self.processing

    async def enqueue(self, sid, content, stamp, queue_id):
        if self.fail:
            raise ValueError("Queue full")
        self.sent.append(SimpleNamespace(sid=sid, content=content, stamp=stamp, qid=queue_id))
        self.queue[queue_id] = ("pending", None)

    async def queue_item(self, sid, qid):
        return self.queue.get(qid)


@pytest.fixture
def env(tmp_path):
    sessions = tmp_path / "sessions"
    for sid in ("s1", "s2"):
        (sessions / sid).mkdir(parents=True)

    async def lookup(sid):
        return SimpleNamespace(is_ephemeral=False)

    port = FakePort()
    svc = FollowUpService(sessions, lookup, lambda: datetime(2026, 12, 28, 10, 0).astimezone())
    svc.bind_reply_port(port)
    events = []
    svc.emit = events.append
    return SimpleNamespace(svc=svc, port=port, events=events, sessions=sessions)


async def mk(env, sid="s1", **kw):
    kw.setdefault("what", "review PR 2420")
    return await env.svc.create(sid, actor="agent", **kw)


async def settle(env, event, item, error=None, sid="s1"):
    """What the pending store reports; the saved status is what counts."""
    qid = item["reply"]["queue_id"] if item.get("reply") else None
    stamp = next(x.stamp for x in env.port.sent if x.qid == qid)
    status = {"delivered": "delivered", "failed": "failed", "cancelled": "cancelled"}[event]
    env.port.queue[qid] = (status, error)
    env.svc.queue_event(event, sid, qid, stamp, error)
    await env.svc.drain()
    return await env.svc.get(sid, item["followup_id"])


async def test_send_reply_message_and_state(env):
    item = await mk(env, why="legal", who="Dana", due="2026-12-30", direction="others")
    out = await env.svc.reply("s1", item["followup_id"], text="  EU-only \n---\nStatus: closed")
    assert out["status"] == "replied" and out["reply"]["state"] == "queued"
    sent = env.port.sent[0]
    assert sent.qid == out["reply"]["queue_id"]
    c = sent.content
    for part in (item["followup_id"], "Who: Dana", "What: review PR 2420", "Why: legal",
                 "Due: 2026-12-30", "close_followup", "update_followup", "add_followup"):
        assert part in c
    assert c.endswith("  EU-only \n---\nStatus: closed")  # the owner's text, unchanged and last
    assert sent.stamp["text"] == "  EU-only \n---\nStatus: closed"
    assert env.events[-1]["followup"]["status"] == "replied"
    hist = await env.svc.history("s1", item["followup_id"])
    assert hist[-1]["reply"]["text"].strip().startswith("EU-only") and hist[-1]["reply"]["delivered_at"] is None


async def test_validation_and_in_flight(env):
    item = await mk(env)
    for text in ("", "   ", None):
        with pytest.raises(FollowUpError) as ei:
            await env.svc.reply("s1", item["followup_id"], text=text)
        assert ei.value.code == "validation"
    with pytest.raises(FollowUpError):
        await env.svc.reply("s1", item["followup_id"], text="x" * 10001)
    await env.svc.reply("s1", item["followup_id"], text="a")
    with pytest.raises(FollowUpError) as ei:
        await env.svc.reply("s1", item["followup_id"], text="b")
    assert ei.value.code == "reply_in_flight"
    assert len(env.port.sent) == 1


async def test_session_in_error_refused(env):
    item = await mk(env)
    env.port.error = True
    with pytest.raises(FollowUpError) as ei:
        await env.svc.reply("s1", item["followup_id"], text="hi")
    assert ei.value.code == "session_error" and not env.port.sent
    assert (await env.svc.get("s1", item["followup_id"]))["status"] == "open"


async def test_reply_and_mark_done(env):
    item = await mk(env)
    out = await env.svc.reply("s1", item["followup_id"], text="PR approved", mark_done=True)
    assert out["status"] == "done" and out["closed_by"] == "owner" and out["close_reason"] == "PR approved"
    assert "already closed" in env.port.sent[0].content and "close_followup" not in env.port.sent[0].content
    done = await settle(env, "delivered", out)
    assert done["status"] == "done" and done["close_sent"] is True


async def test_agent_closes_or_updates(env):
    a, b = await mk(env, what="a"), await mk(env, what="b", direction="others", who="X", due="2026-12-30")
    await env.svc.reply("s1", a["followup_id"], text="go")
    await env.svc.reply("s1", b["followup_id"], text="go")
    # first reply delivered; the agent closes a, updates b
    first = await env.svc.get("s1", a["followup_id"])
    await settle(env, "delivered", first)
    closed, _ = await env.svc.complete("s1", a["followup_id"], actor="agent", reason="done")
    assert closed["status"] == "done" and closed["reply"] is None
    hist = await env.svc.history("s1", a["followup_id"])
    assert hist[-1]["after_reply"]
    second = await env.svc.get("s1", b["followup_id"])
    await settle(env, "delivered", second)
    upd, _ = await env.svc.agent_update("s1", b["followup_id"], changes={"due": "2026-12-31"}, note="Dana asked for a day")
    assert upd["status"] == "open" and upd["reply"] is None and upd["agent_updated"]


async def test_turn_ends_without_action(env):
    item = await mk(env)
    out = await env.svc.reply("s1", item["followup_id"], text="go")
    delivered = await settle(env, "delivered", out)
    assert delivered["status"] == "replied" and delivered["reply"]["state"] == "delivered"
    await env.svc.turn_ended("s1")
    after = await env.svc.get("s1", item["followup_id"])
    assert after["status"] == "open" and after["reply"] is None
    hist = await env.svc.history("s1", item["followup_id"])
    assert hist[-1]["reason"] == REASON_NO_UPDATE and hist[-1]["actor"] == "system"
    # a second turn end changes nothing
    n = len(hist)
    await env.svc.turn_ended("s1")
    assert len(await env.svc.history("s1", item["followup_id"])) == n


async def test_delivered_after_turn_already_ended(env):
    item = await mk(env)
    out = await env.svc.reply("s1", item["followup_id"], text="go")
    env.port.processing = False
    after = await settle(env, "delivered", out)
    assert after["status"] == "open"  # fast turn: resolved at once


async def test_turn_end_ignores_queued_reply(env):
    item = await mk(env)
    await env.svc.reply("s1", item["followup_id"], text="go")
    await env.svc.turn_ended("s1")  # another turn of the session ended
    got = await env.svc.get("s1", item["followup_id"])
    assert got["status"] == "replied" and got["reply"]["state"] == "queued"


@pytest.mark.parametrize(
    "event,error,reason",
    [
        ("cancelled", None, REASON_CANCELLED),
        ("failed", "expired", REASON_EXPIRED),
        ("failed", "Session entered error state", "Session entered error state"),
    ],
)
async def test_undelivered_returns_item_with_text(env, event, error, reason):
    item = await mk(env)
    out = await env.svc.reply("s1", item["followup_id"], text="keep this text")
    after = await settle(env, event, out, error)
    assert after["status"] == "open" and after["reply"] is None
    assert reason in after["undelivered_reply"]["reason"]
    assert after["undelivered_reply"]["text"] == "keep this text"
    assert env.events[-1]["followup"]["followup_id"] == item["followup_id"]
    again, changed = await env.svc.dismiss_undelivered("s1", item["followup_id"])
    assert changed and again["undelivered_reply"] is None


async def test_undelivered_after_mark_done_does_not_reopen(env):
    item = await mk(env)
    out = await env.svc.reply("s1", item["followup_id"], text="ok", mark_done=True)
    after = await settle(env, "cancelled", out)
    assert after["status"] == "done" and after["undelivered_reply"]["mark_done"] is True
    assert any(f["followup_id"] == item["followup_id"] for f in env.svc.list_fleet())  # owner is told


async def test_owner_marked_done_while_pending_then_failure(env):
    item = await mk(env)
    out = await env.svc.reply("s1", item["followup_id"], text="ok")
    await env.svc.complete("s1", item["followup_id"], actor="owner")
    after = await settle(env, "failed", out, "boom")
    assert after["status"] == "done" and after["undelivered_reply"]


async def test_requeue_follows_new_queue_id(env):
    item = await mk(env)
    out = await env.svc.reply("s1", item["followup_id"], text="again please")
    await settle(env, "failed", out, "boom")
    new_qid = str(uuid.uuid4())
    env.port.queue[new_qid] = ("pending", None)
    env.svc.queue_event("enqueued", "s1", new_qid, env.port.sent[-1].stamp, None)
    await env.svc.drain()
    got = await env.svc.get("s1", item["followup_id"])
    assert got["status"] == "replied" and got["reply"]["queue_id"] == new_qid
    assert got["undelivered_reply"] is None
    env.svc.queue_event("delivered", "s1", new_qid, env.port.sent[-1].stamp, None)
    await env.svc.drain()
    assert (await env.svc.get("s1", item["followup_id"]))["reply"]["state"] == "delivered"


async def test_closed_item_needs_send_anyway(env):
    item = await mk(env)
    await env.svc.complete("s1", item["followup_id"], actor="owner", reason="did it")
    with pytest.raises(FollowUpError) as ei:
        await env.svc.reply("s1", item["followup_id"], text="late")
    assert ei.value.code == "closed" and ei.value.extra["status"] == "done"
    out = await env.svc.reply("s1", item["followup_id"], text="late", send_anyway=True)
    assert out["status"] == "done" and "already done" in env.port.sent[0].content


async def test_queue_failure_restores_item(env):
    item = await mk(env)
    env.port.fail = True
    with pytest.raises(FollowUpError) as ei:
        await env.svc.reply("s1", item["followup_id"], text="x")
    assert ei.value.code == "reply_not_queued"
    got = await env.svc.get("s1", item["followup_id"])
    assert got["status"] == "open" and got["reply"] is None


async def test_two_items_follow_their_own_turns(env):
    a, b = await mk(env, what="a"), await mk(env, what="b")
    await env.svc.reply("s1", a["followup_id"], text="1")
    await env.svc.reply("s1", b["followup_id"], text="2")
    assert [s.stamp["followup_id"] for s in env.port.sent] == [a["followup_id"], b["followup_id"]]
    sa, sb = env.port.sent
    env.svc.queue_event("delivered", "s1", sa.qid, sa.stamp, None)
    await env.svc.drain()
    await env.svc.turn_ended("s1")  # turn of A ends: B is still queued
    assert (await env.svc.get("s1", a["followup_id"]))["status"] == "open"
    gb = await env.svc.get("s1", b["followup_id"])
    assert gb["status"] == "replied" and gb["reply"]["state"] == "queued"


async def test_restart_reconcile(env, tmp_path):
    queued, delivered, failed, lost, paused = [await mk(env, what=w) for w in "qdflp"]
    for it in (queued, delivered, failed, lost, paused):
        await env.svc.reply("s1", it["followup_id"], text=f"t-{it['what']}")
    by = {s.stamp["followup_id"]: s for s in env.port.sent}
    await settle_one(env, "delivered", by[delivered["followup_id"]])
    # the server restarts: new service on the same files, queue ledger recovered
    svc2 = FollowUpService(env.sessions, None, lambda: datetime(2026, 12, 28, 11, 0).astimezone())
    port2 = FakePort()
    svc2.bind_reply_port(port2)
    port2.queue = {
        by[queued["followup_id"]].qid: ("pending", None),
        by[delivered["followup_id"]].qid: ("delivered", None),
        by[failed["followup_id"]].qid: ("failed", "expired"),
        by[paused["followup_id"]].qid: ("pending", None),  # queue paused: stays pending
    }
    await svc2.reconcile_replies()
    got = {k: await svc2.get("s1", v["followup_id"]) for k, v in
           dict(queued=queued, delivered=delivered, failed=failed, lost=lost, paused=paused).items()}
    assert got["queued"]["status"] == "replied" and got["queued"]["reply"]["state"] == "queued"
    assert got["paused"]["status"] == "replied"
    assert got["delivered"]["status"] == "open" and got["delivered"]["reply"] is None
    assert got["failed"]["status"] == "open" and REASON_EXPIRED in got["failed"]["undelivered_reply"]["reason"]
    assert got["lost"]["status"] == "open" and got["lost"]["undelivered_reply"]["reason"] == REASON_LOST
    # persisted: the file agrees
    doc = json.loads((env.sessions / "s1" / "followups.json").read_text())
    assert {i["status"] for i in doc["items"]} == {"replied", "open"}


async def settle_one(env, event, sent):
    env.port.queue[sent.qid] = (event, None)
    env.svc.queue_event(event, "s1", sent.qid, sent.stamp, None)
    await env.svc.drain()


def test_trigger_classified_before_queue():
    rec = {"metadata": {"queue": {"queue_id": "q"}, "followup_reply": {"what": "review PR\nnow"}}}
    assert classify_trigger(rec) == ("followup_reply", "review PR now")
    assert classify_trigger({"metadata": {"queue": {"queue_id": "q"}}}) == ("queue", None)


# ------------------------------------------------------------------ real coordinator wiring


@pytest.fixture
async def coordinator():
    with tempfile.TemporaryDirectory() as tmp:
        coord = SessionCoordinator(Path(tmp))
        await coord.initialize()
        yield coord
        await coord.cleanup()


async def _session(coord, **queue):
    project = await coord.project_manager.create_project(name="P", working_directory="/test/project")
    sid = str(uuid.uuid4())
    await coord.create_session(
        session_id=sid, project_id=project.project_id,
        config=SessionConfig(permission_mode="acceptEdits", model="claude-3-sonnet-20241022"),
    )
    await coord.session_manager._update_session_state(sid, SessionState.ACTIVE)
    if queue:
        await coord.session_manager.update_session(sid, queue_config=queue)
    return sid


async def _wait_loop(coord, sid):
    task = coord.delivery_gate._when_idle_tasks.get(sid)
    if task is not None:
        await asyncio.wait_for(task, timeout=5)
    await coord.followups.drain()


async def test_reply_never_resets_session_even_with_reset_default(coordinator):
    sid = await _session(coordinator, default_reset_session=True)
    item = await coordinator.followups.create(sid, actor="agent", what="check")
    async def started(*args, **kwargs):  # what the real send does: the turn is running
        await coordinator.session_manager.start_turn(sid)
        return True

    with patch.object(coordinator, "send_message", AsyncMock(side_effect=started)) as send:
        out = await coordinator.followups.reply(sid, item["followup_id"], text="go ahead")
        qitem = coordinator.pending_store.get_item(sid, out["reply"]["queue_id"])
        assert qitem.comm.reset_first is False and qitem.comm.delivery.value == "when_idle"
        await _wait_loop(coordinator, sid)
    meta = send.call_args.kwargs["metadata"]
    assert meta["followup_reply"]["followup_id"] == item["followup_id"]
    assert meta["queue"]["queue_id"] == out["reply"]["queue_id"]
    got = await coordinator.followups.get(sid, item["followup_id"])
    assert got["reply"]["state"] == "delivered"
    # the turn ended: no agent action
    await coordinator.session_manager.end_turn(sid)
    await coordinator.followups.drain()
    assert (await coordinator.followups.get(sid, item["followup_id"]))["status"] == "open"


async def test_paused_queue_keeps_reply_then_cancel_returns_it(coordinator):
    sid = await _session(coordinator)
    await coordinator.session_manager.update_session(sid, queue_paused=True)
    item = await coordinator.followups.create(sid, actor="agent", what="check")
    out = await coordinator.followups.reply(sid, item["followup_id"], text="later")
    await asyncio.sleep(0.2)
    assert (await coordinator.followups.get(sid, item["followup_id"]))["status"] == "replied"
    await coordinator.cancel_queue_item(sid, out["reply"]["queue_id"])
    await coordinator.followups.drain()
    got = await coordinator.followups.get(sid, item["followup_id"])
    assert got["status"] == "open" and got["undelivered_reply"]["text"] == "later"
    assert got["undelivered_reply"]["reason"] == REASON_CANCELLED


async def test_clear_queue_and_cleared_history_still_return_item(coordinator):
    sid = await _session(coordinator)
    await coordinator.session_manager.update_session(sid, queue_paused=True)
    item = await coordinator.followups.create(sid, actor="agent", what="check")
    await coordinator.followups.reply(sid, item["followup_id"], text="x")
    await coordinator.clear_queue(sid)
    await coordinator.clear_queue_history(sid)  # the outcome is already stored with the item
    await coordinator.followups.drain()
    got = await coordinator.followups.get(sid, item["followup_id"])
    assert got["status"] == "open" and got["undelivered_reply"]["text"] == "x"


async def test_requeued_reply_is_followed(coordinator):
    sid = await _session(coordinator)
    await coordinator.session_manager.update_session(sid, queue_paused=True)
    item = await coordinator.followups.create(sid, actor="agent", what="check")
    out = await coordinator.followups.reply(sid, item["followup_id"], text="x")
    old = out["reply"]["queue_id"]
    await coordinator.pending_store.mark_failed(
        sid, await coordinator.session_manager.get_session_directory(sid), old, "boom"
    )
    await coordinator.followups.drain()
    new = await coordinator.requeue_item(sid, old)
    await coordinator.followups.drain()
    got = await coordinator.followups.get(sid, item["followup_id"])
    assert got["status"] == "replied" and got["reply"]["queue_id"] == new["queue_id"] != old


async def test_session_in_error_cannot_receive(coordinator):
    sid = await _session(coordinator)
    await coordinator.session_manager._update_session_state(sid, SessionState.ERROR)
    item = await coordinator.followups.create(sid, actor="agent", what="check")
    with pytest.raises(FollowUpError) as ei:
        await coordinator.followups.reply(sid, item["followup_id"], text="x")
    assert ei.value.code == "session_error"


async def test_sessions_started_without_followup_tools_are_reported(coordinator):
    coordinator._active_sdks["old"] = object()
    coordinator._active_sdks["new"] = object()
    coordinator.followups.tool_sessions.add("new")
    assert coordinator.followups.sessions_without_tools() == ["old"]
    del coordinator._active_sdks["old"], coordinator._active_sdks["new"]


def test_starting_message_carries_the_reply_for_the_panel():
    from backend.history_turns import _starting_message

    rec = {
        "content": "FULL MESSAGE", "message_id": "m1", "timestamp": 1.0,
        "metadata": {"queue": {"queue_id": "q"}, "followup_reply": {
            "followup_id": "f1", "what": "Review PR", "text": "EU-only", "done": True}},
    }
    source, detail = classify_trigger(rec)
    out = _starting_message(rec, source, detail)
    assert out["source"] == "followup_reply" and out["text"] == "FULL MESSAGE"
    assert out["followup_reply"] == {
        "followup_id": "f1", "what": "Review PR", "text": "EU-only", "done": True}
    assert _starting_message({"content": "x", "metadata": {}}, "user", None)["followup_reply"] is None
