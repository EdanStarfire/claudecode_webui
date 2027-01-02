"""Issue #2417 — CLAUDE_CODE_MAX_CONTEXT_TOKENS derivation for LiteLLM-routed sessions."""

import json
import logging
import mmap
import sys
import tempfile
import types
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import claude_agent_sdk
import pytest

from backend.litellm_proxy_manager import LiteLLMProxyManager, compute_max_context_tokens
from backend.provider_catalog import CatalogModelEntry, ProviderCatalogManager
from backend.session_launcher import (
    DISABLE_1M_CONTEXT_ENV,
    MAX_CONTEXT_TOKENS_ENV,
    _resolve_max_context_tokens,
)


@pytest.mark.parametrize(
    "values,expected",
    [
        ([], None),
        ([None, None], None),
        ([64000], 64000),
        ([99999], 99999),
        ([400000], 400000),
        ([1000000], 1000000),
        ([1048576], 1048576),
        ([200000, 8192], 8192),
        ([200000, None, 128000], 128000),
        ([200000], 200000),
        ([1000000, 200000], 200000),
    ],
)
def test_compute_max_context_tokens(values, expected):
    assert compute_max_context_tokens(values) == expected


def test_catalog_model_roundtrip_context_window():
    m = CatalogModelEntry.from_dict({"id": "a", "litellm_model": "x/y", "context_window": 200000})
    assert m.context_window == 200000
    assert m.to_dict()["context_window"] == 200000
    plain = CatalogModelEntry.from_dict({"id": "a", "litellm_model": "x/y"})
    assert plain.context_window is None
    assert "context_window" not in plain.to_dict()


def _entry(cw):
    model = {"id": "m", "litellm_model": "openai/my-custom", "drop_params": False}
    if cw is not None:
        model["context_window"] = cw
    return {"id": "c", "provider_type": "openai", "litellm_params_template": {}, "models": [model]}


@pytest.mark.parametrize("bad", [999, 0, -5, "200000", 1.5, True])
def test_validate_entry_rejects_bad_context_window(bad):
    mgr = ProviderCatalogManager.__new__(ProviderCatalogManager)
    with pytest.raises(ValueError, match="context_window"):
        mgr._validate_entry(_entry(bad))


def test_validate_entry_accepts_good_or_missing_context_window():
    mgr = ProviderCatalogManager.__new__(ProviderCatalogManager)
    mgr._validate_entry(_entry(200000))
    mgr._validate_entry(_entry(None))


def _proxy(entries):
    cm = MagicMock()
    cm.list_entries = AsyncMock(return_value=entries)
    cm.resolve_params = AsyncMock(return_value={})
    return LiteLLMProxyManager(cm, MagicMock(), 4000)


@pytest.mark.asyncio
async def test_catalog_field_wins_over_litellm(monkeypatch):
    pm = _proxy([_entry(150000)])
    fake = types.SimpleNamespace(get_model_info=MagicMock(return_value={"max_input_tokens": 1}))
    monkeypatch.setitem(sys.modules, "litellm", fake)
    assert await pm.get_model_context_window("c--m") == 150000
    fake.get_model_info.assert_not_called()


@pytest.mark.asyncio
async def test_falls_back_to_litellm_then_none(monkeypatch):
    pm = _proxy([_entry(None)])
    fake = types.SimpleNamespace(get_model_info=MagicMock(return_value={"max_input_tokens": 128000}))
    monkeypatch.setitem(sys.modules, "litellm", fake)
    assert await pm.get_model_context_window("c--m") == 128000
    fake.get_model_info.side_effect = Exception("not mapped")
    assert await pm.get_model_context_window("c--m") is None
    assert await pm.get_model_context_window("c--unknown") is None


@pytest.mark.asyncio
async def test_model_list_carries_model_info():
    pm = _proxy([_entry(150000)])
    ml = await pm._build_model_list()
    assert ml[0]["model_info"] == {"max_input_tokens": 150000}
    pm = _proxy([_entry(None)])
    assert "model_info" not in (await pm._build_model_list())[0]


def _mgr_windows(windows):
    m = MagicMock()
    m.get_model_context_window = AsyncMock(side_effect=lambda a: windows.get(a))
    return m


@pytest.mark.asyncio
async def test_resolver_single_and_tier_min():
    assert await _resolve_max_context_tokens(_mgr_windows({"a": 200000}), ["a"], "s") == 200000
    m = _mgr_windows({"a": 200000, "b": 128000, "c": None})
    assert await _resolve_max_context_tokens(m, ["a", "b", "c"], "s") == 128000


@pytest.mark.asyncio
async def test_resolver_small_model_emits_without_warning(caplog):
    m = _mgr_windows({"a": 200000, "b": 8192})
    with caplog.at_level(logging.INFO):
        assert await _resolve_max_context_tokens(m, ["a", "b"], "s") == 8192
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]
    assert any(
        "CLAUDE_CODE_MAX_CONTEXT_TOKENS=8192" in r.getMessage() for r in caplog.records
    )


@pytest.mark.asyncio
async def test_resolver_unknown_emits_nothing_and_1m_emits():
    assert await _resolve_max_context_tokens(_mgr_windows({}), ["a"], "s") is None
    assert await _resolve_max_context_tokens(_mgr_windows({"a": 1048576}), ["a"], "s") == 1048576


# ── Launcher integration ──────────────────────────────────────────────────────

from backend.session_config import SessionConfig  # noqa: E402
from backend.session_coordinator import SessionCoordinator  # noqa: E402
from backend.tests.test_session_provider_routing import (  # noqa: E402,F401
    _create_session,
    _make_proxy_manager,
    _make_sdk_factory,
    _tier_config,
)

_KEY = "CLAUDE_CODE_MAX_CONTEXT_TOKENS"
_AUTO = "CLAUDE_CODE_AUTO_COMPACT_WINDOW"
_NO_1M = "CLAUDE_CODE_DISABLE_1M_CONTEXT"


@pytest.fixture
async def coordinator():
    with tempfile.TemporaryDirectory() as tmp:
        coord = SessionCoordinator(Path(tmp))
        await coord.initialize()
        yield coord
        await coord.cleanup()


def _proxy_with_windows(windows):
    p = _make_proxy_manager()
    p.list_model_aliases = AsyncMock(return_value=set())
    p.get_model_context_window = AsyncMock(side_effect=lambda a: windows.get(a))
    return p


async def _launch(coordinator, config, windows):
    coordinator.litellm_proxy_manager = _proxy_with_windows(windows)
    session_id = await _create_session(coordinator, config)
    factory, _ = _make_sdk_factory()
    coordinator.set_sdk_factory(factory)
    await coordinator.start_session(session_id)
    return factory.call_args.kwargs.get("extra_env") or {}


def _docker_env(env):
    return json.loads(env["CLAUDE_DOCKER_EXTRA_ENV"])


@pytest.mark.asyncio
@pytest.mark.parametrize("window", [64000, 200000, 1000000])
async def test_launcher_single_non_docker_emits(coordinator, window):
    cfg = SessionConfig(provider_catalog_id="bedrock", provider_model_id="m")
    env = await _launch(coordinator, cfg, {"bedrock--m": window})
    assert env[_KEY] == str(window)
    assert _AUTO not in env


@pytest.mark.asyncio
async def test_launcher_single_non_docker_unknown_disables_1m(coordinator):
    # Issue #2763: CLI >= 2.1.323 assumes 1M for an unknown window; keep the 200k assumption.
    cfg = SessionConfig(provider_catalog_id="bedrock", provider_model_id="m")
    env = await _launch(coordinator, cfg, {})
    assert env[_NO_1M] == "1"
    assert _KEY not in env and _AUTO not in env


@pytest.mark.asyncio
async def test_launcher_known_window_does_not_disable_1m(coordinator):
    cfg = SessionConfig(provider_catalog_id="bedrock", provider_model_id="m")
    env = await _launch(coordinator, cfg, {"bedrock--m": 1000000})
    assert _NO_1M not in env


@pytest.mark.asyncio
async def test_launcher_docker_unknown_disables_1m_in_container_env(coordinator):
    cfg = SessionConfig(
        provider_catalog_id="bedrock", provider_model_id="m",
        docker_enabled=True, cli_path="/usr/bin/claude",
    )
    env = await _launch(coordinator, cfg, {})
    assert _docker_env(env)[_NO_1M] == "1"
    assert _KEY not in _docker_env(env)
    assert _NO_1M not in env


@pytest.mark.asyncio
async def test_launcher_user_disable_1m_value_wins(coordinator):
    cfg = SessionConfig(
        provider_catalog_id="bedrock", provider_model_id="m", extra_env={_NO_1M: "0"}
    )
    env = await _launch(coordinator, cfg, {})
    assert env[_NO_1M] == "0"


@pytest.mark.asyncio
async def test_launcher_non_routed_session_does_not_disable_1m(coordinator):
    env = await _launch(coordinator, SessionConfig(), {})
    assert _NO_1M not in env


@pytest.mark.asyncio
async def test_launcher_extra_env_wins(coordinator):
    cfg = SessionConfig(
        provider_catalog_id="bedrock", provider_model_id="m", extra_env={_KEY: "300000"}
    )
    env = await _launch(coordinator, cfg, {"bedrock--m": 200000})
    assert env[_KEY] == "300000"


@pytest.mark.asyncio
async def test_launcher_user_auto_compact_passes_through_and_ours_still_emitted(coordinator):
    cfg = SessionConfig(
        provider_catalog_id="bedrock", provider_model_id="m", extra_env={_AUTO: "150k"}
    )
    env = await _launch(coordinator, cfg, {"bedrock--m": 1000000})
    assert env[_AUTO] == "150k"
    assert env[_KEY] == "1000000"


@pytest.mark.asyncio
async def test_launcher_non_litellm_session_untouched(coordinator):
    env = await _launch(coordinator, SessionConfig(), {})
    assert _KEY not in env and _AUTO not in env
    assert "CLAUDE_DOCKER_EXTRA_ENV" not in env


@pytest.mark.asyncio
async def test_launcher_non_routed_docker_untouched(coordinator):
    cfg = SessionConfig(docker_enabled=True, cli_path="/usr/bin/claude")
    env = await _launch(coordinator, cfg, {})
    extra = json.loads(env.get("CLAUDE_DOCKER_EXTRA_ENV", "{}"))
    assert _KEY not in env and _KEY not in extra and _AUTO not in extra


@pytest.mark.asyncio
async def test_launcher_docker_single_emits_in_container_env(coordinator):
    cfg = SessionConfig(
        provider_catalog_id="bedrock", provider_model_id="m",
        docker_enabled=True, cli_path="/usr/bin/claude",
    )
    env = await _launch(coordinator, cfg, {"bedrock--m": 1000000})
    assert _docker_env(env)[_KEY] == "1000000"
    assert _AUTO not in _docker_env(env)
    assert _KEY not in env


@pytest.mark.asyncio
async def test_launcher_docker_tier_uses_min(coordinator):
    windows = {
        "bedrock--haiku-fast": 200000,
        "bedrock--sonnet-balanced": 128000,
        "bedrock--opus-power": None,
    }
    env = await _launch(coordinator, _tier_config(True), windows)
    assert _docker_env(env)[_KEY] == "128000"
    assert _AUTO not in _docker_env(env)


@pytest.mark.asyncio
async def test_launcher_docker_tier_small_model_is_the_minimum(coordinator):
    windows = {"bedrock--haiku-fast": 8192, "bedrock--sonnet-balanced": 200000}
    env = await _launch(coordinator, _tier_config(True), windows)
    assert _docker_env(env)[_KEY] == "8192"


@pytest.mark.asyncio
async def test_launcher_docker_user_extra_env_wins(coordinator, monkeypatch):
    # The real resolver seeds CLAUDE_DOCKER_EXTRA_ENV from the user's extra_env; mirror it.
    def fake_resolve(**kw):
        extra = kw.get("extra_env")
        return "/usr/bin/claude", ({"CLAUDE_DOCKER_EXTRA_ENV": json.dumps(extra)} if extra else {})

    monkeypatch.setattr("backend.docker_utils.resolve_docker_cli_path", fake_resolve)
    cfg = SessionConfig(
        provider_catalog_id="bedrock", provider_model_id="m", docker_enabled=True,
        docker_proxy_enabled=False, extra_env={_KEY: "300000"},
    )
    env = await _launch(coordinator, cfg, {"bedrock--m": 200000})
    assert _docker_env(env)[_KEY] == "300000"


@pytest.mark.asyncio
async def test_launcher_non_docker_tier_uses_default_tier_only(coordinator):
    windows = {"bedrock--sonnet-balanced": 200000, "bedrock--haiku-fast": 8192}
    env = await _launch(coordinator, _tier_config(False), windows)
    assert env[_KEY] == "200000"


# ── Guard: the bundled CLI must still read the variable ─────────────────────

_BUNDLED_CLI = Path(claude_agent_sdk.__file__).parent / "_bundled" / "claude"


def _binary_contains(path: Path, needle: bytes) -> bool:
    with path.open("rb") as fh, mmap.mmap(fh.fileno(), 0, access=mmap.ACCESS_READ) as mm:
        return mm.find(needle) != -1


def test_env_constant_matches_cli_variable():
    assert MAX_CONTEXT_TOKENS_ENV == "CLAUDE_CODE_MAX_CONTEXT_TOKENS"
    assert DISABLE_1M_CONTEXT_ENV == "CLAUDE_CODE_DISABLE_1M_CONTEXT"


def test_bundled_cli_still_reads_max_context_tokens_variable():
    """Guard (issue #2417): fails when a CLI upgrade drops/renames the variable.

    Without it the launcher's env var is silently inert and routed sessions compact at the
    CLI's 200k default again. See CLAUDE.md "Auditing Future SDK Versions" for the checks.
    """
    if not _BUNDLED_CLI.exists():
        pytest.skip("bundled claude binary not present")
    assert _binary_contains(_BUNDLED_CLI, MAX_CONTEXT_TOKENS_ENV.encode()), (
        f"{MAX_CONTEXT_TOKENS_ENV} not found in the bundled CLI ({_BUNDLED_CLI}). The CLI "
        "renamed or removed the variable that sets the window of unrecognised models; routed "
        "sessions fall back to 200k. Follow the CLAUDE.md SDK upgrade audit."
    )


def test_bundled_cli_still_reads_disable_1m_context_variable():
    """Guard (issue #2763): the unknown-window fallback relies on this variable."""
    if not _BUNDLED_CLI.exists():
        pytest.skip("bundled claude binary not present")
    assert _binary_contains(_BUNDLED_CLI, DISABLE_1M_CONTEXT_ENV.encode())


def test_max_context_tokens_guard_is_not_vacuous():
    if not _BUNDLED_CLI.exists():
        pytest.skip("bundled claude binary not present")
    assert not _binary_contains(_BUNDLED_CLI, b"CLAUDE_CODE_NO_SUCH_VARIABLE_2417_ZZZ")
