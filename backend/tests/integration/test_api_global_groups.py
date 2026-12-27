"""Issue #2550 (G1): global groups store, session membership, REST and events."""

import json

import pytest

from backend.global_group_manager import (
    DuplicateGroupNameError,
    GlobalGroupManager,
    GroupIdsMismatchError,
)
from backend.session_manager import SessionInfo


class TestGlobalGroupManager:
    async def test_lazy_file_crud_and_persistence(self, tmp_path):
        mgr = GlobalGroupManager(tmp_path)
        assert not (tmp_path / "global_groups.json").exists()  # lazy
        a = await mgr.create_group("  Alpha  ")
        b = await mgr.create_group("Beta")
        assert a["name"] == "Alpha" and a["promoted_from"] is None
        doc = json.loads((tmp_path / "global_groups.json").read_text())
        assert doc["version"] == 1 and [g["name"] for g in doc["groups"]] == ["Alpha", "Beta"]
        assert not list(tmp_path.glob("*.tmp"))

        await mgr.reorder_groups([b["group_id"], a["group_id"]])
        await mgr.rename_group(a["group_id"], "Gamma")
        reloaded = GlobalGroupManager(tmp_path)
        assert [g["name"] for g in reloaded.list_groups()] == ["Beta", "Gamma"]

    async def test_name_validation_and_case_insensitive_unique(self, tmp_path):
        mgr = GlobalGroupManager(tmp_path)
        a = await mgr.create_group("Alpha")
        with pytest.raises(DuplicateGroupNameError):
            await mgr.create_group("ALPHA ")
        b = await mgr.create_group("Beta")
        with pytest.raises(DuplicateGroupNameError):
            await mgr.rename_group(b["group_id"], "alpha")
        await mgr.rename_group(a["group_id"], "ALPHA")  # own name, new case: allowed
        for bad in ("", "   ", "x" * 101):
            with pytest.raises(ValueError):
                await mgr.create_group(bad)
        await mgr.create_group("x" * 100)

    async def test_reorder_requires_exact_set(self, tmp_path):
        mgr = GlobalGroupManager(tmp_path)
        a = await mgr.create_group("A")
        b = await mgr.create_group("B")
        for ids in ([a["group_id"]], [a["group_id"], a["group_id"]],
                    [a["group_id"], b["group_id"], "nope"]):
            with pytest.raises(GroupIdsMismatchError):
                await mgr.reorder_groups(ids)

    async def test_corrupt_file_moved_aside(self, tmp_path):
        (tmp_path / "global_groups.json").write_text("{not json")
        mgr = GlobalGroupManager(tmp_path)
        assert mgr.list_groups() == []
        assert not (tmp_path / "global_groups.json").exists()
        assert len(list(tmp_path.glob("global_groups.corrupt-*.json"))) == 1
        await mgr.create_group("Fresh")
        assert (tmp_path / "global_groups.json").exists()


def test_session_info_old_state_and_unknown_key():
    base = SessionInfo.from_dict({
        "session_id": "s1", "state": "created", "created_at": "2026-01-01T00:00:00+00:00",
        "updated_at": "2026-01-01T00:00:00+00:00", "working_directory": "/tmp",
    })
    assert base.global_group_id is None and base.to_dict()["global_group_id"] is None
    base.global_group_id = "g"
    assert SessionInfo.from_dict(base.to_dict()).global_group_id == "g"


class TestGlobalGroupsApi:
    async def _events(self, env, since=0):
        events, _, _ = env["webui"].ui_queue.events_since(since)
        return [e for e in events if e["type"].startswith("global_group")]

    async def test_crud_errors_and_route_order(self, api_integration_env):
        c = api_integration_env["client"]
        r = await c.post("/api/global-groups", json={"name": " Alpha "})
        assert r.status_code == 200
        body = r.json()
        assert body["success"] and body["group"]["name"] == "Alpha"
        assert body["group"]["member_count"] == 0 and body["groups"][0]["group_id"]
        a = body["group"]["group_id"]
        b = (await c.post("/api/global-groups", json={"name": "Beta"})).json()["group"]["group_id"]

        assert (await c.post("/api/global-groups", json={"name": "alpha"})).status_code == 409
        assert (await c.post("/api/global-groups", json={"name": "  "})).status_code == 422
        assert (await c.post("/api/global-groups", json={"name": "x" * 101})).status_code == 422
        assert (await c.put(f"/api/global-groups/{b}", json={"name": "ALPHA"})).status_code == 409
        assert (await c.put("/api/global-groups/nope", json={"name": "Z"})).status_code == 404
        assert (await c.delete("/api/global-groups/nope")).status_code == 404

        assert (await c.put("/api/global-groups/reorder", json={"group_ids": [a]})).status_code == 400
        r = await c.put("/api/global-groups/reorder", json={"group_ids": [b, a]})
        assert r.status_code == 200 and [g["group_id"] for g in r.json()["groups"]] == [b, a]

        r = await c.put(f"/api/global-groups/{a}", json={"name": "Renamed"})
        assert r.json()["group"] == {**r.json()["group"], "group_id": a, "name": "Renamed"}
        groups = (await c.get("/api/global-groups")).json()["groups"]
        assert [g["name"] for g in groups] == ["Beta", "Renamed"]
        assert set(groups[0]) == {"group_id", "name", "created_at", "promoted_from", "member_count"}

    async def test_membership_batch_delete_and_events(self, api_integration_env):
        env = api_integration_env
        c = env["client"]
        p1 = await env["create_test_project"]("P1")
        p2 = await env["create_test_project"]("P2")
        s1 = await env["create_test_session"](p1["project_id"], "s1")
        s2 = await env["create_test_session"](p2["project_id"], "s2")
        eph = await env["create_test_session"](p1["project_id"], "eph")
        env["coordinator"].session_manager._active_sessions[eph["session_id"]].is_ephemeral = True
        # a session without a project is accepted
        orphan = await env["create_test_session"](p1["project_id"], "orphan")
        env["coordinator"].session_manager._active_sessions[orphan["session_id"]].project_id = None

        g = (await c.post("/api/global-groups", json={"name": "G"})).json()["group"]["group_id"]
        q = env["webui"].ui_queue
        before = q.current_cursor
        ids = [s1["session_id"], s2["session_id"], eph["session_id"], orphan["session_id"], "ghost",
               s1["session_id"]]
        r = await c.put("/api/global-groups/members", json={"session_ids": ids, "group_id": g})
        assert r.status_code == 200
        res = r.json()
        assert sorted(res["updated"]) == sorted([s1["session_id"], s2["session_id"], orphan["session_id"]])
        assert res["rejected"] == [eph["session_id"]] and res["missing"] == ["ghost"]
        assert res["unchanged"] == []
        evs = await self._events(env, before)
        assert [e["type"] for e in evs] == ["global_group_assignment"]
        assert len(evs[0]["data"]["changes"]) == 3

        again = (await c.put("/api/global-groups/members",
                             json={"session_ids": [s1["session_id"]], "group_id": g})).json()
        assert again["unchanged"] == [s1["session_id"]] and again["updated"] == []
        assert (await c.put("/api/global-groups/members",
                            json={"session_ids": [], "group_id": "nope"})).status_code == 404
        assert (await c.put("/api/global-groups/members",
                            json={"session_ids": [str(i) for i in range(201)],
                                  "group_id": g})).status_code == 422

        sess = (await c.get(f"/api/sessions/{s2['session_id']}")).json()["session"]
        assert sess["global_group_id"] == g
        assert (await c.get("/api/global-groups")).json()["groups"][0]["member_count"] == 3
        persisted = json.loads((env["data_dir"] / "sessions" / s1["session_id"] / "state.json").read_text())
        assert persisted["global_group_id"] == g

        # remove one member
        r = await c.put("/api/global-groups/members",
                        json={"session_ids": [s2["session_id"]], "group_id": None})
        assert r.json()["updated"] == [s2["session_id"]]

        # delete clears the rest, never deletes sessions; one event each
        before = q.current_cursor
        r = await c.delete(f"/api/global-groups/{g}")
        assert r.json() == {"success": True, "cleared": 2}
        evs = await self._events(env, before)
        assert sorted(e["type"] for e in evs) == ["global_group_assignment", "global_groups_updated"]
        sessions = (await c.get("/api/sessions")).json()["sessions"]
        assert len(sessions) == 4 and all(s["global_group_id"] is None for s in sessions)

    async def test_session_and_project_delete_keep_groups(self, api_integration_env):
        env = api_integration_env
        c = env["client"]
        p = await env["create_test_project"]("P")
        s1 = await env["create_test_session"](p["project_id"], "s1")
        s2 = await env["create_test_session"](p["project_id"], "s2")
        g = (await c.post("/api/global-groups", json={"name": "G"})).json()["group"]["group_id"]
        await c.put("/api/global-groups/members",
                    json={"session_ids": [s1["session_id"], s2["session_id"]], "group_id": g})
        assert (await c.delete(f"/api/sessions/{s1['session_id']}")).status_code == 200
        groups = (await c.get("/api/global-groups")).json()["groups"]
        assert groups[0]["member_count"] == 1
        assert (await c.delete(f"/api/projects/{p['project_id']}")).status_code == 200
        groups = (await c.get("/api/global-groups")).json()["groups"]
        assert len(groups) == 1 and groups[0]["member_count"] == 0

    async def test_definition_events_once_per_operation(self, api_integration_env):
        env = api_integration_env
        c = env["client"]
        q = env["webui"].ui_queue
        before = q.current_cursor
        a = (await c.post("/api/global-groups", json={"name": "A"})).json()["group"]["group_id"]
        await c.put(f"/api/global-groups/{a}", json={"name": "A2"})
        evs = await self._events(env, before)
        assert [e["type"] for e in evs] == ["global_groups_updated"] * 2
        assert evs[-1]["data"]["groups"][0]["name"] == "A2"


class TestPromoteProjectGroup:
    """Issue #2554 (G6): promote a project group to a global group."""

    async def _setup(self, env, name="Billing"):
        c = env["client"]
        proj = await env["create_test_project"]("P1")
        pid = proj["project_id"]
        pg = (await c.post(f"/api/projects/{pid}/kanban-groups", json={"name": name})).json()
        gid = pg["project"]["kanban_groups"][0]["group_id"]
        sids = []
        for n in ("a", "b", "c"):
            s = await env["create_test_session"](pid, n)
            sids.append(s["session_id"])
        for sid in sids[:2]:
            r = await c.put(f"/api/projects/{pid}/sessions/{sid}/kanban-group", json={"group_id": gid})
            assert r.status_code == 200, r.text
        return pid, gid, sids

    async def test_create_idempotent_skipped_and_project_untouched(self, api_integration_env):
        env = api_integration_env
        c = env["client"]
        pid, gid, (a, b, third) = await self._setup(env)
        other = (await c.post("/api/global-groups", json={"name": "Other"})).json()["group"]
        await c.put("/api/global-groups/members", json={"session_ids": [b], "group_id": other["group_id"]})
        project_before = (await c.get(f"/api/projects/{pid}")).json()

        body = {"project_id": pid, "project_group_id": gid, "mode": "create"}
        q = env["webui"].ui_queue
        before = q.current_cursor
        r = await c.post("/api/global-groups/promote", json=body)
        assert r.status_code == 200, r.text
        res = r.json()
        assert res["created"] and res["added"] == 1 and res["skipped"] == 1
        assert res["group"]["name"] == "Billing"
        assert res["group"]["promoted_from"] == {"project_id": pid, "group_id": gid}
        sm = env["coordinator"].session_manager._active_sessions
        assert sm[a].global_group_id == res["group"]["group_id"]
        assert sm[b].global_group_id == other["group_id"]  # never overwritten
        assert sm[third].global_group_id is None
        types = [e["type"] for e in q.events_since(before)[0]]
        assert types.count("global_groups_updated") == 1 and types.count("global_group_assignment") == 1

        # idempotent: reuses the group, adds only newly assigned sessions
        await c.put(f"/api/projects/{pid}/sessions/{third}/kanban-group", json={"group_id": gid})
        again = (await c.post("/api/global-groups/promote", json=body)).json()
        assert not again["created"] and again["group"]["group_id"] == res["group"]["group_id"]
        assert again["added"] == 1 and again["already_members"] == 1 and again["skipped"] == 1
        groups = (await c.get("/api/global-groups")).json()["groups"]
        assert [g["name"] for g in groups] == ["Other", "Billing"]
        assert (await c.get(f"/api/projects/{pid}")).json()["project"]["kanban_group_assignments"] == (
            project_before["project"]["kanban_group_assignments"] | {third: gid}
        )

        # deleting the global group restores the prior state (members cleared)
        d = (await c.delete(f"/api/global-groups/{res['group']['group_id']}")).json()
        assert d["cleared"] == 2 and sm[a].global_group_id is None

    async def test_name_collision_and_merge(self, api_integration_env):
        env = api_integration_env
        c = env["client"]
        pid, gid, (a, b, _) = await self._setup(env)
        taken = (await c.post("/api/global-groups", json={"name": "billing"})).json()["group"]
        body = {"project_id": pid, "project_group_id": gid, "mode": "create"}
        r = await c.post("/api/global-groups/promote", json=body)
        assert r.status_code == 409
        detail = r.json()["detail"]
        assert detail["code"] == "name_taken" and detail["existing_group_id"] == taken["group_id"]
        assert len((await c.get("/api/global-groups")).json()["groups"]) == 1  # never auto-merged

        renamed = (await c.post("/api/global-groups/promote", json={**body, "name": "Billing (P1)"})).json()
        assert renamed["created"] and renamed["added"] == 2

        merged = await c.post(
            f"/api/global-groups/{taken['group_id']}/promote", json={**body, "mode": "merge"}
        )
        assert merged.status_code == 200
        m = merged.json()
        assert not m["created"] and m["added"] == 0 and m["skipped"] == 2
        assert m["group"]["promoted_from"] is None

    async def test_errors(self, api_integration_env):
        env = api_integration_env
        c = env["client"]
        pid, gid, _ = await self._setup(env)
        body = {"project_id": pid, "project_group_id": gid, "mode": "merge"}
        assert (await c.post("/api/global-groups/nope/promote", json=body)).status_code == 404
        assert (await c.post("/api/global-groups/promote", json=body)).status_code == 400
        bad = {**body, "mode": "create"}
        assert (await c.post("/api/global-groups/promote", json={**bad, "project_id": "x"})).status_code == 404
        assert (await c.post("/api/global-groups/promote", json={**bad, "project_group_id": "x"})).status_code == 404
        g = (await c.post("/api/global-groups", json={"name": "G"})).json()["group"]["group_id"]
        assert (await c.post(f"/api/global-groups/{g}/promote", json=bad)).status_code == 400
