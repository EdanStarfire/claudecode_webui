"""Storage of summarizer jobs (issue #2724): its OWN database file.

``analytics.db`` is free of content by design and must stay so; summaries hold text, so they live in
``summaries.db``. One row per summarized turn, unique by (session, result id); run and turn are always
stored together (turn numbers restart after a reset). Failed and skipped jobs keep a reason and no
summary text. Rows are never removed with a reset or a session deletion: only ``analytics.retention_days``
prunes them. While the debug view is on the exact input and raw output of the last ``DEBUG_KEEP`` jobs
are kept in a second table; turning the view off deletes them. Text is never logged.
"""
from __future__ import annotations

import asyncio
import json
import sqlite3
import threading
import time
from datetime import datetime, timedelta
from pathlib import Path
from statistics import median
from typing import Any

DB_NAME = "summaries.db"
DEBUG_KEEP = 100
STATUSES = ("done", "failed", "skipped")
MARKS = ("good", "bad")
ASK_MARKS = ("right", "wrong")
JOB_STATUSES = ("done", "failed")  # statuses of jobs that were sent to a summarizer (count for the limit)
MAX_PAGE = 200
MAX_STATS_DAYS = 90
PRUNE_BATCH = 2000

_DDL = """
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=5000;
PRAGMA auto_vacuum=INCREMENTAL;

CREATE TABLE IF NOT EXISTS summaries (
    job_id           TEXT PRIMARY KEY,
    session_id       TEXT NOT NULL,
    result_id        TEXT NOT NULL,
    run              INTEGER,
    turn             INTEGER NOT NULL,
    project_id       TEXT,
    ts               REAL NOT NULL,
    status           TEXT NOT NULL,
    reason           TEXT,
    rule             TEXT,
    rule_headline    TEXT,
    headline         TEXT,
    outcome          TEXT,
    changed          TEXT,
    asks             TEXT,
    dropped_asks     INTEGER NOT NULL DEFAULT 0,
    model            TEXT,
    template_version TEXT,
    input_tokens     INTEGER,
    output_tokens    INTEGER,
    cost_usd         REAL,
    duration_s       REAL,
    mark             TEXT,
    marked_at        REAL,
    UNIQUE(session_id, result_id)
);
CREATE INDEX IF NOT EXISTS idx_summaries_ts ON summaries(ts DESC);

CREATE TABLE IF NOT EXISTS debug_jobs (
    job_id     TEXT PRIMARY KEY,
    ts         REAL NOT NULL,
    input_text TEXT,
    raw_output TEXT
);
"""

_COLUMNS = (
    "job_id", "session_id", "result_id", "run", "turn", "project_id", "ts", "status", "reason", "rule",
    "rule_headline", "headline", "outcome", "changed", "asks", "dropped_asks", "model",
    "template_version", "input_tokens", "output_tokens", "cost_usd", "duration_s", "mark", "marked_at",
)


def start_of_local_day(now: float | None = None) -> float:
    moment = datetime.fromtimestamp(time.time() if now is None else now).astimezone()
    return moment.replace(hour=0, minute=0, second=0, microsecond=0).timestamp()


def _row(raw: sqlite3.Row) -> dict[str, Any]:
    out = dict(raw)
    for key in ("changed", "asks", "ask_marks"):
        value = out.get(key)
        out[key] = json.loads(value) if isinstance(value, str) else None
    out["ask_marks"] = _aligned_marks(out["asks"], out["ask_marks"])
    return out


def _aligned_marks(asks: list | None, marks: list | None) -> list[str | None] | None:
    """One mark per ask (``None`` = unmarked); rows without asks, or stored before ask marks, have none."""
    if not asks:
        return None
    stored = marks if isinstance(marks, list) else []
    return [stored[i] if i < len(stored) and stored[i] in ASK_MARKS else None for i in range(len(asks))]


class SummaryStore:
    """Synchronous sqlite store; every public coroutine runs it in a worker thread."""

    def __init__(self, data_dir: Path, clock=time.time) -> None:
        self.path = Path(data_dir) / DB_NAME
        self._clock = clock
        self._lock = threading.RLock()
        self._conn: sqlite3.Connection | None = None

    # ---- lifecycle --------------------------------------------------------------------

    def open(self) -> None:
        with self._lock:
            if self._conn is not None:
                return
            self.path.parent.mkdir(parents=True, exist_ok=True)
            conn = sqlite3.connect(str(self.path), check_same_thread=False)
            conn.row_factory = sqlite3.Row
            conn.executescript(_DDL)
            # issue #2731: marks of the single asks (JSON list parallel to ``asks``); added to older files
            if "ask_marks" not in {r["name"] for r in conn.execute("PRAGMA table_info(summaries)")}:
                conn.execute("ALTER TABLE summaries ADD COLUMN ask_marks TEXT")
            conn.commit()
            self._conn = conn

    def close(self) -> None:
        with self._lock:
            if self._conn is not None:
                self._conn.close()
                self._conn = None

    def _db(self) -> sqlite3.Connection:
        if self._conn is None:
            self.open()  # opened on first use (the lock is reentrant)
        assert self._conn is not None
        return self._conn

    # ---- writes -----------------------------------------------------------------------

    def _record(self, job: dict[str, Any]) -> bool:
        values = {key: job.get(key) for key in _COLUMNS}
        values["ts"] = values["ts"] if values["ts"] is not None else self._clock()
        values["dropped_asks"] = int(values["dropped_asks"] or 0)
        for key in ("changed", "asks"):
            if values[key] is not None:
                values[key] = json.dumps(values[key], ensure_ascii=False)
        names = ", ".join(_COLUMNS)
        marks = ", ".join(f":{c}" for c in _COLUMNS)
        # A skipped row (no summarizer free, limit) may be replaced by a later real attempt, a done or
        # failed row never: exactly one stored result per (session, result id).
        sql = (
            f"INSERT INTO summaries ({names}) VALUES ({marks}) "
            "ON CONFLICT(session_id, result_id) DO UPDATE SET "
            + ", ".join(f"{c}=excluded.{c}" for c in _COLUMNS if c not in ("mark", "marked_at"))
            + " WHERE summaries.status='skipped'"
        )
        with self._lock:
            cur = self._db().execute(sql, values)
            self._db().commit()
            return cur.rowcount > 0

    async def record(self, job: dict[str, Any]) -> bool:
        """Store one job row; False when a done/failed row of this turn already exists."""
        return await asyncio.to_thread(self._record, job)

    def _set_mark(self, job_id: str, mark: str | None) -> bool:
        with self._lock:
            cur = self._db().execute(
                "UPDATE summaries SET mark=?, marked_at=? WHERE job_id=?",
                (mark, None if mark is None else self._clock(), job_id),
            )
            self._db().commit()
            return cur.rowcount > 0

    async def set_mark(self, job_id: str, mark: str | None) -> bool:
        if mark is not None and mark not in MARKS:
            raise ValueError("mark must be 'good', 'bad' or null")
        return await asyncio.to_thread(self._set_mark, job_id, mark)

    def _set_ask_mark(self, job_id: str, index: int, mark: str | None) -> bool:
        with self._lock:
            row = self._db().execute(
                "SELECT asks, ask_marks FROM summaries WHERE job_id=? AND status='done'", (job_id,)
            ).fetchone()
            if row is None:
                return False
            asks = json.loads(row["asks"]) if isinstance(row["asks"], str) else None
            if not asks or not 0 <= index < len(asks):
                return False
            stored = json.loads(row["ask_marks"]) if isinstance(row["ask_marks"], str) else None
            marks = _aligned_marks(asks, stored) or []
            marks[index] = mark
            self._db().execute(
                "UPDATE summaries SET ask_marks=? WHERE job_id=?", (json.dumps(marks), job_id)
            )
            self._db().commit()
            return True

    async def set_ask_mark(self, job_id: str, index: int, mark: str | None) -> bool:
        """Right / Wrong / cleared mark of one ask; never touches the row's own mark."""
        if mark is not None and mark not in ASK_MARKS:
            raise ValueError("mark must be 'right', 'wrong' or null")
        if isinstance(index, bool) or not isinstance(index, int):
            raise ValueError("index must be an integer")
        return await asyncio.to_thread(self._set_ask_mark, job_id, index, mark)

    # ---- debug capture ----------------------------------------------------------------

    def _put_debug(self, job_id: str, input_text: str, raw_output: str) -> None:
        with self._lock:
            db = self._db()
            db.execute(
                "INSERT OR REPLACE INTO debug_jobs (job_id, ts, input_text, raw_output) VALUES (?,?,?,?)",
                (job_id, self._clock(), input_text, raw_output),
            )
            db.execute(
                "DELETE FROM debug_jobs WHERE job_id NOT IN "
                "(SELECT job_id FROM debug_jobs ORDER BY ts DESC, rowid DESC LIMIT ?)",
                (DEBUG_KEEP,),
            )
            db.commit()

    async def put_debug(self, job_id: str, input_text: str, raw_output: str) -> None:
        await asyncio.to_thread(self._put_debug, job_id, input_text, raw_output)

    def _get_debug(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._db().execute(
                "SELECT job_id, ts, input_text, raw_output FROM debug_jobs WHERE job_id=?", (job_id,)
            ).fetchone()
        return None if row is None else {
            "job_id": row["job_id"], "ts": row["ts"], "input": row["input_text"], "raw_output": row["raw_output"],
        }

    async def get_debug(self, job_id: str) -> dict[str, Any] | None:
        return await asyncio.to_thread(self._get_debug, job_id)

    def _debug_ids(self) -> list[str]:
        with self._lock:
            return [r["job_id"] for r in self._db().execute("SELECT job_id FROM debug_jobs")]

    async def debug_ids(self) -> list[str]:
        return await asyncio.to_thread(self._debug_ids)

    def _clear_debug(self) -> int:
        with self._lock:
            cur = self._db().execute("DELETE FROM debug_jobs")
            self._db().commit()
            return cur.rowcount

    async def clear_debug(self) -> int:
        """Delete every kept input / raw output (the debug view went off)."""
        return await asyncio.to_thread(self._clear_debug)

    # ---- reads ------------------------------------------------------------------------

    def _list(
        self, limit: int, before: float | None, status: str | None, unmarked: bool = False
    ) -> list[dict[str, Any]]:
        sql = "SELECT * FROM summaries"
        where, params = [], []
        # only jobs that were sent to a summarizer (other row kinds, e.g. recorded turns, are never listed)
        where.append("status IN ('done','failed','skipped')")
        if unmarked:  # finished with a summary and no Good / Bad mark (asks do not count)
            where.append("status = 'done' AND mark IS NULL")
        if before is not None:
            where.append("ts < ?")
            params.append(before)
        if status is not None:
            where.append("status = ?")
            params.append(status)
        if where:
            sql += " WHERE " + " AND ".join(where)
        sql += " ORDER BY ts DESC, rowid DESC LIMIT ?"
        params.append(max(1, min(limit, MAX_PAGE)))
        with self._lock:
            rows = self._db().execute(sql, params).fetchall()
        return [_row(r) for r in rows]

    async def list_jobs(
        self, limit: int = 50, before: float | None = None, status: str | None = None,
        unmarked: bool = False,
    ) -> list[dict[str, Any]]:
        return await asyncio.to_thread(self._list, limit, before, status, unmarked)

    def _ask_rows(self, since: float) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._db().execute(
                "SELECT session_id, run, turn, asks, ask_marks FROM summaries "
                "WHERE ts >= ? AND status='done' AND asks IS NOT NULL",
                (since,),
            ).fetchall()
        return [r for r in (_row(x) for x in rows) if r["asks"]]

    async def ask_rows(self, since: float) -> list[dict[str, Any]]:
        """Done rows of the period that have asks (session, run, turn, asks, ask_marks)."""
        return await asyncio.to_thread(self._ask_rows, since)

    def _get(self, session_id: str, result_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._db().execute(
                "SELECT * FROM summaries WHERE session_id=? AND result_id=?", (session_id, result_id)
            ).fetchone()
        return None if row is None else _row(row)

    async def get(self, session_id: str, result_id: str) -> dict[str, Any] | None:
        return await asyncio.to_thread(self._get, session_id, result_id)

    def _has_final(self, session_id: str, result_id: str) -> bool:
        with self._lock:
            row = self._db().execute(
                "SELECT 1 FROM summaries WHERE session_id=? AND result_id=? AND status IN ('done','failed')",
                (session_id, result_id),
            ).fetchone()
        return row is not None

    async def has_final(self, session_id: str, result_id: str) -> bool:
        """True when this turn already has a done or failed row (a skipped one may be retried)."""
        return await asyncio.to_thread(self._has_final, session_id, result_id)

    def _jobs_since(self, since: float) -> int:
        with self._lock:
            row = self._db().execute(
                "SELECT COUNT(*) AS n FROM summaries WHERE ts >= ? AND status IN ('done','failed')", (since,)
            ).fetchone()
        return int(row["n"])

    async def jobs_today(self, now: float | None = None) -> int:
        return await asyncio.to_thread(self._jobs_since, start_of_local_day(now or self._clock()))

    def _stats(self, days: int, now: float) -> dict[str, Any]:
        first_day = datetime.fromtimestamp(now).astimezone().replace(
            hour=0, minute=0, second=0, microsecond=0
        ) - timedelta(days=days - 1)
        since = first_day.timestamp()
        with self._lock:
            db = self._db()
            per_day = db.execute(
                "SELECT date(ts,'unixepoch','localtime') AS day, "
                "SUM(status IN ('done','failed')) AS jobs, SUM(status='failed') AS failed, "
                "SUM(status='skipped') AS skipped, COALESCE(SUM(cost_usd),0) AS cost "
                "FROM summaries WHERE ts >= ? GROUP BY day ORDER BY day",
                (since,),
            ).fetchall()
            reason_status = db.execute(
                "SELECT status, reason, COUNT(*) AS n FROM summaries WHERE ts >= ? "
                "AND status IN ('failed','skipped') GROUP BY status, reason ORDER BY n DESC",
                (since,),
            ).fetchall()
            durations = [
                r["duration_s"] for r in db.execute(
                    "SELECT duration_s FROM summaries WHERE ts >= ? AND status='done' AND duration_s IS NOT NULL",
                    (since,),
                )
            ]
            marks = db.execute(
                "SELECT SUM(mark='good') AS good, SUM(mark='bad') AS bad FROM summaries "
                "WHERE ts >= ? AND status='done'",
                (since,),
            ).fetchone()
            unmarked = db.execute(
                "SELECT COUNT(*) AS n FROM summaries WHERE status='done' AND mark IS NULL"
            ).fetchone()
            totals = db.execute(
                "SELECT SUM(status IN ('done','failed')) AS jobs, SUM(status='done') AS done, "
                "SUM(status='failed') AS failed, SUM(status='skipped') AS skipped, "
                "COALESCE(SUM(cost_usd),0) AS cost FROM summaries WHERE ts >= ?",
                (since,),
            ).fetchone()
        good, bad = int(marks["good"] or 0), int(marks["bad"] or 0)
        marked = good + bad
        return {
            "days": days,
            "since": since,
            "per_day": [
                {"day": r["day"], "jobs": int(r["jobs"] or 0), "failed": int(r["failed"] or 0),
                 "skipped": int(r["skipped"] or 0), "cost_usd": float(r["cost"] or 0.0)}
                for r in per_day
            ],
            "by_reason": [
                {"status": r["status"], "reason": r["reason"] or "unknown", "count": int(r["n"])}
                for r in reason_status
            ],
            "totals": {
                "jobs": int(totals["jobs"] or 0), "done": int(totals["done"] or 0),
                "failed": int(totals["failed"] or 0), "skipped": int(totals["skipped"] or 0),
                "cost_usd": float(totals["cost"] or 0.0),
            },
            "median_duration_s": round(median(durations), 3) if durations else None,
            "unmarked": int(unmarked["n"]),
            "marked": marked,
            "good": good,
            "bad": bad,
            "good_share": (good / marked) if marked else None,
        }

    async def stats(self, days: int = 14, now: float | None = None) -> dict[str, Any]:
        days = max(1, min(int(days), MAX_STATS_DAYS))
        return await asyncio.to_thread(self._stats, days, now or self._clock())

    # ---- retention --------------------------------------------------------------------

    def _prune(self, days: int, now: float | None) -> int:
        with self._lock:
            db = self._db()
            newest = db.execute("SELECT MAX(ts) AS t FROM summaries").fetchone()["t"]
            if newest is None:
                return 0
            # anchored to the newest stored row (never later than now): an idle install or a clock
            # jump cannot wipe the database
            cutoff = min(now if now is not None else self._clock(), float(newest)) - days * 86400.0
            total = 0
            while True:
                cur = db.execute(
                    "DELETE FROM summaries WHERE job_id IN (SELECT job_id FROM summaries WHERE ts < ? LIMIT ?)",
                    (cutoff, PRUNE_BATCH),
                )
                db.commit()
                total += max(cur.rowcount, 0)
                if cur.rowcount < PRUNE_BATCH:
                    break
            if total:
                db.execute("PRAGMA incremental_vacuum(2000)")
            return total

    async def prune(self, days: int, now: float | None = None) -> int:
        return await asyncio.to_thread(self._prune, days, now)
