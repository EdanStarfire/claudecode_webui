"""Issue #2488: read-only dry run of the turn-counter read-state cutover.

    uv run python -m backend.session_read_state_dryrun --data-dir DIR

Scans ``DIR/sessions/*/state.json`` (and ``messages.jsonl`` only where the #1513 self-heal
would read it) and prints COUNTS ONLY: how many sessions the load-time migration would
initialise and how many of those are unread today and flip to read. Never writes anything,
never prints names, ids or content.
"""

import argparse
import json
import sys
from datetime import datetime
from pathlib import Path

from .session_manager import _derive_last_completion_from_jsonl


def _parse(ts) -> datetime | None:
    if not ts or not isinstance(ts, str):
        return None
    try:
        return datetime.fromisoformat(ts)
    except ValueError:
        return None


def _unread_old(completion: datetime | None, viewed: datetime | None) -> bool:
    """The timestamp predicate every consumer used before #2488."""
    return completion is not None and (viewed is None or completion > viewed)


def scan(data_dir: Path) -> dict[str, int]:
    counts = {
        "sessions": 0,
        "unparseable_state": 0,
        "with_completion_field": 0,
        "with_completion_derivable": 0,
        "processing": 0,
        "paused": 0,
        "already_migrated": 0,
        "would_migrate": 0,
        "would_self_heal": 0,
        "would_migrate_unread_flip_to_read": 0,
        "would_migrate_read_stays_read": 0,
    }
    sessions_dir = data_dir / "sessions"
    if not sessions_dir.is_dir():
        return counts
    for session_dir in sorted(sessions_dir.iterdir()):
        state_file = session_dir / "state.json"
        if not session_dir.is_dir() or not state_file.is_file():
            continue
        counts["sessions"] += 1
        try:
            data = json.loads(state_file.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                raise ValueError("not an object")
        except (OSError, ValueError):
            counts["unparseable_state"] += 1
            continue
        counts["processing"] += bool(data.get("is_processing"))
        counts["paused"] += data.get("state") == "paused"
        completion = _parse(data.get("last_completion_at"))
        if completion is not None:
            counts["with_completion_field"] += 1
        viewed = _parse(data.get("last_viewed_at"))
        migrated = isinstance(data.get("finished_turn_count"), int) and not isinstance(
            data.get("finished_turn_count"), bool
        )
        if completion is None and not migrated:
            messages = session_dir / "messages.jsonl"
            if messages.is_file():
                completion = _derive_last_completion_from_jsonl(messages)
                if completion is not None:
                    counts["would_self_heal"] += 1
                    counts["with_completion_derivable"] += 1
        if migrated:
            counts["already_migrated"] += 1
            continue
        counts["would_migrate"] += 1
        if _unread_old(completion, viewed):
            counts["would_migrate_unread_flip_to_read"] += 1
        elif completion is not None:
            counts["would_migrate_read_stays_read"] += 1
    return counts


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--data-dir", required=True, type=Path)
    args = parser.parse_args(argv)
    counts = scan(args.data_dir)
    print(f"Read-state cutover dry run (read-only, counts only): {args.data_dir}")
    for key, value in counts.items():
        print(f"  {key}: {value}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
