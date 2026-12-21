"""CLAUDE.md and the custom-test-process skill must carry the current group table (issue #2445)."""

import re

from shared.tests.gate_support import ROOT, load_gate

gate = load_gate()
DOCS = ["CLAUDE.md", ".claude/skills/custom-test-process/SKILL.md"]
COMMANDS = [
    "uv run python scripts/test_gate.py --run",
    "uv run python scripts/test_gate.py --full --report",
    "uv run python scripts/test_gate.py --group NAME",
    "uv run python scripts/test_gate.py --explain PATH",
    "TEST_WORKERS",
    "TEST_DIST",
]


def _block(text: str) -> str:
    m = re.search(r"<!-- groups:start -->\n(.*?)\n<!-- groups:end -->", text, re.S)
    assert m, "group table markers missing"
    return m.group(1)


def test_group_table_in_docs_matches_toml_verbatim():
    expected = gate.groups_markdown(gate.load_config(ROOT))
    for doc in DOCS:
        assert _block((ROOT / doc).read_text(encoding="utf-8")) == expected, (
            f"{doc}: regenerate with `uv run python scripts/test_gate.py --list-groups --json`"
        )


def test_docs_carry_the_documented_commands_and_names():
    names = set(gate.load_config(ROOT)["groups"])
    for doc in DOCS:
        text = (ROOT / doc).read_text(encoding="utf-8")
        for command in COMMANDS:
            assert command in text, f"{doc} lacks {command!r}"
        listed = set(re.findall(r"^\| `([a-z0-9_]+)` \|", _block(text), re.M))
        assert listed == names
