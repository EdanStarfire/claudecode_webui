"""File-level transfer of schedules between two projects' ``legions/{id}/`` directories.

Used by the project move (``backend/project_move.py``), live and in start-up recovery. Every
function is idempotent and writes the target before it removes from the source, so a crash
between the two leaves a record in both places (the move journal finishes it), never in none.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

SCHEDULES = "schedules.json"
HISTORY = "schedule_history.jsonl"
METRICS = "schedule_metrics.json"


def legion_dir(data_dir: Path, project_id: str) -> Path:
    return data_dir / "legions" / project_id


def _write_atomic(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def _read_json(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default
    except (OSError, ValueError):
        # A damaged file is never overwritten with a guess: the caller sees the failure.
        raise


def transfer_schedules_json(data_dir: Path, ids: set[str], src: str, dst: str) -> None:
    """Schedules ``ids``: into dst's schedules.json (``legion_id`` rewritten), out of src's."""
    if not ids or src == dst:
        return
    src_file = legion_dir(data_dir, src) / SCHEDULES
    dst_file = legion_dir(data_dir, dst) / SCHEDULES
    src_items = _read_json(src_file, [])
    dst_items = _read_json(dst_file, [])
    have = {item.get("schedule_id") for item in dst_items}
    for item in src_items:
        sid = item.get("schedule_id")
        if sid in ids and sid not in have:
            dst_items.append({**item, "legion_id": dst})
            have.add(sid)
    for item in dst_items:
        if item.get("schedule_id") in ids:
            item["legion_id"] = dst
    _write_atomic(dst_file, json.dumps(dst_items, indent=2))
    if src_file.exists():
        kept = [item for item in src_items if item.get("schedule_id") not in ids]
        _write_atomic(src_file, json.dumps(kept, indent=2))


def transfer_history(data_dir: Path, ids: set[str], src: str, dst: str) -> None:
    """Execution history lines of schedules ``ids``: merged into dst by time, dropped from src."""
    if not ids or src == dst:
        return
    src_file = legion_dir(data_dir, src) / HISTORY
    if not src_file.exists():
        return
    dst_file = legion_dir(data_dir, dst) / HISTORY
    moved: list[tuple[float, str, str]] = []
    kept: list[str] = []
    for line in src_file.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        try:
            rec = json.loads(line)
        except ValueError:
            kept.append(line)
            continue
        if rec.get("schedule_id") in ids:
            moved.append((float(rec.get("actual_time") or 0), str(rec.get("execution_id")), line))
        else:
            kept.append(line)
    if moved:
        existing: list[tuple[float, str, str]] = []
        seen: set[str] = set()
        if dst_file.exists():
            for line in dst_file.read_text(encoding="utf-8").splitlines():
                if not line.strip():
                    continue
                try:
                    rec = json.loads(line)
                    key = (float(rec.get("actual_time") or 0), str(rec.get("execution_id")))
                except ValueError:
                    key = (0.0, "")
                existing.append((key[0], key[1], line))
                seen.add(key[1])
        merged = existing + [m for m in moved if m[1] not in seen]
        merged.sort(key=lambda m: m[0])  # stable: equal times keep their file order
        _write_atomic(dst_file, "".join(m[2] + "\n" for m in merged))
    _write_atomic(src_file, "".join(line + "\n" for line in kept))


def transfer_metrics(data_dir: Path, ids: set[str], src: str, dst: str) -> None:
    """Aggregate metrics of schedules ``ids``: copied into dst's file, removed from src's."""
    if not ids or src == dst:
        return
    src_file = legion_dir(data_dir, src) / METRICS
    if not src_file.exists():
        return
    src_metrics = _read_json(src_file, {})
    dst_file = legion_dir(data_dir, dst) / METRICS
    dst_metrics = _read_json(dst_file, {})
    for sid in ids:
        if sid in src_metrics and sid not in dst_metrics:
            dst_metrics[sid] = src_metrics[sid]
    _write_atomic(dst_file, json.dumps(dst_metrics, indent=2))
    _write_atomic(src_file, json.dumps({k: v for k, v in src_metrics.items() if k not in ids}, indent=2))


def transfer_minion_dirs(data_dir: Path, session_ids: list[str], src: str, dst: str) -> None:
    """The legacy ``legions/{id}/minions/{session}`` directory, when a session still has one."""
    for sid in session_ids:
        old = legion_dir(data_dir, src) / "minions" / sid
        new = legion_dir(data_dir, dst) / "minions" / sid
        if old.is_dir() and not new.exists():
            new.parent.mkdir(parents=True, exist_ok=True)
            os.replace(old, new)


def transfer_all(data_dir: Path, ids: set[str], session_ids: list[str], src: str, dst: str) -> None:
    transfer_schedules_json(data_dir, ids, src, dst)
    transfer_history(data_dir, ids, src, dst)
    transfer_metrics(data_dir, ids, src, dst)
    transfer_minion_dirs(data_dir, session_ids, src, dst)
