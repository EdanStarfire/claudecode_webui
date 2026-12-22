"""Issue #2459: the turns API numbers turns exactly like the history index (the browser's turn
navigation) and relates to the backfill derivation (``Deriver``) in a pinned, explainable way.

Index turns are display-user records; the Deriver also opens a segment for assistant output
while idle (background resumes, unprompted tails). The API keeps those INSIDE the preceding turn
(``unprompted_segments``) or counts them as ``leading``. Counts for ``raw/primary`` are pinned so
a change on either side fails loudly."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from backend.analytics.history_backfill.derive import Deriver, iter_units
from backend.history_index import HistoryIndexState, scan_file_into
from backend.history_turns import count_leading_segments, read_turn
from backend.message_history_reader import FileMessageHistoryReader

FIXTURES = Path(__file__).parent / "fixtures"


class Recorder(Deriver):
    """Deriver that records how every segment started and where."""

    def __init__(self):
        super().__init__()
        self.off = 0
        self.opened_by_display: list[str] = []
        self.queued_display: list[str] = []
        self.idle_offsets: list[int] = []

    def skip_line(self, data, start, end):
        self.off = start
        return super().skip_line(data, start, end)

    def feed_record(self, start, end, record):
        self.off = start
        super().feed_record(start, end, record)

    def on_start(self, ts, key, *, display_user, offset=0):
        was_open = self.turn is not None
        super().on_start(ts, key, display_user=display_user, offset=offset)
        if display_user:
            (self.queued_display if was_open else self.opened_by_display).append(key)
        elif not was_open:
            self.idle_offsets.append(self.off)


def _analyze(path: Path):
    reader = FileMessageHistoryReader(path, label=path.parent.name)
    state = HistoryIndexState(reader.probe()[0])
    scan_file_into(reader, state)
    rec = Recorder()
    for _unit in iter_units(reader, rec):
        pass
    total = state.turn_count
    api = [
        read_turn(reader, state, n, view="full", total=total, latest_end=state.end).turn
        for n in range(1, total + 1)
    ]
    lead = count_leading_segments(reader, state.turn_offset(0) if total else state.end)
    return reader, state, rec, api, lead


def _fixture_files():
    return sorted(p for p in FIXTURES.rglob("messages.jsonl"))


def _synthetic(tmp_path: Path) -> list[Path]:
    def line(**kw):
        return json.dumps(kw) + "\n"

    t = [1_800_000_000.0]

    def ts():
        t[0] += 1
        return t[0]

    queued = [
        line(type="user", timestamp=ts(), message_id="u1", content="a"),
        line(type="assistant", timestamp=ts(), message_id="a1", content="x"),
        line(type="user", timestamp=ts(), message_id="u2", content="queued"),  # arrives while open
        line(type="assistant", timestamp=ts(), message_id="a2", content="y"),
        line(type="result", timestamp=ts(), message_id="r1", content="ok", metadata={}),
        line(type="assistant", timestamp=ts(), message_id="bg", content="idle"),
        line(type="result", timestamp=ts(), message_id="r2", content="ok", metadata={}),
    ]
    boundary = [
        line(type="assistant", timestamp=ts(), message_id="l1", content="lead"),
        line(type="result", timestamp=ts(), message_id="lr", content="ok", metadata={}),
        line(type="user", timestamp=ts(), message_id="u1", content="a"),
        line(type="system", subtype="client_launched", timestamp=ts(), message_id="cl"),
        line(type="user", timestamp=ts(), message_id="u2", content="b"),
        line(type="system", subtype="interrupt", timestamp=ts(), message_id="int"),
    ]
    out = []
    for name, lines in (("queued", queued), ("boundary", boundary)):
        p = tmp_path / name / "messages.jsonl"
        p.parent.mkdir()
        p.write_text("".join(lines))
        out.append(p)
    return out


def _check_invariants(path: Path):
    _reader, state, rec, api, lead = _analyze(path)
    ids = state.turn_ids()
    # (a) identical numbering
    assert [t["message_id"] for t in api] == ids
    assert [t["number"] for t in api] == list(range(1, len(ids) + 1))
    # (b) every display-opened segment is exactly one index turn
    assert len(set(rec.opened_by_display)) == len(rec.opened_by_display)
    assert set(rec.opened_by_display) <= set(ids)
    # (c) every index turn started a segment or arrived while one was open
    assert set(ids) == set(rec.opened_by_display) | set(rec.queued_display)
    # (e) `continued` == the next display-user message arrived while the Deriver segment was open
    for n, turn in enumerate(api[:-1], 1):
        assert (turn["status"] == "continued") == (ids[n] in rec.queued_display), (n, turn["status"])
        assert turn["continued_in"] == (n + 1 if turn["status"] == "continued" else None)
    assert not api or (api[-1]["status"] != "continued" and api[-1]["continued_in"] is None)
    assert not [t for t in api if t["status"] == "interrupted" and t["ended_by"] not in
                ("interrupt", "boundary")]
    # (d) partition: leading + per-turn segments == derive segments + queued re-counts
    if lead is not None:
        assert lead + sum(t["segments"] for t in api) == rec.turns + len(rec.queued_display)
    return state, rec, api, lead


@pytest.mark.parametrize("path", _fixture_files(), ids=lambda p: str(p.relative_to(FIXTURES)))
def test_equivalence_over_every_fixture(path):
    _check_invariants(path)


def test_equivalence_synthetic_cases(tmp_path):
    for path in _synthetic(tmp_path):
        _check_invariants(path)
    state, rec, api, lead = _check_invariants(tmp_path / "queued" / "messages.jsonl")
    assert (state.turn_count, rec.turns, rec.queued_display) == (2, 2, ["u2"])
    assert api[1]["unprompted_segments"] == 1  # the idle assistant after the result
    assert (api[0]["status"], api[0]["continued_in"]) == ("continued", 2)


def test_pinned_counts_raw_primary():
    path = FIXTURES / "raw" / "primary" / "messages.jsonl"
    state, rec, api, lead = _check_invariants(path)
    assert state.turn_count == 3
    assert rec.turns == 34  # derive segments
    assert len(rec.idle_offsets) == 31  # segments NOT opened by a display-user record
    first, last = state.turn_offset(0), state.turn_offset(2)
    leading = [o for o in rec.idle_offsets if o < first]
    trailing = [o for o in rec.idle_offsets if o >= last]
    inside = [o for o in rec.idle_offsets if first <= o < last]
    assert (len(leading), len(inside), len(trailing)) == (11, 3, 17)
    assert lead == 11
    assert [t["unprompted_segments"] for t in api] == [3, 0, 17]
    assert [t["segments"] for t in api] == [4, 1, 18]
