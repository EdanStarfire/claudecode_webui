"""Issue #2411: LiteLLM routing pins in the --settings payload, redaction, conflict detector."""

import json
import stat
from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest

from backend.claude_sdk import ClaudeSDK, _redact_options_for_log
from backend.config_manager import AppConfig, FeaturesConfig
from backend.message_pipeline import MessagePipeline
from backend.session_config import SessionConfig
from backend.session_launcher import SessionLauncher
from backend.settings_conflicts import (
    DOCKER_ANTHROPIC_BASE_URL,
    build_routing_pins,
    detect_routing_conflicts,
    format_conflicts,
)

VKEY = "sk-virtual-SECRET-1234567890"
BASE = "http://127.0.0.1:4000"


@pytest.fixture
def temp_dir(tmp_path):
    return str(tmp_path)


@pytest.fixture
def session_id():
    return "abcd1234-0000-0000-0000-000000002411"


def _sdk(temp_dir, session_id, **kw):
    return ClaudeSDK(
        session_id=session_id, working_directory=temp_dir, config=SessionConfig(), **kw
    )


def _options(sdk):
    with patch(
        "backend.config_manager.load_config",
        return_value=AppConfig(features=FeaturesConfig(block_cross_session_messaging=False)),
    ):
        return sdk._get_sdk_options()


def _payload(opts):
    return json.loads(Path(opts.settings).read_text())


def test_pins_non_docker():
    pins = build_routing_pins(docker=False, base_url=BASE, virtual_key=VKEY)
    assert pins == {
        "env": {
            "ANTHROPIC_BASE_URL": BASE,
            "ANTHROPIC_API_KEY": VKEY,
            "ANTHROPIC_AUTH_TOKEN": "",
            "CLAUDE_CODE_ATTRIBUTION_HEADER": "0",
        },
        "apiKeyHelper": "",
    }


def test_pins_docker_carry_no_key():
    pins = build_routing_pins(docker=True)
    assert pins["env"] == {
        "ANTHROPIC_BASE_URL": DOCKER_ANTHROPIC_BASE_URL,
        "ANTHROPIC_AUTH_TOKEN": "",
    }
    assert pins["apiKeyHelper"] == ""
    assert "ANTHROPIC_API_KEY" not in json.dumps(pins)


def test_payload_contains_pins_and_merges_with_hooks(temp_dir, session_id):
    hooks = {"hooks": {"Stop": []}}
    sdk = _sdk(
        temp_dir, session_id, hooks_settings=hooks,
        routing_settings=build_routing_pins(docker=False, base_url=BASE, virtual_key=VKEY),
    )
    opts = _options(sdk)
    payload = _payload(opts)
    assert payload["hooks"] == hooks["hooks"]
    assert payload["apiKeyHelper"] == ""
    assert payload["env"]["ANTHROPIC_BASE_URL"] == BASE
    assert payload["env"]["ANTHROPIC_API_KEY"] == VKEY
    assert payload["env"]["ANTHROPIC_AUTH_TOKEN"] == ""
    sdk._cleanup_settings_temp_file()


def test_docker_payload_has_no_key(temp_dir, session_id):
    sdk = _sdk(temp_dir, session_id, routing_settings=build_routing_pins(docker=True))
    opts = _options(sdk)
    raw = Path(opts.settings).read_text()
    assert VKEY not in raw and "ANTHROPIC_API_KEY" not in raw
    assert json.loads(raw)["env"]["ANTHROPIC_BASE_URL"] == DOCKER_ANTHROPIC_BASE_URL
    sdk._cleanup_settings_temp_file()


def test_direct_session_has_no_pins(temp_dir, session_id):
    sdk = _sdk(temp_dir, session_id)
    opts = _options(sdk)
    assert opts.settings is None


def test_temp_file_is_0600_and_cleaned(temp_dir, session_id):
    sdk = _sdk(
        temp_dir, session_id,
        routing_settings=build_routing_pins(docker=False, base_url=BASE, virtual_key=VKEY),
    )
    opts = _options(sdk)
    path = Path(opts.settings)
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    sdk._cleanup_settings_temp_file()
    assert not path.exists()


def test_key_never_in_debug_dump(temp_dir, session_id):
    sdk = _sdk(
        temp_dir, session_id,
        extra_env={"ANTHROPIC_API_KEY": VKEY, "MY_SECRET_THING": "extra-secret-value-9"},
        routing_settings=build_routing_pins(docker=False, base_url=BASE, virtual_key=VKEY),
    )
    with patch("backend.claude_sdk.sdk_logger") as fake_logger:
        opts = _options(sdk)
    text = "\n".join(
        str(c.args[0]) for m in ("debug", "info", "warning") for c in getattr(fake_logger, m).call_args_list
    )
    assert "ClaudeAgentOptions" in text
    assert VKEY not in text
    assert "extra-secret-value-9" not in text
    assert "***" in text
    sdk._cleanup_settings_temp_file()
    assert opts is not None


def test_redact_options_masks_nested_and_literal():
    out = _redact_options_for_log(
        {"env": {"ANTHROPIC_API_KEY": VKEY, "HOME": "/h"}, "x": [{"token": "t1"}]}
    )
    assert out["env"] == {"ANTHROPIC_API_KEY": "***", "HOME": "/h"}
    assert out["x"] == [{"token": "***"}]


def _write(path: Path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(data if isinstance(data, str) else json.dumps(data))


def test_detector_layers_and_no_values(tmp_path):
    cfg = tmp_path / "cfg"
    proj = tmp_path / "proj"
    managed = tmp_path / "managed"
    _write(cfg / "settings.json", {"env": {"ANTHROPIC_BASE_URL": "http://leak-user"}})
    _write(proj / ".claude/settings.json", {"apiKeyHelper": "/bin/leak-helper"})
    _write(proj / ".claude/settings.local.json", {"env": {"ANTHROPIC_AUTH_TOKEN": "leak-tok"}})
    _write(managed / "managed-settings.json", {"env": {"ANTHROPIC_API_KEY": "leak-managed"}})
    _write(managed / "managed-settings.d/10.json", {"env": {"ANTHROPIC_BASE_URL": "x"}})
    found = detect_routing_conflicts(proj, config_dir=cfg, managed_paths=[managed])
    assert {(c.layer, c.key) for c in found} == {
        ("user", "env.ANTHROPIC_BASE_URL"),
        ("project", "apiKeyHelper"),
        ("local", "env.ANTHROPIC_AUTH_TOKEN"),
        ("managed", "env.ANTHROPIC_API_KEY"),
        ("managed", "env.ANTHROPIC_BASE_URL"),
    }
    rendered = format_conflicts(found) + repr(found)
    assert "leak" not in rendered


def test_detector_tolerates_bad_input(tmp_path):
    cfg = tmp_path / "cfg"
    _write(cfg / "settings.json", "{not json")
    _write(tmp_path / "p/.claude/settings.json", "[1,2]")
    managed = tmp_path / "managed"
    _write(managed / "managed-settings.json", '{"env": "oops"}')
    assert detect_routing_conflicts(
        tmp_path / "p", config_dir=cfg, managed_paths=[managed, tmp_path / "missing"]
    ) == []
    assert detect_routing_conflicts(None, config_dir=tmp_path / "nope", managed_paths=[]) == []


def test_detector_never_raises_on_unreadable(tmp_path):
    with patch.object(Path, "is_file", side_effect=PermissionError("denied")):
        assert detect_routing_conflicts(tmp_path, config_dir=tmp_path, managed_paths=[]) == []
    with patch("backend.settings_conflicts._managed_files", side_effect=RuntimeError("boom")):
        assert detect_routing_conflicts(tmp_path, config_dir=tmp_path) == []


def test_launcher_reports_managed_only(tmp_path):
    managed = tmp_path / "managed"
    _write(managed / "managed-settings.json", {"env": {"ANTHROPIC_BASE_URL": "http://m"}})
    cfg = tmp_path / "cfg"
    _write(cfg / "settings.json", {"apiKeyHelper": "/x"})
    with patch.dict("os.environ", {"CLAUDE_CONFIG_DIR": str(cfg)}), patch(
        "backend.settings_conflicts.default_managed_dirs", return_value=[managed]
    ):
        result = SessionLauncher._report_routing_conflicts("sid", str(tmp_path / "wd"))
    assert [(c.layer, c.key) for c in result] == [("managed", "env.ANTHROPIC_BASE_URL")]


@pytest.mark.asyncio
async def test_pipeline_routing_conflict_message():
    from backend.settings_conflicts import Conflict

    pipe = object.__new__(MessagePipeline)
    stored = []
    pipe._store_processed_message = AsyncMock(side_effect=lambda sid, m: stored.append(m))
    delivered = AsyncMock()
    pipe.create_message_callback = lambda sid: delivered
    await pipe.send_routing_conflict_message(
        "sid", [Conflict("managed", "/etc/claude-code/managed-settings.json", "env.ANTHROPIC_BASE_URL")]
    )
    msg = stored[0]
    assert msg["subtype"] == "routing_conflict" and msg["type"] == "system"
    assert "env.ANTHROPIC_BASE_URL" in msg["content"]
    delivered.assert_awaited_once()


@pytest.mark.asyncio
async def test_disconnect_and_option_failure_remove_key_file(temp_dir, session_id):
    sdk = _sdk(
        temp_dir, session_id,
        routing_settings=build_routing_pins(docker=False, base_url=BASE, virtual_key=VKEY),
    )
    path = Path(_options(sdk).settings)
    assert path.exists()
    await sdk.disconnect()
    assert not path.exists()

    sdk2 = _sdk(
        temp_dir, session_id,
        routing_settings=build_routing_pins(docker=False, base_url=BASE, virtual_key=VKEY),
    )
    with patch("backend.claude_sdk.ClaudeAgentOptions", side_effect=RuntimeError("x")):
        with pytest.raises(RuntimeError):
            _options(sdk2)
    assert sdk2._settings_temp_file is None


def test_launcher_docker_skips_host_managed(tmp_path):
    managed = tmp_path / "managed"
    _write(managed / "managed-settings.json", {"env": {"ANTHROPIC_BASE_URL": "http://m"}})
    with patch("backend.settings_conflicts.default_managed_dirs", return_value=[managed]):
        assert SessionLauncher._report_routing_conflicts("sid", str(tmp_path), docker=True) == []
