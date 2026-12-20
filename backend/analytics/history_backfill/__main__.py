"""Dry-run analyzer and rollback tool for the history backfill (issue #2437).

    uv run python -m backend.analytics.history_backfill --data-dir <dir> --dry-run [--session ID]
    uv run python -m backend.analytics.history_backfill --data-dir <dir> --rollback --yes

``--dry-run`` is strictly read-only: ``analytics.db`` is opened with ``mode=ro`` (never through
``AnalyticsDB.initialize``) and nothing is written. It runs the real derivation and gap-fill and
prints COUNTS ONLY (no message content, names or project ids). ``--rollback`` deletes exactly the
backfilled rows (``event_type='lifecycle' AND message_id LIKE 'bf:%'``) and the coverage table
contents; stop the Backend and back up ``analytics.db`` first.
"""
from __future__ import annotations

import argparse
import sqlite3
import sys
import time
from pathlib import Path

from ...message_history_reader import FileMessageHistoryReader
from ...models.messages import LegacyMessageFormatError
from .compose import TooManyRowsError, existing_pieces_for_dry_run
from .derive import Deriver, iter_units

DUTY_CYCLE = 1 / 3
INDEX_OVERHEAD = 1.3
DEFAULT_ROW_BYTES = 350


def _open_ro(db_path: Path) -> sqlite3.Connection | None:
    if not db_path.exists():
        return None
    return sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)


def _avg_row_bytes(conn: sqlite3.Connection | None) -> float:
    if conn is None:
        return DEFAULT_ROW_BYTES
    try:
        row = conn.execute(
            "SELECT AVG(LENGTH(session_id)+LENGTH(COALESCE(project_id,''))+"
            "LENGTH(COALESCE(summary,''))+LENGTH(COALESCE(extra_json,''))+"
            "LENGTH(COALESCE(message_id,''))+LENGTH(status)+LENGTH(event_type)+48) FROM "
            "(SELECT * FROM audit_events WHERE event_type='lifecycle' LIMIT 5000)"
        ).fetchone()
    except sqlite3.Error:
        return DEFAULT_ROW_BYTES
    return float(row[0]) if row and row[0] else DEFAULT_ROW_BYTES


def analyze_session(conn: sqlite3.Connection | None, session_id: str, path: Path) -> dict:
    """Counts for one session (pure read)."""
    out = {
        "session": session_id, "mib": 0.0, "turns": 0, "paused": 0, "errors": 0, "unclosed": 0,
        "skipped": 0, "corrupt": False, "rows": 0, "status": "complete", "seconds": 0.0,
        "lines": 0, "diag": {},
    }
    if not path.exists():
        out["status"] = "unrebuildable:history_missing"
        return out
    out["mib"] = path.stat().st_size / 1048576
    reader = FileMessageHistoryReader(path, label=session_id)
    deriver = Deriver()
    t0 = time.perf_counter()
    stints = []
    try:
        for unit in iter_units(reader, deriver):
            stints.extend(unit.stints)
    except LegacyMessageFormatError:
        out["status"] = "unrebuildable:legacy_format"
        return out
    except OSError:
        out["status"] = "unrebuildable:history_unreadable"
        return out
    out["seconds"] = time.perf_counter() - t0
    out.update(turns=deriver.turns, paused=deriver.paused, errors=deriver.errors,
               unclosed=deriver.unclosed, skipped=deriver.skipped, lines=deriver.lines_seen,
               diag=deriver.diag)
    if deriver.is_corrupt:
        out["corrupt"] = True
        out["status"] = "unrebuildable:corrupt_history"
        return out
    if conn is not None:
        try:
            out["rows"] = len(existing_pieces_for_dry_run(conn, session_id, stints, time.time()))
        except (sqlite3.Error, TooManyRowsError):
            out["status"] = "unrebuildable:too_many_rows"
    else:
        from .compose import plan_rows
        out["rows"] = len(plan_rows(session_id, None, stints, [], time.time()))
    return out


def list_session_ids(sessions_dir: Path) -> list[str]:
    """Session directories only: dot-directories and entries without ``state.json`` /
    ``messages.jsonl`` (e.g. ``.legacy_pre_1230``) are not sessions."""
    if not sessions_dir.is_dir():
        return []
    return sorted(
        p.name for p in sessions_dir.iterdir()
        if p.is_dir() and not p.name.startswith(".")
        and ((p / "state.json").exists() or (p / "messages.jsonl").exists())
    )


def dry_run(data_dir: Path, only: str | None, out=sys.stdout) -> dict:
    sessions_dir = data_dir / "sessions"
    ids = list_session_ids(sessions_dir)
    if only:
        ids = [i for i in ids if i == only]
    conn = _open_ro(data_dir / "analytics.db")
    results = [analyze_session(conn, sid, sessions_dir / sid / "messages.jsonl") for sid in ids]
    avg = _avg_row_bytes(conn)
    if conn is not None:
        conn.close()
    cols = ("session", "mib", "turns", "paused", "errors", "unclosed", "lines", "skipped",
            "corrupt", "rows", "status")
    print("\t".join(cols), file=out)
    for r in results:
        print("\t".join(
            f"{r[c]:.1f}" if c == "mib" else str(r[c]) for c in cols), file=out)
    for r in results:  # counts, offsets and byte lengths only: never content
        for category, bucket in sorted(r["diag"].items()):
            first = " ".join(f"@{o}+{n}" for o, n in bucket["first"])
            print(f"DIAG {r['session']} {category} count={bucket['count']} first={first}",
                  file=out)
    total_rows = sum(r["rows"] for r in results)
    total_mib = sum(r["mib"] for r in results)
    scan_s = sum(r["seconds"] for r in results)
    growth = total_rows * avg * INDEX_OVERHEAD
    est_seconds = scan_s / DUTY_CYCLE
    totals = {
        "sessions": len(results), "scanned_mib": round(total_mib, 1), "rows_to_write": total_rows,
        "estimated_db_growth_mib": round(growth / 1048576, 2),
        "estimated_minutes_at_duty_cycle": round(est_seconds / 60, 2),
        "unrebuildable": sum(1 for r in results if r["status"].startswith("unrebuildable")),
        "avg_row_bytes": round(avg),
    }
    print("TOTALS " + " ".join(f"{k}={v}" for k, v in totals.items()), file=out)
    return totals


def rollback(data_dir: Path, out=sys.stdout) -> int:
    db_path = data_dir / "analytics.db"
    if not db_path.exists():
        print("no analytics.db", file=out)
        return 0
    conn = sqlite3.connect(str(db_path))
    try:
        cur = conn.execute(
            "DELETE FROM audit_events WHERE event_type='lifecycle' AND message_id LIKE 'bf:%'"
        )
        deleted = cur.rowcount
        try:
            conn.execute("DELETE FROM history_backfill")
        except sqlite3.OperationalError:
            pass  # table never created
        conn.commit()
    finally:
        conn.close()
    print(f"rolled back: deleted_rows={deleted}", file=out)
    return deleted


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m backend.analytics.history_backfill")
    ap.add_argument("--data-dir", required=True, type=Path)
    ap.add_argument("--session")
    mode = ap.add_mutually_exclusive_group(required=True)
    mode.add_argument("--dry-run", action="store_true")
    mode.add_argument("--rollback", action="store_true")
    ap.add_argument("--yes", action="store_true", help="confirm --rollback")
    args = ap.parse_args(argv)
    if args.rollback:
        if not args.yes:
            print("--rollback needs --yes (stop the Backend and back up analytics.db first)",
                  file=sys.stderr)
            return 2
        rollback(args.data_dir)
        return 0
    dry_run(args.data_dir, args.session)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
