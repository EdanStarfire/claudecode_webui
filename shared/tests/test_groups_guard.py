"""Guards for scripts/test_groups.toml (issue #2445): slow tests need a group, patterns must match."""

import ast
import fnmatch
import subprocess

from shared.tests.gate_support import ROOT, load_gate

gate = load_gate()
CFG = gate.load_config(ROOT)
TEST_FILES = gate.list_test_files(ROOT)


def _slow_files():
    out = []
    for rel in TEST_FILES:
        text = (ROOT / rel).read_text(encoding="utf-8")
        if "slow" not in text:
            continue
        for node in ast.walk(ast.parse(text)):
            if (
                isinstance(node, ast.Attribute)
                and node.attr == "slow"
                and isinstance(node.value, ast.Attribute)
                and node.value.attr == "mark"
            ):
                out.append(rel)
                break
    return out


def _slow_groups():
    return {n: s for n, s in CFG["groups"].items() if s.get("slow")}


def test_every_slow_test_file_belongs_to_a_slow_group():
    covered = set()
    for spec in _slow_groups().values():
        covered.update(gate.group_files(spec, TEST_FILES))
    missing = [f for f in _slow_files() if f not in covered]
    assert not missing, f"slow tests without a group in scripts/test_groups.toml: {missing}"


def test_slow_group_files_are_exclusive():
    seen: dict[str, str] = {}
    for name, spec in _slow_groups().items():
        for target in gate.group_slow_targets(spec, TEST_FILES):
            assert target not in seen, f"{target} is in slow groups {seen[target]} and {name}"
            seen[target] = name


def test_every_test_pattern_matches_a_file():
    for name, spec in CFG["groups"].items():
        for pattern in spec.get("tests", []):
            path = pattern.split("::", 1)[0]
            hits = [f for f in TEST_FILES if fnmatch.fnmatchcase(f, path)]
            assert hits, f"group {name}: pattern {pattern!r} matches no test file"
            if "::" in pattern:
                assert path in TEST_FILES, f"group {name}: {path} is not a test file"


def test_every_trigger_matches_a_tracked_file():
    tracked = subprocess.run(
        ["git", "ls-files", "-co", "--exclude-standard"], cwd=ROOT, capture_output=True, text=True, check=True
    ).stdout.split()
    for name, spec in CFG["groups"].items():
        for pattern in spec.get("triggers", []):
            assert any(fnmatch.fnmatchcase(f, pattern) for f in tracked), (
                f"group {name}: trigger {pattern!r} matches no file"
            )
    for key in ("safety_files",):
        for pattern in CFG["settings"][key]:
            assert any(fnmatch.fnmatchcase(f, pattern) for f in tracked), f"{key}: {pattern!r} matches no file"


def test_unknown_group_is_rejected(capsys):
    assert gate.main(["--group", "no_such_group"]) == 2
