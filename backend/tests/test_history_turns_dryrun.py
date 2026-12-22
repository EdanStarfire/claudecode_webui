"""Issue #2459: the dry-run analyzer is read-only and prints counts / sizes / timings only."""

import json
import re
from pathlib import Path

from backend.analytics import turns_dryrun

SECRET = "TOP-SECRET-CONTENT-4471"
FIXTURE = Path(__file__).parent / "fixtures" / "raw" / "primary" / "messages.jsonl"


def _session_file(path: Path) -> Path:
    t = 1_800_000_000.0
    recs = [
        {"type": "user", "timestamp": t, "message_id": "u1", "content": f"do {SECRET}"},
        {"type": "assistant", "timestamp": t + 1, "message_id": "a1", "content": f"# {SECRET}\n\nbody"},
        {"type": "tool_call", "timestamp": t + 2, "tool_use_id": "t1", "name": "Bash",
         "input": {"command": f"echo {SECRET}"}, "status": "completed", "created_at": t + 2},
        {"type": "result", "timestamp": t + 3, "message_id": "r1", "content": "ok", "metadata": {}},
    ]
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(r) + "\n" for r in recs))
    return path


def test_dryrun_data_dir_is_read_only_and_content_free(tmp_path, capsys):
    messages = _session_file(tmp_path / "sessions" / "sess-1" / "messages.jsonl")
    before = (messages.stat().st_mtime_ns, messages.read_bytes())
    assert turns_dryrun.main(["--data-dir", str(tmp_path), "--pages", "2"]) == 0
    out = capsys.readouterr().out
    assert SECRET not in out and str(tmp_path) not in out
    assert "== sess-1" in out and "index turns=1" in out and "headline_rule" in out
    assert (messages.stat().st_mtime_ns, messages.read_bytes()) == before
    assert sorted(p.name for p in messages.parent.iterdir()) == ["messages.jsonl"]


def test_dryrun_reports_pinned_fixture_counts(capsys):
    assert turns_dryrun.main(["--messages", str(FIXTURE)]) == 0
    out = capsys.readouterr().out
    assert "index turns=3" in out
    assert "derive segments=34 idle_started=31 (leading=11 inside=3 trailing=17)" in out
    assert re.search(r"== summary", out) and "peak RSS" in out


def test_dryrun_without_input_exits_2(capsys):
    assert turns_dryrun.main([]) == 2


def test_dryrun_skips_non_sessions_and_reports_continued(tmp_path, capsys):
    (tmp_path / "sessions" / ".legacy_pre_1230").mkdir(parents=True)
    (tmp_path / "sessions" / "no-files").mkdir()
    t = 1_800_000_000.0
    recs = [
        {"type": "user", "timestamp": t, "message_id": "u1", "content": "first"},
        {"type": "assistant", "timestamp": t + 1, "message_id": "a1", "content": "partial"},
        {"type": "user", "timestamp": t + 2, "message_id": "u2", "content": "second"},
        {"type": "assistant", "timestamp": t + 3, "message_id": "a2", "content": "done"},
        {"type": "result", "timestamp": t + 4, "message_id": "r2", "content": "ok", "metadata": {}},
    ]
    path = tmp_path / "sessions" / "real" / "messages.jsonl"
    path.parent.mkdir(parents=True)
    path.write_text("".join(json.dumps(r) + "\n" for r in recs))
    assert turns_dryrun.main(["--data-dir", str(tmp_path)]) == 0
    out = capsys.readouterr().out
    assert "== real" in out and ".legacy" not in out and "no-files" not in out
    assert "continued=1 interrupted_without_interrupt_record=0" in out
    assert "status: {'continued': 1, 'done': 1}" in out
