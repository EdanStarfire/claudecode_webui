"""CRUD manager for the provider catalog stored in data/providers.json."""

from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from backend.storage_utils import write_alphabetized_json
from shared.logging_config import get_logger

legion_logger = get_logger("legion", category="PROVIDER_CATALOG")

_SECRET_PLACEHOLDER_RE = re.compile(r"\$\{secret:([^}]+)\}")

MAX_FAVORITES = 1000


def _empty_favorites() -> dict[str, Any]:
    return {"providers": [], "models": {}}


def _legacy_config_file(home_dir: Path) -> Path:
    """Issue #2268 AC1: a function, not a module constant — see TenantContext."""
    return home_dir / ".config" / "cc_webui" / "config.json"


# ---------------------------------------------------------------------------
# Dataclasses (moved from config_manager.py)
# ---------------------------------------------------------------------------


@dataclass
class CatalogModelEntry:
    """A single model offered by a provider catalog entry."""

    id: str
    litellm_model: str  # e.g. "bedrock/anthropic.claude-3-5-sonnet-20241022-v2:0"
    drop_params: bool = False
    # Issue #2288: optional max input context (tokens); overrides LiteLLM's reported value.
    context_window: int | None = None

    @classmethod
    def from_dict(cls, data: dict) -> CatalogModelEntry:
        return cls(
            id=data["id"],
            litellm_model=data["litellm_model"],
            drop_params=data.get("drop_params", False),
            context_window=data.get("context_window"),
        )

    def to_dict(self) -> dict:
        d = {
            "id": self.id,
            "litellm_model": self.litellm_model,
            "drop_params": self.drop_params,
        }
        if self.context_window is not None:
            d["context_window"] = self.context_window
        return d


@dataclass
class ProviderCatalogEntry:
    """A provider (e.g. Bedrock, OpenAI) with its LiteLLM params and model list."""

    id: str
    provider_type: str  # "anthropic", "openai", "bedrock", "vertex", "lmstudio", etc.
    litellm_params_template: dict[str, str]  # may contain "${secret:name}" placeholders
    models: list[CatalogModelEntry] = field(default_factory=list)

    @classmethod
    def from_dict(cls, data: dict) -> ProviderCatalogEntry:
        return cls(
            id=data["id"],
            provider_type=data["provider_type"],
            litellm_params_template=data.get("litellm_params_template", {}),
            models=[CatalogModelEntry.from_dict(m) for m in data.get("models", [])],
        )

    def to_dict(self) -> dict:
        return {
            "id": self.id,
            "provider_type": self.provider_type,
            "litellm_params_template": self.litellm_params_template,
            "models": [m.to_dict() for m in self.models],
        }


# ---------------------------------------------------------------------------
# Store — pure file IO + in-memory state
# ---------------------------------------------------------------------------


class ProviderCatalogStore:
    """
    File-backed storage for the provider catalog.

    Owns data/providers.json; performs one-shot migration from legacy config.json
    when providers.json does not yet exist.
    """

    def __init__(self, data_dir: Path, home_dir: Path):
        self.providers_file = data_dir / "providers.json"
        # Issue #2403: display-only favorites live in their own file so toggling a star never
        # touches providers.json or pending_changes.
        self.favorites_file = data_dir / "provider_favorites.json"
        self._home_dir = home_dir
        self._entries: list[ProviderCatalogEntry] = []
        self._litellm_port: int | None = None
        self._pending_changes: bool = False
        self._favorites: dict[str, Any] = _empty_favorites()

    @property
    def entries(self) -> list[ProviderCatalogEntry]:
        return self._entries

    @property
    def litellm_port(self) -> int | None:
        return self._litellm_port

    @property
    def pending_changes(self) -> bool:
        return self._pending_changes

    @property
    def favorites(self) -> dict[str, Any]:
        return self._favorites

    async def load(self) -> None:
        """Read providers.json, or migrate from legacy config.json on first run."""
        await self._load_catalog()
        self._load_favorites()

    async def _load_catalog(self) -> None:
        if self.providers_file.exists():
            data = json.loads(self.providers_file.read_text(encoding="utf-8"))
            self._entries = [ProviderCatalogEntry.from_dict(e) for e in data.get("entries", [])]
            self._litellm_port = data.get("litellm_port")
            self._pending_changes = data.get("pending_changes", False)
            return

        legacy = self._read_legacy_catalog()
        if legacy:
            self._entries = [ProviderCatalogEntry.from_dict(e) for e in legacy.get("entries", [])]
            self._litellm_port = legacy.get("litellm_port")
            self._pending_changes = legacy.get("pending_changes", False)
            await self._save()
            legion_logger.info(
                "Migrated provider catalog from config.json → data/providers.json (%d entries)",
                len(self._entries),
            )
        # else: empty catalog — defaults already set in __init__

    def _read_legacy_catalog(self) -> dict | None:
        """Return the provider_catalog dict from legacy config.json, or None if absent/empty."""
        try:
            data = json.loads(_legacy_config_file(self._home_dir).read_text(encoding="utf-8"))
            pc = data.get("provider_catalog")
            if pc and (pc.get("entries") or "litellm_port" in pc):
                return pc
        except Exception:
            pass
        return None

    async def _save(self) -> None:
        data = {
            "entries": [e.to_dict() for e in self._entries],
            "litellm_port": self._litellm_port,
            "pending_changes": self._pending_changes,
        }
        write_alphabetized_json(self.providers_file, data)

    async def set_entries(self, entries: list[ProviderCatalogEntry]) -> None:
        self._entries = entries
        await self._save()

    async def set_pending_changes(self, value: bool) -> None:
        self._pending_changes = value
        await self._save()

    # -- Favorites (issue #2403) ------------------------------------------

    def _load_favorites(self) -> None:
        """Load data/provider_favorites.json; missing or corrupt -> empty (file left in place)."""
        self._favorites = _empty_favorites()
        if not self.favorites_file.exists():
            return
        try:
            raw = json.loads(self.favorites_file.read_text(encoding="utf-8"))
            self._favorites = self._prune_document(raw)
        except Exception as e:
            legion_logger.warning("Ignoring unreadable %s: %s", self.favorites_file, e)

    def _prune_document(self, doc: Any) -> dict[str, Any]:
        """Normalise a favorites document and drop ids that are not in the catalog."""
        if not isinstance(doc, dict):
            return _empty_favorites()
        models_by_provider = {e.id: {m.id for m in e.models} for e in self._entries}
        providers: list[str] = []
        for pid in doc.get("providers") or []:
            if isinstance(pid, str) and pid in models_by_provider and pid not in providers:
                providers.append(pid)
        models: dict[str, list[str]] = {}
        raw_models = doc.get("models")
        for pid, mids in raw_models.items() if isinstance(raw_models, dict) else []:
            if pid not in models_by_provider or not isinstance(mids, list):
                continue
            kept: list[str] = []
            for mid in mids:
                if isinstance(mid, str) and mid in models_by_provider[pid] and mid not in kept:
                    kept.append(mid)
            if kept:
                models[pid] = kept
        return {"providers": providers, "models": models}

    def _save_favorites(self) -> None:
        tmp = self.favorites_file.with_suffix(".json.tmp")
        write_alphabetized_json(tmp, self._favorites)
        os.replace(tmp, self.favorites_file)

    async def set_favorites(self, doc: dict) -> dict[str, Any]:
        """Replace the favorites document (pruned against current entries). Display-only:
        never touches providers.json or pending_changes."""
        self._favorites = self._prune_document(doc)
        self._save_favorites()
        return self._favorites

    async def prune_favorites(self) -> None:
        """Drop stars of removed providers / model ids; writes only if something changed."""
        pruned = self._prune_document(self._favorites)
        if pruned != self._favorites:
            self._favorites = pruned
            self._save_favorites()


# ---------------------------------------------------------------------------
# Manager — business logic wrapping the store
# ---------------------------------------------------------------------------


class ProviderCatalogManager:
    """
    Manages the provider catalog: list, create, update, delete entries,
    and resolve ${secret:name} placeholders to live values from the vault.
    """

    def __init__(self, store: ProviderCatalogStore):
        self._store = store

    @property
    def pending_changes(self) -> bool:
        return self._store.pending_changes

    async def list_entries(self) -> list[dict]:
        return [e.to_dict() for e in self._store.entries]

    async def get_entry(self, entry_id: str) -> dict | None:
        for e in self._store.entries:
            if e.id == entry_id:
                return e.to_dict()
        return None

    async def create_entry(self, entry_data: dict) -> dict:
        self._validate_entry(entry_data)
        if any(e.id == entry_data["id"] for e in self._store.entries):
            raise ValueError(f"Entry with id '{entry_data['id']}' already exists")
        new_entries = list(self._store.entries) + [_dict_to_entry(entry_data)]
        await self._store.set_entries(new_entries)
        await self._store.set_pending_changes(True)
        legion_logger.info(f"Provider catalog entry created: {entry_data['id']}")
        return entry_data

    async def update_entry(self, entry_id: str, entry_data: dict) -> dict:
        self._validate_entry(entry_data)
        entries = list(self._store.entries)
        for i, e in enumerate(entries):
            if e.id == entry_id:
                entries[i] = _dict_to_entry(entry_data)
                await self._store.set_entries(entries)
                await self._store.set_pending_changes(True)
                await self._store.prune_favorites()
                return entry_data
        raise KeyError(f"Entry '{entry_id}' not found")

    async def delete_entry(self, entry_id: str) -> None:
        if not any(e.id == entry_id for e in self._store.entries):
            raise KeyError(f"Entry '{entry_id}' not found")
        new_entries = [e for e in self._store.entries if e.id != entry_id]
        await self._store.set_entries(new_entries)
        await self._store.set_pending_changes(True)
        await self._store.prune_favorites()

    async def get_favorites(self) -> dict[str, Any]:
        fav = self._store.favorites
        return {
            "providers": list(fav["providers"]),
            "models": {k: list(v) for k, v in fav["models"].items()},
        }

    async def set_favorites(self, doc: dict) -> dict[str, Any]:
        """Issue #2403: validate and store favorites. Display preference only: no pending flag."""
        providers = doc.get("providers", [])
        models = doc.get("models", {})
        if not isinstance(providers, list) or not isinstance(models, dict):
            raise ValueError("favorites must be {providers: [...], models: {provider: [...]}}")
        total = len(providers)
        for mids in models.values():
            if not isinstance(mids, list):
                raise ValueError("favorites.models values must be lists")
            total += len(mids)
            if not all(isinstance(m, str) and m for m in mids):
                raise ValueError("favorites model ids must be non-empty strings")
        if not all(isinstance(p, str) and p for p in providers):
            raise ValueError("favorites provider ids must be non-empty strings")
        if total > MAX_FAVORITES:
            raise ValueError(f"too many favorites (max {MAX_FAVORITES})")
        await self._store.set_favorites(doc)
        return await self.get_favorites()

    async def clear_pending_changes(self) -> None:
        await self._store.set_pending_changes(False)

    async def resolve_params(self, entry: dict, vault) -> dict[str, Any]:
        """Resolve ${secret:name} placeholders in litellm_params_template."""
        template = entry.get("litellm_params_template", {})
        resolved = {}
        for k, v in template.items():
            if isinstance(v, str):
                resolved[k] = await self._resolve_value(v, vault)
            else:
                resolved[k] = v
        return resolved

    async def _resolve_value(self, value: str, vault) -> str:
        matches = list(_SECRET_PLACEHOLDER_RE.finditer(value))
        if not matches:
            return value
        # Fetch each unique secret name once, then substitute all occurrences.
        unique_names = list({m.group(1) for m in matches})
        resolved = await vault.resolve_secrets_for_assignment(unique_names)
        secrets: dict[str, str] = {r["name"]: r["value"] for r in resolved}
        for name in unique_names:
            if name not in secrets:
                raise ValueError(f"Secret '{name}' not found in vault")
        result = value
        for match in matches:
            result = result.replace(match.group(0), secrets[match.group(1)])
        return result

    def _validate_entry(self, entry_data: dict) -> None:
        required = ["id", "provider_type", "litellm_params_template", "models"]
        for f in required:
            if f not in entry_data:
                raise ValueError(f"Missing required field: {f}")
        model_ids = [m["id"] for m in entry_data.get("models", [])]
        if len(model_ids) != len(set(model_ids)):
            raise ValueError("Duplicate model ids within entry")
        for m in entry_data.get("models", []):
            cw = m.get("context_window")
            if cw is not None and (isinstance(cw, bool) or not isinstance(cw, int) or cw < 1000):
                raise ValueError(
                    f"Model '{m['id']}': context_window must be an integer >= 1000 (tokens)"
                )


def _dict_to_entry(data: dict) -> ProviderCatalogEntry:
    return ProviderCatalogEntry.from_dict(data)
