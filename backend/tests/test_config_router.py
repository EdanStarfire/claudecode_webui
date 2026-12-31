"""Tests for GET /api/config pricing_defaults and PUT /api/config removed_models (issue #1192)."""
from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

_SONNET = "claude-sonnet-4-6"
_OPUS = "claude-opus-4-7"
_HAIKU = "claude-haiku-4-5"


def _make_app(tmp_path):
    from backend.routers.config import build_router
    from backend.tenant_context import TenantContext

    config_file = tmp_path / "config.json"

    webui = MagicMock()
    # Issue #2268: get_config()/update_config() now read/write through
    # webui.tenant_context — give it a real TenantContext pointed at this
    # test's config_file instead of an auto-generated MagicMock child.
    webui.tenant_context = TenantContext(
        data_dir=tmp_path, config_file=config_file, host="127.0.0.1"
    )
    webui.service.cleanup_skill_symlinks = AsyncMock()
    webui.service.sync_skills = AsyncMock()

    app = FastAPI()
    app.include_router(build_router(webui))
    return app, config_file


# ── GET /api/config ──────────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_get_config_includes_pricing_defaults(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/api/config")

    assert resp.status_code == 200
    body = resp.json()
    assert "pricing_defaults" in body["config"]
    defaults = body["config"]["pricing_defaults"]
    assert _SONNET in defaults
    assert _OPUS in defaults
    assert _HAIKU in defaults


@pytest.mark.asyncio
async def test_get_config_pricing_defaults_match_default_pricing_rates(tmp_path):
    from backend.config_manager import default_pricing_rates

    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/api/config")

    body = resp.json()
    defaults = body["config"]["pricing_defaults"]
    expected = {mid: r.to_dict() for mid, r in default_pricing_rates().items()}
    assert defaults == expected


# ── PUT /api/config — removed_models happy path ──────────────────────────────

@pytest.mark.asyncio
async def test_put_config_removed_models_removes_custom_entry(tmp_path):
    app, config_file = _make_app(tmp_path)

    # First add a custom model
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        put_resp = await client.put("/api/config", json={
            "pricing": {
                "rates": {
                    "custom-model-x": {"input": 1.0, "output": 5.0, "cache_write": 1.25, "cache_read": 0.10},
                }
            }
        })
        assert put_resp.status_code == 200
        assert "custom-model-x" in put_resp.json()["config"]["pricing"]["rates"]

        # Now remove it
        del_resp = await client.put("/api/config", json={
            "pricing": {"removed_models": ["custom-model-x"]}
        })

    assert del_resp.status_code == 200
    assert "custom-model-x" not in del_resp.json()["config"]["pricing"]["rates"]


@pytest.mark.asyncio
async def test_put_config_removed_models_ignores_nonexistent_model(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.put("/api/config", json={
            "pricing": {"removed_models": ["no-such-model"]}
        })
    assert resp.status_code == 200


# ── PUT /api/config — cannot remove default model ────────────────────────────

@pytest.mark.asyncio
async def test_put_config_cannot_remove_default_model(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.put("/api/config", json={
            "pricing": {"removed_models": [_SONNET]}
        })
    assert resp.status_code == 400
    body = resp.json()
    assert "default_model" in body.get("detail", "")


# ── PUT /api/config — removed_models validation ──────────────────────────────

@pytest.mark.asyncio
async def test_put_config_removed_models_must_be_list(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.put("/api/config", json={
            "pricing": {"removed_models": "not-a-list"}
        })
    assert resp.status_code == 400


@pytest.mark.asyncio
async def test_put_config_removed_models_must_contain_strings(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.put("/api/config", json={
            "pricing": {"removed_models": [123]}
        })
    assert resp.status_code == 400


# ── PUT /api/config — negative rates still rejected ──────────────────────────

@pytest.mark.asyncio
async def test_put_config_rejects_negative_rate(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.put("/api/config", json={
            "pricing": {
                "rates": {
                    _SONNET: {"input": -1.0, "output": 15.0, "cache_write": 3.75, "cache_read": 0.30}
                }
            }
        })
    assert resp.status_code == 400


# ── PUT /api/config — response includes pricing_defaults ─────────────────────

@pytest.mark.asyncio
async def test_put_config_response_includes_pricing_defaults(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.put("/api/config", json={
            "pricing": {"rates": {_HAIKU: {"input": 0.90, "output": 4.5, "cache_write": 1.1, "cache_read": 0.09}}}
        })
    assert resp.status_code == 200
    assert "pricing_defaults" in resp.json()["config"]


# ── GET/PUT /api/config — max_subagents_per_session (issue #1670) ────────────

@pytest.mark.asyncio
async def test_get_config_max_subagents_default(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/api/config")
    assert resp.status_code == 200
    assert resp.json()["config"]["features"]["max_subagents_per_session"] == 200


@pytest.mark.asyncio
async def test_put_config_max_subagents_round_trip(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        put_resp = await client.put("/api/config", json={
            "features": {"max_subagents_per_session": 50}
        })
        assert put_resp.status_code == 200
        assert put_resp.json()["config"]["features"]["max_subagents_per_session"] == 50

        get_resp = await client.get("/api/config")
    assert get_resp.json()["config"]["features"]["max_subagents_per_session"] == 50


@pytest.mark.asyncio
async def test_put_config_max_subagents_accepts_upper_bound_200(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.put("/api/config", json={
            "features": {"max_subagents_per_session": 200}
        })
    assert resp.status_code == 200
    assert resp.json()["config"]["features"]["max_subagents_per_session"] == 200


@pytest.mark.asyncio
async def test_put_config_max_subagents_rejects_zero(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.put("/api/config", json={
            "features": {"max_subagents_per_session": 0}
        })
    assert resp.status_code == 400


@pytest.mark.asyncio
async def test_put_config_max_subagents_rejects_above_ceiling(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.put("/api/config", json={
            "features": {"max_subagents_per_session": 201}
        })
    assert resp.status_code == 400


@pytest.mark.asyncio
async def test_put_config_max_subagents_rejects_non_int(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.put("/api/config", json={
            "features": {"max_subagents_per_session": "fifty"}
        })
    assert resp.status_code == 400


# ── GET/PUT /api/config — forward_subagent_text (issue #1671) ────────────────

@pytest.mark.asyncio
async def test_get_config_forward_subagent_text_default(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/api/config")
    assert resp.status_code == 200
    assert resp.json()["config"]["features"]["forward_subagent_text"] is True


@pytest.mark.asyncio
async def test_put_config_forward_subagent_text_round_trip(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        put_resp = await client.put("/api/config", json={
            "features": {"forward_subagent_text": False}
        })
        assert put_resp.status_code == 200
        assert put_resp.json()["config"]["features"]["forward_subagent_text"] is False

        get_resp = await client.get("/api/config")
    assert get_resp.json()["config"]["features"]["forward_subagent_text"] is False


@pytest.mark.asyncio
async def test_put_config_forward_subagent_text_rejects_non_bool(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.put("/api/config", json={
            "features": {"forward_subagent_text": "yes"}
        })
    assert resp.status_code == 400


# ── GET/PUT /api/config — allow_background_agent (issue #1688) ──────────────

@pytest.mark.asyncio
async def test_get_config_allow_background_agent_default(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/api/config")
    assert resp.status_code == 200
    assert resp.json()["config"]["features"]["allow_background_agent"] is False


@pytest.mark.asyncio
async def test_put_config_allow_background_agent_round_trip(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        put_resp = await client.put("/api/config", json={
            "features": {"allow_background_agent": True}
        })
        assert put_resp.status_code == 200
        assert put_resp.json()["config"]["features"]["allow_background_agent"] is True

        get_resp = await client.get("/api/config")
    assert get_resp.json()["config"]["features"]["allow_background_agent"] is True


@pytest.mark.asyncio
async def test_put_config_allow_background_agent_rejects_non_bool(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.put("/api/config", json={
            "features": {"allow_background_agent": "yes"}
        })
    assert resp.status_code == 400


# ── GET/PUT /api/config — resume_batch_size (issue #1733) ───────────────────

@pytest.mark.asyncio
async def test_get_config_resume_batch_size_default(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/api/config")
    assert resp.status_code == 200
    assert resp.json()["config"]["features"]["resume_batch_size"] == 10


@pytest.mark.asyncio
async def test_put_config_resume_batch_size_round_trip(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        put_resp = await client.put("/api/config", json={
            "features": {"resume_batch_size": 25}
        })
        assert put_resp.status_code == 200
        assert put_resp.json()["config"]["features"]["resume_batch_size"] == 25

        get_resp = await client.get("/api/config")
    assert get_resp.json()["config"]["features"]["resume_batch_size"] == 25


@pytest.mark.asyncio
async def test_put_config_resume_batch_size_accepts_one(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.put("/api/config", json={
            "features": {"resume_batch_size": 1}
        })
    assert resp.status_code == 200
    assert resp.json()["config"]["features"]["resume_batch_size"] == 1


@pytest.mark.asyncio
async def test_put_config_resume_batch_size_rejects_zero(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.put("/api/config", json={
            "features": {"resume_batch_size": 0}
        })
    assert resp.status_code == 400


@pytest.mark.asyncio
async def test_put_config_resume_batch_size_rejects_negative(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.put("/api/config", json={
            "features": {"resume_batch_size": -5}
        })
    assert resp.status_code == 400


@pytest.mark.asyncio
async def test_put_config_resume_batch_size_rejects_non_int(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.put("/api/config", json={
            "features": {"resume_batch_size": "ten"}
        })
    assert resp.status_code == 400


# ── GET/PUT /api/config — resume_batch_delay_seconds (issue #1791) ──────────

@pytest.mark.asyncio
async def test_get_config_resume_batch_delay_seconds_default(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/api/config")
    assert resp.status_code == 200
    assert resp.json()["config"]["features"]["resume_batch_delay_seconds"] == 5


@pytest.mark.asyncio
async def test_put_config_resume_batch_delay_seconds_round_trip(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        put_resp = await client.put("/api/config", json={
            "features": {"resume_batch_delay_seconds": 12}
        })
        assert put_resp.status_code == 200
        assert put_resp.json()["config"]["features"]["resume_batch_delay_seconds"] == 12

        get_resp = await client.get("/api/config")
    assert get_resp.json()["config"]["features"]["resume_batch_delay_seconds"] == 12


@pytest.mark.asyncio
async def test_put_config_resume_batch_delay_seconds_accepts_zero(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.put("/api/config", json={
            "features": {"resume_batch_delay_seconds": 0}
        })
    assert resp.status_code == 200
    assert resp.json()["config"]["features"]["resume_batch_delay_seconds"] == 0


@pytest.mark.asyncio
async def test_put_config_resume_batch_delay_seconds_rejects_negative(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.put("/api/config", json={
            "features": {"resume_batch_delay_seconds": -5}
        })
    assert resp.status_code == 400


@pytest.mark.asyncio
async def test_put_config_resume_batch_delay_seconds_rejects_non_int(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.put("/api/config", json={
            "features": {"resume_batch_delay_seconds": "five"}
        })
    assert resp.status_code == 400


# ── Retired nav settings (issue #2541) ──────────────────────────────────────

_RETIRED_NAV_KEYS = ("enable_experimental_nav_header", "compact_breadcrumb_rows", "max_peek_cards")


@pytest.mark.asyncio
async def test_get_config_omits_retired_nav_settings(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/api/config")
    assert resp.status_code == 200
    features = resp.json()["config"]["features"]
    for key in _RETIRED_NAV_KEYS:
        assert key not in features


@pytest.mark.asyncio
@pytest.mark.parametrize("value", [True, False, "yes", 0])
async def test_put_config_ignores_retired_nav_settings(tmp_path, value):
    """Old browsers / scripts may still send the removed keys: no error, nothing stored."""
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        put_resp = await client.put("/api/config", json={
            "features": {key: value for key in _RETIRED_NAV_KEYS}
        })
        assert put_resp.status_code == 200
        get_resp = await client.get("/api/config")
    for resp in (put_resp, get_resp):
        features = resp.json()["config"]["features"]
        for key in _RETIRED_NAV_KEYS:
            assert key not in features


# ── GET/PUT /api/config — block_cross_session_messaging (issue #1901/#1899) ─

@pytest.mark.asyncio
async def test_get_config_block_cross_session_messaging_default(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/api/config")
    assert resp.status_code == 200
    assert resp.json()["config"]["features"]["block_cross_session_messaging"] is True


@pytest.mark.asyncio
async def test_put_config_block_cross_session_messaging_round_trip(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        put_resp = await client.put("/api/config", json={
            "features": {"block_cross_session_messaging": False}
        })
        assert put_resp.status_code == 200
        assert put_resp.json()["config"]["features"]["block_cross_session_messaging"] is False

        get_resp = await client.get("/api/config")
    assert get_resp.json()["config"]["features"]["block_cross_session_messaging"] is False


@pytest.mark.asyncio
async def test_put_config_block_cross_session_messaging_rejects_non_bool(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.put("/api/config", json={
            "features": {"block_cross_session_messaging": "yes"}
        })
    assert resp.status_code == 400


# ── GET/PUT /api/config — auto_mode_server_classifier (issue #2009) ─────────

@pytest.mark.asyncio
async def test_get_config_auto_mode_server_classifier_default(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/api/config")
    assert resp.status_code == 200
    assert resp.json()["config"]["features"]["auto_mode_server_classifier"] is True


@pytest.mark.asyncio
async def test_put_config_auto_mode_server_classifier_round_trip(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        put_resp = await client.put("/api/config", json={
            "features": {"auto_mode_server_classifier": False}
        })
        assert put_resp.status_code == 200
        assert put_resp.json()["config"]["features"]["auto_mode_server_classifier"] is False

        get_resp = await client.get("/api/config")
    assert get_resp.json()["config"]["features"]["auto_mode_server_classifier"] is False


@pytest.mark.asyncio
async def test_put_config_auto_mode_server_classifier_rejects_non_bool(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.put("/api/config", json={
            "features": {"auto_mode_server_classifier": "yes"}
        })
    assert resp.status_code == 400


# ── GET/PUT /api/config — compact_minion_tree_rows (issue #2061) ────────────

@pytest.mark.asyncio
async def test_get_config_compact_minion_tree_rows_default(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get("/api/config")
    assert resp.status_code == 200
    assert resp.json()["config"]["features"]["compact_minion_tree_rows"] is True


@pytest.mark.asyncio
async def test_put_config_compact_minion_tree_rows_round_trip(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        put_resp = await client.put("/api/config", json={
            "features": {"compact_minion_tree_rows": False}
        })
        assert put_resp.status_code == 200
        assert put_resp.json()["config"]["features"]["compact_minion_tree_rows"] is False

        get_resp = await client.get("/api/config")
    assert get_resp.json()["config"]["features"]["compact_minion_tree_rows"] is False


@pytest.mark.asyncio
async def test_put_config_compact_minion_tree_rows_rejects_non_bool(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.put("/api/config", json={
            "features": {"compact_minion_tree_rows": "yes"}
        })
    assert resp.status_code == 400


# ── analytics.retention_days (issue #2619) ───────────────────────────────────

@pytest.mark.asyncio
async def test_issue_2619_retention_days_default_roundtrip_and_validation(tmp_path):
    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        got = (await client.get("/api/config")).json()["config"]
        assert got["analytics"]["retention_days"] == 365

        ok = await client.put("/api/config", json={"analytics": {"retention_days": 30}})
        assert ok.status_code == 200
        assert ok.json()["config"]["analytics"]["retention_days"] == 30
        assert (await client.get("/api/config")).json()["config"]["analytics"][
            "retention_days"] == 30

        for bad in (29, 0, -5, "90", True, 30.5):
            resp = await client.put("/api/config", json={"analytics": {"retention_days": bad}})
            assert resp.status_code == 400, bad
            assert "at least 30" in resp.text
        assert (await client.get("/api/config")).json()["config"]["analytics"][
            "retention_days"] == 30


@pytest.mark.asyncio
async def test_issue_2725_put_without_1h_rate_prices_1h_writes_at_cache_write_value(tmp_path):
    from backend.config_manager import ModelRates, compute_cost

    app, _ = _make_app(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        for rate in (
            {"input": 1.0, "output": 5.0, "cache_write": 1.25, "cache_read": 0.10},
            {"input": 1.0, "output": 5.0, "cache_write": 1.25, "cache_write_1h": None, "cache_read": 0.10},
        ):
            resp = await client.put("/api/config", json={"pricing": {"rates": {"custom-x": rate}}})
            assert resp.status_code == 200
            saved = resp.json()["config"]["pricing"]["rates"]["custom-x"]
            assert saved["cache_write_1h"] == 1.25  # never 0
            cost = compute_cost(
                ModelRates.from_dict(saved), {"cache_write_tokens": 1_000_000, "cache_write_tokens_1h": 1_000_000}
            )
            assert cost == pytest.approx(1.25)
