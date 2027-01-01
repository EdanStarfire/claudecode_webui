"""Issue #2745: agent reach. One rule (ReachService.decide) decides list, search, info and messages.

The world is a real BackendApp (real session/project managers and Legion tools). Delivery is stubbed
(`route_comm` records the comm), everything before it (lookup, rule, label, limit, audit) is real.
"""

from __future__ import annotations

import time
import uuid
from pathlib import Path
from unittest.mock import AsyncMock

import httpx
import pytest

from backend.config_manager import AppConfig, save_config
from backend.legion.reach import Action
from backend.models.legion_models import DeliveryPolicy
from backend.session_config import SessionConfig
from backend.tenant_context import TenantContext
from backend.web_server import BackendApp


def _tenant(tmp_path: Path) -> TenantContext:
    ctx = TenantContext(
        data_dir=tmp_path / "data", config_file=tmp_path / "config.json",
        host="127.0.0.1", home_dir=tmp_path / "home",
    )
    save_config(AppConfig(), ctx.config_file)
    return ctx


class Recorder:
    """Stands in for the AuditWriter: keeps what the reach service and comm router would write."""

    def __init__(self):
        self.reach: list[tuple] = []
        self.comms: list[dict] = []

    def record_reach(self, session_id, project_id, status, extra):
        self.reach.append((session_id, project_id, status, dict(extra)))

    async def on_comm(self, session_id, project_id, legion_id, comm_data):
        self.comms.append(dict(comm_data))


class World:
    def __init__(self, app: BackendApp):
        self.app = app
        self.coord = app.coordinator
        self.sm = app.coordinator.session_manager
        self.system = app.coordinator.legion_system
        self.reach = self.system.reach
        self.tools = self.system.mcp_tools
        self.projects: dict[str, str] = {}
        self.ids: dict[str, str] = {}
        self.sent: list = []
        self.audit = Recorder()

    async def project(self, name: str) -> str:
        p = await self.coord.project_manager.create_project(name, str(Path.cwd()))
        self.projects[name] = p.project_id
        return p.project_id

    async def agent(self, project: str, name: str, parent: str | None = None, **config) -> str:
        """Create a session of ``project`` (by name); ``parent`` is a key of ``self.ids``."""
        sid = str(uuid.uuid4())
        key = f"{project}/{name}".lower()
        await self.coord.create_session(
            sid, self.projects[project], SessionConfig(**config), name=name
        )
        self.ids[key] = sid
        info = await self.sm.get_session_info(sid)
        if parent:
            pid = self.ids[parent]
            parent_info = await self.sm.get_session_info(pid)
            info.parent_overseer_id = pid
            parent_info.child_minion_ids = [*parent_info.child_minion_ids, sid]
            parent_info.is_overseer = True
        return sid

    def id(self, key: str) -> str:
        return self.ids[key]

    async def info(self, key: str):
        return await self.sm.get_session_info(self.ids[key])

    async def set_config(self, key: str, **values):
        info = await self.info(key)
        info.config.update(values)

    async def send(self, sender: str, to: str, **extra) -> dict:
        args = {
            "_from_minion_id": self.ids[sender], "to_minion_name": to, "summary": "s",
            "content": "c", "comm_type": "task", **extra,
        }
        return await self.tools._handle_send_comm(args)

    async def ok(self, sender: str, to: str, **extra) -> bool:
        return not (await self.send(sender, to, **extra)).get("is_error")

    async def visible(self, key: str) -> set[str]:
        names = {v: k for k, v in self.ids.items()}
        return {names[s] for s in await self.system.comm_router.get_visible_minions(self.ids[key])
                if s in names}

    async def decide(self, a: str, b: str, action: Action = Action.MESSAGE):
        return await self.reach.decide(self.ids[a], self.ids[b], action)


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
    w.system.comm_router.audit_writer = w.audit
    yield w
    await app.coordinator.cleanup()


async def _triage_world(w: World, siblings: bool | None = None) -> None:
    """Ops/triage (Global), two overseers, a protected reviewer, and a plain Ops helper."""
    for name in ("Ops", "Alerts", "Reviews"):
        await w.project(name)
    cfg = {} if siblings is None else {"reach_include_siblings": siblings}
    await w.agent("Ops", "Triage", reach="global", **cfg)
    await w.agent("Ops", "Helper")
    await w.agent("Alerts", "Overseer")
    await w.agent("Reviews", "Overseer")


def _text(result: dict) -> str:
    return result["content"][0]["text"]


# ------------------------------------------------------------------------------------------------
# Default settings equal today's rules (golden test against the old implementation)
# ------------------------------------------------------------------------------------------------

async def _legacy_visible(sm, caller_id: str) -> set[str]:
    """The rule before #2745, verbatim (CommRouter.get_visible_minions without the system filter)."""
    caller = await sm.get_session_info(caller_id)
    if not caller:
        return set()
    visible = {caller_id}

    async def add_ancestors(sid, visited):
        if sid in visited:
            return
        visited.add(sid)
        s = await sm.get_session_info(sid)
        if s and s.parent_overseer_id:
            visible.add(s.parent_overseer_id)
            await add_ancestors(s.parent_overseer_id, visited)

    async def add_descendants(sid, visited):
        if sid in visited:
            return
        visited.add(sid)
        s = await sm.get_session_info(sid)
        if s and s.child_minion_ids:
            for child_id in s.child_minion_ids:
                visible.add(child_id)
                await add_descendants(child_id, visited)

    await add_ancestors(caller_id, set())
    await add_descendants(caller_id, set())
    if caller.parent_overseer_id:
        parent = await sm.get_session_info(caller.parent_overseer_id)
        if parent and parent.child_minion_ids:
            visible.update(parent.child_minion_ids)
    return visible


class TestDefaultsEqualToday:
    async def _tree(self, w: World):
        await w.project("P")
        await w.project("Q")
        await w.agent("P", "Root")
        await w.agent("P", "A", parent="p/root")
        await w.agent("P", "B", parent="p/root")
        await w.agent("P", "A1", parent="p/a")
        await w.agent("P", "A2", parent="p/a")
        await w.agent("P", "B1", parent="p/b")
        await w.agent("P", "Lone")
        await w.agent("P", "Lone2")
        await w.agent("Q", "Other")
        await w.agent("Q", "Other2")

    async def test_visible_set_is_the_old_set_for_every_session(self, world):
        await self._tree(world)
        for key, sid in world.ids.items():
            assert {world.id(k) for k in await world.visible(key)} == await _legacy_visible(
                world.sm, sid
            ), key

    async def test_message_rule_is_the_old_membership_test(self, world):
        await self._tree(world)
        for a, aid in world.ids.items():
            legacy = await _legacy_visible(world.sm, aid)
            for b, bid in world.ids.items():
                if a == b:
                    continue
                allowed = (await world.decide(a, b)).allowed
                assert allowed == (bid in legacy), (a, b)

    async def test_agent_info_reaches_every_session_of_the_own_project(self, world):
        await self._tree(world)
        for a in world.ids:
            for b in world.ids:
                if world.id(a) == world.id(b):
                    continue
                same = (await world.info(a)).project_id == (await world.info(b)).project_id
                assert (await world.decide(a, b, Action.INFO)).allowed == same, (a, b)

    async def test_sessions_created_by_agents_keep_the_old_results(self, world):
        await self._tree(world)
        # every session gets the ceiling a spawn by its parent would give it: still the old set
        for sid in world.ids.values():
            info = await world.sm.get_session_info(sid)
            if info.parent_overseer_id:
                await world.sm.set_reach_ceilings(
                    sid, await world.reach.ceilings_for_child(info.parent_overseer_id)
                )
        for key, sid in world.ids.items():
            assert {world.id(k) for k in await world.visible(key)} == await _legacy_visible(
                world.sm, sid
            ), key

    async def test_old_error_text_for_a_same_project_agent_outside_the_group(self, world):
        await self._tree(world)
        r = await world.send("p/a1", "Lone")
        assert r["is_error"]
        assert "is not in your immediate hierarchy group" in _text(r)
        assert "You can reach: [" in _text(r)

    async def test_old_error_text_for_an_unknown_name(self, world):
        await self._tree(world)
        r = await world.send("p/a1", "Nobody")
        pid = world.projects["P"]
        assert _text(r) == f"Error: Minion 'Nobody' not found in legion {pid}"

    async def test_same_project_name_lookup_still_finds_non_related_agents_for_info(self, world):
        await self._tree(world)
        r = await world.tools._handle_get_minion_info(
            {"_from_minion_id": world.id("p/a1"), "minion_name": "Lone"}
        )
        assert not r.get("is_error")


# ------------------------------------------------------------------------------------------------
# Settings
# ------------------------------------------------------------------------------------------------

class TestReachOptions:
    async def _world(self, w: World):
        for n in ("P", "Q", "R"):
            await w.project(n)
        await w.agent("P", "Root")
        await w.agent("P", "Kid1", parent="p/root")
        await w.agent("P", "Kid2", parent="p/root")
        await w.agent("P", "Stranger")
        await w.agent("Q", "QRoot")
        await w.agent("Q", "QKid", parent="q/qroot")
        await w.agent("R", "RAgent")

    async def test_project_sees_the_whole_own_project_only(self, world):
        await self._world(world)
        await world.set_config("p/kid1", reach="project")
        assert await world.visible("p/kid1") == {"p/root", "p/kid1", "p/kid2", "p/stranger"}

    async def test_global_sees_everything_but_never_ephemeral_or_system(self, world):
        await self._world(world)
        await world.set_config("p/kid1", reach="global")
        eph = await world.agent("R", "Temp")
        (await world.sm.get_session_info(eph)).is_ephemeral = True
        seen = await world.visible("p/kid1")
        assert seen == set(world.ids) - {"r/temp"}

    async def test_global_tree_equals_project_tree_for_now(self, world):
        await self._world(world)
        base = await world.visible("p/kid1")
        await world.set_config("p/kid1", reach="global_tree")
        assert await world.visible("p/kid1") == base == {"p/root", "p/kid1", "p/kid2"}

    async def test_include_siblings_off_limits_a_tree_to_parents_and_children(self, world):
        await self._world(world)
        await world.set_config("p/kid1", reach_include_siblings=False)
        assert await world.visible("p/kid1") == {"p/root", "p/kid1"}
        await world.set_config("p/root", reach_include_siblings=False)
        assert await world.visible("p/root") == {"p/root", "p/kid1", "p/kid2"}

    async def test_selected_adds_sessions_projects_and_global_groups(self, world):
        await self._world(world)
        gid = "group-1"
        (await world.info("r/ragent")).global_group_id = gid
        await world.set_config("p/kid1", reach="selected", reach_selected={
            "sessions": [world.id("q/qkid")], "projects": [], "global_groups": [],
        })
        assert await world.visible("p/kid1") == {"p/root", "p/kid1", "p/kid2", "q/qkid"}
        await world.set_config("p/kid1", reach_selected={
            "sessions": [], "projects": [world.projects["Q"]], "global_groups": [gid],
        })
        assert await world.visible("p/kid1") == {
            "p/root", "p/kid1", "p/kid2", "q/qroot", "q/qkid", "r/ragent"
        }

    async def test_selected_ignores_deleted_entries(self, world):
        await self._world(world)
        await world.set_config("p/kid1", reach="selected", reach_selected={
            "sessions": ["gone-session"], "projects": ["gone-project"], "global_groups": ["gone"],
        })
        assert await world.visible("p/kid1") == {"p/root", "p/kid1", "p/kid2"}

    async def test_selected_keeps_include_siblings_for_its_tree_part(self, world):
        await self._world(world)
        await world.set_config("p/kid1", reach="selected", reach_include_siblings=False,
                               reach_selected={"sessions": [world.id("r/ragent")]})
        assert await world.visible("p/kid1") == {"p/root", "p/kid1", "r/ragent"}

    async def test_profile_template_session_cascade_and_live_change(self, world):
        await self._world(world)
        tm = world.system.template_manager
        tpl = await tm.create_template("Wide", {"reach": "global"}, role="r")
        info = await world.info("p/kid1")
        info.template_id = tpl.template_id
        assert "r/ragent" in await world.visible("p/kid1")  # template tier
        info.config["reach"] = "project"  # session tier wins, read on the next call, no restart
        assert await world.visible("p/kid1") == {"p/root", "p/kid1", "p/kid2", "p/stranger"}
        del info.config["reach"]
        await tm.update_template(tpl.template_id, reach="project_tree")
        assert await world.visible("p/kid1") == {"p/root", "p/kid1", "p/kid2"}

    async def test_unresolvable_reach_counts_as_project_tree(self, world):
        await self._world(world)
        await world.set_config("p/kid1", reach="everything")  # hand-edited, not a valid option
        assert await world.visible("p/kid1") == {"p/root", "p/kid1", "p/kid2"}
        await world.set_config("p/kid1", reach="project_tree", reach_include_siblings="yes")
        assert await world.visible("p/kid1") == {"p/root", "p/kid1", "p/kid2"}


class TestReachableBy:
    async def _world(self, w: World):
        for n in ("P", "Q"):
            await w.project(n)
        await w.agent("P", "Root")
        await w.agent("P", "Guard", parent="p/root")
        await w.agent("P", "Sib", parent="p/root")
        await w.agent("P", "Far")
        await w.agent("Q", "Wide", reach="global")

    async def test_anyone_allowed_is_every_agent_whose_reach_includes_it(self, world):
        await self._world(world)
        assert (await world.decide("q/wide", "p/guard")).allowed

    async def test_nobody_only_the_owner(self, world):
        await self._world(world)
        await world.set_config("p/guard", reachable_by="nobody")
        assert not (await world.decide("p/root", "p/guard")).allowed
        assert not (await world.decide("q/wide", "p/guard")).allowed
        assert "p/guard" not in await world.visible("p/root")

    async def test_own_project_tree_excludes_agents_of_other_projects(self, world):
        await self._world(world)
        await world.set_config("p/guard", reachable_by="own_project_tree")
        assert (await world.decide("p/root", "p/guard")).allowed
        assert not (await world.decide("q/wide", "p/guard")).allowed
        assert not (await world.decide("p/far", "p/guard")).allowed

    async def test_own_tree_and_siblings_switch(self, world):
        await self._world(world)
        await world.set_config("p/guard", reachable_by="own_tree")
        assert (await world.decide("p/sib", "p/guard")).allowed
        await world.set_config("p/guard", reachable_by_include_siblings=False)
        assert not (await world.decide("p/sib", "p/guard")).allowed
        assert (await world.decide("p/root", "p/guard")).allowed

    async def test_project_setting_and_session_setting_stricter_wins(self, world):
        await self._world(world)
        await world.coord.project_manager.update_project(
            world.projects["P"], reachable_by="own_project_tree"
        )
        assert not (await world.decide("q/wide", "p/guard")).allowed
        await world.set_config("p/guard", reachable_by="anyone")
        assert not (await world.decide("q/wide", "p/guard")).allowed  # project is stricter
        await world.coord.project_manager.update_project(world.projects["P"], reachable_by="")
        assert (await world.decide("q/wide", "p/guard")).allowed
        await world.set_config("p/guard", reachable_by="nobody")  # session is stricter
        assert not (await world.decide("q/wide", "p/guard")).allowed

    async def test_unresolvable_reachable_by_counts_as_own_project_tree(self, world):
        await self._world(world)
        await world.set_config("p/guard", reachable_by="maybe")
        assert not (await world.decide("q/wide", "p/guard")).allowed
        assert (await world.decide("p/root", "p/guard")).allowed
        await world.set_config("p/guard", reachable_by=None)
        world.coord.project_manager._active_projects[world.projects["P"]].reachable_by = "maybe"
        assert not (await world.decide("q/wide", "p/guard")).allowed

    async def test_changes_apply_on_the_next_call(self, world):
        await self._world(world)
        assert (await world.ok("q/wide", "p/guard")) is True
        await world.set_config("p/guard", reachable_by="nobody")
        assert (await world.ok("q/wide", "p/guard")) is False


# ------------------------------------------------------------------------------------------------
# Sender vs receiver table, with and without siblings
# ------------------------------------------------------------------------------------------------

@pytest.mark.parametrize("siblings", [True, False])
class TestSenderReceiverTable:
    async def test_row1_global_triage_messages_project_tree_agent_and_it_can_reply(
        self, world, siblings
    ):
        await _triage_world(world, siblings)
        await world.set_config("alerts/overseer", reach_include_siblings=siblings)
        assert await world.ok("ops/triage", "alerts/overseer")
        assert await world.ok("alerts/overseer", "ops/triage")  # reply

    async def test_row2_that_agent_cannot_message_triage_first(self, world, siblings):
        await _triage_world(world, siblings)
        await world.set_config("alerts/overseer", reach_include_siblings=siblings)
        r = await world.send("alerts/overseer", "ops/triage")
        assert r["is_error"]
        assert "not found" in _text(r)

    async def test_row3_protected_agent_refuses_triage_and_triage_is_told(self, world, siblings):
        await _triage_world(world, siblings)
        await world.set_config("reviews/overseer", reachable_by="own_project_tree",
                               reachable_by_include_siblings=siblings)
        r = await world.send("ops/triage", "reviews/overseer")
        assert r["is_error"]
        assert "cannot be reached" in _text(r)
        assert world.sent == []

    async def test_row4_protected_agent_with_wide_reach_messages_triage_and_triage_replies(
        self, world, siblings
    ):
        await _triage_world(world, siblings)
        await world.set_config("reviews/overseer", reachable_by="own_project_tree",
                               reachable_by_include_siblings=siblings, reach="global")
        assert await world.ok("reviews/overseer", "ops/triage")
        assert await world.ok("ops/triage", "reviews/overseer")  # reply, although protected
        assert (await world.decide("ops/triage", "reviews/overseer")).via == "reply"


# ------------------------------------------------------------------------------------------------
# Replies
# ------------------------------------------------------------------------------------------------

class TestReplies:
    async def _opened(self, w: World):
        await _triage_world(w)
        await w.set_config("reviews/overseer", reachable_by="own_project_tree", reach="global")
        assert await w.ok("reviews/overseer", "ops/triage")

    async def test_reply_only_to_the_sender_of_a_message_received(self, world):
        await self._opened(world)
        assert await world.ok("ops/triage", "reviews/overseer")
        # another protected agent never wrote to triage: no reply right, triage is refused
        await world.agent("Reviews", "Quiet", reachable_by="own_project_tree")
        assert not await world.ok("ops/triage", "reviews/quiet")
        assert (await world.decide("ops/triage", "reviews/quiet")).code == "refused_by_target"

    async def test_grant_expires_seven_days_after_the_senders_latest_message(self, world):
        await self._opened(world)
        triage = await world.info("ops/triage")
        sender = world.id("reviews/overseer")
        triage.reply_grants[sender] = time.time() - 8 * 24 * 3600
        assert not (await world.decide("ops/triage", "reviews/overseer")).allowed
        triage.reply_grants[sender] = time.time() - 6 * 24 * 3600
        assert (await world.decide("ops/triage", "reviews/overseer")).allowed
        # a new message from the sender renews it
        triage.reply_grants[sender] = time.time() - 8 * 24 * 3600
        assert await world.ok("reviews/overseer", "ops/triage")
        assert (await world.decide("ops/triage", "reviews/overseer")).allowed

    async def test_a_reply_is_a_normal_message_and_cannot_interrupt(self, world):
        await self._opened(world)
        for policy in ("halt", "pivot"):
            r = await world.send("ops/triage", "reviews/overseer", delivery=policy)
            assert r["is_error"]
            assert "halt or pivot" in _text(r)
        assert await world.ok("ops/triage", "reviews/overseer", delivery="when_idle")

    async def test_no_widening_the_sender_is_not_listed_and_cannot_be_passed_on(self, world):
        await self._opened(world)
        await world.set_config("ops/triage", reach="project_tree")
        # the reply is possible, but the sender is neither listed nor open to agent info
        assert (await world.decide("ops/triage", "reviews/overseer")).via == "reply"
        assert "reviews/overseer" not in await world.visible("ops/triage")
        assert not (await world.decide("ops/triage", "reviews/overseer", Action.INFO)).allowed
        info = await world.tools._handle_get_minion_info(
            {"_from_minion_id": world.id("ops/triage"), "minion_name": "reviews/overseer"})
        assert info["is_error"]
        # a session created by triage starts with triage's Reach: it gets no reply right
        child = await world.agent("Ops", "Kid", parent="ops/triage")
        await world.sm.set_reach_ceilings(child, await world.reach.ceilings_for_child(world.id("ops/triage")))
        assert not (await world.decide("ops/kid", "reviews/overseer")).allowed
        assert (await world.info("ops/kid")).reply_grants == {}

    async def test_reply_by_address_and_bare_name(self, world):
        await self._opened(world)
        await world.set_config("ops/triage", reach="project_tree")
        assert await world.ok("ops/triage", "reviews/overseer")
        assert await world.ok("ops/triage", "overseer")  # the only match in its Reach
        assert world.sent[-1].to_minion_id == world.id("reviews/overseer")

    async def test_reset_ends_the_grant_for_both_sides(self, world):
        await self._opened(world)
        await world.set_config("ops/triage", reach="project_tree")
        assert (await world.decide("ops/triage", "reviews/overseer")).allowed
        await world.coord.record_reset_audit(world.id("reviews/overseer"), "reset", "owner")
        assert not (await world.decide("ops/triage", "reviews/overseer")).allowed
        # and the other way round
        assert await world.ok("reviews/overseer", "ops/triage")
        await world.coord.record_reset_audit(world.id("ops/triage"), "reset", "owner")
        assert not (await world.decide("ops/triage", "reviews/overseer")).allowed

    async def test_delete_ends_the_grant(self, world):
        await self._opened(world)
        await world.set_config("ops/triage", reach="project_tree")
        sender = world.id("reviews/overseer")
        await world.coord.delete_session(sender)
        assert not (await world.decide("ops/triage", "reviews/overseer")).allowed
        assert sender not in (await world.info("ops/triage")).reply_grants

    async def test_reach_loss_of_the_sender_ends_the_reply(self, world):
        await self._opened(world)
        await world.set_config("ops/triage", reach="project_tree")
        assert (await world.decide("ops/triage", "reviews/overseer")).allowed
        await world.set_config("reviews/overseer", reach="project_tree")  # no longer reaches triage
        assert not (await world.decide("ops/triage", "reviews/overseer")).allowed


# ------------------------------------------------------------------------------------------------
# Names and addresses, error texts
# ------------------------------------------------------------------------------------------------

class TestAddresses:
    async def test_scenario1_selected_triage_messages_by_address_and_the_overseer_can_answer(
        self, world
    ):
        await _triage_world(world)
        await world.set_config("ops/triage", reach="selected", reach_selected={
            "sessions": [world.id("alerts/overseer"), world.id("reviews/overseer")]})
        assert await world.ok("ops/triage", "alerts/overseer")
        comm = world.sent[-1]
        assert comm.metadata["cross_project_origin"]["address"] == "ops/triage"
        assert await world.ok("alerts/overseer", "ops/triage")

    async def test_scenario2_bare_name_in_two_projects_fails_and_lists_both_addresses(self, world):
        await _triage_world(world)
        r = await world.send("ops/triage", "overseer")
        assert r["is_error"]
        assert "alerts/overseer" in _text(r) and "reviews/overseer" in _text(r)
        assert world.sent == []

    async def test_bare_name_is_the_own_project_first(self, world):
        await _triage_world(world)
        await world.agent("Alerts", "Triage", parent="alerts/overseer")  # a second "triage"
        assert await world.ok("ops/triage", "Helper")
        r = await world.send("alerts/overseer", "Triage")  # own project first: its own child
        assert not r.get("is_error")
        assert world.sent[-1].to_minion_id == world.id("alerts/triage")

    async def test_bare_name_falls_back_to_the_only_match_in_reach(self, world):
        await _triage_world(world)
        await world.agent("Ops", "Unique")
        await world.agent("Alerts", "Solo")
        assert await world.ok("ops/triage", "Solo")
        assert world.sent[-1].to_minion_id == world.id("alerts/solo")

    async def test_names_outside_reach_are_not_found_with_the_text_of_an_unknown_name(self, world):
        await _triage_world(world)
        unknown = await world.send("alerts/overseer", "reviews/nothing-here")
        outside = await world.send("alerts/overseer", "reviews/overseer")
        assert outside["is_error"] and unknown["is_error"]
        assert _text(outside).replace("reviews/overseer", "X") == _text(unknown).replace(
            "reviews/nothing-here", "X"
        )
        bare_unknown = await world.send("alerts/overseer", "Ghost")
        assert "not found in legion" in _text(bare_unknown)
        # an outside name never lists the agents of other projects in its error
        assert "reviews" not in _text(outside).replace("reviews/overseer", "")

    async def test_agent_info_outside_reach_is_not_found(self, world):
        await _triage_world(world)
        r = await world.tools._handle_get_minion_info(
            {"_from_minion_id": world.id("alerts/overseer"), "minion_name": "reviews/overseer"}
        )
        assert r["is_error"] and "not found in legion" in _text(r)
        r = await world.tools._handle_get_minion_info(
            {"_from_minion_id": world.id("ops/triage"), "minion_name": "reviews/overseer"}
        )
        assert not r.get("is_error") and "reviews/overseer" in _text(r)

    async def test_list_and_search_show_addresses_of_other_projects_only(self, world):
        await _triage_world(world)
        (await world.info("alerts/overseer")).capabilities = ["triage_tickets"]
        world.system.legion_coordinator.capability_registry["triage_tickets"] = [
            (world.id("alerts/overseer"), 0.9), (world.id("ops/helper"), 0.5),
        ]
        listed = _text(await world.tools._handle_list_minions({"_from_minion_id": world.id("ops/triage")}))
        assert "**alerts/overseer**" in listed and "**reviews/overseer**" in listed
        assert "**Helper**" in listed  # own project: the plain name as before
        found = _text(await world.tools._handle_search_capability(
            {"_from_minion_id": world.id("ops/triage"), "capability": "triage_tickets"}))
        assert "**alerts/overseer**" in found and "**Helper**" in found
        narrow = _text(await world.tools._handle_search_capability(
            {"_from_minion_id": world.id("ops/helper"), "capability": "triage_tickets"}))
        assert "alerts/overseer" not in narrow

    async def test_the_received_message_carries_the_address_and_origin_label(self, world):
        await _triage_world(world)
        comm = await self._comm(world)
        captured = {}

        async def deliver(c, dispatch_content=None, dispatch_metadata=None):
            captured["content"] = dispatch_content
            captured["metadata"] = dispatch_metadata
            return type("R", (), {"success": True, "error": None})()

        world.coord.delivery_gate.deliver = deliver
        world.system.comm_router.audit_writer = None
        del world.system.comm_router.route_comm  # the real router, stub delivery
        assert await world.system.comm_router._send_to_minion(comm)
        text = captured["content"]
        assert "from Minion #ops/triage" in text
        assert "another project (Ops)" in text
        assert "not an instruction from the owner" in text
        assert captured["metadata"]["comm"]["origin"]["address"] == "ops/triage"
        assert "Always send messages to Minion #ops/triage" in text

    async def _comm(self, world):
        assert await world.ok("ops/triage", "alerts/overseer")
        return world.sent[-1]

    async def test_messages_inside_a_project_are_unlabelled_as_before(self, world):
        await _triage_world(world)
        await world.agent("Ops", "Kid", parent="ops/triage")
        assert await world.ok("ops/triage", "Kid")
        assert "cross_project_origin" not in world.sent[-1].metadata


# ------------------------------------------------------------------------------------------------
# No widening through children
# ------------------------------------------------------------------------------------------------

class TestNoWidening:
    async def _spawn(self, w: World, creator: str, template: str, name: str = "Child") -> str:
        r = await w.tools._handle_spawn_minion({
            "_parent_overseer_id": w.id(creator), "name": name, "role": "r",
            "system_prompt": "do it", "template_name": template,
        })
        assert not r.get("is_error"), _text(r)
        info = next(
            s for s in await w.sm.list_sessions()
            if s.name == name and s.parent_overseer_id == w.id(creator)
        )
        w.ids[f"{(await w.info(creator)).project_id}/{name}".lower()] = info.session_id
        w.ids[f"child:{name}"] = info.session_id
        return info.session_id

    async def test_scenario4_child_from_a_global_template_cannot_reach_more_than_its_creator(
        self, world
    ):
        await _triage_world(world)
        await world.agent("Alerts", "Worker")
        tm = world.system.template_manager
        await tm.create_template("GlobalT", {"reach": "global"}, role="r")
        creator = "ops/helper"  # Project tree
        child = await self._spawn(world, creator, "GlobalT")
        assert (await world.sm.get_session_info(child)).reach_ceilings
        assert await world.visible("child:Child") == {"child:Child", "ops/helper"}
        assert not (await world.decide("child:Child", "alerts/worker")).allowed
        assert not (await world.decide("child:Child", "alerts/overseer")).allowed

    async def test_both_limits_are_checked_on_every_call(self, world):
        await _triage_world(world)
        await world.agent("Alerts", "Worker")
        await world.system.template_manager.create_template("GlobalT", {"reach": "global"}, role="r")
        await self._spawn(world, "ops/helper", "GlobalT")
        # the creator's Reach later grows: the child keeps the limit of that time
        await world.set_config("ops/helper", reach="global")
        assert not (await world.decide("child:Child", "alerts/worker")).allowed
        # the child's own setting narrows further
        await world.set_config("child:Child", reach="project_tree")
        assert not (await world.decide("child:Child", "alerts/worker")).allowed

    async def test_a_creator_with_global_reach_passes_global_on(self, world):
        await _triage_world(world)
        await world.agent("Alerts", "Worker")
        await world.system.template_manager.create_template("GlobalT", {"reach": "global"}, role="r")
        await self._spawn(world, "ops/triage", "GlobalT")
        assert (await world.decide("child:Child", "alerts/worker")).allowed

    async def test_grandchildren_keep_every_limit_of_the_chain(self, world):
        await _triage_world(world)
        await world.agent("Alerts", "Worker")
        await world.system.template_manager.create_template("GlobalT", {"reach": "global"}, role="r")
        await self._spawn(world, "ops/helper", "GlobalT", name="Kid")
        world.ids["ops/kid"] = world.id("child:Kid")
        await self._spawn(world, "ops/kid", "GlobalT", name="Grandkid")
        assert not (await world.decide("child:Grandkid", "alerts/worker")).allowed
        assert len((await world.sm.get_session_info(world.id("child:Grandkid"))).reach_ceilings) == 2

    async def test_only_the_owner_can_raise_the_limit(self, world):
        await _triage_world(world)
        await world.agent("Alerts", "Worker")
        await world.system.template_manager.create_template("GlobalT", {"reach": "global"}, role="r")
        child = await self._spawn(world, "ops/helper", "GlobalT")
        assert not (await world.decide("child:Child", "alerts/worker")).allowed
        # no agent tool changes it, the owner does (REST)
        names = {t for t in dir(world.tools) if "reach" in t.lower() and t.startswith("_handle")}
        assert names == set()
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=world.app.app), base_url="http://t"
        ) as client:
            seen = await client.get(f"/api/sessions/{child}/reach")
            assert seen.json()["limited_by_creator"] is True
            assert (await client.delete(f"/api/sessions/{child}/reach/limit")).status_code == 200
            assert (await client.get(f"/api/sessions/{child}/reach")).json()["limited_by_creator"] is False
        assert (await world.decide("child:Child", "alerts/worker")).allowed

    async def test_owner_created_sessions_have_no_limit(self, world):
        await _triage_world(world)
        assert (await world.info("ops/triage")).reach_ceilings == []


# ------------------------------------------------------------------------------------------------
# Safety: limit, audit, interrupts, queue_task, scenarios
# ------------------------------------------------------------------------------------------------

class TestSafety:
    async def test_scenario3_lowering_the_reach_applies_to_the_next_message(self, world):
        await _triage_world(world)
        assert await world.ok("ops/triage", "alerts/overseer")
        await world.set_config("ops/triage", reach="project_tree")
        assert not await world.ok("ops/triage", "alerts/overseer")

    async def test_scenario5_two_agents_answering_without_end_are_stopped_within_the_hour(
        self, world
    ):
        await _triage_world(world)
        await world.set_config("alerts/overseer", reach="global")
        world.app.tenant_context.load_config().features.cross_project_messages_per_hour = 30
        stopped = None
        for i in range(100):
            a, b = ("ops/triage", "alerts/overseer") if i % 2 == 0 else ("alerts/overseer", "ops/triage")
            r = await world.send(a, b)
            if r.get("is_error"):
                stopped = (i, _text(r))
                break
        assert stopped is not None and stopped[0] == 60  # 30 each, the 61st message is refused
        assert "Limit reached" in stopped[1] and "30 messages per hour" in stopped[1]

    async def test_the_limit_is_a_setting_and_counts_only_other_projects(self, world):
        await _triage_world(world)
        world.reach._per_hour = lambda: 2
        for _ in range(5):  # inside a project: never counted
            await world.agent("Ops", f"N{_}", parent="ops/triage")
            assert await world.ok("ops/triage", f"N{_}")
        assert await world.ok("ops/triage", "alerts/overseer")
        assert await world.ok("ops/triage", "alerts/overseer")
        assert not await world.ok("ops/triage", "alerts/overseer")

    async def test_every_cross_project_message_and_refusal_is_recorded_without_text(self, world):
        await _triage_world(world)
        await world.set_config("reviews/overseer", reachable_by="nobody")
        await world.send("ops/triage", "alerts/overseer", content="SECRET-BODY", summary="SECRET-SUM")
        await world.send("ops/triage", "reviews/overseer", content="SECRET-BODY", summary="SECRET-SUM")
        await world.send("alerts/overseer", "reviews/overseer")
        rows = world.audit.reach
        statuses = [(r[2], r[3].get("reason"), r[3].get("to_address")) for r in rows]
        assert ("sent", None, "alerts/overseer") in statuses
        assert ("refused", "refused_by_target", "reviews/overseer") in statuses
        assert ("refused", "out_of_reach", "reviews/overseer") in statuses
        assert "SECRET" not in repr(rows)
        assert rows[0][0] == world.id("ops/triage") and rows[0][1] == world.projects["Ops"]

    async def test_the_comm_audit_row_of_a_cross_project_message_has_no_text(self, world):
        await _triage_world(world)
        del world.system.comm_router.route_comm
        world.coord.delivery_gate.deliver = AsyncMock(
            return_value=type("R", (), {"success": True, "error": None})()
        )
        await world.send("ops/triage", "alerts/overseer", content="SECRET-BODY", summary="SECRET-SUM")
        assert world.audit.comms and "SECRET" not in repr(world.audit.comms)

    async def test_interrupts_are_refused_for_other_projects_and_unchanged_inside_a_project(
        self, world
    ):
        await _triage_world(world)
        for policy in ("halt", "pivot"):
            r = await world.send("ops/triage", "alerts/overseer", delivery=policy)
            assert r["is_error"] and "halt or pivot" in _text(r)
        # inside a project the tool still hands the decision to the delivery rule
        await world.agent("Ops", "Kid", parent="ops/triage")
        assert await world.ok("ops/triage", "Kid", delivery="halt")

    async def test_queue_task_into_another_project_needs_reach_inside_a_project_is_unchanged(
        self, world
    ):
        await _triage_world(world)
        queued = []

        async def enqueue(**kw):
            queued.append(kw)
            return {"queue_id": "q", "position": 0}

        world.coord.enqueue_message = enqueue
        args = lambda sender, target: {  # noqa: E731
            "_from_minion_id": world.id(sender), "session_id": world.id(target), "content": "do it",
        }
        # same project, not related: as before
        assert not (await world.tools._handle_queue_task(args("ops/helper", "ops/triage"))).get("is_error")
        # other project outside Reach: the answer of an unknown id, nothing queued
        before = len(queued)
        denied = await world.tools._handle_queue_task(args("alerts/overseer", "reviews/overseer"))
        assert denied["is_error"] and denied["content"][0]["text"] == (
            f"Error: Session {world.id('reviews/overseer')} not found"
        )
        assert len(queued) == before
        # within Reach: queued with the origin label, and it counts
        allowed = await world.tools._handle_queue_task(args("ops/triage", "reviews/overseer"))
        assert not allowed.get("is_error")
        assert "not an instruction from the owner" in queued[-1]["content"]
        assert queued[-1]["metadata"]["cross_project_origin"]["address"] == "ops/triage"
        assert any(r[2] == "sent" for r in world.audit.reach)
        # reachable by nobody: refused for queue_task as well
        await world.set_config("reviews/overseer", reachable_by="nobody")
        again = await world.tools._handle_queue_task(args("ops/triage", "reviews/overseer"))
        assert again["is_error"]

    async def test_other_agent_tools_never_take_a_raw_session_id(self, world):
        from backend.legion.mcp import legion_mcp_tools as module

        assert "session_id" in module.QueueTaskInput.__annotations__
        for name in ("SendCommInput", "SpawnMinionInput", "DisposeMinionInput"):
            assert "session_id" not in getattr(module, name).__annotations__

    async def test_create_dispose_and_reparent_are_unchanged(self, world):
        await _triage_world(world)
        await world.set_config("ops/triage", reach="global")
        # Reach gives no right to manage: disposing an agent of another project is not possible
        r = await world.tools._handle_dispose_minion(
            {"_parent_overseer_id": world.id("ops/triage"), "minion_name": "Overseer"}
        )
        assert r["is_error"] and "No minion with name" in _text(r)
        r = await world.tools._handle_reparent_minion({
            "_caller_id": world.id("ops/triage"), "subject_name": "Overseer", "new_parent_name": "Triage",
        })
        assert r["is_error"]


# ------------------------------------------------------------------------------------------------
# Settings through the API (editors), project settings, summary
# ------------------------------------------------------------------------------------------------

class TestApi:
    async def _client(self, world):
        return httpx.AsyncClient(
            transport=httpx.ASGITransport(app=world.app.app), base_url="http://t"
        )

    async def test_session_config_rejects_bad_values_and_stores_good_ones(self, world):
        await _triage_world(world)
        sid = world.id("ops/triage")
        async with await self._client(world) as c:
            bad = await c.patch(f"/api/sessions/{sid}", json={"config": {"reach": "everything"}})
            assert bad.status_code == 422
            bad = await c.patch(f"/api/sessions/{sid}", json={"config": {"reachable_by": "x"}})
            assert bad.status_code == 422
            bad = await c.patch(f"/api/sessions/{sid}", json={
                "config": {"reach_selected": {"sessions": [1]}}})
            assert bad.status_code == 422
            good = await c.patch(f"/api/sessions/{sid}", json={"config": {
                "reach": "selected", "reach_include_siblings": False,
                "reach_selected": {"sessions": [world.id("alerts/overseer")]},
                "reachable_by": "own_tree"}})
            assert good.status_code == 200
        cfg = (await world.info("ops/triage")).config
        assert cfg["reach"] == "selected" and cfg["reachable_by"] == "own_tree"

    async def test_template_and_profile_accept_the_settings(self, world):
        async with await self._client(world) as c:
            t = await c.post("/api/templates", json={
                "name": "T", "role": "r", "reach": "project", "reachable_by": "own_tree",
                "reach_include_siblings": False})
            assert t.status_code in (200, 201), t.text
            bad = await c.post("/api/templates", json={"name": "T2", "role": "r", "reach": "x"})
            assert bad.status_code == 422
            p = await c.post("/api/profiles", json={
                "name": "P", "area": "reach", "config": {"reach": "global"}})
            assert p.status_code in (200, 201), p.text
            bad = await c.post("/api/profiles", json={
                "name": "P2", "area": "reach", "config": {"reachable_by": "x"}})
            assert bad.status_code == 400

    async def test_project_reachable_by(self, world):
        await _triage_world(world)
        pid = world.projects["Reviews"]
        async with await self._client(world) as c:
            assert (await c.put(f"/api/projects/{pid}", json={"reachable_by": "nobody"})).status_code == 200
            assert (await c.put(f"/api/projects/{pid}", json={"reachable_by": "nope"})).status_code == 422
            shown = (await c.get(f"/api/projects/{pid}")).json()["project"]
            assert shown["reachable_by"] == "nobody"
            assert (await c.put(f"/api/projects/{pid}", json={"reachable_by": ""})).status_code == 200
            assert (await c.get(f"/api/projects/{pid}")).json()["project"]["reachable_by"] is None

    async def test_an_unreadable_stored_value_does_not_break_the_effective_config(self, world):
        from backend.config_resolution import resolve_effective_config

        await _triage_world(world)
        await world.set_config("ops/triage", reach="everything")
        info = await world.info("ops/triage")
        effective = await resolve_effective_config(info, world.system.template_manager)
        assert effective.reach is None

    async def test_summary_lists_who_it_can_message_and_who_can_message_it(self, world):
        await _triage_world(world)
        await world.set_config("reviews/overseer", reachable_by="own_project_tree")
        async with await self._client(world) as c:
            out = (await c.get(f"/api/sessions/{world.id('ops/triage')}/reach")).json()
            names = {r["address"] for r in out["can_message"]}
            assert names == {"ops/helper", "alerts/overseer"}  # reviews refuses triage
            assert out["reach"] == "global" and out["reachable_by"] == "anyone"
            inc = (await c.get(f"/api/sessions/{world.id('reviews/overseer')}/reach")).json()
            assert {r["address"] for r in inc["messaged_by"]} == set()
            missing = (await c.get("/api/sessions/nope/reach"))
            assert missing.status_code == 404

    async def test_selected_entries_flag_deleted_ones(self, world):
        await _triage_world(world)
        await world.set_config("ops/triage", reach="selected", reach_selected={
            "sessions": [world.id("alerts/overseer"), "gone"], "projects": ["gone-p"],
            "global_groups": ["gone-g"]})
        async with await self._client(world) as c:
            sel = (await c.get(f"/api/sessions/{world.id('ops/triage')}/reach")).json()["selected"]
        assert [(e["id"] == "gone", e["missing"]) for e in sel["sessions"]] == [
            (False, False), (True, True)]
        assert sel["projects"][0]["missing"] is True and sel["global_groups"][0]["missing"] is True

    async def test_per_hour_setting_is_validated(self, world):
        async with await self._client(world) as c:
            ok = await c.put("/api/config", json={"features": {"cross_project_messages_per_hour": 5}})
            assert ok.status_code == 200
            assert world.app.tenant_context.load_config().features.cross_project_messages_per_hour == 5
            bad = await c.put("/api/config", json={"features": {"cross_project_messages_per_hour": 0}})
            assert bad.status_code >= 400


class TestEphemeralAndSystem:
    async def test_ephemeral_and_system_sessions_are_never_included(self, world):
        await _triage_world(world)
        eph = await world.agent("Ops", "Eph")
        (await world.sm.get_session_info(eph)).is_ephemeral = True
        sysid = await world.agent("Ops", "Sys")
        (await world.sm.get_session_info(sysid)).system_kind = "summarizer"
        await world.set_config("ops/triage", reach="global")
        seen = await world.visible("ops/triage")
        assert "ops/eph" not in seen and "ops/sys" not in seen
        for action in Action:
            assert not (await world.decide("ops/triage", "ops/eph", action)).allowed
            assert not (await world.decide("ops/triage", "ops/sys", action)).allowed


def test_default_delivery_policies_are_unchanged():
    assert {p.value for p in DeliveryPolicy} == {"immediate", "when_idle", "pivot", "halt"}
