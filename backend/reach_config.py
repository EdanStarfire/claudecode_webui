"""Agent reach settings: values, defaults and validation (issue #2745).

Dependency-free so ``session_config``, the project model and the reach service can all import it.
``reach`` / ``reach_include_siblings`` / ``reach_selected`` say whom an agent can see and message;
``reachable_by`` / ``reachable_by_include_siblings`` say who can see and message it.
"""

from typing import Any

REACH_VALUES = ("project_tree", "project", "global_tree", "global", "selected")
REACHABLE_BY_VALUES = ("anyone", "own_tree", "own_project_tree", "nobody")

DEFAULT_REACH = "project_tree"
DEFAULT_REACHABLE_BY = "anyone"
# Used when a stored value cannot be read: the strictest rule that still keeps today's group.
FALLBACK_REACHABLE_BY = "own_project_tree"

# Higher = stricter. Project and session rules are both applied, so the stricter one wins.
STRICTNESS = {"anyone": 0, "own_tree": 1, "own_project_tree": 2, "nobody": 3}

REACH_KEYS = (
    "reach", "reach_include_siblings", "reach_selected",
    "reachable_by", "reachable_by_include_siblings",
)
SELECTED_KEYS = ("sessions", "projects", "global_groups")
MAX_SELECTED_PER_KEY = 200


def normalize_selected(value: Any) -> dict[str, list[str]]:
    """The Selected targets as ``{sessions, projects, global_groups}``; unreadable entries drop."""
    out: dict[str, list[str]] = {k: [] for k in SELECTED_KEYS}
    if not isinstance(value, dict):
        return out
    for key in SELECTED_KEYS:
        items = value.get(key)
        if isinstance(items, list):
            out[key] = [i for i in items if isinstance(i, str) and i][:MAX_SELECTED_PER_KEY]
    return out


def validate_reach_config(config: dict) -> None:
    """Reject bad values where they are entered (ValueError). Absent / None means "not set"."""
    reach = config.get("reach")
    if reach is not None and reach not in REACH_VALUES:
        raise ValueError(f"reach must be one of {', '.join(REACH_VALUES)}")
    by = config.get("reachable_by")
    if by is not None and by not in REACHABLE_BY_VALUES:
        raise ValueError(f"reachable_by must be one of {', '.join(REACHABLE_BY_VALUES)}")
    for key in ("reach_include_siblings", "reachable_by_include_siblings"):
        if config.get(key) is not None and not isinstance(config[key], bool):
            raise ValueError(f"{key} must be true or false")
    selected = config.get("reach_selected")
    if selected is not None:
        if not isinstance(selected, dict) or set(selected) - set(SELECTED_KEYS):
            raise ValueError("reach_selected must be an object with sessions, projects, global_groups")
        for key in SELECTED_KEYS:
            items = selected.get(key, [])
            if not isinstance(items, list) or not all(isinstance(i, str) and i for i in items):
                raise ValueError(f"reach_selected.{key} must be a list of ids")
            if len(items) > MAX_SELECTED_PER_KEY:
                raise ValueError(f"reach_selected.{key} is limited to {MAX_SELECTED_PER_KEY} entries")
