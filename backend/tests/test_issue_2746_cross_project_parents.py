"""Issue #2746: parents in other projects (owner only), deletion that stops at a project edge, Reach."""

from __future__ import annotations

import httpx
import pytest

from backend.hierarchy_links import repair_links
from backend.legion.reach import Action
from backend.tests.test_issue_2745_reach import World, _tenant, _text  # noqa: F401
from backend.web_server import BackendApp


@pytest.fixture
async def world(tmp_path):
    ctx = _tenant(tmp_path)
    app = BackendApp(data_dir=ctx.data_dir, tenant_context=ctx)
    await app.coordinator.initialize()
    w = World(app)

    async def fake_route(comm, attachment_data=None):
        w.sent.append(comm)
        return True

    w.system.comm_router.route_comm = fake_route
    yield w
    await app.coordinator.cleanup()


async def triage_setup(w: World):
    """The guide's setup: Triage (Ops) is the parent of both overseers and of nobody else."""
    for n in ("Ops", "Alerts", "Reviews"):
        await w.project(n)
    await w.agent("Ops", "Triage", reach="global_tree")
    await w.agent("Alerts", "Overseer", reach="global_tree")
    await w.agent("Reviews", "Overseer", reach="global_tree", reachable_by="own_tree",
                  reachable_by_include_siblings=False)
    await w.agent("Alerts", "Ticket1", reach="project_tree", reachable_by="own_project_tree")
    await w.agent("Alerts", "Ticket2")
    await w.agent("Reviews", "Audit")
    for key, parent in (("alerts/overseer", "ops/triage"), ("reviews/overseer", "ops/triage"),
                        ("alerts/ticket1", "alerts/overseer"), ("alerts/ticket2", "alerts/overseer"),
                        ("reviews/audit", "reviews/overseer")):
        await link(w, key, parent)


async def link(w: World, child: str, parent: str | None):
    c = await w.info(child)
    if c.parent_overseer_id:
        old = await w.sm.get_session_info(c.parent_overseer_id)
        old.child_minion_ids = [x for x in old.child_minion_ids if x != c.session_id]
    c.parent_overseer_id = w.id(parent) if parent else None
    if parent:
        p = await w.info(parent)
        p.child_minion_ids = [*p.child_minion_ids, c.session_id]
        p.is_overseer = True
        c.overseer_level = p.overseer_level + 1


async def client(w: World):
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=w.app.app), base_url="http://t")


async def reparent(w: World, subject: str, new_parent: str | None):
    project = (await w.info(subject)).project_id
    async with await client(w) as c:
        return await c.post(
            f"/api/legions/{project}/minions/{w.id(subject)}/reparent",
            json={"new_parent_id": w.id(new_parent) if new_parent else None},
        )


# ---------------------------------------------------------------- owner sets, changes and clears a parent

class TestOwnerParents:
    async def test_set_change_and_clear_a_parent_in_another_project(self, world):
        for n in ("Ops", "Alerts", "Reviews"):
            await world.project(n)
        await world.agent("Ops", "Triage")
        await world.agent("Ops", "Other")
        await world.agent("Alerts", "Overseer")
        assert (await reparent(world, "alerts/overseer", "ops/triage")).status_code == 200
        child, parent = await world.info("alerts/overseer"), await world.info("ops/triage")
        assert child.parent_overseer_id == parent.session_id
        assert child.project_id != parent.project_id
        assert child.overseer_level == parent.overseer_level + 1
        assert parent.child_minion_ids == [child.session_id] and parent.is_overseer
        assert (await reparent(world, "alerts/overseer", "ops/other")).status_code == 200
        assert parent.child_minion_ids == [] and parent.is_overseer is False
        assert (await reparent(world, "alerts/overseer", None)).status_code == 200
        assert child.parent_overseer_id is None and child.overseer_level == 0

    async def test_levels_follow_the_subtree(self, world):
        await triage_setup(world)
        ticket = await world.info("alerts/ticket1")
        assert (await world.info("alerts/overseer")).overseer_level == 1
        assert (await reparent(world, "alerts/overseer", None)).status_code == 200
        assert (await world.info("alerts/overseer")).overseer_level == 0
        assert ticket.overseer_level == 1

    @pytest.mark.parametrize("case", ["self", "loop", "below", "ephemeral", "system", "subject_ephemeral"])
    async def test_refusals_come_with_a_reason(self, world, case):
        await triage_setup(world)
        if case == "self":
            r = await reparent(world, "ops/triage", "ops/triage")
            assert "itself" in r.text
        elif case in ("loop", "below"):
            # a parent that is itself below the session would close a loop
            r = await reparent(world, "ops/triage", "alerts/ticket1" if case == "below" else "alerts/overseer")
            assert "cycle" in r.text
        elif case == "ephemeral":
            (await world.info("reviews/audit")).is_ephemeral = True
            r = await reparent(world, "alerts/ticket2", "reviews/audit")
            assert "ephemeral or system" in r.text
        elif case == "system":
            (await world.info("reviews/audit")).system_kind = "summarizer"
            r = await reparent(world, "alerts/ticket2", "reviews/audit")
            assert "ephemeral or system" in r.text
        else:
            (await world.info("alerts/ticket2")).is_ephemeral = True
            r = await reparent(world, "alerts/ticket2", "ops/triage")
            assert "ephemeral or system" in r.text
        assert r.status_code == 400

    async def test_agents_cannot_set_a_cross_project_parent(self, world):
        await triage_setup(world)
        ctl = world.system.overseer_controller
        with pytest.raises(ValueError, match="different legion"):
            await ctl.reparent_minion(
                world.id("alerts/ticket2"), world.id("reviews/overseer"), caller_id=world.id("alerts/overseer"))
        # an agent cannot touch a session of another project even if it sits below it
        with pytest.raises(ValueError, match="own project|different legion"):
            await ctl.reparent_minion(
                world.id("reviews/overseer"), world.id("alerts/overseer"), caller_id=world.id("ops/triage"))
        # inside its own subtree and project it still works
        await world.agent("Alerts", "Lead", parent="alerts/overseer")
        r = await ctl.reparent_minion(
            world.id("alerts/ticket2"), world.id("alerts/lead"), caller_id=world.id("alerts/overseer"))
        assert r["success"]


# ---------------------------------------------------------------- Reach

class TestReach:
    async def test_global_tree_includes_related_sessions_in_other_projects_project_tree_does_not(self, world):
        await triage_setup(world)
        assert await world.visible("ops/triage") >= {"alerts/overseer", "reviews/overseer", "alerts/ticket2",
                                                    "reviews/audit"}
        await world.set_config("ops/triage", reach="project_tree")
        assert await world.visible("ops/triage") == {"ops/triage"}
        await world.set_config("ops/triage", reach="project")
        assert await world.visible("ops/triage") == {"ops/triage"}

    async def test_include_siblings_is_respected_across_projects(self, world):
        await triage_setup(world)
        # the two overseers are siblings under Triage, in different projects
        await world.set_config("reviews/overseer", reachable_by="anyone")
        assert "reviews/overseer" in await world.visible("alerts/overseer")
        await world.set_config("alerts/overseer", reach_include_siblings=False)
        assert "reviews/overseer" not in await world.visible("alerts/overseer")
        assert "ops/triage" in await world.visible("alerts/overseer")

    async def test_scenario2_triage_reaches_the_security_overseer_and_the_alerts_overseer_cannot(self, world):
        await triage_setup(world)
        assert (await world.decide("ops/triage", "reviews/overseer")).allowed
        assert not (await world.decide("alerts/overseer", "reviews/overseer")).allowed  # sibling, no siblings
        assert (await world.decide("ops/triage", "alerts/overseer")).allowed

    async def test_a_cross_project_parent_cannot_halt_or_pivot(self, world):
        await triage_setup(world)
        for policy in ("halt", "pivot"):
            r = await world.send("ops/triage", "alerts/overseer", delivery=policy)
            assert r["is_error"] and "halt or pivot" in _text(r)
        assert await world.ok("ops/triage", "alerts/overseer")  # a normal message is fine

    async def test_no_widening_a_parent_link_adds_no_reach_to_project_tree_agents(self, world):
        await triage_setup(world)
        assert "ops/triage" not in await world.visible("alerts/ticket1")  # grandparent, other project


# ---------------------------------------------------------------- deleting, disposing, halting

class TestDeletion:
    async def test_scenario1_deleting_triage_keeps_everything_else_running_and_overseers_top_level(
        self, world
    ):
        await triage_setup(world)
        res = await world.coord.delete_session(world.id("ops/triage"))
        assert res["success"] and res["deleted_session_ids"] == [world.id("ops/triage")]
        for key in ("alerts/overseer", "reviews/overseer", "alerts/ticket1", "alerts/ticket2", "reviews/audit"):
            assert await world.sm.get_session_info(world.id(key)) is not None, key
        for key in ("alerts/overseer", "reviews/overseer"):
            info = await world.info(key)
            assert info.parent_overseer_id is None and info.overseer_level == 0
        assert (await world.info("alerts/ticket1")).overseer_level == 1

    async def test_scenario4_deleting_an_overseer_deletes_its_tickets_as_before(self, world):
        await triage_setup(world)
        res = await world.coord.delete_session(world.id("alerts/overseer"))
        assert set(res["deleted_session_ids"]) == {
            world.id("alerts/overseer"), world.id("alerts/ticket1"), world.id("alerts/ticket2")}
        triage = await world.info("ops/triage")
        assert triage.child_minion_ids == [world.id("reviews/overseer")]

    async def test_a_session_below_a_cross_project_child_survives_too(self, world):
        await triage_setup(world)
        res = await world.coord.delete_session(world.id("ops/triage"))
        assert world.id("reviews/audit") not in res["deleted_session_ids"]

    async def test_scenario3_deleting_the_alerts_project_leaves_triage_and_reviews_unchanged(self, world):
        await triage_setup(world)
        async with await client(world) as c:
            assert (await c.delete(f"/api/projects/{world.projects['Alerts']}")).status_code == 200
        for key in ("alerts/overseer", "alerts/ticket1", "alerts/ticket2"):
            assert await world.sm.get_session_info(world.id(key)) is None
        triage = await world.info("ops/triage")
        assert triage.child_minion_ids == [world.id("reviews/overseer")]
        assert (await world.info("reviews/overseer")).parent_overseer_id == world.id("ops/triage")
        assert (await world.info("reviews/audit")).parent_overseer_id == world.id("reviews/overseer")

    async def test_deleting_a_whole_project_with_a_parent_inside_frees_children_elsewhere(self, world):
        await triage_setup(world)
        async with await client(world) as c:
            assert (await c.delete(f"/api/projects/{world.projects['Ops']}")).status_code == 200
        for key in ("alerts/overseer", "reviews/overseer"):
            assert (await world.info(key)).parent_overseer_id is None

    async def test_the_delete_dialog_data_names_the_children_that_survive(self, world):
        await triage_setup(world)
        async with await client(world) as c:
            out = (await c.get(f"/api/sessions/{world.id('ops/triage')}/descendants")).json()
        assert out["descendants"] == [] and out["total"] == 0
        names = {(x["name"], x["project_id"]) for x in out["cross_project_children"]}
        assert names == {("Overseer", world.projects["Alerts"]), ("Overseer", world.projects["Reviews"])}
        async with await client(world) as c:
            own = (await c.get(f"/api/sessions/{world.id('alerts/overseer')}/descendants")).json()
        assert own["total"] == 2 and own["cross_project_children"] == []

    async def test_agent_dispose_never_crosses_a_project_edge(self, world):
        await triage_setup(world)
        r = await world.tools._handle_dispose_minion(
            {"_parent_overseer_id": world.id("ops/triage"), "minion_name": "Overseer"})
        # two matches by name exist; whichever is found, it is in another project: refused with the reason
        assert r["is_error"] and ("another project" in _text(r) or "No minion" in _text(r))
        assert await world.sm.get_session_info(world.id("alerts/overseer")) is not None

    async def test_disposing_a_parent_frees_its_cross_project_children(self, world):
        await triage_setup(world)
        await world.agent("Ops", "Lead", parent="ops/triage")
        await link(world, "alerts/ticket2", "ops/lead")  # a ticket whose parent is in another project
        r = await world.tools._handle_dispose_minion(
            {"_parent_overseer_id": world.id("ops/triage"), "minion_name": "Lead", "delete": True})
        assert not r.get("is_error"), _text(r)
        ticket = await world.info("alerts/ticket2")
        assert ticket.parent_overseer_id is None and ticket.overseer_level == 0

    async def test_halt_and_resume_of_a_project_do_not_touch_children_in_other_projects(self, world):
        await triage_setup(world)
        touched = []

        async def fake_terminate(sid):
            touched.append(sid)
            return True

        world.coord.terminate_session = fake_terminate
        await world.system.legion_coordinator.emergency_halt_all(world.projects["Ops"])
        assert set(touched) <= {world.id("ops/triage")}
        assert world.id("alerts/overseer") not in touched and world.id("reviews/overseer") not in touched

    async def test_the_agent_limit_counts_only_the_own_project(self, world):
        await triage_setup(world)
        ops = world.coord.project_manager._active_projects[world.projects["Ops"]]
        ops.max_concurrent_minions = 1  # Triage alone fills Ops; its children live elsewhere
        await world.system.template_manager.create_template("Plain", {}, role="r")
        r = await world.tools._handle_spawn_minion({
            "_parent_overseer_id": world.id("alerts/overseer"), "name": "Extra", "role": "r",
            "system_prompt": "x", "template_name": "Plain"})
        assert not r.get("is_error"), _text(r)
        r = await world.tools._handle_spawn_minion({
            "_parent_overseer_id": world.id("ops/triage"), "name": "Extra2", "role": "r",
            "system_prompt": "x", "template_name": "Plain"})
        assert r["is_error"] and "capacity" in _text(r)


# ---------------------------------------------------------------- start-up repair

class TestRepair:
    async def test_dangling_links_across_projects_are_repaired(self, world):
        await triage_setup(world)
        triage = await world.info("ops/triage")
        overseer = await world.info("alerts/overseer")
        triage.child_minion_ids = [*triage.child_minion_ids, "gone-child"]  # missing child
        overseer.parent_overseer_id = "gone-parent"  # missing parent
        audit = await world.info("reviews/audit")
        audit_parent = await world.info("reviews/overseer")
        audit_parent.child_minion_ids = []  # parent list lost the child, child still points back
        assert await repair_links(world.sm) >= 3
        assert "gone-child" not in triage.child_minion_ids
        assert overseer.parent_overseer_id is None and overseer.overseer_level == 0
        assert audit.session_id in audit_parent.child_minion_ids
        assert await repair_links(world.sm) == 0  # nothing left to fix

    async def test_a_child_listed_by_the_wrong_parent_is_dropped_from_that_list(self, world):
        await triage_setup(world)
        triage = await world.info("ops/triage")
        triage.child_minion_ids = [*triage.child_minion_ids, world.id("alerts/ticket1")]
        await repair_links(world.sm)
        assert world.id("alerts/ticket1") not in triage.child_minion_ids
        assert (await world.info("alerts/ticket1")).parent_overseer_id == world.id("alerts/overseer")


async def test_reach_actions_enum_unchanged():
    assert {a.value for a in Action} == {"view", "info", "message"}


class TestExampleTemplates:
    async def test_created_only_on_request_never_changing_existing_templates(self, world):
        tm = world.system.template_manager
        assert not [t for t in await tm.list_templates() if "(example)" in t.name]  # never on its own
        mine = await tm.create_template("Overseer (example)", {"reach": "project"}, role="mine")
        async with await client(world) as c:
            out = (await c.post("/api/templates/examples")).json()
            assert out == {"created": ["Triage (example)"], "skipped": ["Overseer (example)"]}
            assert (await c.post("/api/templates/examples")).json()["created"] == []
        assert (await tm.get_template(mine.template_id)).config["reach"] == "project"  # untouched
        triage = await tm.get_template_by_name("Triage (example)")
        assert triage.config["reach"] == "global_tree" and triage.config["reachable_by"] == "anyone"

    async def test_overseer_example_settings(self, world):
        async with await client(world) as c:
            await c.post("/api/templates/examples")
        overseer = await world.system.template_manager.get_template_by_name("Overseer (example)")
        assert overseer.config["reach"] == "global_tree"
