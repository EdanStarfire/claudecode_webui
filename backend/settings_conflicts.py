"""LiteLLM routing pins and settings-conflict detection (issue #2411).

The CLI lets ``env`` and ``apiKeyHelper`` in its user/project/local/managed settings override the
process environment the launcher sets, so a user's own gateway could silently displace a
LiteLLM-routed session. Routing values are therefore pinned in the per-session ``--settings``
payload (verified to beat user, project and local layers on CLI 2.1.309; pin precedence not re-measured on 2.1.358). The managed (policy)
layer ranks above ``--settings`` and cannot be pinned, so it is detected and reported instead.

Only key names, layers and file paths are ever reported, never values.
"""

from __future__ import annotations

import json
import logging
import os
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

DOCKER_ANTHROPIC_BASE_URL = "https://api.anthropic.com"

LAYER_USER = "user"
LAYER_PROJECT = "project"
LAYER_LOCAL = "local"
LAYER_MANAGED = "managed"

_MAX_SETTINGS_BYTES = 1024 * 1024
_ENV_KEYS = ("ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY")


@dataclass(frozen=True)
class Conflict:
    layer: str
    file: str
    key: str


def build_routing_pins(
    *, docker: bool, base_url: str | None = None, virtual_key: str | None = None
) -> dict[str, Any]:
    """Settings fragment pinning LiteLLM routing for a ``--settings`` payload.

    Non-Docker: base URL = local proxy, API key = virtual key. Docker: the sidecar proxy injects
    the credential, so the file carries no key. Empty strings neutralize a user's
    ``ANTHROPIC_AUTH_TOKEN`` and ``apiKeyHelper`` (verified: a non-empty helper does not).
    """
    if docker:
        return {
            "env": {
                "ANTHROPIC_BASE_URL": DOCKER_ANTHROPIC_BASE_URL,
                "ANTHROPIC_AUTH_TOKEN": "",
            },
            "apiKeyHelper": "",
        }
    return {
        "env": {
            "ANTHROPIC_BASE_URL": base_url or "",
            "ANTHROPIC_API_KEY": virtual_key or "",
            "ANTHROPIC_AUTH_TOKEN": "",
            "CLAUDE_CODE_ATTRIBUTION_HEADER": "0",
        },
        "apiKeyHelper": "",
    }


def merge_routing_pins(payload: dict[str, Any], pins: dict[str, Any]) -> None:
    """Merge pins into a settings payload in place; pins win (``env`` is deep-merged)."""
    env = dict(payload.get("env") or {})
    env.update(pins.get("env") or {})
    for key, value in pins.items():
        if key != "env":
            payload[key] = value
    payload["env"] = env


def default_managed_dirs() -> list[Path]:
    if sys.platform == "darwin":
        return [Path("/Library/Application Support/ClaudeCode")]
    if sys.platform.startswith("win"):
        return [Path("C:/Program Files/ClaudeCode")]
    return [Path("/etc/claude-code")]


def _managed_files(managed_paths: list[Path] | None) -> list[Path]:
    files: list[Path] = []
    roots = managed_paths if managed_paths is not None else default_managed_dirs()
    for root in roots:
        try:
            files.append(root / "managed-settings.json")
            drop_in = root / "managed-settings.d"
            if drop_in.is_dir():
                files.extend(sorted(drop_in.glob("*.json")))
        except Exception as e:
            logger.debug("managed settings dir %s unreadable: %s", root, type(e).__name__)
    if managed_paths is None:
        override = os.environ.get("CLAUDE_CODE_MANAGED_SETTINGS_PATH")
        if override:
            files.append(Path(override))
    return files


def _conflict_keys(data: Any) -> list[str]:
    if not isinstance(data, dict):
        return []
    keys: list[str] = []
    env = data.get("env")
    if isinstance(env, dict):
        keys.extend(f"env.{k}" for k in _ENV_KEYS if k in env)
    if "apiKeyHelper" in data:
        keys.append("apiKeyHelper")
    return keys


def _scan(path: Path, layer: str) -> list[Conflict]:
    try:
        if not path.is_file() or path.stat().st_size > _MAX_SETTINGS_BYTES:
            return []
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception as e:  # unreadable, denied or malformed: never block a launch
        logger.debug("settings file %s skipped: %s", path, type(e).__name__)
        return []
    return [Conflict(layer, str(path), key) for key in _conflict_keys(data)]


def detect_routing_conflicts(
    working_directory: str | os.PathLike[str] | None,
    config_dir: str | os.PathLike[str] | None = None,
    managed_paths: list[Path] | None = None,
    home: Path | None = None,
) -> list[Conflict]:
    """Find routing keys set in the CLI's settings files. Never raises."""
    conflicts: list[Conflict] = []
    try:
        if config_dir is None:
            config_dir = os.environ.get("CLAUDE_CONFIG_DIR") or (home / ".claude" if home else None)
        if config_dir is not None:  # user layer; home is the tenant home threaded in by the caller
            conflicts += _scan(Path(config_dir) / "settings.json", LAYER_USER)
        if working_directory:
            project = Path(working_directory) / ".claude"
            conflicts += _scan(project / "settings.json", LAYER_PROJECT)
            conflicts += _scan(project / "settings.local.json", LAYER_LOCAL)
        for f in _managed_files(managed_paths):
            conflicts += _scan(f, LAYER_MANAGED)
    except Exception as e:
        logger.debug("routing conflict detection failed: %s", type(e).__name__)
    return conflicts


def format_conflicts(conflicts: list[Conflict]) -> str:
    lines = "\n".join(f"- {c.layer} settings ({c.file}): {c.key}" for c in conflicts)
    return (
        "This session is routed through the LiteLLM proxy, but managed (policy) settings set "
        "routing keys that the session cannot override, so requests may bypass the proxy or "
        "fail authentication:\n"
        f"{lines}\n\n"
        "Remove these keys from the managed policy, or run the session unrouted."
    )
