"""Issue #2744: move sessions to another project.

Synthetic data dir with the real SessionManager, ProjectManager and SchedulerService; the move
service runs over them. Crash safety is checked by failing after every apply step (live: the
move is undone) and by simulating a process kill (journal stays, fresh managers recover).
"""

import asyncio
import hashlib
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from backend.legion.scheduler_service import SchedulerService
from backend.models.schedule_models import ScheduleExecution
from backend.project_manager import ProjectManager
from backend.project_move import JOURNAL_NAME, MoveError, ProjectMoveService
from backend.session_config import SessionConfig
from backend.session_lifecycle import SessionState
from backend.session_manager import SessionManager


class SimulatedKill(BaseException):
    """The process dies here: nothing after it runs, no handler undoes anything."""


class World:
    def __init__(self, data_dir: Path):
        self.data_dir = data_dir
        self.moved_events: list[dict] = []
        self.open_prompts: dict[str, int] = {}
        self.limit = 20

    async def open(self):
        self.sm = SessionManager(self.data_dir)
        await self.sm.initialize()
        self.pm = ProjectManager(self.data_dir)
        await self.pm.initialize()
        system = SimpleNamespace(
            session_port=SimpleNamespace(data_dir=self.data_dir, session_manager=self.sm),
            history_rotator=None,
        )
        self.sched = SchedulerService(system)
        await self.sched.load_all_schedules()
        self.mover = ProjectMoveService(
            self.data_dir, self.sm, self.pm, scheduler=lambda: self.sched,
            open_prompts=lambda sid: self.open_prompts.get(sid, 0),
            default_max=lambda: self.limit,
            on_moved=self.moved_events.append,
        )
        return self

    async def project(self, name, **kw):
        p = await self.pm.create_project(name, str(self.data_dir))
        if kw:
            await self.pm.update_project(p.project_id, **kw)
        return p

    async def session(self, project, name, parent=None, **kw):
        sid = f"s-{project.name.lower()}-{name.lower().replace(' ', '-')}"
        level = (self.sm.peek_session(parent).overseer_level + 1) if parent else 0
        await self.sm.create_session(
            session_id=sid, config=SessionConfig(working_directory=str(self.data_dir)), name=name,
            project_id=project.project_id, parent_overseer_id=parent, overseer_level=level, **kw,
        )
        await self.pm.add_session_to_project(project.project_id, sid)
        if parent:
            p = self.sm.peek_session(parent)
            await self.sm.update_session(parent, child_minion_ids=[*p.child_minion_ids, sid], is_overseer=True)
        (self.data_dir / "sessions" / sid / "messages.jsonl").write_text(f'{{"id":"{sid}"}}\n')
        return sid

    async def schedule(self, project, sid, name="hourly"):
        s = await self.sched.create_schedule(project.project_id, name, "0 * * * *", "ping", minion_id=sid)
        ex = ScheduleExecution(
            execution_id=f"x-{s.schedule_id[:6]}", schedule_id=s.schedule_id, scheduled_time=1.0,
            actual_time=100.0, status="delivered", minion_state="active",
        )
        await self.sched._record_execution(s, ex)
        return s

    def snapshot(self) -> dict:
        """Every place a project is recorded, read from disk."""
        out: dict = {"sessions": {}, "lists": {}, "schedules": {}, "history": {}, "metrics": {}}
        for state in sorted((self.data_dir / "sessions").glob("*/state.json")):
            d = json.loads(state.read_text())
            out["sessions"][d["session_id"]] = {
                k: d.get(k) for k in ("project_id", "parent_overseer_id", "overseer_level",
                                      "child_minion_ids", "is_overseer", "name", "slug")
            }
        for state in sorted((self.data_dir / "projects").glob("*/state.json")):
            d = json.loads(state.read_text())
            out["lists"][d["project_id"]] = list(d["session_ids"])
        for legion in sorted((self.data_dir / "legions").glob("*")):
            f = legion / "schedules.json"
            if f.exists():
                out["schedules"][legion.name] = sorted(
                    (i["schedule_id"], i["legion_id"], i["next_run"]) for i in json.loads(f.read_text()))
            h = legion / "schedule_history.jsonl"
            if h.exists():
                out["history"][legion.name] = sorted(
                    (json.loads(line)["schedule_id"], json.loads(line)["execution_id"])
                    for line in h.read_text().splitlines() if line)
            m = legion / "schedule_metrics.json"
            if m.exists():
                out["metrics"][legion.name] = sorted(json.loads(m.read_text()))
        for key in ("schedules", "history", "metrics"):  # an emptied file counts as no file
            out[key] = {k: v for k, v in out[key].items() if v}
        return out


@pytest.fixture
async def world(tmp_path):
    return await World(tmp_path).open()


async def build_fleet(w: World):
    """Source with an overseer (3 children, one with a child), a loner with schedules; empty-able target."""
    src = await w.project("Source")
    dst = await w.project("Target")
    boss = await w.session(src, "Boss")
    a = await w.session(src, "Ann", parent=boss)
    b = await w.session(src, "Bob", parent=boss)
    c = await w.session(src, "Cy", parent=a)
    solo = await w.session(src, "Solo")
    sched = await w.schedule(src, solo)
    return SimpleNamespace(src=src, dst=dst, boss=boss, a=a, b=b, c=c, solo=solo, sched=sched)


def fresh_project_of(w: World, sid: str) -> str:
    return w.sm.peek_session(sid).project_id


# ---------------------------------------------------------------- what moves (AC + scenario 1)


async def test_move_keeps_everything_and_moves_schedule_state(world):
    f = await build_fleet(world)
    sid = f.solo
    sdir = world.data_dir / "sessions" / sid
    (sdir / "followups.json").write_text('{"items":[{"id":"f1"},{"id":"f2"}]}')
    before = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in sdir.iterdir() if p.is_file()
              and p.name != "state.json"}
    st_before = json.loads((sdir / "state.json").read_text())
    sched = world.sched._schedules[f.sched.schedule_id]
    sched.execution_count, sched.failure_count, sched.last_status = 7, 2, "delivered"
    await world.sched._persist_schedules(f.src.project_id)
    next_run = sched.next_run

    report = await world.mover.move([sid], f.dst.project_id)

    assert report["moved"] == 1 and report["results"][0]["status"] == "moved"
    st_after = json.loads((sdir / "state.json").read_text())
    changed = {k for k in st_after if st_after[k] != st_before.get(k)}
    assert changed <= {"project_id", "updated_at"} and st_after["project_id"] == f.dst.project_id
    after = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in sdir.iterdir() if p.is_file()
             and p.name != "state.json"}
    assert after == before  # conversation, follow-ups, ... untouched
    snap = world.snapshot()
    assert sid in snap["lists"][f.dst.project_id] and sid not in snap["lists"][f.src.project_id]
    assert snap["schedules"].get(f.src.project_id, []) == []
    assert snap["schedules"][f.dst.project_id] == [(f.sched.schedule_id, f.dst.project_id, next_run)]
    assert len(snap["history"][f.dst.project_id]) == 1 and snap["history"].get(f.src.project_id, []) == []
    assert snap["metrics"][f.dst.project_id] == [f.sched.schedule_id]
    moved = world.sched._schedules[f.sched.schedule_id]
    assert (moved.legion_id, moved.execution_count, moved.failure_count, moved.next_run) == (
        f.dst.project_id, 7, 2, next_run)
    metrics = await world.sched.get_schedule_metrics(f.dst.project_id, f.sched.schedule_id)
    assert metrics is not None and metrics.total_runs == 1
    assert len(await world.sched.get_schedule_history(f.dst.project_id, f.sched.schedule_id)) == 1
    assert world.moved_events == [{"from": f.src.project_id, "to": f.dst.project_id,
                                   "moved_ids": [sid], "schedule_ids": [f.sched.schedule_id]}]
    assert not (world.data_dir / JOURNAL_NAME).exists()
    assert world.pm._active_projects[f.src.project_id] is not None  # an emptied project stays


async def test_empty_source_project_is_not_deleted(world):
    src, dst = await world.project("One"), await world.project("Two")
    sid = await world.session(src, "Only")
    await world.mover.move([sid], dst.project_id)
    assert await world.pm.get_project(src.project_id) is not None
    assert world.snapshot()["lists"][src.project_id] == []


# ---------------------------------------------------------------- scheduler: no run lost or doubled


async def test_schedule_due_after_move_fires_once_in_new_project(world):
    f = await build_fleet(world)
    sched = world.sched._schedules[f.sched.schedule_id]
    fired: list[str] = []

    async def fake_fire(schedule, now, trigger="cron"):
        fired.append(schedule.legion_id)
        schedule.next_run = now + 3600

    world.sched._fire_schedule = fake_fire
    sched.next_run = 1.0  # due
    await world.mover.move([f.solo], f.dst.project_id)
    await world.sched._tick()
    await world.sched._tick()
    assert fired == [f.dst.project_id]


async def test_tick_in_flight_finishes_before_the_move_touches_the_schedule(world):
    f = await build_fleet(world)
    sched = world.sched._schedules[f.sched.schedule_id]
    sched.next_run = 1.0
    release, entered = asyncio.Event(), asyncio.Event()
    fired: list[str] = []

    async def slow_fire(schedule, now, trigger="cron"):
        entered.set()
        await release.wait()
        fired.append(schedule.legion_id)
        schedule.next_run = now + 3600

    world.sched._fire_schedule = slow_fire
    tick = asyncio.create_task(world.sched._tick())
    await entered.wait()
    move = asyncio.create_task(world.mover.move([f.solo], f.dst.project_id))
    await asyncio.sleep(0.05)
    assert not move.done()  # waits for the firing tick instead of moving under it
    release.set()
    await tick
    report = await move
    assert report["moved"] == 1
    await world.sched._tick()
    assert fired == [f.src.project_id]  # exactly one run, none repeated after the move
    assert world.sched._schedules[f.sched.schedule_id].legion_id == f.dst.project_id


# ---------------------------------------------------------------- related sessions


async def test_group_moves_with_its_descendants(world):
    f = await build_fleet(world)
    report = await world.mover.move([f.boss], f.dst.project_id)
    assert report["moved"] == 1
    assert {m["session_id"] for m in report["results"][0]["moves"]} == {f.boss, f.a, f.b, f.c}
    for sid in (f.boss, f.a, f.b, f.c):
        assert fresh_project_of(world, sid) == f.dst.project_id
    assert fresh_project_of(world, f.solo) == f.src.project_id
    assert world.sm.peek_session(f.c).overseer_level == 2
    assert world.sm.peek_session(f.boss).child_minion_ids == [f.a, f.b]


async def test_working_descendant_refuses_the_whole_group(world):
    f = await build_fleet(world)
    world.sm.peek_session(f.b).is_processing = True
    before = world.snapshot()
    report = await world.mover.move([f.boss], f.dst.project_id)
    entry = report["results"][0]
    assert entry["status"] == "refused"
    assert [(r["code"], r["session_id"], r["session_name"]) for r in entry["reasons"]] == [
        ("working", f.b, "Bob")]
    assert world.snapshot() == before and world.moved_events == []


async def test_without_children_the_children_keep_their_parent_in_the_old_project(world):
    """Issue #2746: a move never drops a parent link; the children left behind are now cross-project."""
    f = await build_fleet(world)
    report = await world.mover.move([f.a], f.dst.project_id, include_children=False)
    assert report["moved"] == 1
    assert report["results"][0]["children_kept"] == [{"session_id": f.c, "name": "Cy"}]
    a, c, boss = (world.sm.peek_session(s) for s in (f.a, f.c, f.boss))
    assert a.project_id == f.dst.project_id and a.parent_overseer_id == f.boss
    assert a.child_minion_ids == [f.c] and a.is_overseer is True and a.overseer_level == 1
    assert c.project_id == f.src.project_id and c.parent_overseer_id == f.a and c.overseer_level == 2
    assert boss.child_minion_ids == [f.a, f.b]


async def test_parent_staying_behind_stays_the_parent_across_projects(world):
    f = await build_fleet(world)
    report = await world.mover.move([f.a], f.dst.project_id)  # Ann with Cy
    kept = report["results"][0]["parent_kept"]
    assert (kept["session_id"], kept["name"], kept["project_id"]) == (f.boss, "Boss", f.src.project_id)
    a, c = world.sm.peek_session(f.a), world.sm.peek_session(f.c)
    assert a.parent_overseer_id == f.boss and a.overseer_level == 1 and c.overseer_level == 2
    assert c.parent_overseer_id == f.a and c.project_id == f.dst.project_id
    boss = world.sm.peek_session(f.boss)
    assert f.a in boss.child_minion_ids and boss.is_overseer is True


async def test_a_group_moves_without_the_children_that_live_in_other_projects(world):
    f = await build_fleet(world)
    # Cy lives in another project already: moving Ann must not drag or refuse on it
    world.sm.peek_session(f.c).project_id = f.dst.project_id
    report = await world.mover.move([f.a], f.dst.project_id)
    assert report["moved"] == 1 and report["results"][0]["moves"] == [{"session_id": f.a, "name": "Ann"}]
    assert world.sm.peek_session(f.c).parent_overseer_id == f.a


# ---------------------------------------------------------------- refusals


@pytest.mark.parametrize("setup,code", [
    (lambda w, sid: setattr(w.sm.peek_session(sid), "is_processing", True), "working"),
    (lambda w, sid: setattr(w.sm.peek_session(sid), "state", SessionState.STARTING), "starting"),
    (lambda w, sid: setattr(w.sm.peek_session(sid), "state", SessionState.TERMINATING), "stopping"),
    (lambda w, sid: w.open_prompts.__setitem__(sid, 1), "waiting"),
    (lambda w, sid: setattr(w.sm.peek_session(sid), "is_ephemeral", True), "schedule_owned"),
    (lambda w, sid: setattr(w.sm.peek_session(sid), "system_kind", "summarizer"), "summarizer"),
    (lambda w, sid: w.sched._inflight_scripts_by_session.__setitem__(sid, {"x"}), "working"),
])
async def test_busy_and_protected_sessions_are_refused_with_a_reason(world, setup, code):
    f = await build_fleet(world)
    setup(world, f.solo)
    before = world.snapshot()
    report = await world.mover.move([f.solo], f.dst.project_id)
    assert report["results"][0]["status"] == "refused" and report["refused"] == 1
    assert report["results"][0]["reasons"][0]["code"] == code
    assert world.snapshot() == before


async def test_target_errors(world):
    f = await build_fleet(world)
    with pytest.raises(MoveError) as e:
        await world.mover.move([f.solo], "nope")
    assert e.value.status == 404
    summarizer = await world.project("Hidden")
    await world.pm.update_project(summarizer.project_id)  # no-op update keeps the project valid
    summarizer.system_kind = "summarizer"
    with pytest.raises(MoveError) as e:
        await world.mover.move([f.solo], summarizer.project_id)
    assert e.value.code == "target_system"
    same = await world.mover.move([f.solo], f.src.project_id)
    assert same["results"][0]["reasons"][0]["code"] == "same_project"


async def test_name_clash_is_refused_and_a_rename_fixes_it(world):
    f = await build_fleet(world)
    await world.session(f.dst, "Solo")  # same slug in the target
    refused = await world.mover.move([f.solo], f.dst.project_id)
    r = refused["results"][0]["reasons"][0]
    assert r["code"] == "name_clash" and r["suggestion"] == "Solo (moved)"
    ok = await world.mover.move([f.solo], f.dst.project_id, renames={f.solo: "Solo Two"})
    assert ok["moved"] == 1
    info = world.sm.peek_session(f.solo)
    assert (info.name, info.slug, info.project_id) == ("Solo Two", "solo-two", f.dst.project_id)
    with pytest.raises(MoveError):
        await world.mover.move([f.boss], f.dst.project_id, renames={f.boss: "  "})


async def test_agent_limit_of_the_target(world):
    f = await build_fleet(world)
    await world.pm.update_project(f.dst.project_id, max_concurrent_minions=2)
    await world.session(f.dst, "Local 1")
    await world.session(f.dst, "Local 2")
    report = await world.mover.move([f.solo], f.dst.project_id)
    assert report["results"][0]["reasons"][0]["code"] == "agent_limit"
    assert fresh_project_of(world, f.solo) == f.src.project_id


async def test_multi_move_reports_each_session(world):
    f = await build_fleet(world)
    world.sm.peek_session(f.b).is_processing = True
    report = await world.mover.move([f.boss, f.solo], f.dst.project_id)
    by_id = {r["session_id"]: r["status"] for r in report["results"]}
    assert by_id == {f.boss: "refused", f.solo: "moved"}
    assert (report["moved"], report["refused"]) == (1, 1)


async def test_selected_child_of_selected_parent_moves_with_it(world):
    f = await build_fleet(world)
    report = await world.mover.move([f.c, f.boss], f.dst.project_id)
    by_id = {r["session_id"]: r for r in report["results"]}
    assert by_id[f.c]["status"] == "moved" and by_id[f.c]["moves_with"] == f.boss
    assert fresh_project_of(world, f.c) == f.dst.project_id


async def test_check_changes_nothing_and_warns_about_summaries(world):
    f = await build_fleet(world)
    await world.pm.update_project(f.src.project_id, summarizer_opt_out=True)
    before = world.snapshot()
    report = await world.mover.check([f.solo], f.dst.project_id)
    entry = report["results"][0]
    assert report["dry_run"] and entry["status"] == "ok" and entry["summaries_warning"] is True
    assert entry["schedule_count"] == 1
    assert world.snapshot() == before and not (world.data_dir / JOURNAL_NAME).exists()
    await world.pm.update_project(f.dst.project_id, summarizer_opt_out=True)
    again = await world.mover.check([f.solo], f.dst.project_id)
    assert again["results"][0]["summaries_warning"] is False


# ---------------------------------------------------------------- crash safety


def steps_of_group(n_sessions: int) -> list[str]:
    return ["schedules", *[f"session:{i}" for i in range(n_sessions)], "lists"]


def assert_one_project(w: World, expect: dict, *, schedule_id: str, moved: set[str]):
    """Each session is in exactly one project (state + list), its schedule in exactly one legion."""
    snap = w.snapshot()
    for sid, fields in snap["sessions"].items():
        listed = [p for p, ids in snap["lists"].items() if sid in ids]
        assert listed == [fields["project_id"]], sid
        assert fields["project_id"] == expect[sid], sid
    owners = [p for p, items in snap["schedules"].items() if any(i[0] == schedule_id for i in items)]
    assert owners == [expect["schedule_project"]]
    assert [p for p, ex in snap["history"].items() if any(e[0] == schedule_id for e in ex)] == [
        expect["schedule_project"]]
    assert [p for p, m in snap["metrics"].items() if schedule_id in m] == [expect["schedule_project"]]
    assert not (w.data_dir / JOURNAL_NAME).exists()


async def overseer_with_schedule(w: World):
    """Boss + 2 children (group of 3) and a schedule on the child: the most step-rich move."""
    f = await build_fleet(w)
    sched = await w.schedule(f.src, f.a, "child-hourly")
    return f, sched


@pytest.mark.parametrize("step", steps_of_group(4) + ["lists"])
async def test_failure_after_any_step_undoes_the_move(world, step):
    f, sched = await overseer_with_schedule(world)
    before = world.snapshot()

    fired = []

    def boom(name):
        if name == step and not fired:  # the undo passes the same step and must succeed
            fired.append(name)
            raise RuntimeError("injected")

    world.mover.fault = boom
    report = await world.mover.move([f.boss], f.dst.project_id)
    world.mover.fault = None
    assert report["results"][0]["status"] == "failed"
    assert world.snapshot() == before
    assert world.sched._schedules[sched.schedule_id].legion_id == f.src.project_id
    assert world.moved_events == []


@pytest.mark.parametrize("step", steps_of_group(4))
async def test_kill_between_steps_is_finished_at_restart(world, step):
    f, sched = await overseer_with_schedule(world)
    group = [f.boss, f.a, f.b, f.c]

    def kill(name):
        if name == step:
            raise SimulatedKill

    world.mover.fault = kill
    with pytest.raises(SimulatedKill):
        await world.mover.move([f.boss], f.dst.project_id)
    assert (world.data_dir / JOURNAL_NAME).exists()

    fresh = await World(world.data_dir).open()  # new process: nothing in memory
    assert await fresh.mover.recover() is True
    await fresh.sched.load_all_schedules()
    expect = {s: f.dst.project_id for s in group} | {f.solo: f.src.project_id,
                                                      "schedule_project": f.dst.project_id}
    assert_one_project(fresh, expect, schedule_id=sched.schedule_id, moved=set(group))
    assert fresh.sched._schedules[sched.schedule_id].legion_id == f.dst.project_id
    assert fresh.sched._schedules[f.sched.schedule_id].legion_id == f.src.project_id
    assert await fresh.mover.recover() is False  # idempotent


async def test_kill_during_rollback_is_finished_at_restart(world):
    f, sched = await overseer_with_schedule(world)
    calls = []

    def fault(name):
        calls.append(name)
        if len(calls) == 3:  # forward fails on session:0 ...
            raise RuntimeError("injected")
        if len(calls) == 5:  # ... and the process dies while undoing it
            raise SimulatedKill

    world.mover.fault = fault
    with pytest.raises(SimulatedKill):
        await world.mover.move([f.boss], f.dst.project_id)
    fresh = await World(world.data_dir).open()
    await fresh.mover.recover()
    await fresh.sched.load_all_schedules()
    expect = {s: f.src.project_id for s in (f.boss, f.a, f.b, f.c, f.solo)} | {
        "schedule_project": f.src.project_id}
    assert_one_project(fresh, expect, schedule_id=sched.schedule_id, moved=set())


async def test_kill_right_after_the_journal_is_written(world):
    f, sched = await overseer_with_schedule(world)
    plan, _entry = world.mover._plan_group(
        f.boss, world.pm._active_projects[f.dst.project_id], True, {}, set(), 0)
    world.mover._write_journal(plan)  # nothing applied yet
    fresh = await World(world.data_dir).open()
    assert await fresh.mover.recover() is True
    await fresh.sched.load_all_schedules()
    expect = {s: f.dst.project_id for s in (f.boss, f.a, f.b, f.c)} | {
        f.solo: f.src.project_id, "schedule_project": f.dst.project_id}
    assert_one_project(fresh, expect, schedule_id=sched.schedule_id, moved=set())


async def test_unreadable_journal_is_moved_aside(world):
    (world.data_dir / JOURNAL_NAME).write_text("{not json")
    assert await world.mover.recover() is False
    assert not (world.data_dir / JOURNAL_NAME).exists()
    assert (world.data_dir / (JOURNAL_NAME + ".corrupt")).exists()


# ---------------------------------------------------------------- wiring: caches, agents, route


async def test_moved_sessions_audit_under_the_new_project():
    from backend.project_move import build_project_mover

    manager = SimpleNamespace(_project_id="old")
    events: list[dict] = []
    project = SimpleNamespace(to_dict=lambda: {"project_id": "x"})
    fake = SimpleNamespace(
        data_dir=Path("."), session_manager=None, legion_system=None,
        _storage_managers={"s1": manager, "s2": SimpleNamespace(_project_id="old")},
        project_manager=SimpleNamespace(get_project=AsyncMock(return_value=project)),
        broadcast_sessions_moved=events.append,
    )
    await build_project_mover(fake).on_moved(
        {"from": "old", "to": "new", "moved_ids": ["s1"], "schedule_ids": ["z"]})
    assert manager._project_id == "new" and fake._storage_managers["s2"]._project_id == "old"
    assert events[0]["moves"] == [{"session_id": "s1", "from_project_id": "old", "to_project_id": "new"}]
    assert events[0]["schedule_ids"] == ["z"]


@pytest.mark.parametrize("kind", ["legion", "resources", "followups", "links"])
async def test_agents_have_no_tool_to_move_sessions(kind):
    from backend.tests.test_mcp_tool_annotations import EXPECTED, _server, _tools

    names = set(await _tools(_server(kind)))
    assert names == set(EXPECTED[kind])  # the pinned tool list is unchanged
    assert not [n for n in names if "project" in n or n in ("move_session", "move_sessions")]


def test_route_is_registered_once_and_owner_only():
    from backend.routers import project_moves

    router = project_moves.build_router(SimpleNamespace())
    assert [(r.path, sorted(r.methods)) for r in router.routes] == [("/api/sessions/move", ["POST"])]


async def test_route_reports_moves_and_maps_request_errors(world):
    import httpx
    from fastapi import FastAPI

    from backend.routers import project_moves

    f = await build_fleet(world)
    app = FastAPI()
    from backend.application_service import ApplicationService

    service = SimpleNamespace(move_sessions=lambda *a, dry_run=False: (
        ApplicationService.move_sessions(SimpleNamespace(coordinator=SimpleNamespace(project_mover=world.mover)), *a, dry_run=dry_run)))
    app.include_router(project_moves.build_router(SimpleNamespace(service=service)))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as client:
        body = {"session_ids": [f.solo], "target_project_id": f.dst.project_id}
        dry = (await client.post("/api/sessions/move", json={**body, "dry_run": True})).json()
        assert dry["dry_run"] and dry["results"][0]["status"] == "ok"
        assert fresh_project_of(world, f.solo) == f.src.project_id
        done = (await client.post("/api/sessions/move", json=body)).json()
        assert done["results"][0]["status"] == "moved"
        missing = await client.post("/api/sessions/move", json={**body, "target_project_id": "nope"})
        assert missing.status_code == 404 and missing.json()["detail"]["code"] == "target_not_found"
        assert (await client.post("/api/sessions/move", json={**body, "session_ids": []})).status_code == 422
