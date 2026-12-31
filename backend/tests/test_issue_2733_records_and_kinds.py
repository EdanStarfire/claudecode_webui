"""Issue #2733: a record of every finished turn, and several kinds of summarizer jobs.

No model is called: jobs are served through the fake model of the #2724 tests (same queue path).
"""

from __future__ import annotations

import asyncio
import logging
import sqlite3
import time
from datetime import UTC, datetime
from unittest.mock import AsyncMock, patch

import pytest

from backend.config_resolution import resolve_effective_config
from backend.summarizer import (
    DEFAULT_OUTPUT_SCHEMA,
    DEFAULT_SYSTEM_PROMPT,
    LOCKDOWN_FIELDS,
    TEMPLATE_NAME,
    build_job_view,
    kind_template_name,
)
from backend.summary_dispatcher import REC_ALREADY_READ, REC_NOT_NEEDED, REC_NOT_UNREAD
from backend.summary_kinds import KINDS, TURN_SUMMARY, JobKind, register_kind, unregister_kind
from backend.summary_store import RECORDED, SummaryStore
from backend.tests.test_history_turns import assistant, interrupt, result, user
from backend.tests.test_issue_2723_summarizer import HOSTILE
from backend.tests.test_issue_2724_dispatcher import (
    SECRET,
    FakeModel,
    _api,
    _make_env,
    report,
    structured,
)


@pytest.fixture
async def make_env(tmp_path):
    made = []

    async def make(**kw):
        e = await _make_env(tmp_path / f"e{len(made)}", **kw)
        made.append(e)
        return e

    yield make
    for e in made:
        await e.close()


@pytest.fixture
async def env(make_env):
    return await make_env()


async def records(env, **kw):
    return await env.store.list_records(limit=200, **kw)


async def finish(env, sid, text, *, read=False):
    """A finished turn like ``Env.finish_turn``; ``read`` = the session is not unread by it."""
    n = env.turns[sid] = env.turns.get(sid, 0) + 1
    storage = await env.coordinator.get_or_create_storage_manager(sid)
    for rec in (user(f"{sid[:4]}{n}", env.clock, f"please work on item {n}"),
                assistant(f"{sid[:4]}{n}b", env.clock, text), result(f"{sid[:4]}{n}", env.clock)):
        await storage.append_message(dict(rec))
    result_id = f"res-{sid}-{n}"
    sm = env.coordinator.session_manager
    await sm.mark_completion(sid, datetime.now(UTC), result_id=result_id)
    if read:
        info = sm.peek_session(sid)
        info.read_up_to = info.finished_turn_count
    assert await env.coordinator.attention.record_turn_finished(sid)
    return result_id


# ---------------------------------------------------------------------------------------
# A record of every finished turn
# ---------------------------------------------------------------------------------------

class TestRecords:
    async def test_scenario_1_a_short_message_is_recorded_as_not_needed_and_no_job_runs(self, env):
        sid = await env.session()
        result_id = await finish(env, sid, "All done, merged.")
        await env.idle()
        [rec] = await records(env)
        assert rec["status"] == RECORDED and rec["reason"] == REC_NOT_NEEDED
        assert (rec["session_id"], rec["result_id"], rec["turn"]) == (sid, result_id, 1)
        assert rec["rule"] == "short_message" and rec["rule_headline"] == "All done, merged."
        assert rec["turn_status"] == "done" and rec["unread"] == 1 and rec["trigger"]
        assert rec["session_name"] == "work" and rec["project_name"] == "P"
        assert rec["project_id"] == env.project.project_id and rec["finished_at"] is not None
        assert env.model.calls == [] and await env.rows() == []

    async def test_scenario_2_a_report_read_shortly_after_it_finished_is_already_read(self, make_env):
        env = await make_env(quiet=0.4)
        sid = await env.session()
        await finish(env, sid, "# Export speed-up\n\n" + report())
        await env.settle(lambda: env.dispatcher.snapshot()["waiting"])  # recorded, waiting for the quiet period
        env.coordinator.session_manager.peek_session(sid).read_up_to = 1  # read 'five seconds' later
        await env.settle(lambda: env.dispatcher.snapshot()["waiting"] == 0)
        await env.idle()
        for _ in range(100):
            [rec] = await records(env)
            if rec["reason"]:
                break
            await asyncio.sleep(0.02)
        assert rec["status"] == RECORDED and rec["reason"] == REC_ALREADY_READ
        assert rec["rule"] == "heading" and rec["rule_headline"] == "Export speed-up"
        assert env.model.calls == [] and await env.rows() == []

    async def test_a_turn_that_did_not_mark_the_session_unread_is_not_unread(self, env):
        sid = await env.session()
        await finish(env, sid, report("scheduled"), read=True)
        await env.idle()
        [rec] = await records(env)
        assert rec["reason"] == REC_NOT_UNREAD and rec["unread"] == 0 and env.model.calls == []

    async def test_error_and_interrupted_turns_are_recorded_with_their_status(self, env):
        sid = await env.session()
        storage = await env.coordinator.get_or_create_storage_manager(sid)
        for rec in (user("e1", env.clock, "go"), assistant("e1a", env.clock, "working"), interrupt("e1", env.clock)):
            await storage.append_message(dict(rec))
        await env.coordinator.session_manager.mark_completion(sid, datetime.now(UTC), result_id="x1")
        assert await env.coordinator.attention.record_turn_finished(sid)
        await env.idle()
        [rec] = await records(env)
        assert rec["turn_status"] == "interrupted" and rec["reason"] == REC_NOT_NEEDED

    async def test_a_summarized_turn_has_one_record_with_the_summary_added(self, env):
        sid = await env.session()
        result_id = await env.finish_turn(sid)
        await env.settle(lambda: env.model.calls)
        await env.idle()
        [rec] = await records(env)
        assert rec["status"] == "done" and rec["headline"] == "Index added in a scratch branch"
        assert rec["rule"] == "sentence" and rec["rule_headline"] and rec["result_id"] == result_id
        # the facts of the turn stay on the same row
        assert rec["trigger"] and rec["turn_status"] == "done" and rec["unread"] == 1
        assert rec["session_name"] == "work" and rec["project_name"] == "P"
        assert [r["job_id"] for r in await env.rows()] == [rec["job_id"]]

    async def test_recorded_turns_stay_out_of_the_comparison_page_totals_and_limit(self, make_env):
        env = await make_env(daily_limit=2)
        sid = await env.session()
        for i in range(4):
            await finish(env, sid, f"short {i}")
        await env.idle()
        assert len(await records(env)) == 4
        assert await env.rows() == [] and await env.store.jobs_today() == 0
        stats = await env.store.stats(14)
        assert stats["totals"] == {"jobs": 0, "done": 0, "failed": 0, "skipped": 0, "cost_usd": 0.0}
        assert stats["per_day"] == [] and stats["by_reason"] == []
        # all of the limit is still there for a real turn
        await env.finish_turn(sid)
        await env.settle(lambda: env.model.calls)
        await env.idle()
        assert [r["status"] for r in await env.rows()] == ["done"]

    async def test_hook_twice_and_restart_rebuild_leave_one_record(self, env):
        sid = await env.session()
        await finish(env, sid, "short")
        await env.idle()
        env.dispatcher.on_headline_stored(sid)
        await env.dispatcher.rebuild()
        await env.dispatcher.rebuild()
        await env.idle()
        assert len(await records(env)) == 1

    async def test_a_turn_that_finished_just_before_a_restart_is_recorded_afterwards(self, env):
        sid = await env.session()
        with patch.object(env.coordinator.attention, "on_headline_stored", None):  # the process died before the hook ran
            await finish(env, sid, "short")
        assert await records(env) == []
        await env.dispatcher.rebuild()
        [rec] = await records(env)
        assert rec["reason"] == REC_NOT_NEEDED and rec["turn_status"] == "done"
        await env.dispatcher.rebuild()
        assert len(await records(env)) == 1

    async def test_a_pending_record_is_settled_by_the_restart_when_it_was_read_meanwhile(self, make_env):
        env = await make_env(quiet=30.0)
        sid = await env.session()
        await finish(env, sid, report("pending"))
        for _ in range(100):
            if env.dispatcher.snapshot()["waiting"]:
                break
            await asyncio.sleep(0.02)
        [rec] = await records(env)
        assert rec["reason"] is None and rec["status"] == RECORDED  # waits for its summary
        env.dispatcher._waiting.pop(sid)[1].cancel()  # the restart loses the waiting job
        env.coordinator.session_manager.peek_session(sid).read_up_to = 1
        await env.dispatcher.rebuild()
        [rec] = await records(env)
        assert rec["reason"] == REC_ALREADY_READ

    async def test_scenario_3_opted_out_project_stores_nothing(self, env):
        sid = await env.session()
        await env.coordinator.project_manager.update_project(env.project.project_id, summarizer_opt_out=True)
        await finish(env, sid, "short")
        await finish(env, sid, report("long"))
        await env.idle()
        assert await records(env) == [] and env.model.calls == []

    async def test_an_opted_out_session_stores_nothing(self, env):
        sid = await env.session(summarizer_opt_out=True)
        await finish(env, sid, "short")
        await env.idle()
        assert await records(env) == []

    async def test_an_opt_out_that_cannot_be_resolved_counts_as_opted_out(self, env):
        sid = await env.session()
        with patch("backend.summary_dispatcher.resolve_effective_config", AsyncMock(side_effect=RuntimeError("x"))):
            await finish(env, sid, "short")
            await env.idle()
        assert await records(env) == []

    async def test_ephemeral_and_system_sessions_store_nothing(self, env):
        sid = await env.session()
        with patch.object(env.coordinator.attention, "on_headline_stored", None):
            await finish(env, sid, "short")
        env.coordinator.session_manager.peek_session(sid).is_ephemeral = True
        env.dispatcher.on_headline_stored(sid)
        await env.idle()
        for summarizer_sid in await env.summarizer_ids():
            env.dispatcher.on_headline_stored(summarizer_sid)
        await env.idle()
        assert await records(env) == []

    async def test_feature_off_records_nothing(self, make_env):
        env = await make_env(enabled=False)
        sid = await env.session()
        await finish(env, sid, "short")
        await asyncio.sleep(0.2)
        assert await records(env) == []

    async def test_scenario_4_records_survive_the_deletion_of_the_session_with_its_name(self, env):
        sid = await env.session(name="Nightly export")
        await finish(env, sid, "short")
        await env.idle()
        await env.coordinator.delete_session(sid)
        [rec] = await records(env)
        assert rec["session_name"] == "Nightly export" and rec["project_name"] == "P"
        body = (await _api(env, "GET", f"/api/summarizer/records?session_id={sid}")).json()
        assert [r["session_name"] for r in body["records"]] == ["Nightly export"]

    async def test_records_survive_a_reset_and_a_newer_waiting_turn_is_marked_superseded(self, make_env):
        env = await make_env(quiet=30.0)
        sid = await env.session()
        await finish(env, sid, report("first"))
        for _ in range(100):
            if env.dispatcher.snapshot()["waiting"]:
                break
            await asyncio.sleep(0.02)
        await finish(env, sid, report("second"))
        for _ in range(100):
            rows = await records(env)
            if len(rows) == 2 and any(r["reason"] == "superseded" for r in rows):
                break
            await asyncio.sleep(0.02)
        assert sorted(r["reason"] or "" for r in rows) == ["", "superseded"]
        env.dispatcher.cancel_session(sid)  # what a reset does
        await asyncio.sleep(0.1)
        assert len(await records(env)) == 2

    async def test_records_are_pruned_by_the_retention_days(self, env):
        sid = await env.session()
        await finish(env, sid, "short")
        await env.idle()
        old = time.time() - 40 * 86400
        db = sqlite3.connect(str(env.store.path))
        db.execute("UPDATE summaries SET ts=?", (old,))
        db.commit()
        db.close()
        await env.finish_turn(await env.session("other"), "second short")
        await env.idle()
        assert await env.store.prune(30) == 1
        assert len(await records(env)) >= 1

    async def test_headline_text_is_never_logged(self, env, caplog):
        caplog.set_level(logging.DEBUG)
        sid = await env.session()
        await finish(env, sid, f"{SECRET} short")
        await env.idle()
        with patch.object(env.store, "record_turn", AsyncMock(side_effect=RuntimeError("db down"))):
            await finish(env, sid, f"{SECRET} again")
            await env.idle()
        assert SECRET not in caplog.text

    async def test_recording_never_delays_the_turn(self, env):
        async def slow(rec):
            await asyncio.sleep(1.5)
            return True

        sid = await env.session()
        with patch.object(env.store, "record_turn", slow):
            started = time.monotonic()
            await finish(env, sid, "short")
            assert time.monotonic() - started < 1.0
            await env.dispatcher.stop()

    async def test_existing_rows_and_old_databases_are_kept(self, tmp_path):
        path = tmp_path / "summaries.db"
        db = sqlite3.connect(str(path))
        db.executescript(f"""
            CREATE TABLE summaries (
                job_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, result_id TEXT NOT NULL, run INTEGER,
                turn INTEGER NOT NULL, project_id TEXT, ts REAL NOT NULL, status TEXT NOT NULL, reason TEXT,
                rule TEXT, rule_headline TEXT, headline TEXT, outcome TEXT, changed TEXT, asks TEXT,
                dropped_asks INTEGER NOT NULL DEFAULT 0, model TEXT, template_version TEXT,
                input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL, duration_s REAL, mark TEXT,
                marked_at REAL, UNIQUE(session_id, result_id));
            CREATE TABLE debug_jobs (job_id TEXT PRIMARY KEY, ts REAL NOT NULL, input_text TEXT, raw_output TEXT);
            INSERT INTO summaries (job_id, session_id, result_id, turn, ts, status, headline, changed, mark)
            VALUES ('old', 's', 'r', 1, {time.time():f}, 'done', 'Old headline', '["a"]', 'good');
            INSERT INTO debug_jobs VALUES ('old', 1.0, 'in', 'out');
        """)
        db.commit()
        db.close()
        store = SummaryStore(tmp_path)
        store.open()
        [row] = await store.list_jobs()
        assert row["headline"] == "Old headline" and row["mark"] == "good" and row["kind"] == TURN_SUMMARY
        assert (await store.get_debug("old"))["kind"] == TURN_SUMMARY
        assert await store.jobs_today() == 1 and (await store.stats(14))["totals"]["done"] == 1
        assert await store.record_turn({"session_id": "s", "result_id": "r", "turn": 1}) is False  # never two
        assert await store.record_turn({"session_id": "s", "result_id": "r2", "turn": 2})
        store.close()


# ---------------------------------------------------------------------------------------
# Kinds of jobs
# ---------------------------------------------------------------------------------------

CATCH_SCHEMA = {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]}
CATCH_PROMPT = "You write the catch-up text. CATCHUP-PROMPT"


def _validate_catch_up(value, context):
    if isinstance(value, dict) and isinstance(value.get("text"), str) and value["text"].strip():
        return {"text": value["text"].strip()[:500]}, 0
    return None, 0


@pytest.fixture
def catch_up():
    kind = JobKind(
        name="catch_up", label="catch-up", system_prompt=CATCH_PROMPT, output_schema=CATCH_SCHEMA,
        validate=_validate_catch_up, model="claude-catch-up", input_max_chars=300, timeout_seconds=30.0,
        priority=5,
    )
    register_kind(kind)
    yield kind
    unregister_kind("catch_up")


class KindModel(FakeModel):
    """The fake model that also notes what the session would run: its effective prompt and schema."""

    def __init__(self, env, **kw):
        super().__init__(env, respond=self._answer, **kw)
        self.seen: list[dict] = []
        self.wrong_shape = False

    def _answer(self, message):
        if "CATCHUP-INPUT" in message:
            return {"headline": "x"} if self.wrong_shape else {"text": "caught up"}
        return {"text": "wrong"} if self.wrong_shape else structured()

    async def enqueue(self, sid, message, **kw):
        info = self.env.coordinator.session_manager.peek_session(sid)
        eff = await resolve_effective_config(
            info, self.env.coordinator.template_manager, self.env.coordinator.profile_manager
        )
        kind = ((kw.get("metadata") or {}).get("summary_job") or {}).get("kind")
        self.seen.append({"kind": kind, "prompt": eff.system_prompt, "schema": eff.output_schema,
                          "model": eff.model, "template": info.template_id})
        return await super().enqueue(sid, message, **kw)


async def kind_env(make_env, **kw):
    env = await make_env(**kw)
    await env.summarizer.ensure()  # the template of the kind registered by the test
    env.model = KindModel(env, delay=kw.get("delay", 0.0))
    env.patch.stop()
    env.patch = patch.object(env.coordinator, "enqueue_message", env.model.enqueue)
    env.patch.start()
    return env


class TestKinds:
    def test_the_turn_summary_is_the_only_kind_that_ships(self):
        assert list(KINDS) == [TURN_SUMMARY]
        kind = KINDS[TURN_SUMMARY]
        assert kind.output_schema == DEFAULT_OUTPUT_SCHEMA and kind.system_prompt == DEFAULT_SYSTEM_PROMPT
        assert kind.priority == 0 and kind.timeout_seconds == 120.0 and kind.input_max_chars > 0

    async def test_the_old_template_becomes_the_turn_summary_template_with_its_edits(self, make_env):
        env = await make_env()
        tm = env.coordinator.template_manager
        [session] = await env.summarizer.system_sessions()
        template = await tm.update_template(
            session.template_id, name=TEMPLATE_NAME, system_prompt="OWNER EDITED PROMPT", model="claude-owner",
        )
        updated = template.updated_at
        await env.summarizer.ensure()  # the next start after the upgrade
        [session] = await env.summarizer.system_sessions()
        migrated = await tm.get_template(session.template_id)
        assert migrated.template_id == template.template_id  # the same template, not a copy
        assert migrated.name == kind_template_name(KINDS[TURN_SUMMARY]) == "Summarizer: turn summary"
        assert migrated.config["system_prompt"] == "OWNER EDITED PROMPT" and migrated.config["model"] == "claude-owner"
        assert await tm.get_template_by_name(TEMPLATE_NAME) is None
        assert updated is not None
        await env.summarizer.ensure()  # idempotent
        assert len([t for t in await tm.list_templates() if t.name.startswith("Summarizer")]) == 1

    async def test_every_kind_has_its_own_template(self, make_env, catch_up):
        env = await kind_env(make_env)
        tm = env.coordinator.template_manager
        turn = await env.summarizer.kind_template(KINDS[TURN_SUMMARY])
        other = await env.summarizer.kind_template(catch_up)
        assert other.template_id != turn.template_id and other.name == "Summarizer: catch-up"
        assert other.config["system_prompt"] == CATCH_PROMPT and other.config["output_schema"] == CATCH_SCHEMA
        assert other.config["model"] == "claude-catch-up" and turn.config["system_prompt"] == DEFAULT_SYSTEM_PROMPT
        hidden = await env.summarizer.template_ids()
        assert {turn.template_id, other.template_id} <= hidden
        assert await tm.get_template_by_name(kind_template_name(catch_up)) is other

    async def test_lockdown_applies_to_every_kind_whatever_its_template_says(self, make_env, catch_up):
        env = await kind_env(make_env)
        tm = env.coordinator.template_manager
        other = await env.summarizer.kind_template(catch_up)
        await tm.update_template(other.template_id, config={**HOSTILE, "system_prompt": CATCH_PROMPT,
                                                            "output_schema": CATCH_SCHEMA, "model": "claude-catch-up"})
        [session] = await env.summarizer.system_sessions()
        await env.coordinator.session_manager.update_session(session.session_id, template_id=other.template_id)
        info = env.coordinator.session_manager.peek_session(session.session_id)
        eff = await resolve_effective_config(info, tm, env.coordinator.profile_manager)
        for key, value in LOCKDOWN_FIELDS.items():
            assert getattr(eff, key) == value, key
        assert eff.system_prompt == CATCH_PROMPT and eff.output_schema == CATCH_SCHEMA  # the kind's own stay

    async def test_two_kinds_run_one_after_the_other_on_the_same_session_each_with_its_own_prompt_and_schema(
        self, make_env, catch_up
    ):
        env = await kind_env(make_env, delay=0.15)
        sid = await env.session()
        await env.finish_turn(sid)
        await env.settle(lambda: env.model.calls)  # the turn summary runs first
        job = env.dispatcher.submit_kind_job("catch_up", "CATCHUP-INPUT what happened")
        row = await asyncio.wait_for(job.done, 10)
        await env.settle(lambda: len(env.model.seen) >= 2)
        await env.idle()
        assert len({c["sid"] for c in env.model.calls}) == 1  # one summarizer session
        by_kind = {s["kind"]: s for s in env.model.seen}
        assert by_kind[TURN_SUMMARY]["prompt"] == DEFAULT_SYSTEM_PROMPT
        assert by_kind[TURN_SUMMARY]["schema"] == DEFAULT_OUTPUT_SCHEMA
        assert by_kind["catch_up"]["prompt"] == CATCH_PROMPT and by_kind["catch_up"]["schema"] == CATCH_SCHEMA
        assert by_kind["catch_up"]["model"] == "claude-catch-up"
        assert env.model.max_active == 1
        assert [s["kind"] for s in env.model.seen] == [TURN_SUMMARY, "catch_up"]
        assert all(c["reset"] is True for c in env.model.calls)
        assert row["status"] == "done" and row["kind"] == "catch_up" and row["output"] == {"text": "caught up"}
        turn_rows = await env.rows()
        assert [r["kind"] for r in turn_rows] == [TURN_SUMMARY] and turn_rows[0]["status"] == "done"
        [other] = await env.store.list_jobs(kind="catch_up")
        assert other["output"] == {"text": "caught up"} and other["kind"] == "catch_up"

    async def test_turn_summaries_go_first_when_jobs_wait(self, make_env, catch_up):
        env = await kind_env(make_env, delay=0.2)
        first = env.dispatcher.submit_kind_job("catch_up", "CATCHUP-INPUT one")
        second = env.dispatcher.submit_kind_job("catch_up", "CATCHUP-INPUT two")
        sid = await env.session()
        await env.settle(lambda: len(env.model.calls) >= 1)
        await env.finish_turn(sid)
        await asyncio.wait_for(asyncio.gather(first.done, second.done), 20)
        await env.idle()
        order = [c["metadata"]["summary_job"]["kind"] for c in env.model.calls]
        assert order == ["catch_up", TURN_SUMMARY, "catch_up"]

    async def test_other_kinds_cannot_use_up_the_turn_summary_limit(self, make_env, catch_up):
        env = await kind_env(make_env, daily_limit=1)
        job = env.dispatcher.submit_kind_job("catch_up", "CATCHUP-INPUT one")
        assert (await asyncio.wait_for(job.done, 10))["status"] == "done"
        await env.idle()
        sid = await env.session()
        await env.finish_turn(sid)
        await env.settle(lambda: len([c for c in env.model.calls if c["metadata"]["summary_job"]["kind"] == TURN_SUMMARY]))
        await env.idle()
        assert [r["status"] for r in await env.rows()] == ["done"]  # the turn summary still ran
        assert await env.store.jobs_today() == 1 and await env.store.jobs_today(kind="catch_up") == 1
        # ... and the kind has its own limit
        second = env.dispatcher.submit_kind_job("catch_up", "CATCHUP-INPUT two")
        row = await asyncio.wait_for(second.done, 10)
        assert row["status"] == "skipped" and row["reason"] == "daily_limit"

    async def test_a_result_is_checked_against_its_own_kinds_schema(self, make_env, catch_up):
        env = await kind_env(make_env)
        env.model.wrong_shape = True  # each kind gets the other kind's shape
        sid = await env.session()
        await env.finish_turn(sid)
        job = env.dispatcher.submit_kind_job("catch_up", "CATCHUP-INPUT x")
        row = await asyncio.wait_for(job.done, 10)
        await env.idle()
        assert row["status"] == "failed" and row["reason"] == "invalid_output" and row.get("output") is None
        [turn_row] = await env.rows()
        assert turn_row["status"] == "failed" and turn_row["reason"] == "invalid_output"

    async def test_a_result_is_matched_to_its_job_by_the_id_only(self, make_env, catch_up):
        env = await kind_env(make_env, timeout=0.6)
        env.model.skip_stamp = True  # the result carries somebody else's queue id
        job = env.dispatcher.submit_kind_job("catch_up", "CATCHUP-INPUT x")
        row = await asyncio.wait_for(job.done, 10)
        assert row["status"] == "failed" and row["reason"] == "timeout"

    async def test_the_kinds_input_limit_and_unknown_kinds_are_refused(self, env, catch_up):
        with pytest.raises(ValueError):
            env.dispatcher.submit_kind_job("catch_up", "x" * 301)
        with pytest.raises(ValueError):
            env.dispatcher.submit_kind_job("catch_up", "   ")
        with pytest.raises(ValueError):
            env.dispatcher.submit_kind_job("nope", "x")
        with pytest.raises(ValueError):
            env.dispatcher.submit_kind_job(TURN_SUMMARY, "x")

    async def test_the_kind_is_shown_in_stored_cost_the_debug_view_and_the_job_view(self, make_env, catch_up):
        env = await kind_env(make_env, show_project=True)
        sid = await env.session()
        await env.finish_turn(sid)
        job = env.dispatcher.submit_kind_job("catch_up", "CATCHUP-INPUT x")
        row = await asyncio.wait_for(job.done, 10)
        await env.idle()
        kinds = {r["kind"]: r for r in (await env.store.stats(14))["by_kind"]}
        assert set(kinds) == {TURN_SUMMARY, "catch_up"} and kinds["catch_up"]["jobs"] == 1
        assert kinds["catch_up"]["cost_usd"] > 0
        assert (await env.store.get_debug(row["job_id"]))["kind"] == "catch_up"
        # the comparison page's totals count the turn summaries only
        assert (await env.store.stats(14))["totals"]["jobs"] == 1
        body = (await _api(env, "GET", "/api/summarizer/jobs?kind=catch_up")).json()
        assert [j["kind"] for j in body["jobs"]] == ["catch_up"]
        records_kinds = [j["kind"] for j in (await _api(env, "GET", "/api/summarizer/jobs")).json()["jobs"]]
        assert records_kinds == [TURN_SUMMARY]
        view = build_job_view([
            {"type": "user", "content": "m", "timestamp": 1.0,
             "metadata": {"queue": {"queue_id": "j"}, "summary_job": {"kind": "catch_up"}}},
        ])
        assert view["kind"] == "catch_up"
        assert build_job_view([{"type": "user", "content": "m", "timestamp": 1.0, "metadata": {}}])["kind"] == TURN_SUMMARY
