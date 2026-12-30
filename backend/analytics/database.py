"""AnalyticsDB: SQLite connection manager for the analytics subsystem.

Owns the audit_events table (issue #1127) and is the designated home for
#1125 cost-tracking tables when that PR lands.

Connection model:
- Single write connection serialized via asyncio.Lock (WAL allows concurrent reads).
- Separate read connection for queries (WAL allows concurrent readers alongside writer).
- busy_timeout=5000 ms on both connections.
"""
from __future__ import annotations

import asyncio
import logging
import sqlite3
import time
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

_VACUUM_MIN_FREE_BYTES = 16 * 1024 * 1024

_DDL = """
PRAGMA auto_vacuum=INCREMENTAL;
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=5000;

CREATE TABLE IF NOT EXISTS audit_events (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp     REAL    NOT NULL,
    source_ts     REAL,
    session_id    TEXT    NOT NULL,
    project_id    TEXT,
    legion_id     TEXT,
    turn_id       TEXT,
    event_type    TEXT    NOT NULL,
    tool_name     TEXT,
    status        TEXT,
    summary       TEXT,
    message_id    TEXT,
    extra_json    TEXT
);

CREATE INDEX IF NOT EXISTS idx_audit_ts
    ON audit_events(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_audit_session_ts
    ON audit_events(session_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_audit_event_type_ts
    ON audit_events(event_type, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_audit_project_ts
    ON audit_events(project_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_audit_session_turn
    ON audit_events(session_id, turn_id);
-- Issue #2430: point lookups of a session's lifecycle rows (stints API) must not walk
-- other event types or other sessions' lifecycle rows. Additive; existing rows untouched.
CREATE INDEX IF NOT EXISTS idx_audit_session_type_ts
    ON audit_events(session_id, event_type, timestamp DESC);

-- Issue #2437: history backfill. Rows written by the backfill carry message_id 'bf:...'
-- (live lifecycle rows have message_id NULL); the partial unique index is the last-line
-- idempotence guard for INSERT OR IGNORE and matches no pre-existing row.
CREATE UNIQUE INDEX IF NOT EXISTS idx_audit_backfill_key
    ON audit_events(session_id, message_id) WHERE message_id LIKE 'bf:%';

CREATE TABLE IF NOT EXISTS history_backfill (
    session_id    TEXT PRIMARY KEY,
    status        TEXT    NOT NULL,
    history_id    TEXT,
    scan_offset   INTEGER NOT NULL DEFAULT 0,
    scan_size     INTEGER NOT NULL DEFAULT 0,
    region_end    REAL,
    first_ts      REAL,
    last_ts       REAL,
    turns         INTEGER NOT NULL DEFAULT 0,
    rows_written  INTEGER NOT NULL DEFAULT 0,
    skipped_lines INTEGER NOT NULL DEFAULT 0,
    reason        TEXT,
    algo_version  INTEGER NOT NULL DEFAULT 1,
    updated_at    REAL    NOT NULL
);

CREATE TABLE IF NOT EXISTS turn_usage (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id            TEXT    NOT NULL,
  turn_seq              INTEGER NOT NULL,
  model                 TEXT,
  input_tokens          INTEGER NOT NULL DEFAULT 0,
  output_tokens         INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens    INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens_5m INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens_1h INTEGER NOT NULL DEFAULT 0,
  is_subagent           INTEGER NOT NULL DEFAULT 0,
  sdk_total_cost_usd    REAL,
  ts                    REAL    NOT NULL,
  UNIQUE(session_id, turn_seq)
);
CREATE INDEX IF NOT EXISTS idx_turn_session ON turn_usage(session_id);
-- Issue #2619: retention pruning deletes turn_usage by age in bounded batches.
CREATE INDEX IF NOT EXISTS idx_turn_ts ON turn_usage(ts);

-- Issue #2639: one row per finished turn that left its (non-ephemeral) session unread, and the
-- moment recording began (the digest says "incomplete" until 24 h of data exist). No text, ids only.
CREATE TABLE IF NOT EXISTS unread_turns (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ts         REAL NOT NULL,
  session_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_unread_turns_ts ON unread_turns(ts);

CREATE TABLE IF NOT EXISTS digest_meta (
  key   TEXT PRIMARY KEY,
  value REAL NOT NULL
);

-- Issue #2671: one row per owner action, stored once when it happens. No text, ids only. ``key``
-- is the idempotence key shared by live recording and the history backfill (msg:<message id>,
-- reply:<reply id>, prompt:<request id>, done:<follow-up id>:<closed at>).
CREATE TABLE IF NOT EXISTS owner_actions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ts         REAL NOT NULL,
  session_id TEXT NOT NULL,
  project_id TEXT,
  class      TEXT NOT NULL,
  key        TEXT NOT NULL UNIQUE,
  source     TEXT NOT NULL DEFAULT 'live'
);
CREATE INDEX IF NOT EXISTS idx_owner_actions_ts ON owner_actions(ts);
CREATE INDEX IF NOT EXISTS idx_owner_actions_session ON owner_actions(session_id, ts);

-- Sessions whose current run already had its first turn (excluded from the report).
CREATE TABLE IF NOT EXISTS owner_action_runs (
  session_id TEXT PRIMARY KEY,
  first_ts   REAL NOT NULL
);

-- Per-session coverage of the owner-action backfill.
CREATE TABLE IF NOT EXISTS owner_action_backfill (
  session_id TEXT PRIMARY KEY,
  status     TEXT NOT NULL,
  history_id TEXT,
  scan_size  INTEGER NOT NULL DEFAULT 0,
  rows       INTEGER NOT NULL DEFAULT 0,
  algo_version INTEGER NOT NULL DEFAULT 1,
  updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS session_usage (
  session_id            TEXT PRIMARY KEY,
  model                 TEXT,
  turn_count            INTEGER NOT NULL DEFAULT 0,
  input_tokens          INTEGER NOT NULL DEFAULT 0,
  output_tokens         INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens    INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens_5m INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens_1h INTEGER NOT NULL DEFAULT 0,
  sdk_total_cost_usd    REAL,
  last_updated          REAL    NOT NULL,
  deleted_at            REAL
);
"""

# Issue #1840: columns added after the initial schema. _DDL's CREATE TABLE IF NOT
# EXISTS only benefits brand-new database files; existing on-disk databases need
# these ALTER TABLE statements applied explicitly, guarded so re-running on every
# startup doesn't raise on an already-added column.
_MIGRATIONS: tuple[tuple[str, str, str], ...] = (
    ("turn_usage", "cache_write_tokens_5m", "INTEGER NOT NULL DEFAULT 0"),
    ("turn_usage", "cache_write_tokens_1h", "INTEGER NOT NULL DEFAULT 0"),
    ("turn_usage", "is_subagent", "INTEGER NOT NULL DEFAULT 0"),
    ("session_usage", "cache_write_tokens_5m", "INTEGER NOT NULL DEFAULT 0"),
    ("session_usage", "cache_write_tokens_1h", "INTEGER NOT NULL DEFAULT 0"),
    # Issue #1941: session deletion must preserve analytics history instead of
    # destroying it. A non-NULL deleted_at marks the session's rows as belonging
    # to a since-deleted session, without ever removing them.
    ("session_usage", "deleted_at", "REAL"),
)


def _migrate_add_column_if_missing(
    conn: sqlite3.Connection, table: str, column: str, ddl_fragment: str
) -> None:
    """Add `column` to `table` via ALTER TABLE, unless it already exists."""
    existing = {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}
    if column in existing:
        return
    conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {ddl_fragment}")


class AnalyticsDB:
    """SQLite connection manager for analytics data.

    Usage::

        db = AnalyticsDB(Path("data/analytics.db"))
        await db.initialize()
        # write
        await db.execute_write("INSERT INTO audit_events ...", params)
        # read
        rows = await db.execute_read("SELECT * FROM audit_events WHERE ...", params)
        await db.close()
    """

    def __init__(self, db_path: Path) -> None:
        self._path = Path(db_path)
        self._write_conn: sqlite3.Connection | None = None
        self._read_conn: sqlite3.Connection | None = None
        self._write_lock = asyncio.Lock()
        self._initialized = False

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------

    async def initialize(self) -> None:
        """Create the database file, apply schema, and configure connections."""
        if self._initialized:
            return
        self._path.parent.mkdir(parents=True, exist_ok=True)
        loop = asyncio.get_event_loop()
        await loop.run_in_executor(None, self._sync_initialize)
        self._initialized = True
        logger.info("AnalyticsDB initialized at %s", self._path)

    def _sync_initialize(self) -> None:
        self._write_conn = sqlite3.connect(str(self._path), check_same_thread=False)
        self._write_conn.row_factory = sqlite3.Row
        self._write_conn.execute("PRAGMA journal_mode=WAL")
        self._write_conn.execute("PRAGMA busy_timeout=5000")
        self._write_conn.executescript(_DDL)
        self._write_conn.execute(
            "INSERT OR IGNORE INTO digest_meta (key, value) VALUES ('unread_tracking_since', ?)",
            (time.time(),),
        )
        self._write_conn.execute(
            "INSERT OR IGNORE INTO digest_meta (key, value) VALUES ('owner_actions_since', ?)",
            (time.time(),),
        )
        for table, column, ddl_fragment in _MIGRATIONS:
            _migrate_add_column_if_missing(self._write_conn, table, column, ddl_fragment)
        self._write_conn.commit()

        self._read_conn = sqlite3.connect(str(self._path), check_same_thread=False)
        self._read_conn.row_factory = sqlite3.Row
        self._read_conn.execute("PRAGMA journal_mode=WAL")
        self._read_conn.execute("PRAGMA busy_timeout=5000")

    async def close(self) -> None:
        loop = asyncio.get_event_loop()
        await loop.run_in_executor(None, self._sync_close)
        self._initialized = False

    def _sync_close(self) -> None:
        if self._write_conn:
            try:
                self._write_conn.close()
            except Exception:
                pass
            self._write_conn = None
        if self._read_conn:
            try:
                self._read_conn.close()
            except Exception:
                pass
            self._read_conn = None

    # ------------------------------------------------------------------
    # Write helpers
    # ------------------------------------------------------------------

    async def execute_write(self, sql: str, params: tuple | list = ()) -> int | None:
        """Execute a single write statement; returns lastrowid."""
        if not self._initialized:
            raise RuntimeError("AnalyticsDB not initialized")
        async with self._write_lock:
            loop = asyncio.get_event_loop()
            return await loop.run_in_executor(None, self._sync_write, sql, params)

    def _sync_write(self, sql: str, params: tuple | list) -> int | None:
        cur = self._write_conn.execute(sql, params)
        self._write_conn.commit()
        return cur.lastrowid

    async def execute_write_many(self, sql: str, rows: list[tuple | list]) -> None:
        """Batch insert multiple rows."""
        if not rows:
            return
        if not self._initialized:
            raise RuntimeError("AnalyticsDB not initialized")
        async with self._write_lock:
            loop = asyncio.get_event_loop()
            await loop.run_in_executor(None, self._sync_write_many, sql, rows)

    def _sync_write_many(self, sql: str, rows: list) -> None:
        self._write_conn.executemany(sql, rows)
        self._write_conn.commit()

    async def execute_transaction(
        self, statements: list[tuple[str, tuple | list]]
    ) -> int:
        """Run several statements under one lock hold and one commit (issue #2437).

        Rolls back everything on error. Returns the total number of rows changed.
        """
        if not statements:
            return 0
        if not self._initialized:
            raise RuntimeError("AnalyticsDB not initialized")
        async with self._write_lock:
            loop = asyncio.get_event_loop()
            return await loop.run_in_executor(None, self._sync_transaction, statements)

    def _sync_transaction(self, statements: list[tuple[str, tuple | list]]) -> int:
        conn = self._write_conn
        changed = 0
        try:
            for sql, params in statements:
                cur = conn.execute(sql, params)
                changed += max(cur.rowcount, 0)
            conn.commit()
        except BaseException:
            conn.rollback()
            raise
        return changed

    async def locked_write(self, fn):
        """Run ``fn(conn)`` (sync, may read and write) under the write lock, in an executor.

        The caller owns commit/rollback. Used by the history backfill to read the
        coverage and write its rows with no live flush in between (issue #2437).
        """
        if not self._initialized:
            raise RuntimeError("AnalyticsDB not initialized")
        async with self._write_lock:
            loop = asyncio.get_event_loop()
            return await loop.run_in_executor(None, fn, self._write_conn)

    # ------------------------------------------------------------------
    # Retention helpers (issue #2619)
    # ------------------------------------------------------------------

    _PRUNE_TARGETS = {"audit_events": "timestamp", "turn_usage": "ts", "unread_turns": "ts",
                      "owner_actions": "ts"}

    async def prune_batch(self, table: str, cutoff: float, limit: int) -> int:
        """Delete up to ``limit`` rows of ``table`` older than ``cutoff``; one short lock hold."""
        column = self._PRUNE_TARGETS[table]
        if not self._initialized:
            raise RuntimeError("AnalyticsDB not initialized")
        sql = (
            f"DELETE FROM {table} WHERE id IN "
            f"(SELECT id FROM {table} WHERE {column} < ? LIMIT ?)"
        )
        async with self._write_lock:
            loop = asyncio.get_event_loop()
            return await loop.run_in_executor(None, self._sync_prune, sql, (cutoff, limit))

    def _sync_prune(self, sql: str, params: tuple) -> int:
        cur = self._write_conn.execute(sql, params)
        self._write_conn.commit()
        return max(cur.rowcount, 0)

    async def reclaim_space(self, max_pages: int = 2000) -> int:
        """Return free pages to the OS in one bounded step; returns the pages still free.

        Incremental-vacuum databases shrink ``max_pages`` at a time. A database created before
        this feature (auto_vacuum off) with a large free list gets ONE ``VACUUM`` that also
        switches it to incremental mode.
        """
        if not self._initialized:
            raise RuntimeError("AnalyticsDB not initialized")
        async with self._write_lock:
            loop = asyncio.get_event_loop()
            return await loop.run_in_executor(None, self._sync_reclaim, max_pages)

    def _sync_reclaim(self, max_pages: int) -> int:
        conn = self._write_conn
        free = conn.execute("PRAGMA freelist_count").fetchone()[0]
        if free == 0:
            return 0
        if conn.execute("PRAGMA auto_vacuum").fetchone()[0] == 2:
            conn.execute(f"PRAGMA incremental_vacuum({int(max_pages)})")
        else:
            total = conn.execute("PRAGMA page_count").fetchone()[0]
            size = conn.execute("PRAGMA page_size").fetchone()[0]
            if free * 4 < total or free * size < _VACUUM_MIN_FREE_BYTES:
                return 0
            conn.execute("PRAGMA auto_vacuum=INCREMENTAL")
            conn.execute("VACUUM")
        conn.commit()
        conn.execute("PRAGMA wal_checkpoint(PASSIVE)").fetchall()
        return conn.execute("PRAGMA freelist_count").fetchone()[0]

    # ------------------------------------------------------------------
    # Read helpers
    # ------------------------------------------------------------------

    async def execute_read(
        self, sql: str, params: tuple | list = ()
    ) -> list[dict[str, Any]]:
        """Execute a SELECT query; returns list of row dicts."""
        if not self._initialized:
            raise RuntimeError("AnalyticsDB not initialized")
        loop = asyncio.get_event_loop()
        return await loop.run_in_executor(None, self._sync_read, sql, params)

    def _sync_read(self, sql: str, params: tuple | list) -> list[dict[str, Any]]:
        cur = self._read_conn.execute(sql, params)
        return [dict(row) for row in cur.fetchall()]

    async def execute_scalar(self, sql: str, params: tuple | list = ()) -> Any:
        """Execute a scalar SELECT (e.g. COUNT); returns first column of first row."""
        if not self._initialized:
            raise RuntimeError("AnalyticsDB not initialized")
        loop = asyncio.get_event_loop()
        return await loop.run_in_executor(None, self._sync_scalar, sql, params)

    def _sync_scalar(self, sql: str, params: tuple | list) -> Any:
        cur = self._read_conn.execute(sql, params)
        row = cur.fetchone()
        return row[0] if row else None
