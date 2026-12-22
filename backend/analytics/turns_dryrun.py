"""Offline dry-run analyzer of the per-session turns API (issue #2459).

    uv run python -m backend.analytics.turns_dryrun --data-dir <dir> [--session ID] [--pages N]
    uv run python -m backend.analytics.turns_dryrun --messages <messages.jsonl> [--messages ...]

Strictly read-only: it opens ``messages.jsonl`` (and counts lines of ``resources.jsonl``) and never
writes anything. It runs the real index scan and the real turn reader and prints COUNTS, SIZES and
TIMINGS ONLY: no message content, no names, no paths of session files (sessions are listed by id
or by the positional label ``file<N>``). Per session: file MiB, index turns vs Deriver segments
(idle-started: leading / inside a turn / trailing), turn byte sizes (p50 / p95 / max), status /
trigger / headline-rule distributions, pending prompts, truncation counts, link / resource counts,
and wall times of the cold index scan, the latest turn, ``--pages`` full pages (10 turns) and
headline pages (50 turns) going backwards, and the worst-case (largest) turn, with bytes read per
call. The final table calls out sessions of at least 100 MiB against the plan budgets (warm
1-turn call < 150 ms, 10-turn full page < 1 s, 50-turn headlines page < 1 s).
"""
from __future__ import annotations

import argparse
import resource
import sys
import time
from collections import Counter
from pathlib import Path

from ..history_index import HistoryIndexState, scan_file_into
from ..history_turns import (
    TAIL_SCAN_BYTES,
    clamp_limit,
    count_leading_segments,
    read_turn,
    select_numbers,
)
from ..message_history_reader import FileMessageHistoryReader
from ..models.messages import LegacyMessageFormatError
from .history_backfill.__main__ import list_session_ids
from .history_backfill.derive import Deriver, iter_units

MIB = 1024 * 1024
BUDGET_WARM_ONE_MS = 150.0
BUDGET_FULL_PAGE_MS = 1000.0
BUDGET_HEADLINES_MS = 1000.0
BIG_SESSION_MIB = 100.0


class _SegmentCounter(Deriver):
    """Counts how Deriver segments started (counts and offsets only)."""

    def __init__(self) -> None:
        super().__init__()
        self.off = 0
        self.idle_offsets: list[int] = []
        self.queued = 0

    def skip_line(self, data, start, end):  # type: ignore[no-untyped-def]
        self.off = start
        return super().skip_line(data, start, end)

    def feed_record(self, start, end, record):  # type: ignore[no-untyped-def]
        self.off = start
        super().feed_record(start, end, record)

    def on_start(self, ts, key, *, display_user, offset=0):  # type: ignore[no-untyped-def]
        was_open = self.turn is not None
        super().on_start(ts, key, display_user=display_user, offset=offset)
        if display_user and was_open:
            self.queued += 1
        elif not display_user and not was_open:
            self.idle_offsets.append(self.off)


def _pct(values: list[float], q: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int(round(q * (len(ordered) - 1))))]


def _timed(fn):  # type: ignore[no-untyped-def]
    t0 = time.perf_counter()
    out = fn()
    return out, (time.perf_counter() - t0) * 1000.0


def _page(reader, state, view, before, total, latest_end):  # type: ignore[no-untyped-def]
    limit = clamp_limit(view, 50 if view == "headlines" else 10)
    numbers = select_numbers(total, before=before, after=None, limit=limit)
    reads = [
        read_turn(reader, state, n, view=view, total=total, latest_end=latest_end)
        for n in numbers
    ]
    return numbers, reads


def analyze_session(label: str, path: Path, *, pages: int, derive: bool, resources: int | None) -> dict:
    out: dict = {"session": label, "mib": 0.0, "status": "ok"}
    if not path.exists():
        out["status"] = "missing"
        return out
    out["mib"] = round(path.stat().st_size / MIB, 2)
    reader = FileMessageHistoryReader(path, label=label)
    state = HistoryIndexState(reader.probe()[0])
    try:
        _, cold_ms = _timed(lambda: scan_file_into(reader, state))
    except LegacyMessageFormatError:
        out["status"] = "legacy_format"
        return out
    total = state.turn_count
    out.update({"index_turns": total, "cold_index_ms": round(cold_ms, 1), "resources": resources})
    if total == 0:
        out["leading_segments"] = count_leading_segments(reader, state.end)
        return out
    offsets = [state.turn_offset(i) for i in range(total)] + [state.end]
    sizes = [offsets[i + 1] - offsets[i] for i in range(total)]
    out["turn_bytes"] = {"p50": int(_pct(sizes, 0.5)), "p95": int(_pct(sizes, 0.95)), "max": max(sizes)}
    out["leading_segments"] = count_leading_segments(reader, offsets[0])

    if derive:
        rec = _SegmentCounter()
        t0 = time.perf_counter()
        for _unit in iter_units(reader, rec):
            pass
        first, last = offsets[0], offsets[total - 1]
        out["derive"] = {
            "segments": rec.turns, "idle_started": len(rec.idle_offsets),
            "leading": sum(o < first for o in rec.idle_offsets),
            "inside": sum(first <= o < last for o in rec.idle_offsets),
            "trailing": sum(o >= last for o in rec.idle_offsets),
            "queued_display_users": rec.queued, "ms": round((time.perf_counter() - t0) * 1000, 1),
        }

    status, trigger, rules, ended = Counter(), Counter(), Counter(), Counter()
    pending = 0
    tail_truncated = 0
    head_ms: list[float] = []
    before = None
    while True:
        (numbers, reads), ms = _timed(
            lambda b=before: _page(reader, state, "headlines", b, total, state.end)
        )
        if not numbers:
            break
        head_ms.append(ms)
        for r in reads:
            status[r.turn["status"]] += 1
            if r.turn["status"] == "interrupted":
                ended[r.turn["ended_by"]] += 1
            trigger[r.turn["trigger"]] += 1
            rules[r.turn["headline"]["rule"]] += 1
            pending += len(r.turn.get("pending_kinds", []))
            tail_truncated += int(r.truncated)
        before = numbers[-1]
        if before <= 1:
            break
    out["turn_status"] = dict(status)
    out["continued"] = status.get("continued", 0)
    out["interrupted_by"] = dict(ended)
    # must be 0: `interrupted` is only a real interrupt record or an explicit boundary
    out["interrupted_without_interrupt_record"] = sum(
        n for by, n in ended.items() if by != "interrupt"
    )
    out["trigger"] = dict(trigger)
    out["headline_rule"] = dict(rules)
    out["pending_prompts_latest"] = pending
    out["tail_truncated_turns"] = tail_truncated
    out["headlines_all_ms"] = {"pages": len(head_ms), "p50": round(_pct(head_ms, .5), 1),
                               "max": round(max(head_ms), 1)}

    def full_one(n):  # type: ignore[no-untyped-def]
        r = read_turn(reader, state, n, view="full", total=total, latest_end=state.end)
        return r

    latest, latest_ms = _timed(lambda: full_one(total))
    worst_n = 1 + max(range(total), key=lambda i: sizes[i])
    worst, worst_ms = _timed(lambda: full_one(worst_n))
    timings = {
        "latest_turn_ms": round(latest_ms, 1), "latest_turn_bytes_read": latest.bytes_read,
        "worst_turn_ms": round(worst_ms, 1), "worst_turn_bytes_read": worst.bytes_read,
        "worst_turn_range_bytes": sizes[worst_n - 1],
    }
    full_ms: list[float] = []
    full_bytes: list[int] = []
    links = calls = call_trunc = 0
    before = None
    for _ in range(pages):
        (numbers, reads), ms = _timed(
            lambda b=before: _page(reader, state, "full", b, total, state.end)
        )
        if not numbers:
            break
        full_ms.append(ms)
        full_bytes.append(sum(r.bytes_read for r in reads))
        for r in reads:
            links += len(r.turn.get("links", []))
            calls += r.turn.get("tool_calls_total", 0)
            call_trunc += int(r.turn.get("tool_calls_truncated", False))
        before = numbers[-1]
        if before <= 1:
            break
    timings.update({
        "full_pages_sampled": len(full_ms),
        "full_page_ms": {"p50": round(_pct(full_ms, .5), 1), "max": round(max(full_ms, default=0), 1)},
        "full_page_bytes_read_max": max(full_bytes, default=0),
        "sampled_tool_calls": calls, "sampled_links": links,
        "sampled_turns_with_truncated_calls": call_trunc,
    })
    out["timings"] = timings
    out["budget"] = {
        "warm_one_turn_ms": latest_ms, "full_page_ms": max(full_ms, default=0.0),
        "headlines_page_ms": max(head_ms, default=0.0),
    }
    return out


def _count_lines(path: Path) -> int | None:
    try:
        with open(path, "rb") as f:
            return sum(1 for line in f if line.strip())
    except OSError:
        return None


def _verdict(name: str, value: float, limit: float) -> str:
    return f"{name}={value:.0f}ms {'OK' if value < limit else 'OVER'}(<{limit:.0f})"


def _print_session(r: dict) -> None:
    print(f"== {r['session']}: {r['mib']} MiB, status={r.get('status')}")
    if "index_turns" not in r:
        return
    print(f"   index turns={r['index_turns']} cold_index_ms={r['cold_index_ms']} "
          f"leading_segments={r.get('leading_segments')} resources_lines={r.get('resources')}")
    if "turn_bytes" in r:
        tb = r["turn_bytes"]
        print(f"   turn bytes p50={tb['p50']} p95={tb['p95']} max={tb['max']}")
    if "derive" in r:
        d = r["derive"]
        print(f"   derive segments={d['segments']} idle_started={d['idle_started']} "
              f"(leading={d['leading']} inside={d['inside']} trailing={d['trailing']}) "
              f"queued_display_users={d['queued_display_users']} ms={d['ms']}")
    for key, label in (("turn_status", "status"), ("trigger", "trigger"),
                       ("headline_rule", "headline_rule")):
        if isinstance(r.get(key), dict):
            print(f"   {label}: {dict(sorted(r[key].items()))}")
    if "continued" in r:
        print(f"   continued={r['continued']} "
              f"interrupted_without_interrupt_record={r['interrupted_without_interrupt_record']} "
              f"(interrupted by: {dict(sorted(r['interrupted_by'].items()))})")
    if "timings" in r:
        print(f"   pending_prompts(latest)={r['pending_prompts_latest']} "
              f"tail_truncated_turns={r['tail_truncated_turns']}")
        print(f"   headlines all turns: {r['headlines_all_ms']}")
        print(f"   timings: {r['timings']}")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Read-only, content-free analyzer of the turns API.")
    ap.add_argument("--data-dir", type=Path, help="data dir holding sessions/<id>/messages.jsonl")
    ap.add_argument("--messages", type=Path, action="append", default=[],
                    help="a messages.jsonl file (repeatable)")
    ap.add_argument("--session", help="only this session id (with --data-dir)")
    ap.add_argument("--pages", type=int, default=5, help="full pages (10 turns) to time (default 5)")
    ap.add_argument("--no-derive", action="store_true", help="skip the Deriver comparison scan")
    args = ap.parse_args(argv)

    jobs: list[tuple[str, Path, int | None]] = []
    if args.data_dir:
        sessions = args.data_dir / "sessions"
        for sid in list_session_ids(sessions):
            sdir = sessions / sid
            if args.session and sdir.name != args.session:
                continue
            res = _count_lines(sdir / "resources" / "resources.jsonl")
            jobs.append((sdir.name, sdir / "messages.jsonl", res))
    for i, path in enumerate(args.messages, 1):
        jobs.append((f"file{i}", path, None))
    if not jobs:
        print("nothing to analyze (give --data-dir with sessions/ or --messages)", file=sys.stderr)
        return 2

    results = []
    for label, path, res in jobs:
        r = analyze_session(label, path, pages=max(1, args.pages), derive=not args.no_derive,
                            resources=res)
        results.append(r)
        _print_session(r)

    print("\n== summary (budgets: warm 1-turn <150 ms, 10-turn full page <1 s, 50-turn headlines <1 s)")
    print(f"{'session':<38} {'MiB':>8} {'turns':>6} {'cold ms':>9} {'latest':>8} {'full pg':>8} {'head pg':>8}")
    for r in results:
        b = r.get("budget")
        if not b:
            print(f"{r['session']:<38} {r['mib']:>8} {r.get('index_turns', '-'):>6} {r.get('cold_index_ms', '-'):>9}")
            continue
        flag = "  <-- big session" if r["mib"] >= BIG_SESSION_MIB else ""
        print(f"{r['session']:<38} {r['mib']:>8} {r['index_turns']:>6} {r['cold_index_ms']:>9} "
              f"{b['warm_one_turn_ms']:>8.1f} {b['full_page_ms']:>8.1f} {b['headlines_page_ms']:>8.1f}{flag}")
        if r["mib"] >= BIG_SESSION_MIB:
            print("   " + "  ".join((
                _verdict("warm_1", b["warm_one_turn_ms"], BUDGET_WARM_ONE_MS),
                _verdict("full_10", b["full_page_ms"], BUDGET_FULL_PAGE_MS),
                _verdict("headlines_50", b["headlines_page_ms"], BUDGET_HEADLINES_MS),
            )))
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024
    print(f"\npeak RSS of this process: {peak:.0f} MiB (tail cap {TAIL_SCAN_BYTES // MIB} MiB)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
