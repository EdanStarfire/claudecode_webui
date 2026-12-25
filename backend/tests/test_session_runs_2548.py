"""Issue #2548: the run list of a session = owner-reset boundaries (#2537) + reset archives."""
from __future__ import annotations

import json
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from backend.analytics.database import AnalyticsDB
from backend.legion.archive_manager import ArchiveManager
from backend.routers.portfolio import build_router
from backend.session_runs import ARCHIVE_NAME_FORMAT, build_runs, match_archives, parse_archive_time

SID = "s1"
T0 = 1_780_000_000.0  # epoch seconds
INSERT = (
    "INSERT INTO audit_events (timestamp, source_ts, session_id, project_id, legion_id, "
    "turn_id, event_type, tool_name, status, summary, message_id, extra_json) "
    "VALUES (?, NULL, ?, 'p1', NULL, NULL, ?, NULL, ?, NULL, NULL, ?)"
)


def name_at(ts):
    return datetime.fromtimestamp(ts, UTC).strftime(ARCHIVE_NAME_FORMAT)


def reset_row(ts, source="owner", kind="reset"):
    return (ts, SID, "reset", kind, json.dumps({"kind": kind, "source": source}))


def make_archive(root, ts, reason="reset", turns=4, messages=True, with_state=True):
    d = root / "archives" / SID / name_at(ts)
    d.mkdir(parents=True)
    (d / "disposal_metadata.json").write_text(json.dumps({"reason": reason, "disposed_at": ts + 2}))
    if with_state:
        (d / "state.json").write_text(json.dumps({"finished_turn_count": turns}))
    if messages:
        (d / "messages.jsonl").write_text('{"type":"user","content":"x"}\n')
    return d.name


# ---- pure ----------------------------------------------------------------------------------

def test_archive_names_are_utc_timestamps():
    assert parse_archive_time(name_at(T0)) == pytest.approx(T0, abs=1e-3)
    assert parse_archive_time("not-a-time") is None


def test_match_picks_the_archive_just_before_each_boundary_once():
    boundaries = [T0 + 1000, T0 + 2000]
    names = sorted([name_at(T0 + 995), name_at(T0 + 1995), name_at(T0 + 500), "junk"])
    assert match_archives(boundaries, names, lambda n: True) == {0: name_at(T0 + 995), 1: name_at(T0 + 1995)}
    # one archive never serves two boundaries; a boundary with none stays unmatched
    assert match_archives([T0 + 1000, T0 + 1001], [name_at(T0 + 999)], lambda n: True) == {0: name_at(T0 + 999)}
    # an archive of another reason (delete) is skipped
    assert match_archives([T0 + 1000], [name_at(T0 + 995)], lambda n: False) == {}
    # too old / after the row
    assert match_archives([T0 + 1000], [name_at(T0 + 100), name_at(T0 + 1010)], lambda n: True) == {}


def test_build_runs_newest_first_with_availability_and_numbers():
    b = [T0 + 100, T0 + 200, T0 + 300]
    facts = {"a1": {"has_messages": True, "finished_turns": 7}, "a3": {"has_messages": False, "finished_turns": 2}}
    runs = build_runs(b, T0, {0: "a1", 2: "a3"}, lambda n: facts[n])
    assert [r["number"] for r in runs] == [3, 2, 1]
    r3, r2, r1 = runs
    assert (r1["started_at"], r1["ended_at"], r1["archive_id"], r1["turns"], r1["available"]) == (T0, T0 + 100, "a1", 7, True)
    assert (r2["started_at"], r2["reason"], r2["archive_id"], r2["available"]) == (T0 + 100, "no_archive", None, False)
    assert (r3["reason"], r3["available"], r3["turns"]) == ("archive_empty", False, None)


def test_build_runs_when_only_the_newest_are_listed():
    runs = build_runs([T0 + 200, T0 + 300], T0, {}, lambda n: {}, first_number=9)
    assert [r["number"] for r in runs] == [10, 9]
    assert runs[1]["started_at"] is None and runs[0]["started_at"] == T0 + 200


# ---- loader + route ------------------------------------------------------------------------

@pytest.fixture
async def env(tmp_path):
    db = AnalyticsDB(tmp_path / "a.db")
    await db.initialize()
    manager = ArchiveManager.__new__(ArchiveManager)
    manager._archives_dir = tmp_path / "archives"
    info = SimpleNamespace(session_id=SID, created_at=datetime.fromtimestamp(T0 - 50, UTC))
    sm = MagicMock()

    async def get_info(sid):
        return info if sid == SID else None

    sm.get_session_info = get_info
    webui = MagicMock()
    webui.analytics_db = db
    webui.service.get_session_manager = MagicMock(return_value=sm)
    webui.service.coordinator = SimpleNamespace(legion_system=SimpleNamespace(archive_manager=manager))
    app = FastAPI()
    app.include_router(build_router(webui))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as client:
        yield SimpleNamespace(db=db, root=tmp_path, client=client, webui=webui)
    await db.close()


async def runs_of(env):
    r = await env.client.get(f"/api/portfolio/sessions/{SID}/runs")
    assert r.status_code == 200, r.text
    return r.json()


@pytest.mark.asyncio
async def test_four_archives_and_one_reset_without_one_make_five_runs(env):
    b = [T0 + 1000 * k for k in range(1, 6)]
    await env.db.execute_write_many(INSERT, [reset_row(t) for t in b])
    for k, t in enumerate(b):
        if k != 2:  # the third reset kept no archive (archiving was off)
            make_archive(env.root, t - 5, turns=10 + k)
    body = await runs_of(env)
    assert body["run"] == 6 and body["run_count"] == 5 and body["truncated"] is False
    runs = body["runs"]
    assert [r["number"] for r in runs] == [5, 4, 3, 2, 1]
    assert [r["available"] for r in runs] == [True, True, False, True, True]
    assert runs[2]["reason"] == "no_archive" and runs[2]["archive_id"] is None
    assert [r["turns"] for r in runs] == [14, 13, None, 11, 10]
    assert runs[0]["started_at"] == b[3] and runs[0]["ended_at"] == b[4]
    assert runs[4]["started_at"] == T0 - 50  # no lifecycle rows: the session's creation


@pytest.mark.asyncio
async def test_automated_resets_and_their_archives_create_no_run(env):
    await env.db.execute_write_many(INSERT, [
        reset_row(T0 + 100, "queue"), reset_row(T0 + 200, "owner"), reset_row(T0 + 300, "clear", "clear"),
        reset_row(T0 + 400, "queue"),
    ])
    for t in (100, 200, 300, 400):
        make_archive(env.root, T0 + t - 5)
    body = await runs_of(env)
    assert [r["number"] for r in body["runs"]] == [1] and body["run"] == 2
    assert body["runs"][0]["archive_id"] == name_at(T0 + 195)  # the owner reset's, not an automated one's


@pytest.mark.asyncio
async def test_only_reset_archives_count_and_a_never_reset_session_has_none(env):
    assert (await runs_of(env)) == {"session_id": SID, "run": 1, "runs": [], "run_count": 0, "truncated": False}
    await env.db.execute_write_many(INSERT, [reset_row(T0 + 100)])
    make_archive(env.root, T0 + 95, reason="user_deleted")
    body = await runs_of(env)
    assert body["runs"][0]["reason"] == "no_archive"


@pytest.mark.asyncio
async def test_an_archive_without_messages_or_state_is_listed_honestly(env):
    await env.db.execute_write_many(INSERT, [reset_row(T0 + 100), reset_row(T0 + 200)])
    make_archive(env.root, T0 + 95, messages=False)
    make_archive(env.root, T0 + 195, with_state=False)
    runs = (await runs_of(env))["runs"]
    assert [(r["number"], r["available"], r["reason"], r["turns"]) for r in runs] == [
        (2, True, None, None), (1, False, "archive_empty", None)]


@pytest.mark.asyncio
async def test_no_archive_content_is_read(env, monkeypatch):
    await env.db.execute_write_many(INSERT, [reset_row(T0 + 100)])
    make_archive(env.root, T0 + 95)
    opened = []
    real_open = open

    def spy(file, *a, **k):
        opened.append(str(file))
        return real_open(file, *a, **k)

    monkeypatch.setattr("builtins.open", spy)
    await runs_of(env)
    assert not any(p.endswith("messages.jsonl") for p in opened)


@pytest.mark.asyncio
async def test_truncation_keeps_the_newest_with_exact_numbers(env, monkeypatch):
    import backend.analytics.session_runs_query as q
    monkeypatch.setattr(q, "MAX_RUNS", 3)
    await env.db.execute_write_many(INSERT, [reset_row(T0 + 100 * k) for k in range(1, 8)])
    body = await runs_of(env)
    assert body["truncated"] is True and body["run"] == 8
    assert [r["number"] for r in body["runs"]] == [7, 6, 5]
    assert body["runs"][-1]["started_at"] is None


@pytest.mark.asyncio
async def test_unknown_session_is_404_and_archiving_unavailable_still_lists_runs(env):
    r = await env.client.get("/api/portfolio/sessions/nope/runs")
    assert r.status_code == 404
    env.webui.service.coordinator = SimpleNamespace(legion_system=None)
    await env.db.execute_write_many(INSERT, [reset_row(T0 + 100)])
    body = await runs_of(env)
    assert body["runs"][0]["reason"] == "no_archive"
