"""Issue #2670 (follow-up history H1): turn and run on every action, records that outlive the
session, retention. Service rules with a fake port, then the real coordinator wiring."""

import asyncio
import json
import logging
import tempfile
import time
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.analytics.audit_writer import AuditWriter
from backend.analytics.database import AnalyticsDB
from backend.data_storage import DataStorageManager
from backend.followups import KEPT_DIR, FollowUpError, FollowUpService
from backend.session_config import SessionConfig
from backend.session_coordinator import SessionCoordinator
from backend.session_manager import SessionState

NOW = datetime(2026, 12, 28, 10, 0).astimezone()


class FakePort:
    """Position, turn windows and the queue, like the coordinator's adapter."""

    def __init__(self):
        self.pos: tuple[int, int] | None = (3, 1)
        self.windows: dict | None = None
        self.queue = {}
        self.sent = []
        self.window_calls = 0

    async def position(self, sid):
        return self.pos

    async def turn_windows(self, sid, earliest):
        self.window_calls += 1
        return self.windows

    async def session_status(self, sid):
        return {"error": False}

    async def is_processing(self, sid):
        return True

    async def enqueue(self, sid, content, stamp, queue_id):
        self.sent.append(SimpleNamespace(stamp=stamp, qid=queue_id))
        self.queue[queue_id] = ("pending", None)

    async def queue_item(self, sid, qid):
        return self.queue.get(qid)

    def running_sessions(self):
        return []


def make(tmp_path, now=lambda: NOW, sids=("s1", "s2")):
    sessions = tmp_path / "sessions"
    for sid in sids:
        (sessions / sid).mkdir(parents=True, exist_ok=True)

    async def lookup(sid):
        return SimpleNamespace(is_ephemeral=False)

    svc = FollowUpService(sessions, lookup, now)
    port = FakePort()
    svc.bind_reply_port(port)
    return svc, port, sessions


def iso(dt):
    return dt.astimezone(UTC).isoformat()


# ------------------------------------------------------------------ turn and run on actions


async def test_agent_actions_record_turn_and_run(tmp_path):
    svc, port, _ = make(tmp_path)
    item = await svc.create("s1", actor="agent", what="check the build")
    assert (item["created_turn"], item["created_run"]) == (3, 1)
    port.pos = (5, 1)
    await svc.agent_update("s1", item["followup_id"], changes={"why": "flaky"}, note="n")
    port.pos = (2, 2)  # after a reset: turn numbers restart, the run moved on
    await svc.complete("s1", item["followup_id"], actor="agent", reason="fixed")
    hist = await svc.history("s1", item["followup_id"])
    assert [(h["turn"], h["run"]) for h in hist] == [(5, 1), (2, 2)]


async def test_owner_and_system_actions_record_none(tmp_path):
    svc, port, _ = make(tmp_path)
    owned = await svc.create("s1", actor="owner", what="mine", due="2026-12-30")
    assert owned["created_turn"] is None and owned["created_run"] is None
    fid = owned["followup_id"]
    await svc.snooze("s1", fid, actor="owner", until="2026-12-30")
    await svc.reopen("s1", fid, actor="owner")
    await svc.complete("s1", fid, actor="owner")
    await svc.reopen("s1", fid, actor="owner")
    await svc.ignore("s1", fid, actor="owner")
    await svc.reopen("s1", fid, actor="owner")
    await svc.edit("s1", fid, actor="owner", changes={"due": None})
    assert all((h["turn"], h["run"]) == (None, None) for h in await svc.history("s1", fid))


async def test_position_failure_or_missing_records_none(tmp_path):
    svc, port, _ = make(tmp_path)
    port.pos = None
    item = await svc.create("s1", actor="agent", what="x")
    await svc.complete("s1", item["followup_id"], actor="agent")
    assert (await svc.history("s1", item["followup_id"]))[0]["turn"] is None

    async def boom(sid):
        raise RuntimeError("index exploded")

    port.position = boom
    item = await svc.create("s1", actor="agent", what="y")
    assert item["created_turn"] is None


async def test_reply_records_the_turn_it_started(tmp_path):
    svc, port, _ = make(tmp_path)
    item = await svc.create("s1", actor="agent", what="x")
    fid = item["followup_id"]
    out = await svc.reply("s1", fid, text="go")
    hist = await svc.history("s1", fid)
    assert (hist[-1]["turn"], hist[-1]["run"]) == (None, None)  # queued: no turn yet
    rid = out["reply"]["reply_id"]
    assert await svc.reply_started("s1", fid, rid, 7, 2) is True
    hist = await svc.history("s1", fid)
    assert (hist[-1]["turn"], hist[-1]["run"]) == (7, 2)
    assert await svc.reply_started("s1", fid, rid, 9, 2) is False  # once
    assert (await svc.history("s1", fid))[-1]["turn"] == 7
    assert out["revision"] == (await svc.get("s1", fid))["revision"]  # no revision change
    assert await svc.reply_started("s1", fid, "nope", 1, 1) is False
    assert await svc.reply_started("s1", "nope", rid, 1, 1) is False


async def test_requeued_reply_turn_lands_on_the_new_entry(tmp_path):
    svc, port, _ = make(tmp_path)
    item = await svc.create("s1", actor="agent", what="x")
    fid = item["followup_id"]
    out = await svc.reply("s1", fid, text="go")
    qid, rid = out["reply"]["queue_id"], out["reply"]["reply_id"]
    stamp = port.sent[0].stamp
    port.queue[qid] = ("cancelled", None)
    svc.queue_event("cancelled", "s1", qid, stamp, None)
    await svc.drain()
    new_qid = str(uuid.uuid4())
    port.queue[new_qid] = ("pending", None)
    svc.queue_event("enqueued", "s1", new_qid, stamp, None)
    await svc.drain()
    assert await svc.reply_started("s1", fid, rid, 4, 1)
    entries = [h for h in await svc.history("s1", fid) if h.get("reply")]
    assert [e["turn"] for e in entries] == [None, 4]  # the attempt that started carries it


# ------------------------------------------------------------------ in-place upgrade and backfill


def legacy_doc(created, entries):
    return {
        "version": 1,
        "items": [{
            "followup_id": "f-legacy", "direction": "you", "who": None, "what": "legacy text",
            "why": None, "due": None, "status": "open", "source": "agent", "closed_by": None,
            "close_reason": None, "close_sent": False, "created_at": iso(created),
            "updated_at": iso(created), "closed_at": None, "agent_updated": False,
            "revision": 4, "history": entries,
        }],
    }


def entry(at, actor, **kw):
    return {"at": iso(at), "actor": actor, "from": "open", "to": "open", "reason": None, **kw}


def write_legacy(sessions, sid, doc):
    path = sessions / sid / "followups.json"
    path.write_text(json.dumps(doc), encoding="utf-8")
    return path


def window(number, start, end, status="done", queue_id=None):
    return {
        "number": number, "started_at": start.timestamp(),
        "ended_at": end.timestamp() if end else None, "status": status, "queue_id": queue_id,
    }


async def test_legacy_file_loads_unchanged_and_backfill_places_only_clear_entries(tmp_path):
    t0 = NOW - timedelta(hours=10)
    e_in = entry(t0 + timedelta(minutes=5), "agent", update=True, reason="inside turn 1")
    e_gap = entry(t0 + timedelta(minutes=45), "agent", update=True)  # between turns
    e_owner = entry(t0 + timedelta(minutes=6), "owner")  # owner actions get none
    e_old = entry(t0 - timedelta(days=3), "agent", update=True)  # before this run's first turn
    e_reply = entry(t0 + timedelta(minutes=50), "owner", reply={"reply_id": "r1", "queue_id": "q9"})
    sessions = tmp_path / "sessions"
    sessions.mkdir()
    (sessions / "s1").mkdir()
    doc = legacy_doc(t0 + timedelta(minutes=1), [e_old, e_in, e_owner, e_gap, e_reply])
    path = write_legacy(sessions, "s1", doc)
    original = path.read_text()

    svc, port, _ = make(tmp_path)
    item = await svc.get("s1", "f-legacy")  # loads unchanged
    assert item["what"] == "legacy text" and item["revision"] == 4
    assert path.read_text() == original  # loading never rewrites
    port.windows = {"run": 2, "turns": [
        window(2, t0 + timedelta(minutes=48), t0 + timedelta(minutes=55), queue_id="q9"),
        window(1, t0, t0 + timedelta(minutes=30)),
    ]}
    placed = await svc.backfill_turns()
    hist = await svc.history("s1", "f-legacy")
    by_reason = {(h["actor"], h["at"]): (h["turn"], h["run"]) for h in hist}
    assert by_reason[("agent", iso(t0 + timedelta(minutes=5)))] == (1, 2)
    assert by_reason[("agent", iso(t0 + timedelta(minutes=45)))] == (None, None)
    assert by_reason[("agent", iso(t0 - timedelta(days=3)))] == (None, None)
    assert by_reason[("owner", iso(t0 + timedelta(minutes=6)))] == (None, None)
    assert by_reason[("owner", iso(t0 + timedelta(minutes=50)))] == (2, 2)  # by queue item
    assert (await svc.get("s1", "f-legacy"))["created_turn"] == 1  # inside turn 1
    assert placed == 3
    assert (await svc.get("s1", "f-legacy"))["revision"] == 4  # nothing owner-visible changed
    # idempotent, and survives a restart
    again = FollowUpService(sessions, None, lambda: NOW)
    again.bind_reply_port(port)
    calls = port.window_calls
    assert await again.backfill_turns() == 0 and await svc.backfill_turns() == 0
    assert port.window_calls == calls  # marked: the history is not read again
    assert [(h["turn"], h["run"]) for h in await again.history("s1", "f-legacy")] == [
        (h["turn"], h["run"]) for h in hist
    ]


async def test_backfill_waits_while_turns_are_unreadable_and_keeps_the_text(tmp_path):
    t0 = NOW - timedelta(hours=5)
    sessions = tmp_path / "sessions"
    (sessions / "s1").mkdir(parents=True)
    write_legacy(sessions, "s1", legacy_doc(t0, [entry(t0 + timedelta(minutes=1), "agent", update=True)]))
    svc, port, _ = make(tmp_path)
    port.windows = None  # index building / run unknown
    assert await svc.backfill_turns() == 0
    assert "turn" not in (await svc.history("s1", "f-legacy"))[0]  # nothing written, not marked
    port.windows = {"run": 1, "turns": [window(1, t0, t0 + timedelta(minutes=5))]}
    assert await svc.backfill_turns() == 2  # the entry and the item's creation
    assert (await svc.history("s1", "f-legacy"))[0]["turn"] == 1


async def test_running_turn_counts_only_when_running(tmp_path):
    t0 = NOW - timedelta(hours=1)
    svc, _port, _ = make(tmp_path)
    windows = {"run": 1, "turns": [window(4, t0, None, status="running")]}
    assert svc._window_turn(windows, t0.timestamp() + 5) == 4
    windows = {"run": 1, "turns": [window(4, t0, None, status="continued")]}
    assert svc._window_turn(windows, t0.timestamp() + 5) is None


# ------------------------------------------------------------------ deletion keeps the records


async def test_deleted_session_keeps_records_with_names(tmp_path):
    svc, port, sessions = make(tmp_path)
    keep = await svc.create("s1", actor="agent", what="open one", who="Dana", due="2026-12-30", direction="others")
    done = await svc.create("s1", actor="owner", what="done one")
    await svc.complete("s1", done["followup_id"], actor="owner", reason="ok")
    other = await svc.create("s2", actor="agent", what="other session")
    await svc.preserve_for_delete("s1", session_name="Build bot", project_id="p1", project_name="Proj")
    assert (tmp_path / KEPT_DIR / "s1.json").exists()
    import shutil
    shutil.rmtree(sessions / "s1")
    await svc.on_session_deleted("s1")

    fleet = svc.list_fleet()
    assert [i["followup_id"] for i in fleet] == [other["followup_id"]]  # not in active sections
    assert svc.digest_counts()["new_asks"] == 1
    kept = {i["followup_id"]: i for i in svc.list_kept()}
    assert set(kept) == {keep["followup_id"], done["followup_id"]}
    k = kept[keep["followup_id"]]
    assert (k["session_name"], k["project_name"], k["project_id"]) == ("Build bot", "Proj", "p1")
    assert k["session_deleted"] is True and k["session_deleted_at"] and k["status"] == "open"
    assert (await svc.get("s1", keep["followup_id"]))["what"] == "open one"
    assert (await svc.history("s1", done["followup_id"]))[0]["to"] == "done"
    closed = await svc.list_closed("s1")
    assert closed["total"] == 1

    # read-only: nothing can be changed or reopened
    calls = [
        svc.complete("s1", keep["followup_id"], actor="owner"),
        svc.reopen("s1", done["followup_id"], actor="owner"),
        svc.edit("s1", keep["followup_id"], actor="owner", changes={"what": "x"}),
        svc.agent_update("s1", keep["followup_id"], changes={}, note="n"),
        svc.snooze("s1", keep["followup_id"], actor="owner", until="2027-01-05"),
    ]
    for coro in calls:
        with pytest.raises(FollowUpError) as ei:
            await coro
        assert ei.value.code == "session_deleted"
    assert await svc.sweep_snoozes() == []

    # a restart reads them back
    again = FollowUpService(sessions, None, lambda: NOW)
    assert {i["followup_id"] for i in again.list_kept()} == set(kept)
    assert [i["followup_id"] for i in again.list_fleet()] == [other["followup_id"]]
    assert again.list_kept()[0]["project_name"] == "Proj"


async def test_delete_without_preserve_still_keeps_records(tmp_path):
    svc, _port, sessions = make(tmp_path)
    item = await svc.create("s1", actor="agent", what="x")
    import shutil
    shutil.rmtree(sessions / "s1")
    await svc.on_session_deleted("s1", session_name="N", project_name="P")
    assert svc.list_kept()[0]["session_name"] == "N"
    assert (tmp_path / KEPT_DIR / "s1.json").exists() and item


async def test_failed_delete_drops_the_preserved_copy_but_a_finished_one_stays(tmp_path):
    svc, _port, sessions = make(tmp_path)
    await svc.create("s1", actor="agent", what="x")
    await svc.preserve_for_delete("s1", session_name="N")
    await svc.discard_preserved("s1")  # the session directory is still there
    assert not (tmp_path / KEPT_DIR / "s1.json").exists()
    assert len(svc.list_session("s1")) == 1
    await svc.create("s2", actor="agent", what="y")
    await svc.preserve_for_delete("s2", session_name="N")
    import shutil
    shutil.rmtree(sessions / "s2")  # the delete got further than it reported
    await svc.discard_preserved("s2")
    assert (tmp_path / KEPT_DIR / "s2.json").exists()  # the only copy is kept


async def test_stale_preserve_file_is_dropped_at_boot_and_corrupt_one_kept_aside(tmp_path, caplog):
    svc, _port, sessions = make(tmp_path)
    await svc.create("s1", actor="agent", what="secret follow-up text")
    await svc.preserve_for_delete("s1", session_name="N")  # crash: session directory never removed
    (tmp_path / KEPT_DIR / "gone.json").write_text("{not json", encoding="utf-8")
    with caplog.at_level(logging.DEBUG):
        again = FollowUpService(sessions, None, lambda: NOW)
    assert not (tmp_path / KEPT_DIR / "s1.json").exists()
    assert len(again.list_session("s1")) == 1  # the live file is the truth
    assert again.list_kept() == []
    assert list((tmp_path / KEPT_DIR).glob("gone.corrupt-*.bak"))
    assert "secret follow-up text" not in caplog.text


# ------------------------------------------------------------------ retention


def aged(svc, sid, fid, **fields):
    item = svc._find_any(sid, fid)
    item.update(fields)
    svc._save(sid) if sid in svc._items else None


async def test_retention_prunes_closed_from_the_close_never_open(tmp_path):
    svc, _port, sessions = make(tmp_path)
    old_closed = await svc.create("s1", actor="owner", what="closed long ago")
    new_closed = await svc.create("s1", actor="owner", what="closed recently")
    old_open = await svc.create("s1", actor="owner", what="old but open")
    old_snoozed = await svc.create("s1", actor="owner", what="old snoozed", due="2026-12-30")
    for it in (old_closed, new_closed):
        await svc.complete("s1", it["followup_id"], actor="owner")
    await svc.snooze("s1", old_snoozed["followup_id"], actor="owner", until="2026-12-30")
    long_ago = iso(NOW - timedelta(days=400))
    aged(svc, "s1", old_closed["followup_id"], closed_at=long_ago, created_at=long_ago)
    aged(svc, "s1", new_closed["followup_id"], closed_at=iso(NOW - timedelta(days=10)), created_at=long_ago)
    aged(svc, "s1", old_open["followup_id"], created_at=long_ago, updated_at=long_ago)
    aged(svc, "s1", old_snoozed["followup_id"], created_at=long_ago)
    assert await svc.prune_retention(365) == 1
    ids = {i["followup_id"] for i in svc._items["s1"]}
    assert ids == {new_closed["followup_id"], old_open["followup_id"], old_snoozed["followup_id"]}
    on_disk = json.loads((sessions / "s1" / "followups.json").read_text())
    assert {i["followup_id"] for i in on_disk["items"]} == ids
    # lowering the setting applies at the next cycle
    assert await svc.prune_retention(30) == 0  # recent close (10 days) stays
    assert await svc.prune_retention(5) == 1
    assert {i["followup_id"] for i in svc._items["s1"]} == {old_open["followup_id"], old_snoozed["followup_id"]}
    assert await svc.prune_retention(30) == 0 and len(svc.list_session("s1")) == 2


async def test_retention_keeps_what_the_owner_still_sees(tmp_path):
    svc, _port, _ = make(tmp_path)
    long_ago = iso(NOW - timedelta(days=500))
    ignored = await svc.create("s1", actor="owner", what="ignored, agent updated since")
    await svc.ignore("s1", ignored["followup_id"], actor="owner")
    await svc.agent_update("s1", ignored["followup_id"], changes={}, note="still relevant")
    plain = await svc.create("s1", actor="owner", what="plain ignored")
    await svc.ignore("s1", plain["followup_id"], actor="owner")
    undelivered = await svc.create("s1", actor="owner", what="reply never arrived")
    await svc.complete("s1", undelivered["followup_id"], actor="owner")
    for it in (ignored, plain, undelivered):
        aged(svc, "s1", it["followup_id"], closed_at=long_ago)
    aged(svc, "s1", undelivered["followup_id"], undelivered_reply={"text": "t", "reason": "r"})
    assert await svc.prune_retention(365) == 1
    assert {i["followup_id"] for i in svc._items["s1"]} == {
        ignored["followup_id"], undelivered["followup_id"],
    }


async def test_retention_for_deleted_sessions_counts_open_from_deletion(tmp_path):
    clock = {"now": NOW - timedelta(days=400)}
    svc, _port, sessions = make(tmp_path, now=lambda: clock["now"])
    open_item = await svc.create("s1", actor="owner", what="open when deleted")
    closed = await svc.create("s1", actor="owner", what="closed before")
    await svc.complete("s1", closed["followup_id"], actor="owner")
    clock["now"] = NOW - timedelta(days=100)  # the session is deleted 100 days ago
    await svc.preserve_for_delete("s1", session_name="N")
    import shutil
    shutil.rmtree(sessions / "s1")
    await svc.on_session_deleted("s1")
    clock["now"] = NOW
    await svc.create("s2", actor="owner", what="something recent anchors the cutoff")
    # closed 400 days ago -> gone; the open one counts from the deletion (100 days) -> stays
    assert await svc.prune_retention(365) == 1
    assert [i["followup_id"] for i in svc.list_kept()] == [open_item["followup_id"]]
    assert await svc.prune_retention(90) == 1  # now older than 90 days since deletion
    assert svc.list_kept() == [] and not (tmp_path / KEPT_DIR / "s1.json").exists()
    assert await FollowUpService(sessions, None, lambda: NOW).prune_retention(30) == 0


async def test_retention_is_anchored_to_the_newest_record(tmp_path):
    clock = {"now": NOW - timedelta(days=1000)}
    svc, _port, _ = make(tmp_path, now=lambda: clock["now"])
    item = await svc.create("s1", actor="owner", what="x")
    await svc.complete("s1", item["followup_id"], actor="owner")
    clock["now"] = NOW  # idle install: nothing newer than the close was ever written
    assert await svc.prune_retention(365) == 0
    assert len(svc._items["s1"]) == 1


async def test_retention_removes_in_bounded_batches(tmp_path, monkeypatch):
    import backend.followups as mod

    monkeypatch.setattr(mod, "PRUNE_BATCH", 3)
    monkeypatch.setattr(mod, "PRUNE_PAUSE_SECONDS", 0)
    svc, _port, sessions = make(tmp_path)
    saves = []
    real = svc._save
    svc._save = lambda sid: (saves.append(len(svc._items[sid])), real(sid))[1]
    for n in range(8):
        it = await svc.create("s1", actor="owner", what=f"c{n}")
        await svc.complete("s1", it["followup_id"], actor="owner")
        svc._find("s1", it["followup_id"])["closed_at"] = iso(NOW - timedelta(days=500))
    keep = await svc.create("s1", actor="owner", what="open")
    saves.clear()
    assert await svc.prune_retention(365) == 8
    assert saves == [6, 3, 1]  # three writes of at most 3 items each
    assert [i["followup_id"] for i in svc._items["s1"]] == [keep["followup_id"]]


async def test_retention_loop_reads_the_setting_live(tmp_path, monkeypatch):
    import backend.followups as mod

    monkeypatch.setattr(mod, "MAINTENANCE_INTERVAL_SECONDS", 0.05)
    svc, _port, _ = make(tmp_path)
    it = await svc.create("s1", actor="owner", what="x")
    await svc.complete("s1", it["followup_id"], actor="owner")
    svc._find("s1", it["followup_id"])["closed_at"] = iso(NOW - timedelta(days=100))
    days = {"v": 365}
    svc.retention_days = lambda: days["v"]
    svc.start()
    try:
        await asyncio.sleep(0.2)
        assert len(svc._items["s1"]) == 1
        days["v"] = 30
        for _ in range(40):
            await asyncio.sleep(0.05)
            if not svc._items["s1"]:
                break
        assert svc._items["s1"] == []
    finally:
        await svc.stop()


async def test_follow_up_text_is_never_logged(tmp_path, caplog):
    svc, port, sessions = make(tmp_path)
    with caplog.at_level(logging.DEBUG):
        item = await svc.create("s1", actor="agent", what="TOPSECRET-WHAT", why="TOPSECRET-WHY")
        await svc.complete("s1", item["followup_id"], actor="agent", reason="TOPSECRET-REASON")
        await svc.preserve_for_delete("s1", session_name="N")
        import shutil
        shutil.rmtree(sessions / "s1")
        await svc.on_session_deleted("s1")
        port.pos = None
        port.windows = None
        await svc.backfill_turns()
        await svc.prune_retention(30)
    assert "TOPSECRET" not in caplog.text


# ------------------------------------------------------------------ the real coordinator wiring


@pytest.fixture
async def coordinator():
    with tempfile.TemporaryDirectory() as tmp:
        coord = SessionCoordinator(Path(tmp))
        await coord.initialize()
        db = AnalyticsDB(Path(tmp) / "analytics.db")
        await db.initialize()
        coord._audit_writer = AuditWriter(db)
        yield coord
        await coord.cleanup()


async def _session(coord, name="Bot"):
    project = await coord.project_manager.create_project(name="Proj", working_directory="/test/project")
    sid = str(uuid.uuid4())
    await coord.create_session(
        session_id=sid, project_id=project.project_id, name=name,
        config=SessionConfig(permission_mode="acceptEdits", model="claude-3-sonnet-20241022"),
    )
    await coord.session_manager._update_session_state(sid, SessionState.ACTIVE)
    return sid, project


async def _storage(coord, sid):
    storage = DataStorageManager(await coord.session_manager.get_session_directory(sid))
    await storage.initialize()
    coord._storage_managers[sid] = storage
    coord._apply_audit_writer(storage, sid)
    return storage


def user_record(text, **meta):
    return {
        "type": "user", "content": text, "message_id": str(uuid.uuid4()),
        "timestamp": time.time(), "metadata": meta,
    }


async def test_run_counter_starts_at_one_and_advances_on_owner_resets_only(coordinator):
    sid, _ = await _session(coordinator)
    port = coordinator._followup_reply_port
    assert await port.current_run(sid) == 1
    await coordinator.record_reset_audit(sid, "reset", "queue")  # automated: no new run
    await coordinator.record_reset_audit(sid, "clear", "clear")
    assert await port.current_run(sid) == 1
    await coordinator.record_reset_audit(sid, "reset", "owner")
    assert await port.current_run(sid) == 2
    info = await coordinator.session_manager.get_session_info(sid)
    assert info.run_number == 2
    # persisted: a fresh read of state.json agrees
    state = json.loads((await coordinator.session_manager.get_session_directory(sid) / "state.json").read_text())
    assert state["run_number"] == 2


async def test_existing_session_is_counted_once_from_the_audit_rows(coordinator):
    sid, _ = await _session(coordinator)
    port = coordinator._followup_reply_port
    db = coordinator._audit_writer._db
    now = time.time()
    for n, source in enumerate(("owner", "queue", "owner", "clear")):
        await db.execute_write(
            "INSERT INTO audit_events (timestamp, session_id, event_type, extra_json) "
            "VALUES (?, ?, 'reset', ?)",
            [now - 100 + n, sid, json.dumps({"source": source})],
        )
    info = await coordinator.session_manager.get_session_info(sid)
    info.run_number = None  # a session from before the counter existed
    assert await port.current_run(sid) == 3  # 2 owner resets + 1
    assert info.run_number == 3
    await coordinator.record_reset_audit(sid, "reset", "owner")
    assert await port.current_run(sid) == 4


async def test_unknown_run_is_never_guessed(coordinator):
    sid, _ = await _session(coordinator)
    info = await coordinator.session_manager.get_session_info(sid)
    info.run_number = None
    coordinator._audit_writer._db = None  # analytics unavailable
    port = coordinator._followup_reply_port
    assert await port.current_run(sid) is None
    await coordinator.record_reset_audit(sid, "reset", "owner")
    assert info.run_number is None
    assert await port.position(sid) is None


async def test_position_and_reply_turn_follow_the_history(coordinator):
    sid, _ = await _session(coordinator)
    storage = await _storage(coordinator, sid)
    svc, port = coordinator.followups, coordinator._followup_reply_port
    assert await port.position(sid) is None  # no turn yet
    await storage.append_message(user_record("first"))
    await storage.append_message(user_record("second"))
    assert await port.position(sid) == (2, 1)
    item = await svc.create(sid, actor="agent", what="check")
    assert (item["created_turn"], item["created_run"]) == (2, 1)

    out = await svc.reply(sid, item["followup_id"], text="go")
    rid, qid = out["reply"]["reply_id"], out["reply"]["queue_id"]
    # an unrelated turn opens first; the reply's own message opens the next one
    await storage.append_message(user_record("a third, unrelated message"))
    await storage.append_message(user_record(
        "reply delivered", followup_reply={"followup_id": item["followup_id"], "reply_id": rid},
        queue={"queue_id": qid},
    ))
    await svc.drain()
    entry = [h for h in await svc.history(sid, item["followup_id"]) if h.get("reply")][-1]
    assert (entry["turn"], entry["run"]) == (4, 1)  # not the unrelated turn 3
    await coordinator.followups.turn_ended(sid)
    # after a reset the turns restart in the next run
    await coordinator.record_reset_audit(sid, "reset", "owner")
    await storage.clear_messages()
    coordinator._clear_task_list(sid)
    await storage.append_message(user_record("fresh"))
    assert await port.position(sid) == (1, 2)


async def test_turn_windows_cover_the_current_run(coordinator):
    sid, _ = await _session(coordinator)
    storage = await _storage(coordinator, sid)
    base = time.time() - 1000
    for n in range(3):
        rec = user_record(f"turn {n}")
        rec["timestamp"] = base + n * 100
        await storage.append_message(rec)
    windows = await coordinator._followup_reply_port.turn_windows(sid, base)
    assert windows["run"] == 1
    assert [w["number"] for w in windows["turns"]] == [3, 2, 1]
    assert windows["turns"][2]["started_at"] == pytest.approx(base)


async def test_delete_session_keeps_followups_with_names_and_cascades(coordinator):
    sid, project = await _session(coordinator, name="Parent bot")
    item = await coordinator.followups.create(sid, actor="agent", what="survive me")
    closed = await coordinator.followups.create(sid, actor="owner", what="closed one")
    await coordinator.followups.complete(sid, closed["followup_id"], actor="owner")
    result = await coordinator.delete_session(sid)
    assert result["success"] is True
    assert not (coordinator.session_manager.sessions_dir / sid).exists()
    kept = {i["followup_id"]: i for i in coordinator.followups.list_kept()}
    assert set(kept) == {item["followup_id"], closed["followup_id"]}
    rec = kept[item["followup_id"]]
    assert rec["session_name"] == "Parent bot" and rec["project_name"] == "Proj"
    assert rec["project_id"] == project.project_id and rec["session_deleted"] is True
    assert coordinator.followups.list_fleet() == []
    with pytest.raises(FollowUpError) as ei:
        await coordinator.followups.reopen(sid, closed["followup_id"], actor="owner")
    assert ei.value.code == "session_deleted"
    # a restart of the service reads the records back
    again = FollowUpService(coordinator.session_manager.sessions_dir, None)
    assert {i["followup_id"] for i in again.list_kept()} == set(kept)


async def test_owner_observer_still_notified_alongside_turn_and_run(tmp_path):
    svc, port, _ = make(tmp_path)
    seen = []
    svc.owner_observer = lambda kind, sid, **info: seen.append((kind, sid, info["followup_id"]))
    item = await svc.create("s1", actor="agent", what="x")
    fid = item["followup_id"]
    await svc.agent_update("s1", fid, changes={}, note="n")
    await svc.complete("s1", fid, actor="owner")
    assert [k for k, _s, _f in seen] == ["agent_change", "owner_done"]
    hist = await svc.history("s1", fid)
    assert (hist[0]["turn"], hist[0]["run"]) == (3, 1)  # the agent update
    assert (hist[1]["turn"], hist[1]["run"]) == (None, None)  # the owner's done


# ------------------------------------------------------------------ tray read (issue #2674)


async def test_issue_2674_list_with_actions_is_bounded_and_counts(tmp_path, monkeypatch):
    import backend.followups as mod

    monkeypatch.setattr(mod, "MAX_TRAY_ITEMS", 2)
    monkeypatch.setattr(mod, "MAX_TRAY_ACTIONS", 2)
    clock = [NOW]
    svc, port, _ = make(tmp_path, now=lambda: clock[0])
    ids = []
    for n in range(3):
        clock[0] = NOW + timedelta(minutes=n)
        ids.append((await svc.create("s1", actor="agent", what=f"item {n}"))["followup_id"])
    clock[0] = NOW + timedelta(hours=1)
    for n in range(3):
        await svc.agent_update("s1", ids[2], changes={}, note=f"note {n}")
    out = svc.list_with_actions("s1")
    assert out["total"] == 3 and out["truncated"] is True and len(out["followups"]) == 2
    top = out["followups"][0]
    assert top["followup_id"] == ids[2]  # most recent activity first
    assert top["action_count"] == 3 and top["actions_truncated"] is True
    assert [h["reason"] for h in top["history"]] == ["note 1", "note 2"]
    assert top["created_turn"] == 3 and "agent_note" in top
    assert svc.list_with_actions("s2") == {"followups": [], "total": 0, "truncated": False}


async def test_issue_2685_tray_action_count_excludes_system_entries(tmp_path, monkeypatch):
    """One definition of an action: owner and agent entries only, also when the history is cut."""
    import backend.followups as mod

    svc, _port, _ = make(tmp_path, now=lambda: NOW)
    await svc.create("s1", actor="owner", what="x")
    entries = svc._items["s1"][0]["history"]
    for n in range(4):
        entries.append({"at": f"2026-12-20T10:0{n}:00+00:00", "actor": "system" if n % 2 else "owner",
                        "from": "open", "to": "open", "reason": None})
    out = svc.list_with_actions("s1")["followups"][0]
    assert len(out["history"]) == 4 and out["action_count"] == 2
    monkeypatch.setattr(mod, "MAX_TRAY_ACTIONS", 1)
    cut = svc.list_with_actions("s1")["followups"][0]
    assert len(cut["history"]) == 1 and cut["actions_truncated"] is True and cut["action_count"] == 2
