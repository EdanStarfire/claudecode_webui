"""Issue #2410: routed Docker sessions must not keep another model's thinking blocks.

Docker + LiteLLM sessions launch the CLI with CLAUDE_CODE_RUSTLING_PIXEL=none and the catalog
alias as the model; the live provider-model switch also tells the CLI (sdk.set_model).
"""

from __future__ import annotations

import json
import mmap
import re
import subprocess
import tempfile
from pathlib import Path
from unittest.mock import AsyncMock

import claude_agent_sdk
import pytest

from backend.session_config import SessionConfig
from backend.session_coordinator import SessionCoordinator
from backend.session_launcher import FOREIGN_THINKING_ENV
from backend.tests.test_docker_proxy_addon_1469 import (
    ROUTING_WITH_TIERS,
    _flow,
    _make_addon,
)
from backend.tests.test_issue_2333_provider_model_switch import (
    DOCKER,
    SINGLE,
    make_proxy,
    make_sdk,
    make_session,
    session,
)
from backend.tests.test_max_context_tokens_2417 import _launch, _tier_config

_KEY = "CLAUDE_CODE_RUSTLING_PIXEL"
_REPO = Path(__file__).resolve().parents[2]
_BUNDLED_CLI = Path(claude_agent_sdk.__file__).parent / "_bundled" / "claude"


@pytest.fixture
async def coordinator():
    with tempfile.TemporaryDirectory() as tmp:
        coord = SessionCoordinator(Path(tmp))
        await coord.initialize()
        yield coord
        await coord.cleanup()


def _container_env(env: dict) -> dict:
    return json.loads(env["CLAUDE_DOCKER_EXTRA_ENV"])


def _single_docker(**extra):
    return SessionConfig(
        provider_catalog_id="bedrock", provider_model_id="m",
        docker_enabled=True, cli_path="/usr/bin/claude", **extra,
    )


# ── Launcher ────────────────────────────────────────────────────────────────


def test_env_constant_matches_cli_variable():
    assert FOREIGN_THINKING_ENV == _KEY


@pytest.mark.asyncio
async def test_docker_single_sets_env_and_alias_model(coordinator):
    env = await _launch(coordinator, _single_docker(), {})
    assert _container_env(env)[_KEY] == "none"
    assert _KEY not in env  # wrapper process env untouched; only the container gets it
    info = list(coordinator.session_manager._active_sessions.values())[0]
    assert not info.config.get("model")  # never written to the stored config


@pytest.mark.asyncio
async def test_docker_single_sdk_model_is_alias(coordinator):
    from backend.tests.test_max_context_tokens_2417 import _proxy_with_windows
    from backend.tests.test_session_provider_routing import _create_session, _make_sdk_factory

    coordinator.litellm_proxy_manager = _proxy_with_windows({})
    sid = await _create_session(coordinator, _single_docker())
    factory, _ = _make_sdk_factory()
    coordinator.set_sdk_factory(factory)
    await coordinator.start_session(sid)
    assert factory.call_args.kwargs["config"].model == "bedrock--m"
    assert coordinator.session_manager._active_sessions[sid].config.get("model") in (None, "")


@pytest.mark.asyncio
async def test_docker_tier_model_alias_passthrough_and_env(coordinator):
    from backend.tests.test_max_context_tokens_2417 import _proxy_with_windows
    from backend.tests.test_session_provider_routing import _create_session, _make_sdk_factory

    proxy = _proxy_with_windows({})
    coordinator.litellm_proxy_manager = proxy
    sid = await _create_session(coordinator, _tier_config(True))
    factory, _ = _make_sdk_factory()
    coordinator.set_sdk_factory(factory)
    await coordinator.start_session(sid)
    assert factory.call_args.kwargs["config"].model == "bedrock--sonnet-balanced"
    kw = proxy.register_session_routing.call_args.kwargs
    assert kw["model_map"]["default"] == "bedrock--sonnet-balanced"
    assert kw["passthrough_models"] == ["bedrock--sonnet-balanced"]
    env = factory.call_args.kwargs.get("extra_env") or {}
    assert _container_env(env)[_KEY] == "none"
    assert coordinator.session_manager._active_sessions[sid].config.get("model") in (None, "")


@pytest.mark.asyncio
async def test_docker_tier_passthrough_keeps_classifier_alias(coordinator):
    cfg = _tier_config(True).model_copy(update={"auto_mode_classifier_model": "bedrock--clf"})
    from backend.tests.test_max_context_tokens_2417 import _proxy_with_windows
    from backend.tests.test_session_provider_routing import _create_session, _make_sdk_factory

    proxy = _proxy_with_windows({})
    proxy.list_model_aliases = AsyncMock(return_value={"bedrock--clf"})
    coordinator.litellm_proxy_manager = proxy
    sid = await _create_session(coordinator, cfg)
    factory, _ = _make_sdk_factory()
    coordinator.set_sdk_factory(factory)
    await coordinator.start_session(sid)
    kw = proxy.register_session_routing.call_args.kwargs
    assert kw["passthrough_models"] == ["bedrock--clf", "bedrock--sonnet-balanced"]


@pytest.mark.asyncio
@pytest.mark.parametrize("user_env", [{_KEY: "all"}, {"OTHER": "1"}])
async def test_user_extra_env_wins_on_docker(coordinator, monkeypatch, user_env):
    """The real resolver seeds CLAUDE_DOCKER_EXTRA_ENV from user extra_env (fake mirrors it)."""

    def fake_resolve(**kw):
        extra = kw.get("extra_env")
        env = {"CLAUDE_DOCKER_EXTRA_ENV": json.dumps(extra)} if extra else {}
        return "/usr/bin/claude", env

    monkeypatch.setattr("backend.docker_utils.resolve_docker_cli_path", fake_resolve)
    cfg = SessionConfig(
        provider_catalog_id="bedrock", provider_model_id="m", docker_enabled=True,
        docker_proxy_enabled=False, extra_env=user_env,
    )
    container = _container_env(await _launch(coordinator, cfg, {}))
    assert container[_KEY] == user_env.get(_KEY, "none")
    assert container.get("OTHER") == user_env.get("OTHER")


@pytest.mark.asyncio
@pytest.mark.parametrize("tier", [False, True])
async def test_non_docker_routed_gets_no_env_var(coordinator, tier):
    cfg = (
        _tier_config(False) if tier
        else SessionConfig(provider_catalog_id="bedrock", provider_model_id="m")
    )
    env = await _launch(coordinator, cfg, {})
    assert _KEY not in env
    assert "CLAUDE_DOCKER_EXTRA_ENV" not in env


@pytest.mark.asyncio
async def test_non_routed_docker_session_untouched(coordinator):
    env = await _launch(
        coordinator, SessionConfig(docker_enabled=True, cli_path="/usr/bin/claude"), {}
    )
    assert _KEY not in env
    assert _KEY not in json.loads(env.get("CLAUDE_DOCKER_EXTRA_ENV", "{}"))


@pytest.mark.asyncio
async def test_non_routed_non_docker_untouched(coordinator):
    env = await _launch(coordinator, SessionConfig(), {})
    assert _KEY not in env


# ── Addon: tier-mode passthrough of the CLI's own alias ─────────────────────


def test_tier_alias_with_tier_word_is_passed_through_not_misrouted():
    alias = "bedrock--claude-opus-4"  # default tier is sonnet; \bopus\b would misroute
    addon = _make_addon(routing={**ROUTING_WITH_TIERS, "passthrough_models": [alias]})
    f = _flow(body_dict={"model": alias}, metadata={"routed_via_litellm": True})
    addon._rewrite_model_in_body(f)
    assert json.loads(f.request.content)["model"] == alias
    assert "model_rewrite" not in f.metadata


def test_tier_claude_named_request_still_tier_routed():
    addon = _make_addon(
        routing={**ROUTING_WITH_TIERS, "passthrough_models": ["bedrock--sonnet-balanced"]}
    )
    f = _flow(body_dict={"model": "claude-haiku-4-5"}, metadata={"routed_via_litellm": True})
    addon._rewrite_model_in_body(f)
    assert json.loads(f.request.content)["model"] == "bedrock--haiku-fast"


# ── Live switch (Docker) ────────────────────────────────────────────────────


def _models(sdk):
    return [c.args[0] for c in sdk.set_model.await_args_list]


@pytest.mark.asyncio
async def test_docker_live_switch_sequence_calls_set_model(coordinator):
    proxy = make_proxy()
    coordinator.litellm_proxy_manager = proxy
    sid, sdk = await make_session(coordinator, SessionConfig(**DOCKER))
    for cat in ("catB", "catA", "catB"):
        res = await coordinator.set_provider_model(sid, cat, "m1")
        assert res["applied"] is True
        assert proxy.get_session_routing(sid)["default_model"] == f"{cat}--m1"
    assert _models(sdk) == ["catB--m1", "catA--m1", "catB--m1"]
    assert not session(coordinator, sid).config.get("model")
    assert session(coordinator, sid).current_model == "catB--m1"


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["raises", "false", "timeout"])
async def test_docker_set_model_failure_restores_routing(coordinator, mode, monkeypatch):
    proxy = make_proxy()
    coordinator.litellm_proxy_manager = proxy
    sdk = make_sdk(set_model_result=False if mode == "false" else True)
    sid, _ = await make_session(coordinator, SessionConfig(**DOCKER), sdk=sdk)
    if mode == "raises":
        sdk.set_model.side_effect = RuntimeError("boom")
    if mode == "timeout":
        monkeypatch.setattr("backend.provider_model_switch.PROVIDER_SWITCH_TIMEOUT_SECONDS", 0.01)

        async def hang(_alias):
            import asyncio

            await asyncio.sleep(5)

        sdk.set_model.side_effect = hang
    before_version = proxy.get_session_routing(sid)["version"]
    with pytest.raises(ValueError):
        await coordinator.set_provider_model(sid, "catB", "m1")
    routing = proxy.get_session_routing(sid)
    assert routing["default_model"] == "catA--m1"
    assert routing["version"] > before_version
    cfg = session(coordinator, sid).config
    assert cfg["provider_catalog_id"] == "catA" and not cfg.get("model")
    assert coordinator._launch_snapshots[sid].live_alias == "catA--m1"
    # a lost acknowledgement may still have applied the switch: the CLI is set back (best effort)
    assert _models(sdk) == (["catB--m1"] if mode == "false" else ["catB--m1", "catA--m1"])


@pytest.mark.asyncio
async def test_docker_cancelled_switch_restores_routing(coordinator):
    import asyncio

    proxy = make_proxy()
    coordinator.litellm_proxy_manager = proxy
    sdk = make_sdk()
    sid, _ = await make_session(coordinator, SessionConfig(**DOCKER), sdk=sdk)
    started = asyncio.Event()

    async def hang(_alias):
        started.set()
        await asyncio.sleep(30)

    sdk.set_model.side_effect = hang
    task = asyncio.create_task(coordinator.set_provider_model(sid, "catB", "m1"))
    await started.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert proxy.get_session_routing(sid)["default_model"] == "catA--m1"


@pytest.mark.asyncio
async def test_docker_persist_failure_rolls_back_routing_and_cli_model(coordinator):
    proxy = make_proxy()
    coordinator.litellm_proxy_manager = proxy
    sid, sdk = await make_session(coordinator, SessionConfig(**DOCKER))
    coordinator.session_manager.update_provider_model = AsyncMock(return_value=False)
    with pytest.raises(ValueError, match="not applied"):
        await coordinator.set_provider_model(sid, "catB", "m1")
    assert _models(sdk) == ["catB--m1", "catA--m1"]
    assert proxy.get_session_routing(sid)["default_model"] == "catA--m1"


@pytest.mark.asyncio
async def test_non_docker_switch_unchanged(coordinator):
    coordinator.litellm_proxy_manager = make_proxy()
    sid, sdk = await make_session(coordinator, SessionConfig(**SINGLE))
    await coordinator.set_provider_model(sid, "catB", "m1")
    assert _models(sdk) == ["catB--m1"]


# ── AC7: the CLI variable must still exist in the CLI binary ────────────────


def _binary_contains(path: Path, needle: bytes) -> bool:
    with path.open("rb") as fh, mmap.mmap(fh.fileno(), 0, access=mmap.ACCESS_READ) as mm:
        return mm.find(needle) != -1


def test_bundled_cli_still_reads_foreign_thinking_variable():
    """Guard (issue #2410): if a CLI upgrade drops/renames the variable, fail loudly.

    Without it the launcher's env var is silently inert and the Preserved-thinking error
    returns. See CLAUDE.md "Session Configuration and Environment" (LiteLLM routing) and "Auditing Future SDK
    Versions" for the audit steps and the documented fallback design.
    """
    if not _BUNDLED_CLI.exists():
        pytest.skip("bundled claude binary not present")
    assert _binary_contains(_BUNDLED_CLI, _KEY.encode()), (
        f"{_KEY} not found in the bundled CLI ({_BUNDLED_CLI}). The CLI renamed or removed "
        "the variable that disables keeping foreign thinking blocks; routed Docker sessions "
        "will fail on a switch to a non-Anthropic model again. Follow the CLAUDE.md SDK upgrade "
        "audit and the foreign-thinking fallback design before upgrading."
    )


def test_binary_guard_is_not_vacuous():
    if not _BUNDLED_CLI.exists():
        pytest.skip("bundled claude binary not present")
    assert not _binary_contains(_BUNDLED_CLI, b"CLAUDE_CODE_NO_SUCH_VARIABLE_2410_ZZZ")


def test_dockerfile_cli_versions_match_bundled_cli():
    """The Docker CLI is what reads the variable: keep it in lockstep with the bundled one."""
    if not _BUNDLED_CLI.exists():
        pytest.skip("bundled claude binary not present")
    out = subprocess.run(
        [str(_BUNDLED_CLI), "--version"], capture_output=True, text=True, timeout=30, check=True
    ).stdout
    bundled = re.match(r"\s*(\d+\.\d+\.\d+)", out)
    assert bundled, f"unparseable claude --version output: {out!r}"
    for rel in ("backend/docker/Dockerfile", "docker/Dockerfile.dev"):
        text = (_REPO / rel).read_text()
        pins = re.findall(r"^ARG CLAUDE_CODE_VERSION=(\S+)", text, re.MULTILINE)
        assert pins == [bundled.group(1)], (
            f"{rel} pins {pins}, bundled CLI is {bundled.group(1)}: bump pyproject, uv.lock and "
            "both Dockerfiles together (CLAUDE.md SDK upgrade audit)"
        )
