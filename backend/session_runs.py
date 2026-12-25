"""Previous runs of a session for the Portfolio turn panel (issue #2548).

A run is the span between two OWNER resets (issue #2537: only ``source=owner`` reset rows are run
boundaries; queue / schedule / clear resets create no run). Run ``k`` (k = 1..n) ends at the k-th boundary
reset and starts at the previous one (run 1 starts at the first record); the current run is not listed.
The run's archive is the one made by the reset that ended it: the archive directory whose name (a UTC
timestamp) lies shortly before that reset's audit row (the archive is written first, the row right after the
transcript is cleared). Only the audit rows and one directory listing are read; no archive content is opened
(the turn count comes from the archived ``state.json``).
"""
from __future__ import annotations

import bisect
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any

ARCHIVE_NAME_FORMAT = "%Y%m%d_%H%M%S_%f"
# An archive directory is named when the archive starts; the audit row is written after the snapshot and the
# clear, so the row lies up to this long after the name (snapshots of large sessions take a while).
MATCH_BEFORE_S = 180.0
MATCH_AFTER_S = 2.0
MAX_RUNS = 1000


def parse_archive_time(name: str) -> float | None:
    """Epoch seconds of an archive directory name, ``None`` when it is not a timestamp."""
    try:
        return datetime.strptime(name, ARCHIVE_NAME_FORMAT).replace(tzinfo=UTC).timestamp()
    except ValueError:
        return None


def match_archives(
    boundaries: list[float], names: list[str], is_reset_archive: Callable[[str], bool],
) -> dict[int, str]:
    """``{boundary index: archive name}``: for each boundary reset the newest not yet used archive named in
    ``[at - MATCH_BEFORE_S, at + MATCH_AFTER_S]`` whose reason is ``reset``. ``names`` ascending."""
    stamped = sorted((t, n) for n in names if (t := parse_archive_time(n)) is not None)
    times = [t for t, _ in stamped]
    used: set[str] = set()
    out: dict[int, str] = {}
    for i, at in enumerate(boundaries):
        hi = bisect.bisect_right(times, at + MATCH_AFTER_S)
        lo = bisect.bisect_left(times, at - MATCH_BEFORE_S)
        for j in range(hi - 1, lo - 1, -1):
            name = stamped[j][1]
            if name not in used and is_reset_archive(name):
                used.add(name)
                out[i] = name
                break
    return out


def build_runs(
    boundaries: list[float], first_seen: float | None, matched: dict[int, str],
    info: Callable[[str], dict[str, Any]], first_number: int = 1,
) -> list[dict[str, Any]]:
    """Earlier runs, newest first. ``boundaries`` ascending (one per owner reset), ``matched`` from
    :func:`match_archives`, ``info(name)`` the cheap archive facts (``has_messages``, ``finished_turns``).
    ``first_number`` is the run number of ``boundaries[0]`` (> 1 when only the newest are listed; that run's
    start is then unknown)."""
    runs: list[dict[str, Any]] = []
    for i, end in enumerate(boundaries):
        k = first_number + i
        start = boundaries[i - 1] if i >= 1 else (first_seen if k == 1 else None)
        name = matched.get(i)
        facts = info(name) if name else None
        reason = None
        if name is None:
            reason = "no_archive"
        elif not facts or not facts.get("has_messages"):
            reason = "archive_empty"
        runs.append({
            "number": k,
            "started_at": start,
            "ended_at": end,
            "archive_id": name if reason is None else None,
            "available": reason is None,
            "reason": reason,
            "turns": facts.get("finished_turns") if facts and reason is None else None,
        })
    runs.reverse()
    return runs
