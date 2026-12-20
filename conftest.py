"""Root test configuration — applies to all tests."""

import os

import pytest

# Issue #2336: the server lifespan freezes the GC heap; never do that to the pytest process.
os.environ.setdefault("BACKEND_DISABLE_GC_FREEZE", "1")


@pytest.fixture(autouse=True, scope="session")
def _unset_claudecode_env():
    """
    Unset CLAUDECODE env var to prevent SDK nested-session detection.

    The Claude Agent SDK refuses to start inside another Claude Code session.
    Since tests run inside Claude Code during development, this env var must
    be removed so integration tests can start real SDK sessions.
    """
    old = os.environ.pop("CLAUDECODE", None)
    yield
    if old is not None:
        os.environ["CLAUDECODE"] = old


# --- Named test groups (issue #2445) -------------------------------------------------------------
# scripts/test_groups.toml maps node ids to groups; every matching test gets a `group_<name>` marker
# so a group runs with `-m group_<name>` (or scripts/test_gate.py --group <name>).

_GROUPS_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "scripts", "test_groups.toml")


def _load_groups():
    import tomllib

    with open(_GROUPS_FILE, "rb") as fh:
        return tomllib.load(fh).get("groups", {})


def pytest_configure(config):
    for name in _load_groups():
        config.addinivalue_line("markers", f"group_{name}: test group '{name}' (scripts/test_groups.toml)")


def pytest_collection_modifyitems(config, items):
    import fnmatch

    groups = _load_groups()
    root = str(config.rootpath)
    for item in items:
        rel = os.path.relpath(str(item.path), root).replace(os.sep, "/")
        for name, spec in groups.items():
            for pattern in spec.get("tests", []):
                if "::" in pattern:
                    hit = item.nodeid == pattern or item.nodeid.startswith(pattern + "::")
                else:
                    hit = fnmatch.fnmatchcase(rel, pattern)
                if hit:
                    item.add_marker(getattr(pytest.mark, f"group_{name}"))
                    break
