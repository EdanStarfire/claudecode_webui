"""Issue #2731: Unmarked filter in SQL, unmarked count, ask marks and the follow-up flag."""

import sqlite3
import time
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI

from backend.followups import FollowUpService
from backend.routers.summarizer import build_router
from backend.summary_store import SummaryStore

ASKS = [{"what": "Merge?", "quote": "Merge it?"}, {"what": "Check?", "quote": "Check it?"}]


def _row(job_id, status="done", ts=None, rid=None, **kw):
    return {"job_id": job_id, "session_id": "s", "result_id": rid or job_id, "turn": 1, "run": 1,
            "ts": ts or time.time(), "status": status, "headline": "h", "outcome": "finished",
            "changed": [], "asks": [], **kw}


@pytest.fixture
def store(tmp_path):
    s = SummaryStore(tmp_path)
    s.open()
    yield s
    s.close()


class TestUnmarked:
    async def test_60_done_20_marked_5_failed_lists_40_in_sql_pages_never_empty(self, store):
        now = time.time()
        for i in range(60):
            await store.record(_row(f"d{i}", ts=now - i, mark=None))
        for i in range(60, 65):
            await store.record(_row(f"f{i}", status="failed", ts=now - i, headline=None))
        for i in range(0, 60, 3):
            await store.set_mark(f"d{i}", "good")
        assert (await store.stats(7, now))["unmarked"] == 40
        seen, before = [], None
        while True:
            page = await store.list_jobs(limit=15, before=before, unmarked=True)
            if not page:
                break
            assert all(r["status"] == "done" and r["mark"] is None for r in page)
            seen += page
            before = page[-1]["ts"]
        assert len(seen) == 40

    async def test_a_row_with_a_mark_is_not_listed_even_when_its_asks_are_unmarked(self, store):
        await store.record(_row("j1", asks=ASKS))
        await store.set_mark("j1", "bad")
        assert await store.list_jobs(unmarked=True) == []


class TestAskMarks:
    async def test_marks_are_kept_per_ask_and_leave_the_row_unmarked(self, store):
        await store.record(_row("j1", asks=ASKS))
        assert await store.set_ask_mark("j1", 0, "right") and await store.set_ask_mark("j1", 1, "wrong")
        [row] = await store.list_jobs()
        assert row["ask_marks"] == ["right", "wrong"] and row["mark"] is None
        assert await store.set_ask_mark("j1", 0, None)
        assert (await store.list_jobs())[0]["ask_marks"] == [None, "wrong"]

    async def test_rejects_bad_input(self, store):
        await store.record(_row("j1", asks=ASKS))
        await store.record(_row("j2", rid="r2", status="failed", asks=None))
        assert not await store.set_ask_mark("j1", 2, "right")
        assert not await store.set_ask_mark("j2", 0, "right")
        assert not await store.set_ask_mark("nope", 0, "right")
        with pytest.raises(ValueError):
            await store.set_ask_mark("j1", 0, "good")

    async def test_old_files_get_the_column_and_old_rows_have_unmarked_asks(self, tmp_path):
        db = sqlite3.connect(tmp_path / "summaries.db")
        db.executescript(
            "CREATE TABLE summaries (job_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, result_id TEXT NOT NULL,"
            " run INTEGER, turn INTEGER NOT NULL, project_id TEXT, ts REAL NOT NULL, status TEXT NOT NULL, reason TEXT,"
            " rule TEXT, rule_headline TEXT, headline TEXT, outcome TEXT, changed TEXT, asks TEXT,"
            " dropped_asks INTEGER NOT NULL DEFAULT 0, model TEXT, template_version TEXT, input_tokens INTEGER,"
            " output_tokens INTEGER, cost_usd REAL, duration_s REAL, mark TEXT, marked_at REAL,"
            " UNIQUE(session_id, result_id));"
            "INSERT INTO summaries (job_id, session_id, result_id, turn, ts, status, asks)"
            " VALUES ('old','s','r',1,1.0,'done','[{\"what\":\"a\",\"quote\":\"b\"}]');"
        )
        db.commit()
        db.close()
        s = SummaryStore(tmp_path)
        try:
            [row] = await s.list_jobs()
            assert row["ask_marks"] == [None]
            assert await s.set_ask_mark("old", 0, "right")
        finally:
            s.close()


class _Followups(FollowUpService):
    def __init__(self, items):
        self._items = {"s": items}
        self._kept = {}
        self.name_lookup = None


def _webui(store, items, run=1):
    async def resolver(_sid):
        return run

    summarizer = SimpleNamespace(
        store=store, show_project=False,
        dispatcher=SimpleNamespace(run_resolver=resolver),
        session_manager=SimpleNamespace(peek_session=lambda sid: SimpleNamespace(name="work")),
    )
    return SimpleNamespace(service=SimpleNamespace(summarizer=summarizer, followups=_Followups(items)))


async def _client(webui):
    app = FastAPI()
    app.include_router(build_router(webui))
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t")


class TestApi:
    async def test_followup_flag_and_totals(self, store):
        now = time.time()
        await store.record(_row("j1", ts=now, turn=2, asks=ASKS))      # agent closed a follow-up in turn 2
        await store.record(_row("j2", ts=now - 5, turn=3, asks=ASKS))  # nothing recorded in turn 3
        await store.record(_row("j3", ts=now - 9, turn=1, run=0, asks=ASKS))  # earlier run: turn 1 of run 1 is another
        items = [{"session_id": "s", "source": "owner", "created_turn": None, "created_run": None,
                  "history": [{"actor": "agent", "turn": 2, "run": 1}, {"actor": "owner", "turn": 3, "run": 1},
                              {"actor": "system", "turn": 1, "run": 0}]}]
        async with await _client(_webui(store, items)) as c:
            rows = {r["job_id"]: r for r in (await c.get("/api/summarizer/jobs")).json()["jobs"]}
            assert [rows[k]["agent_followup"] for k in ("j1", "j2", "j3")] == [True, False, False]
            await c.put("/api/summarizer/jobs/j1/asks/0/mark", json={"mark": "right"})
            await c.put("/api/summarizer/jobs/j1/asks/1/mark", json={"mark": "wrong"})
            await c.put("/api/summarizer/jobs/j2/asks/0/mark", json={"mark": "right"})
            await c.put("/api/summarizer/jobs/j2/asks/1/mark", json={"mark": "right"})
            assert (await c.put("/api/summarizer/jobs/j2/asks/9/mark", json={"mark": "right"})).status_code == 404
            assert (await c.put("/api/summarizer/jobs/j2/asks/0/mark", json={"mark": "x"})).status_code == 400
            stats = (await c.get("/api/summarizer/stats?days=7")).json()
            assert stats["asks"] == {"total": 6, "marked": 4, "right": 3, "wrong": 1,
                                     "right_share": 0.75, "right_without_followup": 2}
            assert stats["unmarked"] == 3
            listed = (await c.get("/api/summarizer/jobs?unmarked=true")).json()["jobs"]
            assert len(listed) == 3  # ask marks never mark the row
