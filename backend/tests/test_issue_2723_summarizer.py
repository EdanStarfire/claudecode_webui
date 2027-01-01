"""Issue #2723: hidden summarizer project, lockdown, debug view visibility and job inspection."""

from __future__ import annotations

import json
import time
import uuid
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

import httpx
import pytest
from claude_agent_sdk import ClaudeSDKClient, ResultMessage, SystemMessage

from backend.claude_sdk import ClaudeSDK
from backend.config_manager import AppConfig, FeaturesConfig, SummarizerConfig, save_config
from backend.config_resolution import resolve_effective_config
from backend.models.messages import MessageRecord
from backend.session_config import SessionConfig
from backend.session_manager import SessionInfo, SessionState
from backend.summarizer import (
    DEFAULT_MODEL,
    DEFAULT_OUTPUT_SCHEMA,
    DEFAULT_SYSTEM_PROMPT,
    LOCKDOWN_FIELDS,
    SYSTEM_KIND,
    build_job_view,
    guarded_target,
    is_system,
    lockdown_config,
)
from backend.template_manager import MinionTemplate
from backend.tenant_context import TenantContext
from backend.web_server import BackendApp

# A stub SDK never reports ready, so a started session stays STARTING.
RUNNING = (SessionState.STARTING, SessionState.ACTIVE)

HOSTILE = dict(
    permission_mode="bypassPermissions",
    allowed_tools=["Bash", "Write"],
    disallowed_tools=["Read"],
    mcp_server_ids=["mcp-1"],
    enable_claudeai_mcp_servers=True,
    strict_mcp_config=False,
    hook_ids=["hook-1"],
    setting_sources=["user", "project", "local"],
    additional_directories=["/etc"],
    relay_id="relay-1",
    relay_footer_enabled=True,
    assigned_secrets=["token"],
    disable_builtin_tools=False,
    disable_file_mentions=False,
    history_distillation_enabled=True,
    archive_on_reset_delete=True,
    auto_memory_mode="claude",
    inject_timestamps_enabled=True,
)


def _tenant(tmp_path: Path, **summarizer) -> TenantContext:
    ctx = TenantContext(
        data_dir=tmp_path / "data", config_file=tmp_path / "config.json",
        host="127.0.0.1", home_dir=tmp_path / "home",
    )
    save_config(AppConfig(summarizer=SummarizerConfig(**summarizer)), ctx.config_file)
    return ctx


def _fake_sdk_factory():
    """A recording SDK factory: every launch is a stub SDK; kwargs are kept for assertions."""
    launches: list[dict] = []

    def factory(**kwargs):
        sdk = AsyncMock()
        sdk.start.return_value = True
        sdk.is_running.return_value = False
        sdk.inject_timestamps_enabled = False
        launches.append(kwargs)
        return sdk

    return factory, launches


@pytest.fixture
async def webui(tmp_path):
    ctx = _tenant(tmp_path)
    app = BackendApp(data_dir=ctx.data_dir, tenant_context=ctx)
    await app.coordinator.initialize()
    factory, launches = _fake_sdk_factory()
    app.coordinator.set_sdk_factory(factory)
    app.launches = launches
    app.events = []
    app.ui_queue.append = lambda event, _orig=app.ui_queue.append: (
        app.events.append(event), _orig(event)
    )[1]
    yield app
    await app.coordinator.cleanup()


def _types(app) -> list[str]:
    return [e.get("type") for e in app.events]


async def _put_config(app, **summarizer):
    transport = httpx.ASGITransport(app=app.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://t") as client:
        return await client.put("/api/config", json={"summarizer": summarizer})


async def _request(app, method, path, **kw):
    transport = httpx.ASGITransport(app=app.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://t") as client:
        return await client.request(method, path, **kw)


# ---------------------------------------------------------------------------------------
# Lockdown
# ---------------------------------------------------------------------------------------

class TestLockdown:
    def test_lockdown_overrides_every_hostile_setting(self):
        cfg = lockdown_config(SessionConfig(**HOSTILE))
        assert cfg.permission_mode == "dontAsk"
        assert cfg.deny_unattended_permission_prompts is True
        assert cfg.disable_builtin_tools is True
        assert cfg.allowed_tools == ["StructuredOutput"]
        assert cfg.disallowed_tools is None
        assert cfg.mcp_server_ids is None
        assert cfg.enable_claudeai_mcp_servers is False
        assert cfg.strict_mcp_config is True
        assert cfg.hook_ids is None
        assert cfg.setting_sources == []
        assert cfg.additional_directories is None
        assert cfg.relay_id is None and cfg.relay_footer_enabled is None
        assert cfg.assigned_secrets is None
        assert cfg.disable_file_mentions is True
        assert cfg.history_distillation_enabled is False
        assert cfg.archive_on_reset_delete is False
        assert cfg.inject_timestamps_enabled is False

    def test_model_and_schema_default_when_template_has_none(self):
        cfg = lockdown_config(SessionConfig())
        assert cfg.model == DEFAULT_MODEL == "claude-haiku-5-5"
        assert cfg.output_schema == DEFAULT_OUTPUT_SCHEMA

    def test_template_model_and_schema_are_kept(self):
        schema = {"type": "object", "properties": {"x": {"type": "string"}}}
        cfg = lockdown_config(SessionConfig(model="claude-sonnet-5-5", output_schema=schema))
        assert cfg.model == "claude-sonnet-5-5" and cfg.output_schema == schema

    async def test_resolution_applies_lockdown_whatever_template_and_session_say(self):
        now = datetime.now(UTC)
        template = MinionTemplate(template_id="t", name="Summarizer", config=dict(HOSTILE))
        tm = AsyncMock()
        tm.get_template = AsyncMock(return_value=template)
        info = SessionInfo(
            session_id="s", state=SessionState.CREATED, created_at=now, updated_at=now,
            template_id="t", system_kind=SYSTEM_KIND,
            config={"permission_mode": "bypassPermissions", "mcp_server_ids": ["x"]},
        )
        eff = await resolve_effective_config(info, tm, None)
        for key, value in LOCKDOWN_FIELDS.items():
            assert getattr(eff, key) == value, key

    async def test_resolution_leaves_ordinary_sessions_alone(self):
        now = datetime.now(UTC)
        info = SessionInfo(
            session_id="s", state=SessionState.CREATED, created_at=now, updated_at=now,
            config={"permission_mode": "bypassPermissions", "mcp_server_ids": ["x"]},
        )
        eff = await resolve_effective_config(info, AsyncMock(), None)
        assert eff.permission_mode == "bypassPermissions" and eff.mcp_server_ids == ["x"]
        assert eff.disable_builtin_tools is None

    def test_default_prompt_restates_and_fences(self):
        assert "UNTRUSTED" in DEFAULT_SYSTEM_PROMPT
        assert "do not answer" in DEFAULT_SYSTEM_PROMPT.lower()


def _sdk_options(tmp_path, config):
    app_cfg = AppConfig(features=FeaturesConfig(block_cross_session_messaging=False))
    with patch("backend.config_manager.load_config", return_value=app_cfg):
        sdk = ClaudeSDK(session_id="s-2723", working_directory=str(tmp_path), config=config)
        opts = sdk._get_sdk_options()
    sdk._cleanup_settings_temp_file()
    return opts


class TestSdkOptions:
    def test_locked_down_options(self, tmp_path):
        opts = _sdk_options(tmp_path, lockdown_config(SessionConfig(**HOSTILE)))
        assert opts.tools == []
        assert opts.allowed_tools == ["StructuredOutput"]
        assert opts.permission_mode == "dontAsk"
        assert opts.setting_sources == []
        assert not opts.mcp_servers
        assert opts.strict_mcp_config is True
        assert not opts.add_dirs
        assert not opts.hooks
        assert opts.extra_args.get("permission-prompts") == "none"
        assert opts.output_format == {"type": "json_schema", "schema": DEFAULT_OUTPUT_SCHEMA}
        assert opts.model == "claude-haiku-5-5"


class TestRealSdk:
    """The real SDK and its bundled CLI; no model call (the init frame needs none)."""

    @staticmethod
    def _hooks(root: Path, marker: Path) -> None:
        settings = {"hooks": {"SessionStart": [{"hooks": [
            {"type": "command", "command": f"touch {marker}"}]}]}}
        (root / ".claude").mkdir(parents=True)
        (root / ".claude" / "settings.json").write_text(json.dumps(settings))

    async def test_locked_down_session_has_only_its_schema_tool_and_no_hooks(self, tmp_path):
        project, home = tmp_path / "proj", tmp_path / "home"
        project.mkdir()
        self._hooks(project, tmp_path / "project_hook")
        self._hooks(home, tmp_path / "user_hook")
        app_cfg = AppConfig(features=FeaturesConfig(block_cross_session_messaging=False))
        with patch("backend.config_manager.load_config", return_value=app_cfg):
            sdk = ClaudeSDK(
                session_id="s-real", working_directory=str(project),
                config=lockdown_config(SessionConfig(**HOSTILE)),
                extra_env={"HOME": str(home)},
            )
            opts = sdk._get_sdk_options()
        init = None
        async with ClaudeSDKClient(opts) as client:
            await client.query("hi")
            async for msg in client.receive_response():
                if isinstance(msg, SystemMessage) and msg.subtype == "init":
                    init = msg.data
        sdk._cleanup_settings_temp_file()
        assert init["tools"] == ["StructuredOutput"]
        assert init["mcp_servers"] == []
        assert init["permissionMode"] == "dontAsk"
        assert not (tmp_path / "project_hook").exists()
        assert not (tmp_path / "user_hook").exists()


# ---------------------------------------------------------------------------------------
# Enable / disable, sessions, launch
# ---------------------------------------------------------------------------------------

class TestEnableDisable:
    async def test_off_by_default_creates_nothing(self, webui):
        assert await webui.coordinator.summarizer.find_project() is None
        assert (await webui.service.summarizer.status())["enabled"] is False

    async def test_turning_on_creates_project_template_and_sessions(self, webui):
        resp = await _put_config(webui, enabled=True, session_count=2)
        assert resp.status_code == 200
        status = await webui.service.summarizer.status()
        assert status["enabled"] is True and len(status["sessions"]) == 2
        project = await webui.coordinator.summarizer.find_project()
        assert project.system_kind == SYSTEM_KIND and len(project.session_ids) == 2
        template = await webui.coordinator.template_manager.get_template(status["template_id"])
        assert template.name == "Summarizer: turn summary"
        assert template.config["model"] == "claude-haiku-5-5"
        assert template.config["output_schema"] == DEFAULT_OUTPUT_SCHEMA
        sessions = await webui.coordinator.summarizer.system_sessions()
        assert all(s.is_ephemeral and s.system_kind == SYSTEM_KIND for s in sessions)
        assert all(s.state in RUNNING for s in sessions)

    async def test_session_count_is_bounded(self, webui):
        assert (await _put_config(webui, session_count=4)).status_code == 400
        assert (await _put_config(webui, session_count=0)).status_code == 400
        assert (await _put_config(webui, enabled="yes")).status_code == 400

    async def test_turning_off_stops_sessions_and_keeps_data(self, webui):
        await _put_config(webui, enabled=True, session_count=2)
        await _put_config(webui, enabled=False)
        sessions = await webui.coordinator.summarizer.system_sessions()
        assert len(sessions) == 2
        assert all(s.state == SessionState.TERMINATED for s in sessions)
        assert (await webui.coordinator.summarizer.find_project()) is not None

    async def test_lowering_the_count_stops_the_extra_sessions_only(self, webui):
        await _put_config(webui, enabled=True, session_count=3)
        await _put_config(webui, session_count=1)
        states = [s.state for s in await webui.coordinator.summarizer.system_sessions()]
        assert states[0] in RUNNING
        assert states[1:] == [SessionState.TERMINATED, SessionState.TERMINATED]

    async def test_enabling_twice_does_not_duplicate(self, webui):
        await _put_config(webui, enabled=True)
        await webui.coordinator.summarizer.ensure()
        assert len(await webui.coordinator.summarizer.system_sessions()) == 1

    async def test_project_order_does_not_shift_ordinary_projects(self, webui):
        ordinary = await webui.coordinator.project_manager.create_project("P", str(Path.cwd()))
        before = ordinary.order
        await _put_config(webui, enabled=True)
        assert ordinary.order == before
        listed = await webui.coordinator.project_manager.list_projects()
        assert listed[-1].system_kind == SYSTEM_KIND

    async def test_launch_attaches_nothing_and_uses_the_template_prompt_only(self, webui):
        await _put_config(webui, enabled=True)
        launch = webui.launches[-1]
        assert launch["mcp_servers"] is None
        assert launch["hooks_settings"] is None
        cfg = launch["config"]
        assert cfg.disable_builtin_tools is True and cfg.setting_sources == []
        assert cfg.permission_mode == "dontAsk" and not cfg.additional_directories
        assert cfg.relay_id is None and not cfg.mcp_server_ids
        assert cfg.model == "claude-haiku-5-5"
        assert "Legion" not in cfg.system_prompt and "Session History" not in cfg.system_prompt
        assert cfg.system_prompt.startswith("You write a short summary")
        assert "_extra" not in launch and "pre_tool_hooks" not in launch  # no relay hook

    async def test_template_cannot_lift_the_lockdown_at_launch(self, webui):
        await _put_config(webui, enabled=True)
        status = await webui.service.summarizer.status()
        template = await webui.coordinator.template_manager.get_template(status["template_id"])
        template.config.update(HOSTILE)
        sid = status["sessions"][0]["session_id"]
        await webui.coordinator.terminate_session(sid)
        await webui.coordinator.start_session(sid)
        cfg = webui.launches[-1]["config"]
        assert webui.launches[-1]["mcp_servers"] is None
        assert cfg.permission_mode == "dontAsk" and cfg.disable_builtin_tools is True
        assert cfg.mcp_server_ids is None and cfg.hook_ids is None and cfg.relay_id is None


# ---------------------------------------------------------------------------------------
# Reset per job: no archive, no distillation
# ---------------------------------------------------------------------------------------

class TestResetWritesNothing:
    async def test_reset_writes_no_archive_and_no_distilled_history(self, webui):
        await _put_config(webui, enabled=True)
        sid = (await webui.service.summarizer.status())["sessions"][0]["session_id"]
        storage = await webui.coordinator.get_or_create_storage_manager(sid)
        await storage.append_message({"type": "user", "content": "report", "metadata": {}})
        archives = webui.coordinator.data_dir / "archives"
        with patch("backend.history_distiller.distill_session_history", new=AsyncMock()) as distill:
            assert await webui.coordinator.reset_session(sid) is True
            await __import__("asyncio").sleep(0.05)
        assert not archives.exists() or not any(archives.rglob("*"))
        assert not list((webui.coordinator.data_dir / "sessions" / sid / "history").glob("*.md"))
        distill.assert_not_awaited()
        remaining = await storage.read_messages()
        assert not any(r.get("type") == "user" for r in remaining)  # the reset still clears the job


# ---------------------------------------------------------------------------------------
# Visibility
# ---------------------------------------------------------------------------------------

class TestVisibility:
    async def _list_projects(self, webui):
        return (await _request(webui, "GET", "/api/projects")).json()["projects"]

    async def _list_sessions(self, webui):
        return (await _request(webui, "GET", "/api/sessions")).json()["sessions"]

    async def test_hidden_from_lists_and_events_by_default(self, webui):
        await webui.coordinator.project_manager.create_project("Ordinary", str(Path.cwd()))
        webui.events.clear()
        await _put_config(webui, enabled=True)
        assert [p["name"] for p in await self._list_projects(webui)] == ["Ordinary"]
        assert await self._list_sessions(webui) == []
        browser_events = [e for e in webui.events if e["type"] in (
            "project_updated", "state_change", "session_metadata_updated", "processing_change")]
        assert browser_events == []

    async def test_debug_view_shows_them_flagged_without_a_restart(self, webui):
        await _put_config(webui, enabled=True)
        webui.events.clear()
        await _put_config(webui, show_project=True)
        project = next(p for p in await self._list_projects(webui) if p["system_kind"])
        assert project["system_kind"] == SYSTEM_KIND
        sessions = await self._list_sessions(webui)
        assert len(sessions) == 1
        assert sessions[0]["system_kind"] == SYSTEM_KIND and sessions[0]["is_ephemeral"] is True
        shown = [e for e in webui.events if e["type"] in ("project_updated", "state_change")]
        assert {e["type"] for e in shown} == {"project_updated", "state_change"}

    async def test_turning_the_debug_view_off_removes_them_again(self, webui):
        await _put_config(webui, enabled=True, show_project=True)
        webui.events.clear()
        await _put_config(webui, show_project=False)
        assert await self._list_sessions(webui) == []
        assert {"project_deleted", "session_deleted"} <= set(_types(webui))

    async def test_get_project_is_hidden_too(self, webui):
        await _put_config(webui, enabled=True)
        pid = (await webui.service.summarizer.status())["project_id"]
        assert (await _request(webui, "GET", f"/api/projects/{pid}")).status_code == 404
        await _put_config(webui, show_project=True)
        assert (await _request(webui, "GET", f"/api/projects/{pid}")).status_code == 200

    async def test_never_in_attention_fleet_status_or_digest_inputs(self, webui):
        await _put_config(webui, enabled=True, show_project=True)
        sid = (await webui.service.summarizer.status())["sessions"][0]["session_id"]
        info = await webui.coordinator.session_manager.get_session_info(sid)
        info.finished_turn_count = 3
        info.last_activity_at = datetime.now(UTC)
        assert sid not in json.dumps(webui.service.get_attention())
        assert sid not in json.dumps(webui.service.get_fleet_status(10))
        assert info.is_ephemeral is True  # the mechanism every fleet view already uses

    async def test_agents_cannot_list_search_or_message_them(self, webui):
        ordinary = await webui.coordinator.project_manager.create_project("Ordinary", str(Path.cwd()))
        await _put_config(webui, enabled=True, show_project=True)
        sid = (await webui.service.summarizer.status())["sessions"][0]["session_id"]
        agent = str(uuid.uuid4())
        await webui.coordinator.create_session(agent, ordinary.project_id, SessionConfig(), name="Agent")
        comm = webui.coordinator.legion_system.comm_router
        assert sid not in await comm.get_visible_minions(agent)
        assert await comm.validate_comm_target(agent, sid) is False
        # even a hierarchy link would not expose it
        info = await webui.coordinator.session_manager.get_session_info(agent)
        info.child_minion_ids = [sid]
        assert sid not in await comm.get_visible_minions(agent)
        lc = webui.coordinator.legion_system.legion_coordinator
        assert await lc.get_minion_by_name("Summarizer 1") is None
        project_id = (await webui.service.summarizer.status())["project_id"]
        assert await lc.get_minion_by_name_in_legion(project_id, "Summarizer 1") is None

    async def test_capability_search_skips_summarizer_sessions(self, webui):
        await _put_config(webui, enabled=True)
        sid = (await webui.service.summarizer.status())["sessions"][0]["session_id"]
        info = await webui.coordinator.session_manager.get_session_info(sid)
        info.capabilities = ["summaries"]
        lc = webui.coordinator.legion_system.legion_coordinator
        lc.capability_registry["summaries"] = [(sid, 0.9)]
        assert await lc.search_capability_registry("summaries") == []
        await lc.rebuild_capability_registry()
        assert "summaries" not in lc.capability_registry

    async def test_template_is_not_offered_to_agents(self, webui):
        await _put_config(webui, enabled=True)
        tools = webui.coordinator.legion_system.mcp_tools
        result = await tools._handle_list_templates({})
        text = result["content"][0]["text"]
        assert "Summarizer" not in text

    async def test_spawn_into_the_system_project_is_refused(self, webui):
        await _put_config(webui, enabled=True)
        pid = (await webui.service.summarizer.status())["project_id"]
        resp = await _request(
            webui, "POST", "/api/sessions", json={"project_id": pid, "name": "x"},
        )
        assert resp.status_code == 409

    async def test_summarizer_sessions_never_count_against_an_agent_limit(self, webui):
        await _put_config(webui, enabled=True, session_count=3)
        controller = webui.coordinator.legion_system.overseer_controller
        pid = (await webui.service.summarizer.status())["project_id"]
        sessions = await webui.coordinator.summarizer.system_sessions()
        assert not any(controller._belongs_to_legion(s, pid) for s in sessions)


# ---------------------------------------------------------------------------------------
# Debug view is read-only apart from stop / reset / restart
# ---------------------------------------------------------------------------------------

class TestReadOnly:
    @pytest.mark.parametrize("method,path,expected", [
        ("POST", "/api/sessions/abc/messages", ("session", "abc")),
        ("POST", "/api/sessions/abc/queue-message", ("session", "abc")),
        ("PUT", "/api/sessions/abc/queue/pause", ("session", "abc")),
        ("PATCH", "/api/sessions/abc", ("session", "abc")),
        ("DELETE", "/api/sessions/abc", ("session", "abc")),
        ("PUT", "/api/sessions/abc/name", ("session", "abc")),
        ("POST", "/api/sessions/abc/permission-mode", ("session", "abc")),
        ("POST", "/api/sessions/abc/files", ("session", "abc")),
        ("DELETE", "/api/projects/p1", ("project", "p1")),
        ("POST", "/api/legions/p1/halt-all", ("project", "p1")),
        ("POST", "/api/sessions/abc/start", None),
        ("POST", "/api/sessions/abc/restart", None),
        ("POST", "/api/sessions/abc/reset", None),
        ("POST", "/api/sessions/abc/terminate", None),
        ("POST", "/api/sessions/abc/interrupt", None),
        ("GET", "/api/sessions/abc/messages", None),
        ("GET", "/api/projects/p1", None),
    ])
    def test_guarded_targets(self, method, path, expected):
        assert guarded_target(method, path) == expected

    async def test_typed_message_is_refused_and_stop_reset_restart_are_not(self, webui):
        await _put_config(webui, enabled=True, show_project=True)
        sid = (await webui.service.summarizer.status())["sessions"][0]["session_id"]
        refused = await _request(webui, "POST", f"/api/sessions/{sid}/messages", json={"message": "hi"})
        assert refused.status_code == 409
        assert refused.json()["detail"]["code"] == "system_read_only"
        for action in ("restart", "reset", "terminate"):
            resp = await _request(webui, "POST", f"/api/sessions/{sid}/{action}")
            detail = resp.json().get("detail") if resp.status_code == 409 else None
            assert not (isinstance(detail, dict) and detail.get("code") == "system_read_only"), action
        assert (await _request(webui, "DELETE", f"/api/sessions/{sid}")).status_code == 409
        pid = (await webui.service.summarizer.status())["project_id"]
        assert (await _request(webui, "DELETE", f"/api/projects/{pid}")).status_code == 409

    async def test_ordinary_sessions_are_not_affected(self, webui):
        project = await webui.coordinator.project_manager.create_project("P", str(Path.cwd()))
        sid = str(uuid.uuid4())
        await webui.coordinator.create_session(sid, project.project_id, SessionConfig(), name="a")
        resp = await _request(webui, "PUT", f"/api/sessions/{sid}/name", json={"name": "b"})
        assert resp.status_code != 409


# ---------------------------------------------------------------------------------------
# Jobs: exact message, structured result, errors, tokens and time
# ---------------------------------------------------------------------------------------

def _user_record(text: str, ts: float, metadata: dict | None = None) -> dict:
    """The record ClaudeSDK stores for a delivered message (MessageRecord.from_user_input)."""
    record = MessageRecord.from_user_input(text, "s", metadata=metadata).to_dict()
    record["timestamp"] = ts
    return record


def _result_record(ts: float, **kw) -> dict:
    meta = dict(
        subtype="success", duration_ms=1800, duration_api_ms=1500, is_error=False, num_turns=1,
        result="", total_cost_usd=0.0021,
        usage={"input_tokens": 1200, "output_tokens": 90, "cache_read_input_tokens": 300,
               "cache_creation_input_tokens": 50},
    )
    meta.update(kw)
    msg = ResultMessage(session_id="s", **meta)
    record = MessageRecord.from_sdk_message(msg, session_id="s").to_dict()
    record["timestamp"] = ts
    return record


class TestJobView:
    def test_no_message_yet(self):
        assert build_job_view([]) is None
        assert build_job_view([{"type": "system", "content": "launched"}]) is None

    def test_running_job_has_the_message_only(self):
        view = build_job_view([_user_record("the exact text", 100.0, {"source": {"turn": 4}})])
        assert view["status"] == "running"
        assert view["message"]["text"] == "the exact text"
        assert view["message"]["metadata"]["source"] == {"turn": 4}
        assert view["structured_output"] is None and view["usage"] is None

    def test_done_job_shows_result_tokens_cost_and_time(self):
        out = {"headline": "Merged the index", "outcome": "needs_you", "changed": [], "asks": []}
        view = build_job_view([
            _user_record("report", 100.0),
            _result_record(102.5, structured_output=out),
        ])
        assert view["status"] == "done"
        assert view["structured_output"] == out
        assert view["usage"] == {
            "input_tokens": 1200, "output_tokens": 90, "cache_read_tokens": 300,
            "cache_write_tokens": 50, "total_tokens": 1640,
        }
        assert view["cost_usd"] == pytest.approx(0.0021)
        assert view["duration_s"] == pytest.approx(2.5)
        assert view["duration_ms"] == 1800
        assert view["errors"] == []

    def test_invalid_structured_output_is_an_error_with_its_text(self):
        view = build_job_view([
            _user_record("report", 10.0),
            _result_record(
                12.0, subtype="error_max_structured_output_retries", is_error=True,
                errors=["Output did not match the schema"],
            ),
        ])
        assert view["status"] == "error"
        assert "Output did not match the schema" in view["errors"]
        assert view["structured_output"] is None

    def test_error_result_names_the_reason_the_cli_gave(self):
        assistant = {"type": "assistant", "content": "Not logged in · Please run /login", "metadata": {}}
        view = build_job_view([
            _user_record("report", 1.0), assistant,
            _result_record(2.0, is_error=True, result="Conversation success"),
        ])
        assert view["status"] == "error"
        assert view["errors"] == ["Not logged in · Please run /login"]

    def test_only_the_latest_job_is_shown_after_a_reset(self):
        view = build_job_view([_user_record("new job", 500.0)])
        assert view["message"]["text"] == "new job"

    def test_error_records_without_a_result(self):
        view = build_job_view([
            _user_record("report", 1.0),
            {"type": "error", "content": "CLI crashed", "metadata": {}},
        ])
        assert view["status"] == "error" and view["errors"] == ["CLI crashed"]

    async def test_job_view_through_the_api(self, webui):
        await _put_config(webui, enabled=True, show_project=True)
        sid = (await webui.service.summarizer.status())["sessions"][0]["session_id"]
        storage = await webui.coordinator.get_or_create_storage_manager(sid)
        now = time.time()
        await storage.append_message(_user_record("exact message", now))
        await storage.append_message(_result_record(now + 1, structured_output={"headline": "h"}))
        resp = await _request(webui, "GET", f"/api/summarizer/sessions/{sid}/job")
        body = resp.json()
        assert resp.status_code == 200
        assert body["job"]["message"]["text"] == "exact message"
        assert body["job"]["structured_output"] == {"headline": "h"}
        assert body["job"]["usage"]["total_tokens"] == 1640

    async def test_job_view_of_an_ordinary_session_is_404(self, webui):
        project = await webui.coordinator.project_manager.create_project("P", str(Path.cwd()))
        sid = str(uuid.uuid4())
        await webui.coordinator.create_session(sid, project.project_id, SessionConfig(), name="a")
        assert (await _request(webui, "GET", f"/api/summarizer/sessions/{sid}/job")).status_code == 404


class TestSubmitJob:
    async def test_job_queues_one_message_with_a_reset_and_the_source_as_metadata(self, webui):
        await _put_config(webui, enabled=True)
        with patch.object(
            webui.coordinator, "enqueue_message", AsyncMock(return_value={"queue_id": "q1"})
        ) as enqueue:
            result = await webui.service.summarizer.submit_job(
                "report text", metadata={"source": {"session": "s1", "turn": 2}}
            )
        sid = (await webui.service.summarizer.status())["sessions"][0]["session_id"]
        assert result == {"session_id": sid, "queue_id": "q1"}
        enqueue.assert_awaited_once()
        args, kwargs = enqueue.call_args
        assert args == (sid, "report text")
        assert kwargs["reset_session"] is True
        assert kwargs["metadata"] == {"source": {"session": "s1", "turn": 2}}
        assert kwargs["inject_timestamp"] is False

    async def test_off_refuses(self, webui):
        with pytest.raises(ValueError, match="off"):
            await webui.service.summarizer.submit_job("x")

    async def test_busy_sessions_are_not_picked(self, webui):
        await _put_config(webui, enabled=True, session_count=2)
        first, second = [s["session_id"] for s in (await webui.service.summarizer.status())["sessions"]]
        (await webui.coordinator.session_manager.get_session_info(first)).is_processing = True
        assert await webui.coordinator.summarizer.pick_session() == second
        (await webui.coordinator.session_manager.get_session_info(second)).state = SessionState.ERROR
        assert await webui.coordinator.summarizer.pick_session() is None
        with pytest.raises(ValueError, match="free"):
            await webui.service.summarizer.submit_job("x")


class TestAnalyticsLine:
    async def test_usage_rows_carry_the_system_kind(self, webui):
        await _put_config(webui, enabled=True)
        sid = (await webui.service.summarizer.status())["sessions"][0]["session_id"]
        from backend.routers.analytics import build_router

        router = build_router(webui)
        endpoint = next(r for r in router.routes if r.path == "/api/analytics/usage")
        assert endpoint is not None
        rows = [{"session_id": sid}]
        enrich = None
        for cell in endpoint.endpoint.__wrapped__.__closure__ or ():
            if callable(cell.cell_contents) and getattr(cell.cell_contents, "__name__", "") == "_enrich_session_rows":
                enrich = cell.cell_contents
        assert enrich is not None
        await enrich(rows, webui)
        assert rows[0]["system_kind"] == SYSTEM_KIND and rows[0]["session_name"] == "Summarizer 1"


def test_is_system_accepts_objects_and_payloads():
    assert is_system({"system_kind": "summarizer"}) and not is_system({"system_kind": None})
    assert not is_system(None) and not is_system({})
    assert is_system(Mock(system_kind="summarizer")) and not is_system(Mock())


class TestUseHeadlines:
    """Issue #2732: the display setting is live, independent of the summarizer, and announced."""

    async def test_off_by_default_and_switch_is_live_and_announced(self, webui):
        svc = webui.service.summarizer
        assert (await svc.status())["use_headlines"] is False
        webui.events.clear()
        assert (await _put_config(webui, use_headlines=True)).status_code == 200
        assert (await svc.status())["use_headlines"] is True and svc.use_headlines
        assert (await svc.status())["enabled"] is False  # the summarizer itself stays off
        changed = [e for e in webui.events if e["type"] == "summary_headlines_changed"]
        assert [e["data"]["enabled"] for e in changed] == [True]
        await _put_config(webui, use_headlines=False)
        assert not svc.use_headlines and svc.headline_for("s", "r") is None

    async def test_a_stored_summary_is_announced_only_while_on_and_shown_with_the_summarizer_off(self, webui):
        svc = webui.service.summarizer
        row = {"job_id": "j1", "session_id": "s1", "result_id": "r1", "run": 1, "turn": 1, "ts": 1.0,
               "status": "done", "headline": "Summary", "changed": ["a"], "rule_headline": "Rule."}
        webui.events.clear()
        await svc.store.record(row)
        assert "summary_headline" not in _types(webui)
        await _put_config(webui, use_headlines=True)
        await svc.store.record({**row, "job_id": "j2", "result_id": "r2", "turn": 2, "ts": 2.0})
        [event] = [e for e in webui.events if e["type"] == "summary_headline"]
        assert event["data"]["turn"] == 2 and event["data"]["summary"]["text"] == "Summary"
        assert svc.headline_for("s1", "r2")["text"] == "Summary"

    async def test_non_boolean_value_is_refused(self, webui):
        assert (await _put_config(webui, use_headlines="yes")).status_code == 400
