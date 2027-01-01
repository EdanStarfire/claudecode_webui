"""Issues #2488 / #2489: the legacy clock fields never decide read state.

``last_viewed_at`` is gone: only the session manager's tolerant loader names it. ``last_completion_at``
(the "last completion" fact) is written by the session manager and cleared by the launcher's reset;
anything else reading it would bypass the turn counters. Prunes worktrees, .venv, node_modules,
data* and dist."""

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PRUNE = {"worktrees", ".venv", "node_modules", "dist", "tests", "__pycache__", ".git"}
ALLOWED = {
    "last_viewed_at": {"backend/session_manager.py"},
    "last_completion_at": {"backend/session_manager.py", "backend/session_launcher.py"},
}


def _py_files(base: Path):
    for path in base.rglob("*.py"):
        parts = path.relative_to(ROOT).parts
        if any(p in PRUNE or p.startswith("data") for p in parts):
            continue
        yield path


def test_issue_2489_only_read_state_code_touches_the_timestamps():
    offenders = []
    for base in (ROOT / "backend", ROOT / "src", ROOT / "shared"):
        for path in _py_files(base):
            rel = path.relative_to(ROOT).as_posix()
            for n, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
                for field, allowed in ALLOWED.items():
                    if re.search(rf"\b{field}\b", line) and rel not in allowed:
                        offenders.append(f"{rel}:{n}: {line.strip()}")
    assert not offenders, "use finished_turn_count / read_up_to / read_through_at:\n" + "\n".join(
        offenders
    )


def test_issue_2489_allow_list_has_no_stale_entries():
    for field, allowed in ALLOWED.items():
        for rel in allowed:
            assert re.search(rf"\b{field}\b", (ROOT / rel).read_text(encoding="utf-8")), (field, rel)
