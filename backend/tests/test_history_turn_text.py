"""Issue #2459: headline rules and one-line tool summaries (pure text helpers)."""

from __future__ import annotations

import pytest

from backend.history_turn_text import compute_headline, tool_summary

PERM = {"kind": "permission", "tool": "Bash", "input": {"command": "rm -rf build\nls"}}
QUESTION = {"kind": "question", "questions": [{"question": "Which env?"}, {"question": "b"}]}


@pytest.mark.parametrize(
    ("args", "rule", "text"),
    [
        (("waiting_on_you", [PERM], None, None), "permission", "Wants to run Bash: rm -rf build"),
        (("waiting_on_you", [QUESTION], None, None), "question", "Which env? (+1 more)"),
        (("error", [], "Rate limited\nsecond line", "ignored"), "error", "Rate limited"),
        (("done", [], None, "Fixed the bug."), "short_message", "Fixed the bug."),
        (("done", [], None, "# Release notes ##\n\nlots of body " * 20), "heading", "Release notes"),
        (("done", [], None, "First sentence here. Second one follows.\n\n" + "x" * 300),
         "sentence", "First sentence here."),
        (("done", [], None, "Use e.g. a list. " + "word " * 60), "sentence",
         "Use e.g. a list."),
        (("done", [], None, "日本語の文章です。次の文。" + "あ" * 200), "sentence", "日本語の文章です。"),
        (("done", [], None, "```\ncode. here\n```\n- Real sentence. more\n" + "w " * 100),
         "sentence", "Real sentence."),
        (("done", [], None, "🎉 shipped! " + "w " * 100), "sentence", "🎉 shipped!"),
        (("done", [], None, ""), "fallback", "Finished"),
        (("interrupted", [], None, None), "fallback", "Interrupted"),
        (("running", [], None, None), "fallback", "Running…"),
        (("error", [], "", None), "fallback", "Failed"),
        (("continued", [], None, None, "Please check the logs\nand more"), "trigger_text",
         "Please check the logs"),
        (("continued", [], None, "Real text answer.", "ignored trigger"), "short_message",
         "Real text answer."),
        (("continued", [], None, None, ""), "fallback", "Continued"),
        (("continued", [], None, None, None), "fallback", "Continued"),
    ],
)
def test_headline_rules(args, rule, text):
    out = compute_headline(*args)
    assert out["rule"] == rule
    assert out["text"] == text
    assert len(out["text"]) <= 220


@pytest.mark.parametrize(
    ("name", "tool_input", "expected"),
    [
        ("Bash", {"description": "Run tests", "command": "pytest"}, "Run tests"),
        ("Bash", {"command": "\n\nls -la\nmore"}, "ls -la"),
        ("Read", {"file_path": "/a/b.py"}, "/a/b.py"),
        ("Grep", {"pattern": "foo", "path": "/src"}, "foo in /src"),
        ("Glob", {"pattern": "**/*.py"}, "**/*.py"),
        ("Agent", {"description": "Explore code"}, "Explore code"),
        ("WebFetch", {"url": "https://x.dev"}, "https://x.dev"),
        ("WebSearch", {"query": "vue 3"}, "vue 3"),
        ("AskUserQuestion", {"questions": [{"question": "Pick?"}]}, "Pick?"),
        ("TodoWrite", {"todos": [1, 2]}, "2 todos"),
        ("ExitPlanMode", {"plan": "p"}, "Plan ready"),
        ("mcp__links__register_link", {"label": "Docs", "url": "http://x" * 30}, "links.register_link: Docs"),
        ("Custom", {"a": 1, "b": "first string"}, "first string"),
        ("Custom", None, "Custom"),
        ("Bash", "not a dict", "Bash"),
    ],
)
def test_tool_summary(name, tool_input, expected):
    assert tool_summary(name, tool_input) == expected


def test_tool_summary_is_one_clean_line_and_capped():
    out = tool_summary("Bash", {"description": "a\tb\x00c " + "z" * 500})
    assert "\n" not in out and "\x00" not in out and len(out) <= 160


