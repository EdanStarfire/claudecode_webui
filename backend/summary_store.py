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
import uuid
from datetime import datetime, timedelta
from pathlib import Path
from statistics import median
from typing import Any

DB_NAME = "summaries.db"
DEBUG_KEEP = 100
STATUSES = ("done", "failed", "skipped")
RECORDED = "recorded"  # a finished turn that was recorded and never sent to a summarizer (issue #2733)
DEFAULT_KIND = "turn_summary"
MARKS = ("good", "bad")
ASK_MARKS = ("right", "wrong")
JOB_STATUSES = ("done", "failed")  # statuses of jobs that were sent to a summarizer (count for the limit)
MAX_PAGE = 200
MAX_STATS_DAYS = 90
PRUNE_BATCH = 2000

# The comparison page, its totals and the daily limit see only turns sent to the summarizer.
_SENT = f"status != '{RECORDED}' AND (kind IS NULL OR kind = '{DEFAULT_KIND}')"

# A summary the pages may show (issue #2732): finished, has text, not marked Bad, a turn summary.
_USABLE = (
    "status = 'done' AND headline IS NOT NULL AND headline != '' AND (mark IS NULL OR mark != 'bad') "
    f"AND (kind IS NULL OR kind = '{DEFAULT_KIND}')"
)

# Added by #2733 to existing databases (ALTER TABLE, nullable: old rows are kept as they are).
_ADDED_COLUMNS = (
    ("kind", "TEXT"), ("trigger", "TEXT"), ("turn_status", "TEXT"), ("unread", "INTEGER"),
    ("finished_at", "REAL"), ("session_name", "TEXT"), ("project_name", "TEXT"), ("output", "TEXT"),
)
_KEPT_ON_UPDATE = ("trigger", "turn_status", "unread", "finished_at", "session_name", "project_name")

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
    *(name for name, _ in _ADDED_COLUMNS),
)


def start_of_local_day(now: float | None = None) -> float:
    moment = datetime.fromtimestamp(time.time() if now is None else now).astimezone()
    return moment.replace(hour=0, minute=0, second=0, microsecond=0).timestamp()


def _row(raw: sqlite3.Row) -> dict[str, Any]:
    out = dict(raw)
    out["kind"] = out.get("kind") or DEFAULT_KIND
    for key in ("changed", "asks", "ask_marks", "output"):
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
        # issue #2732: called (sync, in the event loop) with the row after a done row was stored or its mark changed
        self.on_change = None

    # ---- lifecycle --------------------------------------------------------------------

    def open(self) -> None:
        with self._lock:
            if self._conn is not None:
                return
            self.path.parent.mkdir(parents=True, exist_ok=True)
            conn = sqlite3.connect(str(self.path), check_same_thread=False)
            conn.row_factory = sqlite3.Row
            conn.executescript(_DDL)
            self._migrate(conn)
            conn.commit()
            self._conn = conn

    @staticmethod
    def _migrate(conn: sqlite3.Connection) -> None:
        """Additive schema changes: missing columns are added, no row is touched."""
        have = {r["name"] for r in conn.execute("PRAGMA table_info(summaries)")}
        for name, kind in _ADDED_COLUMNS:
            if name not in have:
                conn.execute(f'ALTER TABLE summaries ADD COLUMN "{name}" {kind}')
        if "ask_marks" not in have:  # issue #2731: marks of the single asks (JSON list parallel to ``asks``)
            conn.execute("ALTER TABLE summaries ADD COLUMN ask_marks TEXT")
        have_debug = {r["name"] for r in conn.execute("PRAGMA table_info(debug_jobs)")}
        if "kind" not in have_debug:
            conn.execute("ALTER TABLE debug_jobs ADD COLUMN kind TEXT")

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
        values["unread"] = None if values["unread"] is None else int(bool(values["unread"]))
        for key in ("changed", "asks", "output"):
            if values[key] is not None:
                values[key] = json.dumps(values[key], ensure_ascii=False)
        names = ", ".join(f'"{c}"' for c in _COLUMNS)
        marks = ", ".join(f":{c}" for c in _COLUMNS)
        # A recorded or skipped row (never sent; no summarizer free, limit) may be replaced by a later
        # real attempt, a done or failed row never: exactly one row per (session, result id). The
        # turn's own facts (trigger, status, names ...) stay when the attempt carries none.
        sets = ", ".join(
            f'"{c}"=COALESCE(excluded."{c}", summaries."{c}")' if c in _KEPT_ON_UPDATE
            else f'"{c}"=excluded."{c}"'
            for c in _COLUMNS if c not in ("mark", "marked_at")
        )
        sql = (
            f"INSERT INTO summaries ({names}) VALUES ({marks}) "
            f"ON CONFLICT(session_id, result_id) DO UPDATE SET {sets} "
            f"WHERE summaries.status IN ('skipped', '{RECORDED}')"
        )
        with self._lock:
            cur = self._db().execute(sql, values)
            self._db().commit()
            return cur.rowcount > 0

    async def record(self, job: dict[str, Any]) -> bool:
        """Store one job row; False when a done/failed row of this turn already exists."""
        stored = await asyncio.to_thread(self._record, job)
        if stored and job.get("status") == "done":
            await self._notify(job.get("job_id"))
        return stored

    def _get_job(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._db().execute("SELECT * FROM summaries WHERE job_id=?", (job_id,)).fetchone()
        return None if row is None else _row(row)

    async def _notify(self, job_id: Any) -> None:
        if self.on_change is None or not isinstance(job_id, str):
            return
        try:
            row = await asyncio.to_thread(self._get_job, job_id)
            if row is not None:
                self.on_change(row)
        except Exception:
            import logging

            logging.getLogger(__name__).exception("summary change hook failed (no text logged)")

    def _record_turn(self, rec: dict[str, Any]) -> bool:
        values = {key: rec.get(key) for key in _COLUMNS}
        values.update(status=RECORDED, job_id=rec.get("job_id") or str(uuid.uuid4()), kind=DEFAULT_KIND)
        values["ts"] = values["ts"] if values["ts"] is not None else self._clock()
        values["dropped_asks"] = 0
        values["unread"] = None if values["unread"] is None else int(bool(values["unread"]))
        names = ", ".join(f'"{c}"' for c in _COLUMNS)
        marks = ", ".join(f":{c}" for c in _COLUMNS)
        with self._lock:
            cur = self._db().execute(
                f"INSERT INTO summaries ({names}) VALUES ({marks}) ON CONFLICT(session_id, result_id) DO NOTHING",
                values,
            )
            self._db().commit()
            return cur.rowcount > 0

    async def record_turn(self, rec: dict[str, Any]) -> bool:
        """Store the record of one finished turn; False when the turn already has a row (never two)."""
        return await asyncio.to_thread(self._record_turn, rec)

    def _set_record_reason(self, session_id: str, result_id: str, reason: str) -> bool:
        with self._lock:
            cur = self._db().execute(
                "UPDATE summaries SET reason=? WHERE session_id=? AND result_id=? AND status=? AND reason IS NULL",
                (reason, session_id, result_id, RECORDED),
            )
            self._db().commit()
            return cur.rowcount > 0

    async def set_record_reason(self, session_id: str, result_id: str, reason: str) -> bool:
        """Say why a recorded (never sent) turn has no summary; only while it is still only recorded."""
        return await asyncio.to_thread(self._set_record_reason, session_id, result_id, reason)

    def _delete_recorded(self, session_id: str, result_id: str) -> bool:
        with self._lock:
            cur = self._db().execute(
                "DELETE FROM summaries WHERE session_id=? AND result_id=? AND status=?",
                (session_id, result_id, RECORDED),
            )
            self._db().commit()
            return cur.rowcount > 0

    async def delete_recorded(self, session_id: str, result_id: str) -> bool:
        """Remove a recorded-only row (the session was opted out meanwhile)."""
        return await asyncio.to_thread(self._delete_recorded, session_id, result_id)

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
        found = await asyncio.to_thread(self._set_mark, job_id, mark)
        if found:
            await self._notify(job_id)
        return found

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

    def _put_debug(self, job_id: str, input_text: str, raw_output: str, kind: str = DEFAULT_KIND) -> None:
        with self._lock:
            db = self._db()
            db.execute(
                "INSERT OR REPLACE INTO debug_jobs (job_id, ts, input_text, raw_output, kind) VALUES (?,?,?,?,?)",
                (job_id, self._clock(), input_text, raw_output, kind),
            )
            db.execute(
                "DELETE FROM debug_jobs WHERE job_id NOT IN "
                "(SELECT job_id FROM debug_jobs ORDER BY ts DESC, rowid DESC LIMIT ?)",
                (DEBUG_KEEP,),
            )
            db.commit()

    async def put_debug(self, job_id: str, input_text: str, raw_output: str, kind: str = DEFAULT_KIND) -> None:
        await asyncio.to_thread(self._put_debug, job_id, input_text, raw_output, kind)

    def _get_debug(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._db().execute(
                "SELECT job_id, ts, input_text, raw_output, kind FROM debug_jobs WHERE job_id=?", (job_id,)
            ).fetchone()
        return None if row is None else {
            "job_id": row["job_id"], "ts": row["ts"], "input": row["input_text"], "raw_output": row["raw_output"],
            "kind": row["kind"] or DEFAULT_KIND,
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
        self, limit: int, before: float | None, status: str | None, kind: str | None = None,
        unmarked: bool = False,
    ) -> list[dict[str, Any]]:
        sql = "SELECT * FROM summaries"
        where, params = [f"status != '{RECORDED}'"], []
        if kind is None or kind == DEFAULT_KIND:
            where.append(f"(kind IS NULL OR kind = '{DEFAULT_KIND}')")
        else:
            where.append("kind = ?")
            params.append(kind)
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
        kind: str | None = None, unmarked: bool = False,
    ) -> list[dict[str, Any]]:
        """Jobs sent to a summarizer, newest first (turn summaries unless *kind* names another kind)."""
        return await asyncio.to_thread(self._list, limit, before, status, kind, unmarked)

    def _list_records(self, limit: int, before: float | None, session_id: str | None) -> list[dict[str, Any]]:
        where, params = [f"(kind IS NULL OR kind = '{DEFAULT_KIND}')"], []
        if before is not None:
            where.append("ts < ?")
            params.append(before)
        if session_id is not None:
            where.append("session_id = ?")
            params.append(session_id)
        params.append(max(1, min(limit, MAX_PAGE)))
        with self._lock:
            rows = self._db().execute(
                f"SELECT * FROM summaries WHERE {' AND '.join(where)} ORDER BY ts DESC, rowid DESC LIMIT ?",
                params,
            ).fetchall()
        return [_row(r) for r in rows]

    async def list_records(
        self, limit: int = 50, before: float | None = None, session_id: str | None = None
    ) -> list[dict[str, Any]]:
        """Every recorded finished turn (sent or not, deleted sessions included), newest first."""
        return await asyncio.to_thread(self._list_records, limit, before, session_id)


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

    def _turn_summaries(self, session_id: str, run: int, numbers: list[int]) -> dict[int, dict[str, Any]]:
        if not numbers:
            return {}
        marks = ",".join("?" for _ in numbers)
        with self._lock:
            rows = self._db().execute(
                "SELECT turn, headline, changed, rule_headline, ts FROM summaries "
                f"WHERE session_id=? AND run=? AND turn IN ({marks}) AND {_USABLE} ORDER BY ts",
                (session_id, run, *numbers),
            ).fetchall()
        return {r["turn"]: _row(r) for r in rows}  # the newest row of a turn wins

    async def turn_summaries(self, session_id: str, run: int, numbers: list[int]) -> dict[int, dict[str, Any]]:
        """Usable summaries of the turns ``numbers`` of one run of a session, in ONE query."""
        return await asyncio.to_thread(self._turn_summaries, session_id, run, numbers)

    def _latest_usable(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._db().execute(
                "SELECT session_id, result_id, run, turn, headline, changed, rule_headline FROM summaries "
                f"WHERE {_USABLE} AND session_id != '' ORDER BY ts"
            ).fetchall()
        return [_row(r) for r in rows]

    async def latest_usable(self) -> list[dict[str, Any]]:
        """Every usable summary, oldest first (the caller keeps the newest per session)."""
        return await asyncio.to_thread(self._latest_usable)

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

    def _jobs_since(self, since: float, kind: str) -> int:
        which = f"(kind IS NULL OR kind = '{DEFAULT_KIND}')" if kind == DEFAULT_KIND else "kind = ?"
        with self._lock:
            row = self._db().execute(
                f"SELECT COUNT(*) AS n FROM summaries WHERE ts >= ? AND status IN ('done','failed') AND {which}",
                (since,) if kind == DEFAULT_KIND else (since, kind),
            ).fetchone()
        return int(row["n"])

    async def jobs_today(self, now: float | None = None, kind: str = DEFAULT_KIND) -> int:
        """Jobs sent today by *kind* (each kind has its own count; a recorded turn is no job)."""
        return await asyncio.to_thread(self._jobs_since, start_of_local_day(now or self._clock()), kind)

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
                f"FROM summaries WHERE ts >= ? AND {_SENT} GROUP BY day ORDER BY day",
                (since,),
            ).fetchall()
            reason_status = db.execute(
                "SELECT status, reason, COUNT(*) AS n FROM summaries WHERE ts >= ? "
                f"AND status IN ('failed','skipped') AND {_SENT} GROUP BY status, reason ORDER BY n DESC",
                (since,),
            ).fetchall()
            durations = [
                r["duration_s"] for r in db.execute(
                    f"SELECT duration_s FROM summaries WHERE ts >= ? AND status='done' AND duration_s IS NOT NULL AND {_SENT}",
                    (since,),
                )
            ]
            marks = db.execute(
                "SELECT SUM(mark='good') AS good, SUM(mark='bad') AS bad FROM summaries "
                f"WHERE ts >= ? AND status='done' AND {_SENT}",
                (since,),
            ).fetchone()
            unmarked = db.execute(
                f"SELECT COUNT(*) AS n FROM summaries WHERE status='done' AND mark IS NULL AND {_SENT}"
            ).fetchone()
            totals = db.execute(
                "SELECT SUM(status IN ('done','failed')) AS jobs, SUM(status='done') AS done, "
                "SUM(status='failed') AS failed, SUM(status='skipped') AS skipped, "
                f"COALESCE(SUM(cost_usd),0) AS cost FROM summaries WHERE ts >= ? AND {_SENT}",
                (since,),
            ).fetchone()
            by_kind = db.execute(
                "SELECT COALESCE(kind, ?) AS kind, SUM(status IN ('done','failed')) AS jobs, "
                "COALESCE(SUM(cost_usd),0) AS cost FROM summaries WHERE ts >= ? AND status != ? "
                "GROUP BY COALESCE(kind, ?) ORDER BY kind",
                (DEFAULT_KIND, since, RECORDED, DEFAULT_KIND),
            ).fetchall()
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
            "by_kind": [
                {"kind": r["kind"], "jobs": int(r["jobs"] or 0), "cost_usd": float(r["cost"] or 0.0)}
                for r in by_kind
            ],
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
