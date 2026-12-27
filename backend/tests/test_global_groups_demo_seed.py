"""Issue #2555: the global groups demo seed (backend/tests/global_groups_demo.py) produces data the real
managers load back: groups across several projects, a project-less member, an empty group, ungrouped sessions."""

import asyncio

import pytest

from backend.global_group_manager import GlobalGroupManager
from backend.project_manager import ProjectManager
from backend.session_manager import SessionManager
from backend.tests import global_groups_demo


def test_seed_loads_back_with_cross_project_members(tmp_path):
    out = asyncio.run(global_groups_demo.seed(tmp_path))

    async def load():
        pm = ProjectManager(tmp_path)
        await pm.initialize()
        sm = SessionManager(tmp_path)
        await sm.initialize()
        return pm, sm, GlobalGroupManager(tmp_path)

    pm, sm, gm = asyncio.run(load())
    assert [g["name"] for g in gm.list_groups()] == ["Billing relaunch", "Onboarding revamp", "Research"]
    by_group: dict[str, list] = {}
    for s in asyncio.run(sm.list_sessions()):
        by_group.setdefault(s.global_group_id, []).append(s)
    billing = by_group[out["groups"]["Billing relaunch"]]
    assert len({s.project_id for s in billing}) == 4  # three projects + the project-less session
    assert None in {s.project_id for s in billing}
    assert out["groups"]["Onboarding revamp"] not in by_group
    assert len(by_group[None]) == 3  # the ungrouped sessions
    assert len(asyncio.run(pm.list_projects())) == 3


def test_seed_refuses_an_existing_data_dir(tmp_path):
    asyncio.run(global_groups_demo.seed(tmp_path))
    with pytest.raises(SystemExit):
        asyncio.run(global_groups_demo.seed(tmp_path))
