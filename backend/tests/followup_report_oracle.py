"""TEST-ONLY oracle for ``GET /api/followups/report`` (issue #2676). Not collected by pytest, imports nothing from ``backend``.

    uv run python backend/tests/followup_report_oracle.py --data-dir DIR --url http://127.0.0.1:8001 [--token T] [--print]

Recomputes the report of 7, 14 and 30 days from the RAW files (``sessions/*/followups.json``, ``followup_records/*.json``, table
``owner_actions`` of ``analytics.db``) with its own plain code, then compares every total, the previous-period totals, the per-day
rows, the per-session counts and the "open without action" count with the response. Exit code 1 on any difference.
Run it while the app is serving DIR (the Backend keeps the same data in memory). ``--print`` shows the expected numbers as a table.
"""

from __future__ import annotations

import argparse
import json
import sqlite3
import statistics
import sys
import urllib.request
from datetime import date, datetime, time, timedelta
from pathlib import Path

OPEN = ("open", "snoozed", "replied")


def local_midnight(d: date) -> float:
    return datetime.combine(d, time.min).astimezone().timestamp()


def to_ts(v):
    if v is None:
        return None
    if isinstance(v, (int, float)):
        return float(v)
    return datetime.fromisoformat(v).timestamp()


def load_items(data_dir: Path):
    items = []
    for f in sorted((data_dir / "sessions").glob("*/followups.json")):
        for it in json.loads(f.read_text())["items"]:
            items.append((it, f.parent.name, False))
    for f in sorted((data_dir / "followup_records").glob("*.json")):
        for it in json.loads(f.read_text())["items"]:
            items.append((it, f.stem, True))
    return items


def actions(it):
    out = [to_ts(it["created_at"])]  # creation by the agent or the owner
    for h in it.get("history") or []:
        if h.get("actor") in ("owner", "agent"):
            out.append(to_ts(h["at"]))
    return out


def expected(data_dir: Path, days: int, today: date, complete_from_ts: float | None):
    first = today - timedelta(days=days - 1)
    pfirst = first - timedelta(days=days)
    edges = [local_midnight(pfirst + timedelta(days=i)) for i in range(2 * days + 1)]
    lo, hi = edges[days], edges[-1]

    def day_of(ts):
        if ts is None or ts < edges[0] or ts >= hi:
            return None
        return max(i for i in range(len(edges)) if edges[i] <= ts)

    blank = lambda: dict(new=0, done=0, by_owner=0, by_agent=0, ignored=0, closes=[], fr=0, pa=0, ts=0)  # noqa: E731
    per = [blank() for _ in range(2 * days)]
    open_without = 0
    open_with = completed_with = 0
    for it, _sid, deleted in load_items(data_dir):
        created = to_ts(it["created_at"])
        i = day_of(created)
        if i is not None:
            per[i]["new"] += 1
        closed = to_ts(it.get("closed_at")) if it["status"] in ("done", "ignored") else None
        i = day_of(closed)
        if i is not None:
            if it["status"] == "done":
                per[i]["done"] += 1
                per[i]["by_owner" if it.get("closed_by") == "owner" else "by_agent"] += 1
                per[i]["closes"].append(closed - created)
            else:
                per[i]["ignored"] += 1
        n = sum(1 for t in actions(it) if lo <= t < hi)
        if it["status"] in OPEN and not deleted and n == 0:
            open_without += 1
        if n and it["status"] == "done":
            completed_with += 1
        elif n and it["status"] in OPEN:
            open_with += 1
    db = sqlite3.connect(data_dir / "analytics.db")
    sess_counts: dict[str, dict[str, int]] = {}
    for ts, sid, cls in db.execute("SELECT ts, session_id, class FROM owner_actions"):
        i = day_of(ts)
        if i is None:
            continue
        key = {"followup_response": "fr", "prompt_answered": "pa", "turn_started": "ts"}[cls]
        per[i][key] += 1
        if i >= days:
            sess_counts.setdefault(sid, {"fr": 0, "pa": 0, "ts": 0})[key] += 1

    def total(part):
        closes = [c for d in part for c in d["closes"]]
        t = {k: sum(d[k] for d in part) for k in ("new", "done", "by_owner", "by_agent", "ignored", "fr", "pa", "ts")}
        t["median"] = statistics.median(closes) if closes else None
        base = t["fr"] + t["pa"] + t["ts"]
        t["asked_first"] = None if base == 0 else (t["fr"] + t["pa"]) / base
        return t

    return {
        "period": total(per[days:]), "previous": total(per[:days]), "per_day": per[days:],
        "sessions": sess_counts, "open_without": open_without, "open_with": open_with,
        "completed_with": completed_with, "lo": lo,
        "previous_available": edges[0] >= (complete_from_ts or 0),
    }


def fetch(url: str, token: str | None):
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"} if token else {})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read())


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data-dir", required=True)
    ap.add_argument("--url", required=True)
    ap.add_argument("--token")
    ap.add_argument("--print", action="store_true")
    a = ap.parse_args()
    data_dir = Path(a.data_dir)
    bad = 0
    for days in (7, 14, 30):
        rep = fetch(f"{a.url}/api/followups/report?days={days}", a.token)
        today = date.fromisoformat(rep["period"]["end"])
        exp = expected(data_dir, days, today, rep["data_complete_from"])
        t, p = rep["totals"], exp["period"]
        got = {
            "new": t["new"], "done": t["completed"]["total"], "by_owner": t["completed"]["by_owner"],
            "by_agent": t["completed"]["by_agent"], "ignored": t["ignored"], "fr": t["followup_responses"],
            "pa": t["prompts_answered"], "ts": t["turns_started"], "median": t["median_close_seconds"],
            "asked_first": t["agent_asked_first"],
        }
        checks = [(f"{days}d {k}", got[k], p[k]) for k in got]
        if rep["previous_totals"] is None:
            checks.append((f"{days}d previous unavailable", exp["previous_available"], False))
        else:
            q, pp = rep["previous_totals"], exp["previous"]
            checks += [
                (f"{days}d previous done", q["completed"]["total"], pp["done"]), (f"{days}d previous new", q["new"], pp["new"]),
                (f"{days}d previous responses", q["followup_responses"], pp["fr"]), (f"{days}d previous turns", q["turns_started"], pp["ts"]),
                (f"{days}d previous prompts", q["prompts_answered"], pp["pa"]), (f"{days}d previous median", q["median_close_seconds"], pp["median"]),
            ]
        for i, d in enumerate(rep["per_day"]):
            e = exp["per_day"][i]
            checks += [(f"{days}d day {d['date']}", (d["new"], d["completed"], d["followup_response"], d["turn_started"], d["prompt_answered"]),
                        (e["new"], e["done"], e["fr"], e["ts"], e["pa"]))]
        rows = {r["session_id"]: r for r in rep["per_session"]}
        other = rep.get("per_session_other") or {"followup_response": 0, "prompt_answered": 0, "turn_started": 0}
        checks.append((f"{days}d sessions listed + other = totals",
                       sum(r["turn_started"] for r in rows.values()) + other["turn_started"], p["ts"]))
        if not rep.get("per_session_other"):
            for sid, c in exp["sessions"].items():
                r = rows.get(sid, {})
                checks.append((f"{days}d session {sid[:8]}", (r.get("followup_response"), r.get("prompt_answered"), r.get("turn_started")),
                               (c["fr"], c["pa"], c["ts"])))
            checks.append((f"{days}d sessions with actions", len(rows), len(exp["sessions"])))
        checks += [
            (f"{days}d open without action", rep["open_without_action"], exp["open_without"]),
            (f"{days}d open with actions", rep["open_with_actions"]["total"], exp["open_with"]),
            (f"{days}d completed with actions", rep["completed_with_actions"]["total"], exp["completed_with"]),
        ]
        for name, g, e in checks:
            same = abs(g - e) < 1e-9 if isinstance(g, float) and isinstance(e, float) else g == e
            if not same:
                bad += 1
                print(f"DIFF {name}: report {g!r} expected {e!r}")
        print(f"{days} days: {len(checks)} numbers compared, {sum(1 for n, g, e in checks if g != e and not (isinstance(g, float) and isinstance(e, float) and abs(g - e) < 1e-9))} differ")
        if a.print:
            print(json.dumps({k: v for k, v in p.items()}, default=str))
    print("ORACLE OK" if not bad else f"ORACLE FAILED: {bad} differences")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
