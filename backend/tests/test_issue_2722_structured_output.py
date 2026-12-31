"""Issue #2722: structured output, tool-free sessions and the empty setting_sources meaning."""

import json
from datetime import UTC, datetime
from unittest.mock import AsyncMock, patch

import pytest
from claude_agent_sdk import ClaudeSDKClient, ResultMessage, SystemMessage

from backend.claude_sdk import ClaudeSDK
from backend.config_manager import AppConfig, FeaturesConfig
from backend.config_resolution import resolve_effective_config
from backend.models.messages import MessageRecord
from backend.output_schema import (
    output_format_for,
    structured_output_status,
    validate_output_schema,
)
from backend.profile_manager import ConfigProfile
from backend.relay.validation import validate_relay_config
from backend.session_config import CONFIG_FIELDS, SessionConfig
from backend.session_manager import SessionInfo, SessionState
from backend.template_manager import MinionTemplate

SCHEMA = {
    "type": "object",
    "properties": {"headline": {"type": "string"}, "count": {"type": "integer"}},
    "required": ["headline"],
}


def _make_sdk(tmp_path, **config) -> ClaudeSDK:
    return ClaudeSDK(
        session_id="s-2722", working_directory=str(tmp_path), config=SessionConfig(**config)
    )


def _options(tmp_path, **config):
    app_cfg = AppConfig(features=FeaturesConfig(block_cross_session_messaging=False))
    with patch("backend.config_manager.load_config", return_value=app_cfg):
        sdk = _make_sdk(tmp_path, **config)
        opts = sdk._get_sdk_options()
    sdk._cleanup_settings_temp_file()
    return opts


def _result(**kw) -> ResultMessage:
    base = dict(
        subtype="success", duration_ms=1, duration_api_ms=1, is_error=False,
        num_turns=1, session_id="s-2722", result="", total_cost_usd=0.0, usage={},
    )
    base.update(kw)
    return ResultMessage(**base)


class TestOutputSchemaValidation:
    def test_valid_schema_accepted(self):
        validate_output_schema(SCHEMA)
        validate_output_schema(None)

    @pytest.mark.parametrize("bad", [
        "not a dict", [], {"type": "array"}, {"properties": {}},
        {"type": "object", "properties": {"a": {"type": "nonsense"}}},
        {"type": "object", "required": "headline"},
    ])
    def test_invalid_schema_refused(self, bad):
        with pytest.raises(ValueError):
            validate_output_schema(bad)

    def test_oversized_schema_refused(self):
        big = {"type": "object", "description": "x" * 70_000}
        with pytest.raises(ValueError, match="larger"):
            validate_output_schema(big)

    def test_session_config_refuses_invalid_schema(self):
        with pytest.raises(ValueError):
            SessionConfig(output_schema={"type": "array"})

    def test_config_save_gate_refuses_invalid_schema(self):
        # the gate shared by session, template and profile writes
        validate_relay_config({"output_schema": SCHEMA}, "profile")
        with pytest.raises(ValueError):
            validate_relay_config({"output_schema": {"type": "string"}}, "template")

    def test_output_format_mapping(self):
        assert output_format_for(None) is None
        assert output_format_for(SCHEMA) == {"type": "json_schema", "schema": SCHEMA}


class TestSdkOptions:
    def test_new_settings_reach_the_sdk(self, tmp_path):
        opts = _options(tmp_path, output_schema=SCHEMA, disable_builtin_tools=True,
                        allowed_tools=["Read"])
        assert opts.output_format == {"type": "json_schema", "schema": SCHEMA}
        assert opts.tools == []
        assert opts.allowed_tools == ["Read"]  # separate setting, meaning unchanged

    def test_issue_2722_unused_settings_leave_options_as_before(self, tmp_path):
        """Regression: a session using none of the new settings gets today's options."""
        opts = _options(tmp_path, allowed_tools=["Read"])
        assert opts.tools is None
        assert opts.output_format is None
        assert opts.setting_sources == ["user", "project", "local"]
        assert opts.allowed_tools == ["Read"]

    @pytest.mark.parametrize("stored,expected", [
        (None, ["user", "project", "local"]),
        ([], []),
        (["project"], ["project"]),
    ])
    def test_setting_sources_meaning(self, tmp_path, stored, expected):
        assert _options(tmp_path, setting_sources=stored).setting_sources == expected

    def test_disable_builtin_tools_false_is_unset(self, tmp_path):
        assert _options(tmp_path, disable_builtin_tools=False).tools is None


class TestResolution:
    @staticmethod
    def _profile(pid, area, config):
        now = datetime.now(UTC)
        return ConfigProfile(profile_id=pid, name=pid, area=area, config=config,
                             created_at=now, updated_at=now)

    @staticmethod
    def _session(config=None):
        now = datetime.now(UTC)
        return SessionInfo(session_id="s", state=SessionState.CREATED, created_at=now,
                           updated_at=now, template_id="t", config=config or {})

    async def _resolve(self, profile_cfg, template_cfg, session_cfg):
        profiles = {
            "pf": self._profile("pf", "features", {k: v for k, v in profile_cfg.items()
                                                     if k == "output_schema"}),
            "pp": self._profile("pp", "permissions", {k: v for k, v in profile_cfg.items()
                                                        if k != "output_schema"}),
        }
        template = MinionTemplate(template_id="t", name="T", profile_ids={"features": "pf",
                                                                           "permissions": "pp"},
                                  config=template_cfg)
        tm = AsyncMock()
        tm.get_template = AsyncMock(return_value=template)
        pm = AsyncMock()
        pm.get_profile = AsyncMock(side_effect=lambda pid: profiles.get(pid))
        return await resolve_effective_config(self._session(session_cfg), tm, pm)

    async def test_profile_template_session_cascade(self):
        other = {"type": "object", "properties": {"x": {"type": "string"}}}
        third = {"type": "object", "properties": {"y": {"type": "string"}}}
        r = await self._resolve({"output_schema": SCHEMA, "disable_builtin_tools": True}, {}, {})
        assert r.output_schema == SCHEMA and r.disable_builtin_tools is True
        r = await self._resolve({"output_schema": SCHEMA}, {"output_schema": other}, {})
        assert r.output_schema == other
        r = await self._resolve({"output_schema": SCHEMA}, {"output_schema": other},
                                {"output_schema": third, "disable_builtin_tools": False})
        assert r.output_schema == third and r.disable_builtin_tools is False

    def test_fields_registered(self):
        assert {"output_schema", "disable_builtin_tools"} <= CONFIG_FIELDS


class TestResultRecord:
    def test_live_path_carries_structured_output(self, tmp_path):
        sdk = _make_sdk(tmp_path, output_schema=SCHEMA)
        converted = sdk._convert_sdk_message(_result(structured_output={"headline": "ok"}))
        assert converted["structured_output"] == {"headline": "ok"}
        assert converted["structured_output_status"] == "returned"

    def test_stored_path_carries_structured_output(self):
        record = MessageRecord.from_sdk_message(
            _result(structured_output={"headline": "ok", "count": 2}), session_id="s-2722"
        )
        assert record.metadata["structured_output"] == {"headline": "ok", "count": 2}
        # and it survives the jsonl round trip
        restored = MessageRecord.from_dict(json.loads(json.dumps(record.to_dict())))
        assert restored.metadata["structured_output"] == {"headline": "ok", "count": 2}

    def test_issue_2722_record_without_schema_is_unchanged(self, tmp_path):
        sdk = _make_sdk(tmp_path)
        converted = sdk._convert_sdk_message(_result(result="Done"))
        assert converted.get("structured_output") is None
        assert "structured_output_status" not in converted
        record = MessageRecord.from_sdk_message(_result(result="Done"), session_id="s-2722")
        assert "structured_output" not in record.metadata
        assert "structured_output_status" not in record.metadata

    @pytest.mark.parametrize("subtype,output,expected", [
        ("success", {"a": 1}, "returned"),
        ("error_max_structured_output_retries", None, "invalid"),
        ("success", None, "missing"),
    ])
    def test_status_reported_on_the_result(self, tmp_path, subtype, output, expected):
        assert structured_output_status(subtype, output) == expected
        sdk = _make_sdk(tmp_path, output_schema=SCHEMA)
        converted = sdk._convert_sdk_message(_result(subtype=subtype, structured_output=output))
        assert converted["structured_output_status"] == expected
        record = MessageRecord.from_sdk_message(
            _result(subtype=subtype, structured_output=output), session_id="s-2722"
        )
        assert record.metadata.get("structured_output") == output or output is None


class TestRealSdk:
    """The real SDK and its bundled CLI; no model call (the init frame and hooks need none)."""

    @staticmethod
    def _write_hook_settings(root, marker):
        settings = {"hooks": {"SessionStart": [{"hooks": [
            {"type": "command", "command": f"touch {marker}"}]}]}}
        (root / ".claude").mkdir(parents=True)
        (root / ".claude" / "settings.json").write_text(json.dumps(settings))

    async def _run(self, tmp_path, **config):
        project, home = tmp_path / "proj", tmp_path / "home"
        project.mkdir()
        self._write_hook_settings(project, tmp_path / "project_hook")
        self._write_hook_settings(home, tmp_path / "user_hook")
        app_cfg = AppConfig(features=FeaturesConfig(block_cross_session_messaging=False))
        with patch("backend.config_manager.load_config", return_value=app_cfg):
            sdk = ClaudeSDK(
                session_id="s-real", working_directory=str(project),
                config=SessionConfig(permission_mode="default", **config),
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
        return init

    async def test_tool_free_session_without_user_or_project_hooks(self, tmp_path):
        init = await self._run(
            tmp_path, disable_builtin_tools=True, setting_sources=[], output_schema=SCHEMA
        )
        assert init["tools"] == ["StructuredOutput"]
        assert not (tmp_path / "project_hook").exists()
        assert not (tmp_path / "user_hook").exists()

    async def test_default_sources_still_load_hooks(self, tmp_path):
        """Control: without the new settings the same files do run their hooks."""
        init = await self._run(tmp_path)
        assert "Bash" in init["tools"]
        assert (tmp_path / "project_hook").exists()
        assert (tmp_path / "user_hook").exists()


class TestTurnsApi:
    async def test_turn_carries_structured_output_of_its_result_record(self, tmp_path):
        from backend.tests.test_history_turns import Clock, build, result, turns, user

        c = Clock()
        res = result(1, c)
        res["metadata"]["structured_output"] = {"headline": "done", "count": 3}
        coordinator, _ = await build(tmp_path, [user(1, c), res, user(2, c), result(2, c)])
        newest, oldest = (await turns(coordinator, limit=10))["turns"]

        assert oldest["final_message"] is None
        assert oldest["structured_output"] == {
            "value": {"headline": "done", "count": 3}, "truncated": False
        }
        assert newest["structured_output"] is None

    async def test_oversized_structured_output_is_dropped_not_truncated(self, tmp_path):
        from backend.tests.test_history_turns import Clock, build, result, turns, user

        c = Clock()
        res = result(1, c)
        res["metadata"]["structured_output"] = {"blob": "x" * 300_000}
        coordinator, _ = await build(tmp_path, [user(1, c), res])
        turn = (await turns(coordinator))["turns"][0]

        assert turn["structured_output"] == {"value": None, "truncated": True}
