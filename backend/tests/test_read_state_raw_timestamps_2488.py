"""Issue #2488 (PR-C): the legacy clock fields are written/read only by the read-state code.

Anything else deciding unread from ``last_completion_at`` / ``last_viewed_at`` would bypass the
turn counters. Allowed: the session manager (dual write), the launcher (reset), the router docstrings,
the dry-run tool. Prunes worktrees, .venv, node_modules, data* and dist."""

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
FIELD = re.compile(r"\b(last_viewed_at|last_completion_at)\b")
PRUNE = {"worktrees", ".venv", "node_modules", "dist", "tests", "__pycache__", ".git"}
ALLOWED = {
    "backend/session_manager.py",
    "backend/session_launcher.py",
    "backend/session_read_state_dryrun.py",
    "backend/routers/sessions.py",
}


def _py_files(base: Path):
    for path in base.rglob("*.py"):
        parts = path.relative_to(ROOT).parts
        if any(p in PRUNE or p.startswith("data") for p in parts):
            continue
        yield path


def test_issue_2488_only_read_state_code_touches_the_timestamps():
    offenders = []
    for base in (ROOT / "backend", ROOT / "src", ROOT / "shared"):
        for path in _py_files(base):
            rel = path.relative_to(ROOT).as_posix()
            if rel in ALLOWED:
                continue
            for n, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
                if FIELD.search(line):
                    offenders.append(f"{rel}:{n}: {line.strip()}")
    assert not offenders, "use finished_turn_count / read_up_to:\n" + "\n".join(offenders)


def test_issue_2488_allow_list_has_no_stale_entries():
    for rel in ALLOWED:
        assert FIELD.search((ROOT / rel).read_text(encoding="utf-8")), rel
