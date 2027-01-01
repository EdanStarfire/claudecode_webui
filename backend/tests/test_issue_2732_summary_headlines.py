"""Issue #2732: summary headlines reach the pages with the data they already load."""

import time
from types import SimpleNamespace

from backend.attention import AttentionService
from backend.session_config import SessionConfig
from backend.session_manager import SessionManager
from backend.summarizer import SummarizerService
from backend.summary_store import SummaryStore

MARKUP = "**bold** <script>alert(1)</script> [link](http://x.test) <b>x</b>"


def _row(job_id, rid, turn, *, run=1, sid="s1", rule_headline="First sentence.", **kw):
    return {"job_id": job_id, "session_id": sid, "result_id": rid, "run": run, "turn": turn,
            "ts": time.time(), "status": "done", "headline": f"Summary {job_id}", "outcome": "finished",
            "changed": ["a.py"], "asks": [], "rule_headline": rule_headline, **kw}


class _Config:
    def __init__(self, use):
        self.summarizer = SimpleNamespace(use_headlines=use, enabled=False, show_project=False)


def make_service(tmp_path, use=True):
    events, refreshed = [], []
    attention = SimpleNamespace(refresh=lambda sid, reason: refreshed.append((sid, reason)))
    coord = SimpleNamespace(
        data_dir=tmp_path, attention=attention,
        tenant_context=SimpleNamespace(load_config=lambda: _Config(use)),
        broadcast_summary_headline=events.append,
    )
    svc = SummarizerService(coord)
    svc.refresh_flags()
    svc.store.open()
    return svc, events, refreshed


def turn(number, rule="sentence", text="First sentence.", status="done"):
    return {"number": number, "status": status, "headline": {"text": text, "rule": rule}}


class TestStoreLookups:
    async def test_one_query_per_page_and_bad_marks_are_not_usable(self, tmp_path):
        store = SummaryStore(tmp_path)
        store.open()
        for i in range(1, 6):
            await store.record(_row(f"j{i}", f"r{i}", i))
        await store.set_mark("j2", "bad")
        found = await store.turn_summaries("s1", 1, [1, 2, 3, 4, 5, 6])
        assert sorted(found) == [1, 3, 4, 5]
        assert await store.turn_summaries("s1", 2, [1, 3]) == {}  # another run: turn numbers restart
        store.close()

    async def test_failed_and_recorded_rows_are_not_usable(self, tmp_path):
        store = SummaryStore(tmp_path)
        store.open()
        await store.record(_row("j1", "r1", 1, status="failed", headline=None))
        await store.record(_row("j2", "r2", 2, status="skipped", headline=None))
        assert await store.turn_summaries("s1", 1, [1, 2]) == {}
        assert await store.latest_usable() == []
        store.close()


class TestService:
    async def test_setting_off_serves_nothing_and_on_serves_the_turn_it_was_written_for(self, tmp_path):
        svc, _, _ = make_service(tmp_path, use=True)
        await svc.store.record(_row("j1", "r1", 1))
        assert svc.headline_for("s1", "r1")["text"] == "Summary j1"
        assert svc.headline_for("s1", "r2") is None  # a newer turn never shows the older summary
        svc._use_headlines = False
        assert svc.headline_for("s1", "r1") is None

    async def test_bad_mark_withdraws_and_unmarking_restores(self, tmp_path):
        svc, events, refreshed = make_service(tmp_path)
        await svc.store.record(_row("j1", "r1", 1))
        events.clear()
        await svc.store.set_mark("j1", "bad")
        assert svc.headline_for("s1", "r1") is None
        assert events[-1]["summary"] is None and events[-1]["turn"] == 1
        await svc.store.set_mark("j1", None)
        assert svc.headline_for("s1", "r1")["text"] == "Summary j1"
        assert events[-1]["summary"]["text"] == "Summary j1"
        assert ("s1", "summary_changed") in refreshed

    async def test_no_event_while_the_setting_is_off(self, tmp_path):
        svc, events, refreshed = make_service(tmp_path, use=False)
        await svc.store.record(_row("j1", "r1", 1))
        assert events == [] and refreshed == []

    async def test_cache_loads_the_newest_usable_summary_per_session(self, tmp_path):
        svc, _, _ = make_service(tmp_path)
        await svc.store.record(_row("j1", "r1", 1, ts=1.0))
        await svc.store.record(_row("j2", "r2", 2, ts=2.0))
        svc._latest = {}
        await svc.load_latest()
        assert svc.headline_for("s1", "r2") and svc.headline_for("s1", "r1") is None

    async def test_an_older_turn_finishing_late_never_displaces_the_newer_turns_summary(self, tmp_path):
        svc, _, _ = make_service(tmp_path)
        await svc.store.record(_row("j2", "r2", 2, ts=1.0))
        await svc.store.record(_row("j1", "r1", 1, ts=2.0))  # turn 1's job ended after turn 2's
        assert svc.headline_for("s1", "r2") and svc.headline_for("s1", "r1") is None
        svc._latest = {}
        await svc.load_latest()
        assert svc.headline_for("s1", "r2") and svc.headline_for("s1", "r1") is None

    async def test_markup_is_kept_as_text_and_never_interpreted(self, tmp_path):
        svc, _, _ = make_service(tmp_path)
        await svc.store.record(_row("j1", "r1", 1, headline=MARKUP, changed=[MARKUP]))
        got = svc.headline_for("s1", "r1")
        assert got["text"] == MARKUP and got["changed"] == [MARKUP]

    async def test_annotate_turns_keys_by_run_and_turn_and_rule_headline(self, tmp_path):
        svc, _, _ = make_service(tmp_path)

        async def run(_sid):
            return 1

        svc.dispatcher.run_resolver = run
        await svc.store.record(_row("j1", "r1", 1))
        await svc.store.record(_row("j2", "r2", 2, rule_headline="Another sentence."))
        await svc.store.record(_row("j3", "r3", 3))
        page = {"turns": [turn(1), turn(2), turn(3, rule="error"), turn(4), turn(5, status="running")]}
        original = page["turns"][0]["headline"]
        await svc.annotate_turns("s1", page)
        got = {t["number"]: t["headline"].get("summary") for t in page["turns"]}
        assert got[1]["text"] == "Summary j1"
        assert got[2] is None  # the turn's own headline differs from the one the summary was written for
        assert got[3] is None  # errors keep their own headline
        assert got[4] is None and got[5] is None  # no summary / not finished
        assert "summary" not in original  # the cached headline object is never mutated

    async def test_annotate_turns_after_a_reset_uses_the_current_run(self, tmp_path):
        svc, _, _ = make_service(tmp_path)
        current = {"run": 1}

        async def run(_sid):
            return current["run"]

        svc.dispatcher.run_resolver = run
        await svc.store.record(_row("j1", "r1", 1, run=1))
        current["run"] = 2  # turn 1 of the new run has no summary yet
        page = {"turns": [turn(1)]}
        await svc.annotate_turns("s1", page)
        assert "summary" not in page["turns"][0]["headline"]

    async def test_annotate_turns_does_nothing_when_off(self, tmp_path):
        svc, _, _ = make_service(tmp_path, use=False)
        await svc.store.record(_row("j1", "r1", 1))
        page = {"turns": [turn(1)]}
        await svc.annotate_turns("s1", page)
        assert "summary" not in page["turns"][0]["headline"]

    async def test_a_page_of_100_sessions_costs_one_query_each_never_one_per_row(self, tmp_path):
        svc, _, _ = make_service(tmp_path)

        async def run(_sid):
            return 1

        svc.dispatcher.run_resolver = run
        calls = []
        real = svc.store._turn_summaries
        svc.store._turn_summaries = lambda *a: calls.append(a) or real(*a)
        for i in range(1, 51):
            await svc.store.record(_row(f"j{i}", f"r{i}", i))
        page = {"turns": [turn(i) for i in range(1, 51)]}
        await svc.annotate_turns("s1", page)
        assert len(calls) == 1
        assert all(t["headline"].get("summary") for t in page["turns"])


class TestAttention:
    async def test_unread_entry_carries_the_summary_only_for_its_own_turn(self, tmp_path):
        sm = SessionManager(tmp_path)
        await sm.initialize()
        await sm.create_session(session_id="s1", config=SessionConfig(working_directory=str(tmp_path)), name="s1")
        info = sm.peek_session("s1")
        info.finished_turn_count, info.read_up_to, info.last_counted_result_id = 1, 0, "r1"
        info.finished_headline = {"text": "First sentence.", "rule": "sentence", "turn": 1, "result_id": "r1"}
        service = AttentionService(sm)
        summaries = {("s1", "r1"): {"text": "Summary j1", "changed": []}}
        service.summary_lookup = lambda sid, rid: summaries.get((sid, rid))
        unread = service.entry_for(info)["unread"]
        assert unread["summary"] == {"text": "Summary j1"}
        assert unread["headline"]["text"] == "First sentence."  # the rule-based headline stays
        # a newer turn finished: the older summary is never shown on it
        info.finished_turn_count, info.last_counted_result_id = 2, "r2"
        info.finished_headline = {"text": "Second.", "rule": "sentence", "turn": 2, "result_id": "r2"}
        assert service.entry_for(info)["unread"]["summary"] is None
        service.summary_lookup = None
        assert service.entry_for(info)["unread"]["summary"] is None
