"""Issue #2403: provider/model favorites (display-only stars) in the provider catalog."""

from unittest.mock import AsyncMock

import pytest

from backend.provider_catalog import MAX_FAVORITES, ProviderCatalogManager, ProviderCatalogStore


def _entry(entry_id: str, models: list[str]) -> dict:
    return {
        "id": entry_id,
        "provider_type": "anthropic",
        "litellm_params_template": {},
        "models": [{"id": m, "litellm_model": f"anthropic/{m}"} for m in models],
    }


async def _setup(tmp_path):
    store = ProviderCatalogStore(tmp_path, home_dir=tmp_path)
    await store.load()
    mgr = ProviderCatalogManager(store)
    await mgr.create_entry(_entry("alpha", ["m1", "m2"]))
    await mgr.create_entry(_entry("beta", ["x"]))
    await mgr.clear_pending_changes()
    return store, mgr


@pytest.mark.asyncio
async def test_legacy_catalog_without_favorites_file_loads_empty(tmp_path):
    (tmp_path / "providers.json").write_text(
        '{"entries": [], "litellm_port": null, "pending_changes": false}', encoding="utf-8"
    )
    store = ProviderCatalogStore(tmp_path, home_dir=tmp_path)
    await store.load()
    assert await ProviderCatalogManager(store).get_favorites() == {"providers": [], "models": {}}


@pytest.mark.asyncio
async def test_legacy_config_migration_path_has_empty_favorites(tmp_path):
    home = tmp_path / "home"
    cfg = home / ".config" / "cc_webui"
    cfg.mkdir(parents=True)
    (cfg / "config.json").write_text(
        '{"provider_catalog": {"entries": [], "litellm_port": 4000}}', encoding="utf-8"
    )
    store = ProviderCatalogStore(tmp_path / "data", home_dir=home)
    (tmp_path / "data").mkdir()
    await store.load()
    assert store.favorites == {"providers": [], "models": {}}


@pytest.mark.asyncio
async def test_favorites_persist_across_store_instances_without_touching_providers_json(tmp_path):
    store, mgr = await _setup(tmp_path)
    before = (tmp_path / "providers.json").read_bytes()
    await mgr.set_favorites({"providers": ["beta"], "models": {"alpha": ["m2"]}})
    assert (tmp_path / "providers.json").read_bytes() == before
    assert (tmp_path / "provider_favorites.json").exists()

    store2 = ProviderCatalogStore(tmp_path, home_dir=tmp_path)
    await store2.load()
    assert await ProviderCatalogManager(store2).get_favorites() == {
        "providers": ["beta"],
        "models": {"alpha": ["m2"]},
    }


@pytest.mark.asyncio
async def test_issue_2403_toggle_never_sets_pending_changes_or_rebuilds(tmp_path):
    store, mgr = await _setup(tmp_path)
    assert mgr.pending_changes is False
    store.set_pending_changes = AsyncMock(wraps=store.set_pending_changes)
    await mgr.set_favorites({"providers": ["alpha"], "models": {}})
    await mgr.set_favorites({"providers": [], "models": {}})
    store.set_pending_changes.assert_not_called()
    assert mgr.pending_changes is False
    assert '"pending_changes": false' in (tmp_path / "providers.json").read_text()


@pytest.mark.asyncio
async def test_validation_rejects_bad_shapes_and_cap(tmp_path):
    _, mgr = await _setup(tmp_path)
    for bad in (
        {"providers": "alpha"},
        {"providers": [1]},
        {"providers": [""]},
        {"models": []},
        {"models": {"alpha": "m1"}},
        {"models": {"alpha": [None]}},
        {"providers": [f"p{i}" for i in range(MAX_FAVORITES + 1)]},
    ):
        with pytest.raises(ValueError):
            await mgr.set_favorites(bad)


@pytest.mark.asyncio
async def test_unknown_ids_dropped_and_duplicates_deduped(tmp_path):
    _, mgr = await _setup(tmp_path)
    result = await mgr.set_favorites(
        {
            "providers": ["alpha", "alpha", "ghost"],
            "models": {"alpha": ["m1", "m1", "nope"], "ghost": ["m1"], "beta": ["zzz"]},
        }
    )
    assert result == {"providers": ["alpha"], "models": {"alpha": ["m1"]}}


@pytest.mark.asyncio
async def test_delete_provider_prunes_its_stars(tmp_path):
    _, mgr = await _setup(tmp_path)
    await mgr.set_favorites(
        {"providers": ["alpha", "beta"], "models": {"alpha": ["m1"], "beta": ["x"]}}
    )
    await mgr.delete_entry("alpha")
    assert await mgr.get_favorites() == {"providers": ["beta"], "models": {"beta": ["x"]}}


@pytest.mark.asyncio
async def test_update_entry_dropping_or_renaming_model_prunes_only_that_star(tmp_path):
    _, mgr = await _setup(tmp_path)
    await mgr.set_favorites({"providers": ["alpha"], "models": {"alpha": ["m1", "m2"]}})
    await mgr.update_entry("alpha", _entry("alpha", ["m1", "m2-renamed"]))
    assert await mgr.get_favorites() == {"providers": ["alpha"], "models": {"alpha": ["m1"]}}


@pytest.mark.asyncio
async def test_corrupt_favorites_file_loads_empty_and_is_left_in_place(tmp_path):
    (tmp_path / "provider_favorites.json").write_text("{not json", encoding="utf-8")
    store = ProviderCatalogStore(tmp_path, home_dir=tmp_path)
    await store.load()
    assert store.favorites == {"providers": [], "models": {}}
    assert (tmp_path / "provider_favorites.json").read_text() == "{not json"


@pytest.mark.asyncio
async def test_stale_ids_pruned_on_load(tmp_path):
    _, mgr = await _setup(tmp_path)
    (tmp_path / "provider_favorites.json").write_text(
        '{"providers": ["alpha", "gone"], "models": {"alpha": ["m1", "old"]}}', encoding="utf-8"
    )
    store2 = ProviderCatalogStore(tmp_path, home_dir=tmp_path)
    await store2.load()
    assert store2.favorites == {"providers": ["alpha"], "models": {"alpha": ["m1"]}}
