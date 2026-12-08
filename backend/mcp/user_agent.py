"""Per-server `User-Agent` for the Backend's own MCP HTTP traffic (issue #2400).

Applies to shared connections, one-shot (test/discovery) connections and the OAuth
requests made for an MCP server. Per-session CLI connections are not ours and always
send the CLI's own User-Agent.

The configured value is a template; `{claude_code_version}` and `{webui_version}` are
substituted at request time. Braces are reserved (no escaping).
"""

import functools
import re
import subprocess
from pathlib import Path

from shared.logging_config import get_logger

_logger = get_logger("mcp_user_agent", category="MCP")

MAX_USER_AGENT_LENGTH = 512
KNOWN_VARIABLES: tuple[str, ...] = ("claude_code_version", "webui_version")

_VARIABLE_RE = re.compile(r"\{([^{}]*)\}")


@functools.cache
def resolve_claude_code_version() -> str:
    """Bare version of the SDK-bundled Claude Code CLI (e.g. `2.1.309`), else `unknown`."""
    try:
        from claude_agent_sdk._cli_version import __cli_version__

        if __cli_version__:
            return str(__cli_version__).strip()
    except Exception:
        pass
    try:
        import claude_agent_sdk

        binary = Path(claude_agent_sdk.__file__).parent / "_bundled" / "claude"
        if binary.is_file():
            out = subprocess.run(
                [str(binary), "--version"], capture_output=True, text=True, timeout=10, check=False
            ).stdout.strip()
            match = re.match(r"(\d+(?:\.\d+)+\S*)", out)
            if match:
                return match.group(1)
    except Exception as exc:
        _logger.debug("Could not probe bundled CLI version: %s", exc)
    return "unknown"


@functools.cache
def resolve_webui_version() -> str:
    """Project version of this WebUI, else `unknown`."""
    try:
        from importlib.metadata import version

        return version("claudecode-webui")
    except Exception:
        pass
    try:
        text = (Path(__file__).resolve().parents[2] / "pyproject.toml").read_text(encoding="utf-8")
        match = re.search(r'^version\s*=\s*"([^"]+)"', text, re.MULTILINE)
        if match:
            return match.group(1)
    except Exception as exc:
        _logger.debug("Could not read WebUI version: %s", exc)
    return "unknown"


def variable_values() -> dict[str, str]:
    return {
        "claude_code_version": resolve_claude_code_version(),
        "webui_version": resolve_webui_version(),
    }


def _check_chars(value: str, what: str) -> None:
    if len(value) > MAX_USER_AGENT_LENGTH:
        raise ValueError(f"{what} is longer than {MAX_USER_AGENT_LENGTH} characters")
    if any(ord(c) < 0x20 or ord(c) == 0x7F for c in value):
        raise ValueError(f"{what} must not contain control characters (including newlines/tabs)")
    if not value.isascii():
        raise ValueError(f"{what} must contain ASCII characters only")


def validate_user_agent(value: str | None) -> str | None:
    """Strip and validate a User-Agent template; None for empty. Raises ValueError."""
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError("user_agent must be a string")
    value = value.strip()
    if not value:
        return None
    _check_chars(value, "User-Agent")
    if "${secret:" in value:
        raise ValueError("User-Agent must not contain ${secret:...} references")
    for match in _VARIABLE_RE.finditer(value):
        if match.group(1) not in KNOWN_VARIABLES:
            raise ValueError(
                f"Unknown variable {{{match.group(1)}}}. Supported: "
                + ", ".join(f"{{{v}}}" for v in KNOWN_VARIABLES)
            )
    if "{" in _VARIABLE_RE.sub("", value) or "}" in _VARIABLE_RE.sub("", value):
        raise ValueError(
            "Unbalanced braces: '{' and '}' are reserved for the variables "
            + ", ".join(f"{{{v}}}" for v in KNOWN_VARIABLES)
        )
    return value


def resolve_user_agent(template: str | None) -> str | None:
    """Substitute the variables of a stored template; None when empty."""
    template = validate_user_agent(template)
    if template is None:
        return None
    values = variable_values()
    resolved = _VARIABLE_RE.sub(lambda m: values[m.group(1)], template)
    _check_chars(resolved, "Resolved User-Agent")
    return resolved


def user_agent_for(cfg) -> str | None:
    """Resolved User-Agent for an MCP server config; None for stdio, unset or unusable."""
    from ..mcp_config_manager import McpServerType

    if cfg is None or cfg.type not in (McpServerType.HTTP, McpServerType.SSE):
        return None
    try:
        return resolve_user_agent(getattr(cfg, "user_agent", None))
    except ValueError as exc:
        _logger.warning("Ignoring invalid User-Agent for MCP server %s: %s", cfg.id, exc)
        return None


def apply_user_agent(headers: dict[str, str] | None, ua: str | None) -> dict[str, str] | None:
    """Set `User-Agent` (replacing any existing one, case-insensitively); no-op when ua is None."""
    if ua is None:
        return headers
    result = {k: v for k, v in (headers or {}).items() if k.lower() != "user-agent"}
    result["User-Agent"] = ua
    return result


def log_user_agent(where: str, server_id: str, ua: str | None) -> None:
    if ua is not None:
        _logger.debug("MCP User-Agent where=%s cfg=%s ua=%s", where, server_id, ua)
