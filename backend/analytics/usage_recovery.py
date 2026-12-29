"""Usage recovery (issue #2651): rebuild zero / missing ``turn_usage`` rows from ``messages.jsonl``.

    uv run python -m backend.analytics.usage_recovery --data-dir DIR --discover [--json]
    uv run python -m backend.analytics.usage_recovery --data-dir DIR --apply [--session ID]

``--discover`` (alias ``--dry-run``) is strictly read-only (``analytics.db`` is opened ``mode=ro``) and
prints (1) every model found in the stored histories (SDK ids as reported in ``model_usage``:
sessions, turns, the four token kinds, SDK-reported cost, first / last seen, pricing present or not),
(2) the labels the recovered rows would carry (pricing is looked up by that label) and (3) the
recovery totals (sessions, turns, tokens, cost) with the sessions that cannot be recovered. It is
counts and ids only: no message content is read into the report or logged.

Pricing is applied at READ time (``analytics.aggregator`` prices ``turn_usage.model`` against the
current ``pricing.rates``; only the SDK-reported cost is stored). Missing pricing therefore never
blocks ``--apply``; it is a loud warning, and adding the rates later reprices recovered rows.

The per-turn values come from ``analytics.usage.compute_turn_usage``, the same function the live
recorder uses. Rows that already hold usage are never touched; a zero row is updated in place
(``turn_count`` does not grow); a result with no row at all gets one only inside the recovery window
(``--since``, default the day the regression shipped) and retention (``analytics.retention_days``).
Each session is one transaction and a re-run finds nothing left to do, so it is safe to stop and
resume. Archived histories (``archives/``) are NOT covered: rows that only an archive could explain
are reported as ``unmatched_rows``. Stop the Backend (or accept that new live rows keep arriving)
before ``--apply``; back up ``analytics.db`` first.
"""
from __future__ import annotations

import argparse
import bisect
import json
import sqlite3
import sys
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from ..background_tasks import PROCESS_BOUNDARY_SUBTYPES
from ..config_manager import AppConfig, PricingConfig, load_config
from ..message_history_reader import FileMessageHistoryReader
from ..models.messages import LegacyMessageFormatError
from .retention import cutoff_for
from .usage import _accumulate_subagent_usage, compute_turn_usage

REGRESSION_START = datetime(2026, 10, 4, tzinfo=UTC).timestamp()  # #2085 / #2086 shipped
MATCH_BEFORE = 2.0  # a row is written after its result record: ts >= result ts - 2 s
MATCH_AFTER = 300.0
NEAR_ROW_SECONDS = 3600.0  # never insert a "missing" row when any unused row sits this close
PREFILTERS = (
    r'"type"\s*:\s*"result"',
    r'"parent_tool_use_id"\s*:\s*"',
    r'"subtype"\s*:\s*"(?:client_launched|session_failed)"',
)
TOKENS = ("input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens")
_ROW_TOKENS = ("input_tokens", "output_tokens", "cache_write_tokens", "cache_read_tokens")
_ZERO_GUARD = (
    "input_tokens = 0 AND output_tokens = 0 AND cache_write_tokens = 0 AND cache_read_tokens = 0 "
    "AND cache_write_tokens_5m = 0 AND cache_write_tokens_1h = 0 "
    "AND COALESCE(sdk_total_cost_usd, 0) = 0"
)


def _empty_counts() -> dict:
    return {"sessions": set(), "turns": 0, "input_tokens": 0, "output_tokens": 0,
            "cache_write_tokens": 0, "cache_read_tokens": 0, "cost_usd": 0.0,
            "first_seen": None, "last_seen": None}


@dataclass
class TurnFacts:
    """What one result record yields (content-free)."""

    ts: float
    usage: dict
    cost: float | None
    model: str | None
    per_model: dict[str, dict]


@dataclass
class SessionPlan:
    session_id: str
    status: str = "ok"  # ok | no_history | history_unreadable | legacy_format
    deleted: bool = False
    results: int = 0
    rows: int = 0
    updates: list[tuple[int, TurnFacts]] = field(default_factory=list)  # (row id, facts)
    inserts: list[TurnFacts] = field(default_factory=list)
    already_recorded: int = 0
    empty_results: int = 0
    unmatched_rows: int = 0
    skipped_old: int = 0
    skipped_retention: int = 0
    skipped_near_row: int = 0
    models: dict[str, dict] = field(default_factory=dict)  # SDK model -> counts (whole history)


def scan_history(path: Path) -> tuple[list[TurnFacts], str | None]:
    """Stream ``messages.jsonl`` once (bounded memory: facts only) and return the per-turn facts.

    The baseline / subagent accumulator are replayed exactly as the live recorder keeps them.
    """
    reader = FileMessageHistoryReader(path, label=path.parent.name)
    turns: list[TurnFacts] = []
    baseline: dict | None = None
    sub: dict | None = None
    try:
        for _, _, rec in reader.iter_records_with_offsets(PREFILTERS, regex=True):
            kind = rec.get("type")
            meta = rec.get("metadata")
            meta = meta if isinstance(meta, dict) else {}
            if kind == "system" and meta.get("subtype") in PROCESS_BOUNDARY_SUBTYPES:
                baseline = None  # a new CLI process starts its own running totals
            elif kind == "assistant" and meta.get("parent_tool_use_id") and meta.get("usage"):
                sub = _accumulate_subagent_usage(sub, meta["usage"])
            elif kind == "result":
                ts = _ts(rec.get("timestamp"))
                if ts is None:
                    continue
                turn = compute_turn_usage(meta, baseline, sub)
                baseline, sub = turn.baseline, None
                turns.append(TurnFacts(ts, turn.usage, turn.cost, turn.model, turn.per_model))
    except LegacyMessageFormatError:
        return [], "legacy_format"
    except OSError:
        return [], "history_unreadable"
    turns.sort(key=lambda t: t.ts)
    return turns, None


def _ts(value: Any) -> float | None:
    from .history_backfill.derive import coerce_timestamp

    return coerce_timestamp(value)


def _is_zero(row: sqlite3.Row | tuple) -> bool:
    return not any(row[k] for k in (*_ROW_TOKENS, "cache_write_tokens_5m", "cache_write_tokens_1h")) \
        and not (row["sdk_total_cost_usd"] or 0)


def _facts_empty(facts: TurnFacts) -> bool:
    return not any(facts.usage.get(k) for k in TOKENS) and not (facts.cost or 0)


def match_turns(turns: list[TurnFacts], rows: list[sqlite3.Row]) -> tuple[list[tuple[TurnFacts, Any]], list[TurnFacts], list]:
    """Pair each result with the first unused row written just after it (rows sorted by ts)."""
    matched: list[tuple[TurnFacts, Any]] = []
    missing: list[TurnFacts] = []
    used = [False] * len(rows)
    row_ts = [r["ts"] for r in rows]
    for turn in turns:
        lo = bisect.bisect_left(row_ts, turn.ts - MATCH_BEFORE)
        hit = None
        for i in range(lo, len(rows)):
            if row_ts[i] > turn.ts + MATCH_AFTER:
                break
            if not used[i]:
                hit = i
                break
        if hit is None:
            missing.append(turn)
        else:
            used[hit] = True
            matched.append((turn, rows[hit]))
    unused = [r for r, u in zip(rows, used, strict=True) if not u]
    return matched, missing, unused


def _near_any(ts: float, sorted_ts: list[float]) -> bool:
    i = bisect.bisect_left(sorted_ts, ts - NEAR_ROW_SECONDS)
    return i < len(sorted_ts) and sorted_ts[i] <= ts + NEAR_ROW_SECONDS


def plan_session(
    conn: sqlite3.Connection | None, session_id: str, path: Path, *, since: float,
    retention_cutoff: float | None, deleted: bool,
) -> SessionPlan:
    plan = SessionPlan(session_id, deleted=deleted)
    if not path.exists():
        plan.status = "no_history"
        return plan
    turns, err = scan_history(path)
    if err:
        plan.status = err
        return plan
    plan.results = len(turns)
    rows = []
    if conn is not None:
        rows = conn.execute(
            "SELECT * FROM turn_usage WHERE session_id = ? AND is_subagent = 0 ORDER BY ts, turn_seq",
            (session_id,),
        ).fetchall()
    plan.rows = len(rows)
    for t in turns:  # whole-history per-model discovery (every result, not only recovered ones)
        for name, pm in t.per_model.items():
            _add_model(plan.models, name, session_id, t.ts, pm)
    matched, missing, unused = match_turns(turns, rows)
    unused_ts = sorted(r["ts"] for r in unused)
    for turn, row in matched:
        if not _is_zero(row):
            plan.already_recorded += 1
        elif _facts_empty(turn):
            plan.empty_results += 1
        else:
            plan.updates.append((row["id"], turn))
    for turn in missing:
        if turn.ts < since:
            plan.skipped_old += 1
        elif retention_cutoff is not None and turn.ts < retention_cutoff:
            plan.skipped_retention += 1
        elif _facts_empty(turn):
            plan.empty_results += 1
        elif _near_any(turn.ts, unused_ts):
            plan.skipped_near_row += 1  # an unused row sits nearby: no duplicate risk
        else:
            plan.inserts.append(turn)
    plan.unmatched_rows = len(unused)
    return plan


def _add_model(models: dict[str, dict], name: str, session_id: str, ts: float, pm: dict) -> None:
    entry = models.setdefault(name, _empty_counts())
    if not any(pm.get(k) for k in TOKENS) and not (pm.get("cost") or 0):
        return  # carried-over total with no new use this turn
    entry["sessions"].add(session_id)
    entry["turns"] += 1
    entry["input_tokens"] += pm.get("input_tokens", 0)
    entry["output_tokens"] += pm.get("output_tokens", 0)
    entry["cache_write_tokens"] += pm.get("cache_creation_input_tokens", 0)
    entry["cache_read_tokens"] += pm.get("cache_read_input_tokens", 0)
    entry["cost_usd"] += pm.get("cost") or 0.0
    entry["first_seen"] = ts if entry["first_seen"] is None else min(entry["first_seen"], ts)
    entry["last_seen"] = ts if entry["last_seen"] is None else max(entry["last_seen"], ts)


def _merge_models(into: dict[str, dict], part: dict[str, dict]) -> None:
    for name, src in part.items():
        dst = into.setdefault(name, _empty_counts())
        dst["sessions"] |= src["sessions"]
        for k in ("turns", "input_tokens", "output_tokens", "cache_write_tokens",
                  "cache_read_tokens", "cost_usd"):
            dst[k] += src[k]
        for k, fn in (("first_seen", min), ("last_seen", max)):
            vals = [v for v in (dst[k], src[k]) if v is not None]
            dst[k] = fn(vals) if vals else None


def _iso(ts: float | None) -> str | None:
    return datetime.fromtimestamp(ts, UTC).strftime("%Y-%m-%dT%H:%M:%SZ") if ts is not None else None


def _model_report(models: dict[str, dict], pricing: PricingConfig) -> list[dict]:
    out = []
    for name, c in sorted(models.items(), key=lambda kv: -kv[1]["output_tokens"]):
        out.append({
            "model": name, "sessions": len(c["sessions"]), "turns": c["turns"],
            "input_tokens": c["input_tokens"], "output_tokens": c["output_tokens"],
            "cache_write_tokens": c["cache_write_tokens"], "cache_read_tokens": c["cache_read_tokens"],
            "sdk_cost_usd": round(c["cost_usd"], 6),
            "first_seen": _iso(c["first_seen"]), "last_seen": _iso(c["last_seen"]),
            "pricing_known": pricing.get_rates(name)[1],
        })
    return out


def _row_label(existing: str | None, facts: TurnFacts) -> str | None:
    """Label of a recovered row: a catalog routing alias (``catalog--model``) written by the live
    label rules is kept; otherwise the SDK-reported model, else the existing label."""
    if existing and "--" in existing:
        return existing
    return facts.model or existing


def _session_ids(data_dir: Path) -> list[str]:
    sdir = data_dir / "sessions"
    if not sdir.is_dir():
        return []
    return sorted(p.name for p in sdir.iterdir()
                  if p.is_dir() and not p.name.startswith(".") and (p / "messages.jsonl").exists())


def _open_ro(db_path: Path) -> sqlite3.Connection | None:
    if not db_path.exists():
        return None
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    return conn


def _retention_cutoff(conn: sqlite3.Connection | None, config: AppConfig) -> float | None:
    """Same anchor as ``AnalyticsRetentionService``: the newest stored row, never later than now."""
    if conn is None:
        return None
    try:
        newest = conn.execute("SELECT MAX(ts) FROM turn_usage").fetchone()[0]
    except sqlite3.Error:
        return None
    anchor = min(newest, time.time()) if newest is not None else time.time()
    return cutoff_for(config.analytics.retention_days, anchor)


def build_report(
    data_dir: Path, config: AppConfig, *, session: str | None = None, since: float = REGRESSION_START,
    conn: sqlite3.Connection | None = None, apply: bool = False, now: float | None = None,
) -> dict:
    """Plan (and with ``apply`` write) the recovery; returns the JSON-able report."""
    own = conn is None
    if own:
        conn = _open_ro(data_dir / "analytics.db") if not apply else _open_rw(data_dir / "analytics.db")
    cutoff = _retention_cutoff(conn, config)
    ids = _session_ids(data_dir)
    deleted_ids: set[str] = set()
    db_ids: set[str] = set()
    if conn is not None:
        try:
            db_ids = {r[0] for r in conn.execute(
                "SELECT DISTINCT session_id FROM turn_usage WHERE is_subagent = 0")}
            deleted_ids = {r[0] for r in conn.execute(
                "SELECT session_id FROM session_usage WHERE deleted_at IS NOT NULL")}
        except sqlite3.Error:
            pass
    no_dir = sorted(db_ids - set(ids))
    if session:
        ids, no_dir = [i for i in ids if i == session], [i for i in no_dir if i == session]
    all_models: dict[str, dict] = {}
    recover_models: dict[str, dict] = {}
    totals = {"sessions_scanned": 0, "sessions_with_changes": 0, "rows_to_update": 0,
              "rows_to_insert": 0, "already_recorded": 0, "empty_results": 0,
              "unmatched_rows": 0, "skipped_before_window": 0, "skipped_by_retention": 0, "skipped_near_unused_row": 0,
              "input_tokens": 0, "output_tokens": 0, "cache_write_tokens": 0,
              "cache_read_tokens": 0, "sdk_cost_usd": 0.0}
    problems: list[dict] = []
    written = 0
    try:
        for sid in ids:
            plan = plan_session(conn, sid, data_dir / "sessions" / sid / "messages.jsonl",
                                since=since, retention_cutoff=cutoff, deleted=sid in deleted_ids)
            if plan.status != "ok":
                problems.append({"session": sid, "status": plan.status, "deleted": plan.deleted})
                continue
            totals["sessions_scanned"] += 1
            _merge_models(all_models, plan.models)
            changes = len(plan.updates) + len(plan.inserts)
            totals["sessions_with_changes"] += 1 if changes else 0
            totals["rows_to_update"] += len(plan.updates)
            totals["rows_to_insert"] += len(plan.inserts)
            totals["already_recorded"] += plan.already_recorded
            totals["empty_results"] += plan.empty_results
            totals["unmatched_rows"] += plan.unmatched_rows
            totals["skipped_before_window"] += plan.skipped_old
            totals["skipped_by_retention"] += plan.skipped_retention
            totals["skipped_near_unused_row"] += plan.skipped_near_row
            labels = {rid: None for rid, _ in plan.updates}
            if conn is not None and plan.updates:
                for rid, label in conn.execute(
                    f"SELECT id, model FROM turn_usage WHERE id IN ({','.join('?' * len(plan.updates))})",
                    [rid for rid, _ in plan.updates],
                ):
                    labels[rid] = label
            for rid, facts in plan.updates:
                _tally(totals, recover_models, sid, facts, _row_label(labels.get(rid), facts))
            for facts in plan.inserts:
                _tally(totals, recover_models, sid, facts, _row_label(None, facts))
            if apply and changes:
                written += _apply_session(conn, plan, labels)
    finally:
        if own and conn is not None:
            conn.close()
    pricing = config.pricing
    discovered = _model_report(all_models, pricing)
    labels_report = _model_report(recover_models, pricing)
    unpriced = sorted({m["model"] for m in discovered + labels_report if not m["pricing_known"]})
    totals["sdk_cost_usd"] = round(totals["sdk_cost_usd"], 6)
    return {
        "mode": "apply" if apply else "dry_run",
        "since": _iso(since), "retention_cutoff": _iso(cutoff),
        "pricing_applied_at": "read_time",
        "pricing_note": "Cost estimates are computed at read time from the CURRENT pricing.rates, "
                        "looked up by turn_usage.model; recovered rows are repriced when rates are added. "
                        "Unpriced models are estimated with the default model's rates (rates_known=false).",
        "unpriced_models": unpriced,
        "models_in_history": discovered,
        "recovered_row_labels": labels_report,
        "totals": totals,
        "rows_written": written,
        "unrecoverable_sessions": problems,
        "sessions_without_history": [
            {"session": s, "deleted": s in deleted_ids, "status": "no_history"} for s in no_dir],
        "archives": "not_covered: histories under archives/ are not read; rows only an archive "
                    "could explain are counted in totals.unmatched_rows",
    }


def _tally(totals: dict, recover_models: dict, sid: str, facts: TurnFacts, label: str | None) -> None:
    u = facts.usage
    totals["input_tokens"] += int(u.get("input_tokens", 0))
    totals["output_tokens"] += int(u.get("output_tokens", 0))
    totals["cache_write_tokens"] += int(u.get("cache_creation_input_tokens", 0))
    totals["cache_read_tokens"] += int(u.get("cache_read_input_tokens", 0))
    totals["sdk_cost_usd"] += facts.cost or 0.0
    _add_model(recover_models, label or "(none)", sid, facts.ts, {
        **{k: int(u.get(k, 0)) for k in TOKENS}, "cost": facts.cost or 0.0, "turns": 1})


def _open_rw(db_path: Path) -> sqlite3.Connection | None:
    if not db_path.exists():
        return None
    conn = sqlite3.connect(str(db_path), timeout=30)
    conn.row_factory = sqlite3.Row
    return conn


def _row_values(facts: TurnFacts) -> tuple:
    u = facts.usage
    cache_write = int(u.get("cache_creation_input_tokens") or u.get("cache_write_tokens") or 0)
    return (int(u.get("input_tokens", 0)), int(u.get("output_tokens", 0)), cache_write,
            int(u.get("cache_read_input_tokens", 0)), int(u.get("cache_write_tokens_5m", 0)),
            int(u.get("cache_write_tokens_1h", 0)), facts.cost)


def _apply_session(conn: sqlite3.Connection, plan: SessionPlan, labels: dict) -> int:
    """One transaction per session: guarded in-place updates, inserts, aggregate re-sum."""
    from ..analytics_store import SESSION_AGGREGATE_SQL

    written = 0
    with conn:
        for rid, facts in plan.updates:
            cur = conn.execute(
                f"UPDATE turn_usage SET model = ?, input_tokens = ?, output_tokens = ?, "
                f"cache_write_tokens = ?, cache_read_tokens = ?, cache_write_tokens_5m = ?, "
                f"cache_write_tokens_1h = ?, sdk_total_cost_usd = ? WHERE id = ? AND {_ZERO_GUARD}",
                (_row_label(labels.get(rid), facts), *_row_values(facts), rid),
            )
            written += cur.rowcount
        if plan.inserts:
            seq = conn.execute("SELECT COALESCE(MAX(turn_seq), 0) FROM turn_usage WHERE session_id = ?",
                               (plan.session_id,)).fetchone()[0]
            for facts in plan.inserts:
                seq += 1
                cur = conn.execute(
                    "INSERT OR IGNORE INTO turn_usage (session_id, turn_seq, model, input_tokens, "
                    "output_tokens, cache_write_tokens, cache_read_tokens, cache_write_tokens_5m, "
                    "cache_write_tokens_1h, is_subagent, sdk_total_cost_usd, ts) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
                    (plan.session_id, seq, _row_label(None, facts), *_row_values(facts), facts.ts),
                )
                written += cur.rowcount
        last = conn.execute(
            "SELECT model FROM turn_usage WHERE session_id = ? AND model IS NOT NULL "
            "ORDER BY ts DESC LIMIT 1", (plan.session_id,)).fetchone()
        conn.execute(SESSION_AGGREGATE_SQL, (plan.session_id, last[0] if last else None,
                                             time.time(), plan.session_id))
    return written


def render_text(report: dict) -> str:
    lines = [f"USAGE RECOVERY ({report['mode']}); recovery window since {report['since']}, "
             f"retention cutoff {report['retention_cutoff']}", ""]
    lines.append("Pricing is applied at READ time from the current pricing.rates (looked up by the row's "
                 "model label); apply is never blocked by missing pricing.")
    if report["unpriced_models"]:
        lines.append("!! WARNING: NO PRICING for: " + ", ".join(report["unpriced_models"]))
        lines.append("!! Add rates (Settings > Pricing) before relying on cost estimates; recovered rows "
                     "reprice automatically.")
    lines += ["", "MODELS FOUND IN STORED HISTORIES (SDK-reported, from model_usage; includes subagents)"]
    lines += _table(report["models_in_history"])
    lines += ["", "LABELS OF THE ROWS THAT WOULD BE RECOVERED (pricing is looked up by this label)"]
    lines += _table(report["recovered_row_labels"])
    t = report["totals"]
    lines += ["", "TOTALS " + " ".join(f"{k}={v}" for k, v in t.items())]
    if report["mode"] == "apply":
        lines.append(f"rows_written={report['rows_written']}")
    for p in report["unrecoverable_sessions"]:
        lines.append(f"UNRECOVERABLE session={p['session']} status={p['status']} deleted={p['deleted']}")
    lines.append(f"sessions with rows but no history file: {len(report['sessions_without_history'])} "
                 f"(deleted: {sum(1 for s in report['sessions_without_history'] if s['deleted'])})")
    lines.append("ARCHIVES: " + report["archives"])
    return "\n".join(lines)


def _table(models: list[dict]) -> list[str]:
    if not models:
        return ["  (none)"]
    head = ("model", "sessions", "turns", "input", "output", "cache_write", "cache_read",
            "sdk_cost_usd", "first_seen", "last_seen", "priced")
    rows = [[m["model"], m["sessions"], m["turns"], m["input_tokens"], m["output_tokens"],
             m["cache_write_tokens"], m["cache_read_tokens"], m["sdk_cost_usd"], m["first_seen"],
             m["last_seen"], "yes" if m["pricing_known"] else "NO"] for m in models]
    widths = [max(len(str(r[i])) for r in [head, *rows]) for i in range(len(head))]
    return ["  " + "  ".join(str(c).ljust(w) for c, w in zip(r, widths, strict=True))
            for r in [head, *rows]]


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m backend.analytics.usage_recovery")
    ap.add_argument("--data-dir", required=True, type=Path)
    ap.add_argument("--config-file", type=Path, help="config.json holding pricing / retention")
    ap.add_argument("--session")
    ap.add_argument("--since", help="ISO date: do not insert missing rows older than this")
    mode = ap.add_mutually_exclusive_group(required=True)
    mode.add_argument("--discover", "--dry-run", dest="discover", action="store_true")
    mode.add_argument("--apply", action="store_true")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)
    config = load_config(args.config_file)
    since = (datetime.fromisoformat(args.since).replace(tzinfo=UTC).timestamp()
             if args.since else REGRESSION_START)
    if args.apply and not (args.data_dir / "analytics.db").exists():
        print("no analytics.db in --data-dir", file=sys.stderr)
        return 2
    report = build_report(args.data_dir, config, session=args.session, since=since, apply=args.apply)
    print(json.dumps(report, indent=2) if args.json else render_text(report))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
