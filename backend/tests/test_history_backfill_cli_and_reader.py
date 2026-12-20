"""Dry-run analyzer / rollback CLI and the reader additions (issue #2437, A9, A8)."""
import io
import logging
import os
import sqlite3

from backend.analytics.database import AnalyticsDB
from backend.analytics.history_backfill import __main__ as cli
from backend.message_history_reader import FileMessageHistoryReader
from backend.tests import history_backfill_support as hb

T = 1_770_000_000.0
CANARY = "CANARY-SECRET-PROMPT-TEXT"


def make_data_dir(tmp_path):
    for sid in ("sa", "sb"):
        recs = [hb.user(T, CANARY), hb.assistant(T + 1, CANARY), hb.result(T + 40),
                hb.user(T + 100, CANARY), hb.result(T + 130)]
        hb.write_history(tmp_path / "sessions" / sid / "messages.jsonl", recs)
    return tmp_path


async def seed_db(tmp_path, with_bf=False):
    db = AnalyticsDB(tmp_path / "analytics.db")
    await db.initialize()
    await db.execute_write(
        "INSERT INTO audit_events (timestamp, session_id, event_type, status, extra_json) "
        "VALUES (?, 'sa', 'lifecycle', 'active', '{\"state\":\"active\",\"is_processing\":false}')",
        (T - 5,))
    if with_bf:
        await db.execute_write(
            "INSERT INTO audit_events (timestamp, session_id, event_type, status, message_id) "
            "VALUES (?, 'sa', 'lifecycle', 'active', 'bf:x:1')", (T,))
    await db.close()


def test_dry_run_prints_counts_only_and_never_content(tmp_path):
    data = make_data_dir(tmp_path)
    out = io.StringIO()
    totals = cli.dry_run(data, None, out)
    text = out.getvalue()
    assert CANARY not in text
    assert totals["sessions"] == 2 and totals["rows_to_write"] == 8
    assert "TOTALS" in text and "estimated_db_growth_mib" in text


async def test_dry_run_is_read_only_and_does_not_create_the_db(tmp_path):
    data = make_data_dir(tmp_path)
    cli.dry_run(data, None, io.StringIO())
    assert not (data / "analytics.db").exists()
    await seed_db(data)
    db_file = data / "analytics.db"
    before = (os.stat(db_file).st_mtime_ns, db_file.read_bytes())
    totals = cli.dry_run(data, "sa", io.StringIO())
    assert totals["sessions"] == 1
    conn = sqlite3.connect(db_file)
    assert conn.execute("SELECT COUNT(*) FROM audit_events").fetchone()[0] == 1
    conn.close()
    assert (os.stat(db_file).st_mtime_ns, db_file.read_bytes()) == before


async def test_rollback_removes_only_backfilled_rows_and_needs_yes(tmp_path, capsys):
    data = make_data_dir(tmp_path)
    await seed_db(data, with_bf=True)
    assert cli.main(["--data-dir", str(data), "--rollback"]) == 2
    assert cli.main(["--data-dir", str(data), "--rollback", "--yes"]) == 0
    conn = sqlite3.connect(data / "analytics.db")
    assert conn.execute("SELECT message_id FROM audit_events").fetchall() == [(None,)]
    assert conn.execute("SELECT COUNT(*) FROM history_backfill").fetchone()[0] == 0
    conn.close()


def test_reader_start_offset_resumes_exactly_and_keeps_absolute_offsets(tmp_path):
    path = hb.write_history(tmp_path / "m.jsonl", [hb.user(T + i) for i in range(50)])
    reader = FileMessageHistoryReader(path)
    full = list(reader.iter_records_with_offsets(('"user"',)))
    mid = full[20][1]
    rest = list(reader.iter_records_with_offsets(('"user"',), start=mid))
    assert [(a, b) for a, b, _ in rest] == [(a, b) for a, b, _ in full[21:]]


def test_reader_start_across_batches_and_torn_tail(tmp_path):
    big = "x" * 300_000
    recs = [hb.user(T + i, big) for i in range(12)]
    path = hb.write_history(tmp_path / "m.jsonl", recs, torn='{"type": "user", "tim')
    reader = FileMessageHistoryReader(path)
    full = list(reader.iter_records_with_offsets(('"user"',), include_unterminated=False))
    assert len(full) == 12
    rest = list(reader.iter_records_with_offsets(
        ('"user"',), include_unterminated=False, start=full[5][1]))
    assert [r["message_id"] for _, _, r in rest] == [r["message_id"] for _, _, r in full[6:]]


def test_unparsable_callback_and_content_free_warning(tmp_path, caplog):
    path = hb.write_history(tmp_path / "m.jsonl", [
        hb.user(T), f'{{"type": "user", "content": "{CANARY}', hb.user(T + 1)])
    count = []
    with caplog.at_level(logging.DEBUG):
        got = list(FileMessageHistoryReader(path).iter_records_with_offsets(
            ('"user"',), on_unparsable=lambda o, n: count.append((o, n))))
    assert len(got) == 2 and len(count) == 1 and count[0][1] > 10
    assert CANARY not in caplog.text and "Failed to parse message line" in caplog.text


async def test_backfill_logs_never_contain_message_content(tmp_path, caplog):
    from types import SimpleNamespace

    from backend.analytics.history_backfill.service import HistoryBackfillService

    async def nosleep(_s):
        return None

    data = make_data_dir(tmp_path)
    hb.write_history(data / "sessions" / "sc" / "messages.jsonl",
                     ['{"_type": "user", "type": "user", "content": "' + CANARY + '"}'])
    db = AnalyticsDB(data / "analytics.db")
    await db.initialize()
    sm = SimpleNamespace(sessions_dir=data / "sessions", _active_sessions={
        sid: SimpleNamespace(session_id=sid, project_id="p", state=SimpleNamespace(value="active"),
                             is_processing=False) for sid in ("sa", "sb", "sc")})
    svc = HistoryBackfillService(db, sm, sleep=nosleep, throttle=0.0)
    with caplog.at_level(logging.DEBUG):
        await svc._reconcile(initial=True)
        while svc._todo:
            await svc._process_next()
    await db.close()
    assert "history backfill: session=" in caplog.text
    assert CANARY not in caplog.text


def test_dry_run_skips_non_session_entries_and_prints_diagnostics_without_content(tmp_path):
    data = make_data_dir(tmp_path)
    (data / "sessions" / ".legacy_pre_1230").mkdir()
    (data / "sessions" / "stray_dir").mkdir()
    (data / "sessions" / "sa" / "state.json").write_text("{}")
    late = ('{"type": "assistant", "content": "' + CANARY * 100
            + '", "message_id": "m", "timestamp": ' + str(T + 2) + "}")
    hb.write_history(data / "sessions" / "sd" / "messages.jsonl",
                     [hb.user(T), late, '{"type": "user", "content": "' + CANARY, hb.result(T + 9)])
    out = io.StringIO()
    totals = cli.dry_run(data, None, out)
    text = out.getvalue()
    assert cli.list_session_ids(data / "sessions") == ["sa", "sb", "sd"]
    assert ".legacy" not in text and "stray_dir" not in text and totals["sessions"] == 3
    assert "DIAG sd header_miss_decoded_ok count=1 first=@" in text
    assert "DIAG sd not_json count=1" in text
    assert CANARY not in text
