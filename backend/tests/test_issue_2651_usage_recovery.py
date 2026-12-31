"""Issue #2651: usage recovery rebuilds zero / missing turn_usage rows from messages.jsonl."""
import asyncio
import json
import shutil
import sqlite3
from pathlib import Path

import pytest

from backend.analytics import usage_recovery as ur
from backend.analytics.database import AnalyticsDB
from backend.config_manager import AppConfig, PricingConfig

FIXTURE = Path(__file__).parent / "fixtures" / "raw" / "primary" / "messages.jsonl"
COLS = ("input_tokens", "output_tokens", "cache_write_tokens", "cache_read_tokens",
        "cache_write_tokens_5m", "cache_write_tokens_1h", "sdk_total_cost_usd")


def _results() -> list[dict]:
    return [r for r in map(json.loads, FIXTURE.read_text().splitlines()) if r["type"] == "result"]


@pytest.fixture
def data_dir(tmp_path):
    sdir = tmp_path / "sessions" / "s1"
    sdir.mkdir(parents=True)
    shutil.copy(FIXTURE, sdir / "messages.jsonl")

    async def init():
        db = AnalyticsDB(tmp_path / "analytics.db")
        await db.initialize()
        await db.close()

    asyncio.run(init())
    return tmp_path


def _zero_rows(data_dir, session="s1", *, skip=()):
    conn = sqlite3.connect(data_dir / "analytics.db")
    for seq, rec in enumerate(_results(), start=1):
        if seq in skip:
            continue
        conn.execute(
            "INSERT INTO turn_usage (session_id, turn_seq, model, ts) VALUES (?, ?, 'opus', ?)",
            (session, seq, rec["timestamp"] + 0.4),
        )
    conn.execute(
        "INSERT INTO session_usage (session_id, model, turn_count, last_updated) VALUES (?, 'opus', ?, 1)",
        (session, len(_results()) - len(skip)),
    )
    conn.commit()
    conn.close()


def _rows(data_dir):
    conn = sqlite3.connect(data_dir / "analytics.db")
    conn.row_factory = sqlite3.Row
    try:
        return conn.execute("SELECT * FROM turn_usage ORDER BY session_id, turn_seq").fetchall()
    finally:
        conn.close()


def test_discover_is_read_only_and_reports_models_and_unpriced(data_dir):
    _zero_rows(data_dir)
    before = (data_dir / "analytics.db").read_bytes()
    # The built-in table now prices both models (issue #2725); a config without rates reports them
    assert ur.build_report(data_dir, AppConfig())["unpriced_models"] == []
    bare = AppConfig()
    bare.pricing = PricingConfig(rates={}, default_model="none")
    report = ur.build_report(data_dir, bare)
    assert (data_dir / "analytics.db").read_bytes() == before
    models = {m["model"]: m for m in report["models_in_history"]}
    assert set(models) == {"claude-opus-5-5", "claude-sonnet-5-5"}
    assert models["claude-sonnet-5-5"]["sessions"] == 1 and models["claude-sonnet-5-5"]["output_tokens"] > 0
    assert models["claude-opus-5-5"]["first_seen"] <= models["claude-opus-5-5"]["last_seen"]
    assert report["pricing_applied_at"] == "read_time"
    assert report["unpriced_models"] == ["claude-opus-5-5", "claude-sonnet-5-5"]
    totals = report["totals"]
    assert totals["rows_to_update"] + totals["empty_results"] == len(_results())
    assert totals["empty_results"] == 2  # two results that truly reported nothing stay zero
    assert totals["rows_to_insert"] == 0
    assert "NO PRICING" in ur.render_text(report)
    # No content: only counts, ids, timestamps and model names are in the report.
    assert "Write" not in json.dumps(report)


def test_apply_matches_live_path_is_idempotent_and_keeps_turn_count(data_dir):
    _zero_rows(data_dir)
    report = ur.build_report(data_dir, AppConfig(), apply=True)
    assert report["rows_written"] == len(_results()) - 2
    rows = _rows(data_dir)
    assert len(rows) == len(_results())
    assert sum(r["output_tokens"] for r in rows) > 0
    live = asyncio.run(_live_rows())
    for got, want in zip(rows, live, strict=True):
        for col in COLS:
            assert (got[col] or 0) == pytest.approx(want[col] or 0), col
    conn = sqlite3.connect(data_dir / "analytics.db")
    turn_count, out_tokens = conn.execute(
        "SELECT turn_count, output_tokens FROM session_usage WHERE session_id='s1'").fetchone()
    assert turn_count == len(_results())
    assert out_tokens == sum(r["output_tokens"] for r in rows)
    conn.close()
    again = ur.build_report(data_dir, AppConfig(), apply=True)
    assert again["rows_written"] == 0 and again["totals"]["rows_to_update"] == 0
    assert _rows(data_dir) == rows or [tuple(r) for r in _rows(data_dir)] == [tuple(r) for r in rows]


async def _live_rows():
    """The rows the live recorder writes for the same messages (AC9)."""
    import tempfile
    import uuid

    from backend.analytics_store import AnalyticsStore
    from backend.session_config import SessionConfig
    from backend.session_coordinator import SessionCoordinator

    with tempfile.TemporaryDirectory() as tmp:
        coordinator = SessionCoordinator(Path(tmp))
        await coordinator.initialize()
        db = AnalyticsDB(Path(tmp) / "analytics.db")
        await db.initialize()
        coordinator.analytics_store = AnalyticsStore(db)
        project = await coordinator.project_manager.create_project(name="P", working_directory="/p")
        sid = str(uuid.uuid4())
        await coordinator.create_session(session_id=sid, project_id=project.project_id,
                                         config=SessionConfig())
        callback = coordinator._create_message_callback(sid)
        for line in FIXTURE.read_text().splitlines():
            await callback(json.loads(line))
        rows = await db.execute_read(
            "SELECT * FROM turn_usage WHERE is_subagent = 0 ORDER BY turn_seq")
        await db.close()
        await coordinator.cleanup()
        return rows


def test_never_overwrites_nonzero_rows_and_inserts_only_missing(data_dir):
    _zero_rows(data_dir, skip=(3,))
    conn = sqlite3.connect(data_dir / "analytics.db")
    conn.execute("UPDATE turn_usage SET output_tokens = 777 WHERE turn_seq = 2")
    conn.commit()
    conn.close()
    report = ur.build_report(data_dir, AppConfig(), apply=True, since=0)
    assert report["totals"]["already_recorded"] == 1
    rows = {r["turn_seq"]: r for r in _rows(data_dir)}
    assert rows[2]["output_tokens"] == 777  # untouched
    assert report["totals"]["rows_to_insert"] == 1
    assert len(rows) == len(_results())  # the missing turn got a row, no other row was added


def test_no_insert_before_window_and_retention_and_missing_history_reported(data_dir):
    _zero_rows(data_dir, skip=(3,))
    conn = sqlite3.connect(data_dir / "analytics.db")
    conn.execute("INSERT INTO turn_usage (session_id, turn_seq, ts) VALUES ('gone', 1, 5)")
    conn.execute("INSERT INTO session_usage (session_id, turn_count, last_updated, deleted_at) "
                 "VALUES ('gone', 1, 1, 9)")
    conn.commit()
    conn.close()
    report = ur.build_report(data_dir, AppConfig(), since=_results()[-1]["timestamp"] + 1)
    assert report["totals"]["rows_to_insert"] == 0
    assert report["totals"]["skipped_before_window"] == 1
    assert report["sessions_without_history"] == [{"session": "gone", "deleted": True, "status": "no_history"}]
    assert report["archives"].startswith("covered")


def test_cli_json_output(data_dir, capsys):
    _zero_rows(data_dir)
    assert ur.main(["--data-dir", str(data_dir), "--discover", "--json"]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["mode"] == "dry_run" and out["totals"]["rows_to_update"] == len(_results()) - 2


@pytest.mark.asyncio
async def test_rest_dry_run_report_matches_cli_and_writes_nothing(data_dir):
    from types import SimpleNamespace

    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient

    from backend.routers.analytics import build_router

    _zero_rows(data_dir)
    db = AnalyticsDB(data_dir / "analytics.db")
    await db.initialize()
    webui = SimpleNamespace(
        analytics_db=db,
        tenant_context=SimpleNamespace(data_dir=data_dir, load_config=lambda: AppConfig()),
    )
    app = FastAPI()
    app.include_router(build_router(webui))
    before = [tuple(r) for r in _rows(data_dir)]
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as client:
        resp = await client.get("/api/analytics/usage-recovery")
    await db.close()
    assert resp.status_code == 200
    body = resp.json()
    assert body["mode"] == "dry_run"
    assert body["totals"]["rows_to_update"] == len(_results()) - 2
    assert [tuple(r) for r in _rows(data_dir)] == before
