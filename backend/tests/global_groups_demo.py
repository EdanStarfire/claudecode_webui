"""TEST-ONLY seeding driver for global groups (issue #2555).

Not collected by pytest (no ``test_`` prefix). Run with the app STOPPED::

    uv run python backend/tests/global_groups_demo.py --data-dir test_data_gg

What it does, writing only inside ``--data-dir`` and only through the real managers (nothing is added to
production code):
  1. creates three projects (Alpha, Beta, Gamma) with two or three sessions each, plus one session WITHOUT a
     project (the Portfolio shows it under "No project");
  2. creates three global groups (Billing relaunch, Onboarding revamp, Research): Billing relaunch has members
     from all three projects and the project-less session, Onboarding revamp stays empty, Research has one
     member; the remaining sessions stay ungrouped.
Refuses to run when ``<data-dir>/global_groups.json`` already exists. After the run, start the app on the same
``--data-dir``: the Portfolio (Group by Global group), the project overview (Global mode) and the Options
filter show the seeded data.
"""

from __future__ import annotations

import argparse
import asyncio
import sys
import uuid
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO))

from backend.global_group_manager import GlobalGroupManager  # noqa: E402
from backend.project_manager import ProjectManager  # noqa: E402
from backend.session_config import SessionConfig  # noqa: E402
from backend.session_manager import SessionManager  # noqa: E402

PROJECTS = {
    "Alpha": ["api-migration", "alpha-docs", "ledger-export"],
    "Beta": ["invoice-ui", "beta-notes"],
    "Gamma": ["ledger-sync", "gamma-scratch"],
}
PROJECT_LESS = ["pricing-research"]
GROUPS = {
    "Billing relaunch": ["api-migration", "invoice-ui", "ledger-sync", "pricing-research"],
    "Onboarding revamp": [],
    "Research": ["alpha-docs"],
}


async def seed(data_dir: Path) -> dict[str, dict[str, str]]:
    """Create the demo data; returns {"projects": {name: id}, "sessions": {name: id}, "groups": {name: id}}."""
    data_dir.mkdir(parents=True, exist_ok=True)
    if (data_dir / "global_groups.json").exists():
        raise SystemExit(f"{data_dir / 'global_groups.json'} already exists: use an empty --data-dir")
    projects = ProjectManager(data_dir)
    await projects.initialize()
    sessions = SessionManager(data_dir)
    await sessions.initialize()
    groups = GlobalGroupManager(data_dir)

    out: dict[str, dict[str, str]] = {"projects": {}, "sessions": {}, "groups": {}}

    async def add_session(name: str, project_id: str | None, work_dir: str) -> None:
        sid = str(uuid.uuid4())
        await sessions.create_session(
            session_id=sid, config=SessionConfig(working_directory=work_dir), name=name, project_id=project_id,
        )
        if project_id:
            await projects.add_session_to_project(project_id, sid)
        out["sessions"][name] = sid

    for pname, names in PROJECTS.items():
        work_dir = str(data_dir / "demo_work" / pname.lower())
        Path(work_dir).mkdir(parents=True, exist_ok=True)
        project = await projects.create_project(pname, work_dir)
        out["projects"][pname] = project.project_id
        for n in names:
            await add_session(n, project.project_id, work_dir)
    loose_dir = data_dir / "demo_work" / "loose"
    loose_dir.mkdir(parents=True, exist_ok=True)
    for n in PROJECT_LESS:
        await add_session(n, None, str(loose_dir))

    for gname, members in GROUPS.items():
        group = await groups.create_group(gname)
        out["groups"][gname] = group["group_id"]
        for n in members:
            await sessions.set_global_group_id(out["sessions"][n], group["group_id"])
    return out


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--data-dir", required=True, type=Path, help="data directory of the (stopped) app")
    args = parser.parse_args()
    result = asyncio.run(seed(args.data_dir))
    print(f"seeded {len(result['projects'])} projects, {len(result['sessions'])} sessions, {len(result['groups'])} global groups in {args.data_dir}")


if __name__ == "__main__":
    main()
