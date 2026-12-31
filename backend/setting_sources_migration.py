"""One-time conversion of stored empty ``setting_sources`` lists (issue #2722).

Before #2722 an empty list silently meant the default (user, project, local); now ``[]``
means NO sources and ``None``/unset means the default. Every stored ``[]`` is therefore
rewritten to "unset" once, so existing sessions, templates, profiles and schedules keep
their behavior. Re-running is harmless; the marker file (written only after a pass with no
failures) stops a later pass from converting a ``[]`` the owner chose on purpose.
"""

import json
import logging
import os
import tempfile
from pathlib import Path

logger = logging.getLogger(__name__)

MARKER_NAME = "setting_sources_empty_v1.done"
MARKER_DIR = ".migrations"


def _strip_empty(obj: dict) -> bool:
    """Drop an empty setting_sources from a record's config (and a legacy flat key)."""
    changed = False
    for holder in (obj, obj.get("config"), obj.get("session_config")):
        if isinstance(holder, dict) and holder.get("setting_sources") == []:
            del holder["setting_sources"]
            changed = True
    return changed


def _rewrite(path: Path, data: object, indent: int, sort_keys: bool) -> None:
    payload = json.dumps(data, indent=indent, sort_keys=sort_keys, ensure_ascii=False)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=path.name, suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(payload)
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def _convert_file(path: Path, sort_keys: bool) -> bool:
    """Convert one JSON file holding a record or a list of records. True if rewritten."""
    data = json.loads(path.read_text(encoding="utf-8"))
    records = data if isinstance(data, list) else [data]
    changed = False
    for record in records:
        if isinstance(record, dict) and _strip_empty(record):
            changed = True
    if changed:
        _rewrite(path, data, indent=2, sort_keys=sort_keys)
    return changed


def migrate_empty_setting_sources(data_dir: Path) -> dict[str, int]:
    """Convert stored ``setting_sources: []`` to unset, once per data directory.

    Returns counts: ``converted``, ``errors``; ``skipped`` is 1 when already done.
    """
    marker = data_dir / MARKER_DIR / MARKER_NAME
    if marker.exists():
        return {"converted": 0, "errors": 0, "skipped": 1}

    targets: list[tuple[Path, bool]] = []
    targets += [(p, True) for p in (data_dir / "sessions").glob("*/state.json")]
    targets += [(p, True) for p in (data_dir / "archives" / "minions").glob("*/*/state.json")]
    targets += [(p, False) for p in (data_dir / "templates").glob("*.json")]
    targets += [(p, False) for p in (data_dir / "profiles").glob("*.json")]
    targets += [(p, False) for p in (data_dir / "legions").glob("*/schedules.json")]

    converted = errors = 0
    for path, sort_keys in targets:
        try:
            if _convert_file(path, sort_keys):
                converted += 1
        except Exception:
            errors += 1
            logger.warning("setting_sources conversion failed for %s", path, exc_info=True)

    if errors:
        # No marker: the next start retries (the pass is idempotent). A file left with [] would
        # now mean "no sources", so a failure must not be recorded as done.
        logger.error(
            "setting_sources conversion incomplete: %d converted, %d file(s) failed; will retry at next start",
            converted, errors,
        )
        return {"converted": converted, "errors": errors, "skipped": 0}

    marker.parent.mkdir(parents=True, exist_ok=True)
    marker.write_text(f"converted={converted}\n", encoding="utf-8")
    logger.info("Converted %d stored empty setting_sources list(s)", converted)
    return {"converted": converted, "errors": 0, "skipped": 0}
