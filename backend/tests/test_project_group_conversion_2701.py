"""Issue #2701: start-up conversion of retired project groups into global groups."""

import json
import uuid
from pathlib import Path

import pytest

from backend.global_group_manager import MAX_NAME_LENGTH, GlobalGroupManager
from backend.project_group_conversion import build_group_name
from backend.project_manager import ProjectInfo
from backend.session_config import SessionConfig
from backend.session_coordinator import SessionCoordinator


async def _seed(tmp_path: Path):
    """Two projects (same group name in both), sessions per project; returns ids."""
    coord = SessionCoordinator(tmp_path)
    await coord.initialize()
    ids = {}
    for pname in ("Zeta", "Alpha"):
        project = await coord.project_manager.create_project(pname, f"/work/{pname}")
        sids = []
        for n in range(3):
            sid = str(uuid.uuid4())
            await coord.create_session(
                session_id=sid, project_id=project.project_id, config=SessionConfig(),
                name=f"{pname}-{n}",
            )
            sids.append(sid)
        ids[pname] = (project.project_id, sids)
    await coord.cleanup()
    return ids


def _write_legacy(tmp_path: Path, project_id: str, groups, assignments):
    path = tmp_path / "projects" / project_id / "state.json"
    data = json.loads(path.read_text())
    data["kanban_groups"] = groups
    data["kanban_group_assignments"] = assignments
    path.write_text(json.dumps(data))


def _project_file(tmp_path: Path, project_id: str) -> dict:
    return json.loads((tmp_path / "projects" / project_id / "state.json").read_text())


def _session_group(tmp_path: Path, sid: str):
    return json.loads((tmp_path / "sessions" / sid / "state.json").read_text()).get("global_group_id")


async def _boot(tmp_path: Path) -> SessionCoordinator:
    coord = SessionCoordinator(tmp_path)
    coord.broadcast_global_groups_updated = lambda groups: coord.events.append(("groups", groups))
    coord.broadcast_global_group_assignment = lambda ch: coord.events.append(("assign", ch))
    coord.events = []
    await coord.initialize()
    return coord


def _names(tmp_path: Path) -> list[str]:
    return [g["name"] for g in GlobalGroupManager(tmp_path).list_groups()]


@pytest.mark.asyncio
async def test_converts_orders_names_and_is_idempotent(tmp_path):
    ids = await _seed(tmp_path)
    (zp, (z0, z1, z2)), (ap, (a0, _a1, _a2)) = ids["Zeta"], ids["Alpha"]
    _write_legacy(tmp_path, zp, [{"group_id": "g1", "name": "Backlog"}, {"group_id": "g2", "name": "Empty"}],
                  {z0: "g1", z1: "g1"})
    _write_legacy(tmp_path, ap, [{"group_id": "g1", "name": "Backlog"}], {a0: "g1"})

    coord = await _boot(tmp_path)
    try:
        # AC3: by project name (Alpha first), then the project's group order; AC5 empty converted
        assert _names(tmp_path) == ["Backlog (Alpha)", "Backlog (Zeta)", "Empty (Zeta)"]
        groups = {g["name"]: g["group_id"] for g in GlobalGroupManager(tmp_path).list_groups()}
        assert _session_group(tmp_path, a0) == groups["Backlog (Alpha)"]
        assert _session_group(tmp_path, z0) == _session_group(tmp_path, z1) == groups["Backlog (Zeta)"]
        assert _session_group(tmp_path, z2) is None
        # AC6: fields cleared on disk and in the payload (AC13)
        for pid in (zp, ap):
            assert "kanban_groups" not in _project_file(tmp_path, pid)
            assert "kanban_group_assignments" not in _project_file(tmp_path, pid)
        project = await coord.project_manager.get_project(zp)
        assert "kanban_groups" not in project.to_dict()
        # AC7: events emitted
        kinds = [k for k, _ in coord.events]
        assert "groups" in kinds and "assign" in kinds
    finally:
        await coord.cleanup()

    before = _names(tmp_path)
    coord = await _boot(tmp_path)
    try:
        assert _names(tmp_path) == before
        assert coord.events == []
    finally:
        await coord.cleanup()


@pytest.mark.asyncio
async def test_conflicts_and_dropped_assignments(tmp_path, caplog):
    ids = await _seed(tmp_path)
    pid, (s0, s1, s2) = ids["Alpha"]
    # existing global group taking the name (case-insensitive) and holding s1
    mgr = GlobalGroupManager(tmp_path)
    await mgr.create_group("backlog (alpha)")
    other = (await mgr.create_group("Other"))["group_id"]
    sp = tmp_path / "sessions" / s1 / "state.json"
    d = json.loads(sp.read_text())
    d["global_group_id"] = other
    sp.write_text(json.dumps(d))
    # s2 ephemeral
    sp2 = tmp_path / "sessions" / s2 / "state.json"
    d = json.loads(sp2.read_text())
    d["is_ephemeral"] = True
    sp2.write_text(json.dumps(d))
    _write_legacy(
        tmp_path, pid, [{"group_id": "g1", "name": "Backlog"}],
        {s0: "g1", s1: "g1", s2: "g1", "ghost-session": "g1", str(uuid.uuid4()): "unknown-group"},
    )

    with caplog.at_level("INFO"):
        coord = await _boot(tmp_path)
    await coord.cleanup()

    assert _names(tmp_path) == ["backlog (alpha)", "Other", "Backlog (Alpha) 2"]  # AC2 suffix
    new = GlobalGroupManager(tmp_path).list_groups()[2]["group_id"]
    assert _session_group(tmp_path, s0) == new
    assert _session_group(tmp_path, s1) == other  # skipped, kept
    assert _session_group(tmp_path, s2) is None  # ephemeral dropped
    line = next(r.getMessage() for r in caplog.records if "Converted project groups" in r.getMessage())
    assert "groups_created=1 members_assigned=1 skipped=1 dropped=3" in line
    assert "Backlog" not in line and s0 not in line  # counts only


def test_long_names_keep_project_suffix():
    name = build_group_name("G" * 150, "Helper")
    assert len(name) <= MAX_NAME_LENGTH and name.endswith(" (Helper)")
    n2 = build_group_name("G" * 150, "Helper", 2)
    assert len(n2) <= MAX_NAME_LENGTH and n2.endswith(" (Helper) 2")
    huge = build_group_name("Group", "P" * 300)
    assert len(huge) <= MAX_NAME_LENGTH and huge.startswith("Group (P")


@pytest.mark.asyncio
async def test_untitled_project_and_empty_group_name(tmp_path):
    ids = await _seed(tmp_path)
    pid, _ = ids["Alpha"]
    path = tmp_path / "projects" / pid / "state.json"
    data = json.loads(path.read_text())
    data["name"] = "  "
    path.write_text(json.dumps(data))
    _write_legacy(tmp_path, pid, [{"group_id": "g1", "name": "  "}], {})
    coord = await _boot(tmp_path)
    await coord.cleanup()
    assert _names(tmp_path) == ["Untitled (Untitled)"]


@pytest.mark.asyncio
async def test_partial_failure_completes_on_next_start_without_duplicates(tmp_path, monkeypatch):
    ids = await _seed(tmp_path)
    pid, (s0, s1, _) = ids["Alpha"]
    other_pid, _ = ids["Zeta"]
    _write_legacy(tmp_path, pid, [{"group_id": "g1", "name": "A"}, {"group_id": "g2", "name": "B"}],
                  {s0: "g1", s1: "g2"})
    _write_legacy(tmp_path, other_pid, [{"group_id": "g1", "name": "Z"}], {})

    real = GlobalGroupManager.create_group
    calls = {"n": 0}

    async def flaky(self, name, promoted_from=None):
        calls["n"] += 1
        if calls["n"] == 2:
            raise OSError("disk full")
        return await real(self, name, promoted_from=promoted_from)

    monkeypatch.setattr(GlobalGroupManager, "create_group", flaky)
    coord = await _boot(tmp_path)  # AC9: Backend still starts, other project converted
    await coord.cleanup()
    monkeypatch.undo()

    assert _names(tmp_path) == ["A (Alpha)", "Z (Zeta)"]
    assert "kanban_groups" in _project_file(tmp_path, pid)  # failed project keeps its fields
    assert "kanban_groups" not in _project_file(tmp_path, other_pid)

    coord = await _boot(tmp_path)
    await coord.cleanup()
    assert sorted(_names(tmp_path)) == ["A (Alpha)", "B (Alpha)", "Z (Zeta)"]
    groups = {g["name"]: g["group_id"] for g in GlobalGroupManager(tmp_path).list_groups()}
    assert _session_group(tmp_path, s0) == groups["A (Alpha)"]
    assert _session_group(tmp_path, s1) == groups["B (Alpha)"]
    assert "kanban_groups" not in _project_file(tmp_path, pid)


@pytest.mark.asyncio
async def test_old_fields_survive_another_project_write_before_conversion(tmp_path):
    """AC8: a restored file with old fields loads; any write keeps them until converted."""
    ids = await _seed(tmp_path)
    pid, (s0, _, _) = ids["Alpha"]
    _write_legacy(tmp_path, pid, [{"group_id": "g1", "name": "A"}], {s0: "g1"})
    from backend.project_manager import ProjectManager

    pm = ProjectManager(tmp_path)
    await pm.initialize()
    project = await pm.get_project(pid)
    assert isinstance(project, ProjectInfo) and project.legacy_groups["assignments"] == {s0: "g1"}
    assert "kanban_groups" not in project.to_dict()
    await pm.update_project(pid, name="Renamed")
    assert _project_file(tmp_path, pid)["kanban_groups"] == [{"group_id": "g1", "name": "A"}]
