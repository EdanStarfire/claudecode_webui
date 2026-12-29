"""Issue #2658: usage recovery reads archived histories (archives/minions/<id>/<ts>/messages.jsonl)."""
import asyncio
import json
import sqlite3
from pathlib import Path

import pytest

from backend.analytics import usage_recovery as ur
from backend.analytics.database import AnalyticsDB
from backend.config_manager import AppConfig

FIXTURE = Path(__file__).parent / "fixtures" / "raw" / "primary" / "messages.jsonl"
SHIFT = 100_000.0  # a later run of the same session
COLS = ("input_tokens", "output_tokens", "cache_write_tokens", "cache_read_tokens",
        "cache_write_tokens_5m", "cache_write_tokens_1h", "sdk_total_cost_usd")


def _records(shift: float = 0.0, *, boundary: bool = True) -> list[dict]:
    recs = [json.loads(line) for line in FIXTURE.read_text().splitlines()]
    out = []
    if boundary:  # archives written by the app start with the launch record
        out.append({"type": "system", "timestamp": recs[0]["timestamp"] - 1,
                    "metadata": {"subtype": "client_launched"}, "content": ""})
    out += recs
    for r in out:
        r["timestamp"] = r["timestamp"] + shift
    return out


def _results(shift: float = 0.0) -> list[dict]:
    return [r for r in _records(shift) if r["type"] == "result"]


def _write(path: Path, records: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(r) + "\n" for r in records))


def _archive(data_dir: Path, sid: str, stamp: str) -> Path:
    return data_dir / "archives" / "minions" / sid / stamp / "messages.jsonl"


@pytest.fixture
def data_dir(tmp_path):
    async def init():
        db = AnalyticsDB(tmp_path / "analytics.db")
        await db.initialize()
        await db.close()

    asyncio.run(init())
    return tmp_path


def _zero_rows(data_dir, sid, results, *, start=1, deleted=None):
    conn = sqlite3.connect(data_dir / "analytics.db")
    for seq, rec in enumerate(results, start=start):
        conn.execute("INSERT INTO turn_usage (session_id, turn_seq, model, ts) VALUES (?, ?, 'opus', ?)",
                     (sid, seq, rec["timestamp"] + 0.4))
    conn.execute(
        "INSERT INTO session_usage (session_id, model, turn_count, last_updated, deleted_at) "
        "VALUES (?, 'opus', ?, 1, ?) ON CONFLICT(session_id) DO UPDATE SET turn_count = excluded.turn_count",
        (sid, start - 1 + len(results), deleted),
    )
    conn.commit()
    conn.close()


def _rows(data_dir, sid):
    conn = sqlite3.connect(data_dir / "analytics.db")
    conn.row_factory = sqlite3.Row
    try:
        return conn.execute("SELECT * FROM turn_usage WHERE session_id = ? ORDER BY turn_seq",
                            (sid,)).fetchall()
    finally:
        conn.close()


def _session_usage(data_dir, sid):
    conn = sqlite3.connect(data_dir / "analytics.db")
    try:
        return conn.execute("SELECT turn_count, output_tokens, deleted_at FROM session_usage "
                            "WHERE session_id = ?", (sid,)).fetchone()
    finally:
        conn.close()


def test_archive_only_deleted_session_is_recovered_and_keeps_deleted_at(data_dir):
    _write(_archive(data_dir, "gone", "20261101_000000_000000"), _records())
    _zero_rows(data_dir, "gone", _results(), deleted=9.0)
    dry = ur.build_report(data_dir, AppConfig())
    n = len(_results())
    assert dry["totals"]["rows_to_update"] == n - 2  # two results truly reported nothing
    assert dry["sessions_without_history"] == []
    assert dry["sources"]["sessions_archive_only"] == 1
    assert dry["session_sources"] == [{
        "session": "gone", "live": False, "archives": 1, "deleted": True, "skipped_files": {},
        "rows_to_update": n - 2, "rows_to_insert": 0, "rows_to_repair": 0, "unmatched_rows": 0}]
    report = ur.build_report(data_dir, AppConfig(), apply=True)
    assert report["rows_written"] == n - 2
    turn_count, out_tokens, deleted_at = _session_usage(data_dir, "gone")
    assert turn_count == n and deleted_at == 9.0
    assert out_tokens == sum(r["output_tokens"] for r in _rows(data_dir, "gone")) > 0
    again = ur.build_report(data_dir, AppConfig(), apply=True)
    assert again["rows_written"] == 0 and again["totals"]["rows_to_update"] == 0


def test_live_session_with_reset_archives_recovers_every_run_with_per_run_costs(data_dir):
    # Two archived runs (reset) and the live run: three separate CLI processes.
    _write(_archive(data_dir, "s1", "20261101_000000_000000"), _records())
    _write(_archive(data_dir, "s1", "20261102_000000_000000"), _records(SHIFT))
    _write(data_dir / "sessions" / "s1" / "messages.jsonl", _records(2 * SHIFT))
    n = len(_results())
    _zero_rows(data_dir, "s1", _results() + _results(SHIFT) + _results(2 * SHIFT))
    report = ur.build_report(data_dir, AppConfig(), apply=True)
    assert report["rows_written"] == 3 * (n - 2)
    assert report["sources"]["sessions_live_and_archive"] == 1
    assert report["sources"]["archive_files_read"] == 2
    rows = _rows(data_dir, "s1")
    assert len(rows) == 3 * n
    runs = [rows[:n], rows[n:2 * n], rows[2 * n:]]
    for run in runs[1:]:  # every run restarts its running totals: identical per-turn values
        for got, want in zip(run, runs[0], strict=True):
            for col in COLS:
                assert (got[col] or 0) == pytest.approx(want[col] or 0), col
    assert sum(r["sdk_total_cost_usd"] or 0 for r in runs[0]) > 0
    assert _session_usage(data_dir, "s1")[0] == 3 * n  # turn_count did not grow


def test_live_and_archive_rows_equal_the_live_only_result(data_dir):
    """Reading archives must not change what the live history alone yields (#2651 AC9 holds)."""
    _write(data_dir / "sessions" / "s1" / "messages.jsonl", _records(boundary=False))
    _zero_rows(data_dir, "s1", _results())
    live_only = ur.build_report(data_dir, AppConfig())
    # An older run, outside the recovery window and retention: nothing to insert for it.
    _write(_archive(data_dir, "s1", "20250101_000000_000000"), _records(-40_000_000.0))
    both = ur.build_report(data_dir, AppConfig())
    assert both["totals"]["rows_to_update"] == live_only["totals"]["rows_to_update"]
    assert both["totals"]["output_tokens"] == live_only["totals"]["output_tokens"]
    assert both["totals"]["sdk_cost_usd"] == pytest.approx(live_only["totals"]["sdk_cost_usd"])


def test_result_present_in_two_files_counts_once(data_dir):
    _write(data_dir / "sessions" / "s1" / "messages.jsonl", _records())
    _zero_rows(data_dir, "s1", _results())
    live_only = ur.build_report(data_dir, AppConfig())
    _write(_archive(data_dir, "s1", "20261101_000000_000000"), _records())
    report = ur.build_report(data_dir, AppConfig())
    n = len(_results())
    assert report["totals"] == live_only["totals"]
    assert report["totals"]["rows_to_update"] == n - 2
    assert report["sources"]["duplicate_results"] == n
    assert report["models_in_history"] == live_only["models_in_history"]


def test_archive_starting_mid_process_never_yields_a_whole_process_cost(data_dir):
    recs = _records(boundary=False)
    first = next(i for i, r in enumerate(recs) if r["type"] == "result")
    recs = recs[first + 1:]  # the archive begins after the process's first turn
    path = _archive(data_dir, "s1", "20261101_000000_000000")
    _write(path, recs)
    turns, err = ur.scan_history(path)
    assert err is None
    head = turns[0]
    assert head.cost is None and head.per_model == {}  # running totals continued from elsewhere
    assert head.usage["output_tokens"] > 0  # per-turn usage tokens are kept
    full = ur.scan_history(FIXTURE)[0]
    assert turns[1].cost == pytest.approx(full[2].cost)  # later turns are differenced normally


def test_resumed_process_continues_running_totals_and_fresh_one_restarts(data_dir):
    """A launch record in the middle of a file: a resumed process carries the totals on (its first
    turn is differenced), a fresh one restarts them (its first turn takes them as they are)."""
    base = _records(boundary=False)
    results = [r for r in base if r["type"] == "result"]
    resumed = base + [{"type": "system", "timestamp": base[-1]["timestamp"] + 1,
                       "metadata": {"subtype": "client_launched"}, "content": ""}]
    tail = json.loads(json.dumps(results[-1]))
    tail["timestamp"] = base[-1]["timestamp"] + 2
    meta = tail["metadata"]
    meta["usage"] = {"input_tokens": 1, "output_tokens": 10, "cache_creation_input_tokens": 0,
                     "cache_read_input_tokens": 0}
    meta["total_cost_usd"] = meta["total_cost_usd"] + 0.01
    for entry in meta["model_usage"].values():  # continued: totals grow by this turn only
        entry["outputTokens"] += 10
        entry["inputTokens"] += 1
        break
    _write(data_dir / "r.jsonl", resumed + [tail])
    turns = ur.scan_history(data_dir / "r.jsonl")[0]
    assert turns[-1].cost == pytest.approx(0.01)

    fresh_tail = json.loads(json.dumps(tail))
    fm = fresh_tail["metadata"]
    fm["total_cost_usd"] = 0.02
    fm["model_usage"] = {"claude-sonnet-5-5": {"inputTokens": 1, "outputTokens": 10,
                                               "cacheReadInputTokens": 0,
                                               "cacheCreationInputTokens": 0, "costUSD": 0.02}}
    _write(data_dir / "f.jsonl", resumed + [fresh_tail])
    turns = ur.scan_history(data_dir / "f.jsonl")[0]
    assert turns[-1].cost == pytest.approx(0.02)  # never total - previous process's total


def test_unreadable_archive_is_reported_and_does_not_stop_the_run(data_dir, monkeypatch):
    good = _archive(data_dir, "s1", "20261101_000000_000000")
    bad = _archive(data_dir, "s1", "20261102_000000_000000")
    _write(good, _records())
    _write(bad, _records(SHIFT))
    _write(_archive(data_dir, "s2", "20261101_000000_000000"), _records())
    _zero_rows(data_dir, "s1", _results())
    _zero_rows(data_dir, "s2", _results())
    real = ur.scan_history

    def scan(path, **kw):
        return ([], "history_unreadable") if path == bad else real(path, **kw)

    monkeypatch.setattr(ur, "scan_history", scan)
    report = ur.build_report(data_dir, AppConfig())
    n = len(_results())
    assert report["totals"]["rows_to_update"] == 2 * (n - 2)
    assert report["sources"]["source_files_skipped"] == 1
    s1 = next(s for s in report["session_sources"] if s["session"] == "s1")
    assert s1["skipped_files"] == {"history_unreadable": 1} and s1["archives"] == 1
    assert "SKIPPED FILES session=s1 history_unreadable=1" in ur.render_text(report)


def test_cli_reports_archive_sources(data_dir, capsys):
    _write(_archive(data_dir, "gone", "20261101_000000_000000"), _records())
    _zero_rows(data_dir, "gone", _results(), deleted=9.0)
    assert ur.main(["--data-dir", str(data_dir), "--discover", "--json"]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["sources"]["sessions_archive_only"] == 1
    assert out["archives"].startswith("covered")
    assert ur.main(["--data-dir", str(data_dir), "--discover"]) == 0
    text = capsys.readouterr().out
    assert "SOURCES " in text and "sessions_archive_only=1" in text


def test_repair_since_rewrites_only_differing_nonzero_rows_after_the_date(data_dir):
    _write(data_dir / "sessions" / "s1" / "messages.jsonl", _records())
    _zero_rows(data_dir, "s1", _results())
    ur.build_report(data_dir, AppConfig(), apply=True)  # correct values everywhere
    good = {r["turn_seq"]: tuple(r) for r in _rows(data_dir, "s1")}
    by_ts = sorted((r for r in _rows(data_dir, "s1") if r["sdk_total_cost_usd"]), key=lambda r: r["ts"])
    early, late = by_ts[0]["turn_seq"], by_ts[-1]["turn_seq"]
    cut = by_ts[-1]["ts"]
    conn = sqlite3.connect(data_dir / "analytics.db")
    conn.execute("UPDATE turn_usage SET sdk_total_cost_usd = 999 WHERE turn_seq IN (?, ?)", (early, late))
    conn.commit()
    conn.close()
    plain = ur.build_report(data_dir, AppConfig(), apply=True)
    assert plain["rows_written"] == 0 and plain["totals"]["rows_to_repair"] == 0  # opt-in only
    report = ur.build_report(data_dir, AppConfig(), apply=True, repair_since=cut)
    assert report["totals"]["rows_to_repair"] == 1 and report["rows_written"] == 1
    rows = {r["turn_seq"]: r for r in _rows(data_dir, "s1")}
    assert rows[early]["sdk_total_cost_usd"] == 999  # before the date: untouched
    assert tuple(rows[late]) == good[late]
    conn = sqlite3.connect(data_dir / "analytics.db")
    total = conn.execute("SELECT sdk_total_cost_usd FROM session_usage WHERE session_id='s1'").fetchone()[0]
    conn.close()
    assert total == pytest.approx(sum(r["sdk_total_cost_usd"] or 0 for r in rows.values()))
    again = ur.build_report(data_dir, AppConfig(), apply=True, repair_since=cut)
    assert again["rows_written"] == 0
    assert ur.main(["--data-dir", str(data_dir), "--discover", "--repair-since", "2000-01-01"]) == 0
