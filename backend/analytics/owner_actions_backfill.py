"""Backfill of owner actions from existing history (issue #2671), only where the class is certain.

Rows are written ONLY for actions older than ``owner_actions_since`` (live recording owns
everything after it) and newer than the retention cutoff. Certain cases:

* a follow-up reply turn (``metadata.followup_reply.reply_id``): ``followup_response``;
* a permission prompt or question the owner answered: the stored response with decision
  ``allow``, or ``deny`` with the owner's own clarification text (other denials, such as an
  interrupt, are stored with the same wording and are skipped);
* a chat message (or Slack self-DM instruction) whose turn ended before the session's first
  follow-up existed: ``turn_started``. A message in a session that had follow-ups around then is
  skipped, because the agent may have closed one of them in that turn.

Never counted: the first display-user record of the file (first turn of the run), schedules,
agent comms, relay monitors, queue items without the owner stamp (older records), ephemeral
sessions. Keys are shared with live recording, so rows are written with ``INSERT OR IGNORE`` and
a rerun changes nothing. A session is rescanned only until its scan completes (coverage table);
a scan holds one 1 MiB read batch and at most ``CHUNK_ROWS`` rows, runs in a worker thread at a
33% duty cycle, and may be stopped at any time (rows already committed are final).

    uv run python -m backend.analytics.owner_actions_backfill --data-dir DIR --dry-run
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import sqlite3
import sys
import threading
import time
from collections.abc import Callable, Iterator
from datetime import datetime
from pathlib import Path
from typing import Any

from ..message_history_reader import FileMessageHistoryReader
from ..models.messages import LegacyMessageFormatError
from .owner_actions import (
    FOLLOWUP_RESPONSE,
    PROMPT_ANSWERED,
    SINCE_KEY,
    TURN_STARTED,
    display_user_message_id,
    followup_reply_id,
    is_owner_chat,
    message_key,
    prompt_key,
    reply_key,
)

logger = logging.getLogger(__name__)

ALGO_VERSION = 1
CHUNK_ROWS = 500
SCAN_THROTTLE = 2.0  # sleep 2x the busy time per read batch (33% duty cycle)
PAUSE_AFTER_COMMIT = 0.05
BETWEEN_SESSIONS = 0.2
PREFILTERS = ('"type": "user"', '"permission_response"')

Row = tuple[float, str, str]  # (ts, class, key)


def _ts(value: Any) -> float | None:
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def first_followup_created(session_dir: Path) -> float | None | bool:
    """Epoch of the oldest follow-up of the session; None when it never had one; False when the
    file cannot be read (the owner's chat turns are then uncertain)."""
    path = session_dir / "followups.json"
    if not path.exists():
        return None
    try:
        items = json.loads(path.read_text(encoding="utf-8")).get("items") or []
        created = [datetime.fromisoformat(i["created_at"]).timestamp() for i in items]
    except Exception:
        return False
    return min(created) if created else None


def derive_rows(
    reader: Any, first_followup: float | None | bool, *, start: float, before: float,
    cancel: Any = None, throttle: float = 0.0,
) -> Iterator[Row]:
    """Rows of one history file in stream order, for actions with ``start <= ts < before``."""
    seen_first = False
    pending: tuple[float, str] | None = None  # chat awaiting the end of its turn
    last_ts = 0.0

    def settle(end_ts: float) -> Row | None:
        if pending is None or first_followup is False:
            return None
        if first_followup is not None and first_followup <= end_ts:
            return None
        ts, key = pending
        return (ts, TURN_STARTED, key) if start <= ts < before else None

    for _o, _e, rec in reader.iter_records_with_offsets(
        PREFILTERS, cancel=cancel, throttle=throttle
    ):
        rtype = rec.get("type")
        ts = _ts(rec.get("timestamp"))
        if ts is not None:
            last_ts = max(last_ts, ts)
        if rtype == "user":
            message_id = display_user_message_id(rec)
            if message_id is None or ts is None:
                continue
            row = settle(ts)
            pending = None
            if row:
                yield row
            if not seen_first:
                seen_first = True
                continue
            reply_id = followup_reply_id(rec)
            if reply_id:
                if start <= ts < before:
                    yield (ts, FOLLOWUP_RESPONSE, reply_key(reply_id))
            elif is_owner_chat(rec):
                pending = (ts, message_key(message_id))
            continue
        tm = rec.get("_triggering_message") if rtype == "tool_call" else rec
        if not isinstance(tm, dict) or tm.get("type") != "permission_response":
            continue
        request_id = tm.get("request_id")
        decision = tm.get("decision")
        owner_answered = decision == "allow" or (
            decision == "deny" and bool(tm.get("clarification_message"))
        )
        pts = _ts(tm.get("timestamp")) or ts
        if (
            owner_answered and isinstance(request_id, str) and request_id
            and pts is not None and start <= pts < before
        ):
            yield (pts, PROMPT_ANSWERED, prompt_key(request_id))
    row = settle(last_ts)
    if row:
        yield row


def _chunks(rows: Iterator[Row], size: int) -> Iterator[list[Row]]:
    chunk: list[Row] = []
    for row in rows:
        chunk.append(row)
        if len(chunk) >= size:
            yield chunk
            chunk = []
    if chunk:
        yield chunk


class OwnerActionBackfill:
    """One pass over the sessions, started once after startup; stop-safe and idempotent."""

    def __init__(
        self, db: Any, session_manager: Any, retention_days: Callable[[], int], *,
        clock: Callable[[], float] = time.time, throttle: float = SCAN_THROTTLE,
        pause: float = PAUSE_AFTER_COMMIT,
    ) -> None:
        self._db = db
        self._sm = session_manager
        self._retention_days = retention_days
        self._clock = clock
        self._throttle = throttle
        self._pause = pause
        self._cancel = threading.Event()
        self._task: asyncio.Task | None = None
        self.rows_written = 0
        self.sessions_done = 0

    def start(self) -> None:
        if self._task is None:
            self._task = asyncio.ensure_future(self._run())

    async def stop(self) -> None:
        self._cancel.set()
        task, self._task = self._task, None
        if task is not None:
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):
                pass

    async def _run(self) -> None:
        try:
            await self.run_once()
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("owner action backfill stopped unexpectedly")

    async def run_once(self) -> None:
        since = await self._db.execute_scalar(
            "SELECT value FROM digest_meta WHERE key=?", (SINCE_KEY,)
        )
        if since is None:
            return
        start = self._clock() - self._retention_days() * 86400.0
        covered = {
            r["session_id"]: r for r in await self._db.execute_read(
                "SELECT session_id, status, algo_version FROM owner_action_backfill"
            )
        }
        for sid, info in list(self._sm._active_sessions.items()):
            if self._cancel.is_set():
                return
            cov = covered.get(sid)
            if cov and cov["status"] == "complete" and cov["algo_version"] == ALGO_VERSION:
                continue
            if getattr(info, "is_ephemeral", False):
                continue
            created = getattr(info, "created_at", None)
            if created is not None and created.timestamp() >= float(since):
                continue  # every action of this session is recorded live
            await self._scan(sid, getattr(info, "project_id", None), float(since), start)
            await asyncio.sleep(BETWEEN_SESSIONS)

    async def _scan(self, sid: str, project_id: str | None, since: float, start: float) -> None:
        session_dir = Path(self._sm.sessions_dir) / sid
        path = session_dir / "messages.jsonl"
        status, written = "complete", 0
        if not path.exists():
            status = "unrebuildable"
        else:
            try:
                first_fu = await asyncio.to_thread(first_followup_created, session_dir)
                reader = FileMessageHistoryReader(path, label=sid)
                gen = _chunks(
                    derive_rows(reader, first_fu, start=start, before=since,
                                cancel=self._cancel, throttle=self._throttle),
                    CHUNK_ROWS,
                )
                while True:
                    chunk = await asyncio.to_thread(next, gen, None)
                    if self._cancel.is_set():
                        return  # no coverage row: the session is scanned again next time
                    if chunk is None:
                        break
                    written += await self._db.execute_transaction([
                        (
                            "INSERT OR IGNORE INTO owner_actions "
                            "(ts, session_id, project_id, class, key, source) "
                            "VALUES (?, ?, ?, ?, ?, 'backfill')",
                            (ts, sid, project_id, cls, key),
                        )
                        for ts, cls, key in chunk
                    ])
                    await asyncio.sleep(self._pause)
            except (LegacyMessageFormatError, OSError):
                status = "unrebuildable"
            except Exception:
                logger.exception("owner action backfill failed session=%s", sid)
                return
        self.rows_written += written
        self.sessions_done += 1
        await self._db.execute_write(
            "INSERT INTO owner_action_backfill (session_id, status, scan_size, rows, "
            "algo_version, updated_at) VALUES (?, ?, ?, ?, ?, ?) "
            "ON CONFLICT(session_id) DO UPDATE SET status=excluded.status, "
            "scan_size=excluded.scan_size, rows=excluded.rows, "
            "algo_version=excluded.algo_version, updated_at=excluded.updated_at",
            (sid, status, path.stat().st_size if path.exists() else 0, written,
             ALGO_VERSION, self._clock()),
        )
        logger.info("owner action backfill: session=%s status=%s rows=%d", sid, status, written)


# ---------------------------------------------------------------- dry run (read-only, counts only)


def dry_run(data_dir: Path, out=sys.stdout) -> dict:
    """Run the real derivation against the data directory and print COUNTS ONLY; nothing is written
    (``analytics.db`` is opened ``mode=ro``)."""
    sessions_dir = data_dir / "sessions"
    db_path = data_dir / "analytics.db"
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True) if db_path.exists() else None
    now = time.time()
    since = now
    existing: set[str] = set()
    try:
        if conn is not None:
            row = conn.execute("SELECT value FROM digest_meta WHERE key=?", (SINCE_KEY,)).fetchone()
            since = float(row[0]) if row else now
            existing = {r[0] for r in conn.execute("SELECT key FROM owner_actions")}
    except sqlite3.Error:
        pass
    finally:
        if conn is not None:
            conn.close()
    totals = {"sessions": 0, "would_insert": 0, "already_present": 0,
              FOLLOWUP_RESPONSE: 0, PROMPT_ANSWERED: 0, TURN_STARTED: 0}
    ids = sorted(
        p.name for p in sessions_dir.iterdir()
        if p.is_dir() and not p.name.startswith(".") and (p / "messages.jsonl").exists()
    ) if sessions_dir.is_dir() else []
    for sid in ids:
        state = {}
        try:
            state = json.loads((sessions_dir / sid / "state.json").read_text(encoding="utf-8"))
        except Exception:
            pass
        if state.get("is_ephemeral"):
            continue
        totals["sessions"] += 1
        reader = FileMessageHistoryReader(sessions_dir / sid / "messages.jsonl", label=sid)
        try:
            for _t, cls, key in derive_rows(
                reader, first_followup_created(sessions_dir / sid),
                start=0.0, before=since, throttle=0.0,
            ):
                if key in existing:
                    totals["already_present"] += 1
                else:
                    totals["would_insert"] += 1
                    totals[cls] += 1
        except (LegacyMessageFormatError, OSError):
            continue
    print("TOTALS " + " ".join(f"{k}={v}" for k, v in totals.items()), file=out)
    return totals


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m backend.analytics.owner_actions_backfill")
    ap.add_argument("--data-dir", required=True, type=Path)
    ap.add_argument("--dry-run", action="store_true", required=True)
    args = ap.parse_args(argv)
    dry_run(args.data_dir)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
