"""Derivation rules of the history backfill (issue #2437, A1)."""
import glob
import json
import re
from pathlib import Path

import pytest

from backend.analytics.history_backfill.derive import (
    CORRUPT_LINE_LIMIT,
    ERROR,
    PAUSED,
    PROCESSING,
    Deriver,
    iter_units,
)
from backend.message_history_reader import FileMessageHistoryReader
from backend.models.messages import LegacyMessageFormatError
from backend.tests import history_backfill_support as hb

T = 1_770_000_000.0
FIXTURES = Path(__file__).parent / "fixtures"


def derive(tmp_path, records, *, close_open=True, **kw):
    path = hb.write_history(tmp_path / "messages.jsonl", records, **kw)
    d = Deriver()
    units = list(iter_units(FileMessageHistoryReader(path), d, close_open=close_open))
    return d, [s for u in units for s in u.stints], units


def spans(stints):
    return [(s.kind, round(s.start - T, 3), round(s.end - T, 3)) for s in stints]


def test_basic_turn_user_to_result(tmp_path):
    d, st, _ = derive(tmp_path, [hb.user(T + 1), hb.assistant(T + 2), hb.result(T + 10)])
    assert spans(st) == [(PROCESSING, 1, 10)]
    assert d.turns == 1 and d.unclosed == 0


def test_tool_result_carrier_subagent_and_continuation_are_not_turn_starts(tmp_path):
    recs = [hb.carrier(T + 1), hb.subagent_user(T + 2), hb.continuation(T + 3),
            hb.result(T + 4)]
    d, st, _ = derive(tmp_path, recs)
    assert st == [] and d.turns == 0


def test_assistant_while_idle_starts_turn_and_user_while_open_joins(tmp_path):
    recs = [hb.assistant(T + 1), hb.user(T + 3, "queued"), hb.result(T + 9)]
    _, st, _ = derive(tmp_path, recs)
    assert spans(st) == [(PROCESSING, 1, 9)]


@pytest.mark.parametrize("end", [hb.interrupt, hb.error])
def test_interrupt_and_error_end_the_turn(tmp_path, end):
    _, st, _ = derive(tmp_path, [hb.user(T), end(T + 5), hb.user(T + 100), hb.result(T + 110)])
    assert spans(st) == [(PROCESSING, 0, 5), (PROCESSING, 100, 110)]


def test_client_launched_bounds_open_turn_by_last_record_not_downtime(tmp_path):
    recs = [hb.user(T), hb.assistant(T + 4), hb.client_launched(T + 5000), hb.user(T + 5010),
            hb.result(T + 5020)]
    _, st, _ = derive(tmp_path, recs)
    assert spans(st) == [(PROCESSING, 0, 4), (PROCESSING, 5010, 5020)]


def test_eof_open_turn_closed_at_last_record_or_dropped_when_live(tmp_path):
    recs = [hb.user(T), hb.assistant(T + 7)]
    d, st, _ = derive(tmp_path, recs)
    assert spans(st) == [(PROCESSING, 0, 7)] and d.unclosed == 1
    d, st, _ = derive(tmp_path, recs, close_open=False)
    assert st == [] and d.unclosed == 1


def test_inverted_timestamps_are_clamped_monotone_and_never_negative(tmp_path):
    recs = [hb.user(T + 10), hb.result(T + 9.999), hb.user(T + 9.9995), hb.result(T + 20)]
    _, st, _ = derive(tmp_path, recs)
    assert all(s.end >= s.start for s in st)
    assert all(a.end <= b.start for a, b in zip(st, st[1:], strict=False))


def test_turns_within_two_seconds_are_coalesced(tmp_path):
    recs = [hb.user(T), hb.result(T + 5), hb.user(T + 6.5), hb.result(T + 9),
            hb.user(T + 12), hb.result(T + 15)]
    _, st, _ = derive(tmp_path, recs)
    assert spans(st) == [(PROCESSING, 0, 9), (PROCESSING, 12, 15)]


def test_permission_pair_makes_a_paused_interval(tmp_path):
    recs = [hb.user(T), hb.awaiting(T + 2, "t1"),
            hb.tool_call(T + 9.5, "t1", "running", response_at=T + 9), hb.result(T + 12)]
    d, st, _ = derive(tmp_path, recs)
    assert spans(st) == [(PROCESSING, 0, 2), (PAUSED, 2, 9), (PROCESSING, 9, 12)]
    assert d.paused == 1


def test_concurrent_siblings_union_until_the_last_resolves(tmp_path):
    recs = [hb.user(T), hb.awaiting(T + 2, "a"), hb.awaiting(T + 3, "b"),
            hb.tool_call(T + 5, "a", "denied"), hb.tool_call(T + 8, "b", "completed"),
            hb.result(T + 10)]
    _, st, _ = derive(tmp_path, recs)
    assert spans(st) == [(PROCESSING, 0, 2), (PAUSED, 2, 8), (PROCESSING, 8, 10)]


def test_unresolved_permission_closes_at_turn_end(tmp_path):
    _, st, _ = derive(tmp_path, [hb.user(T), hb.awaiting(T + 2, "t1"), hb.interrupt(T + 6)])
    assert spans(st) == [(PROCESSING, 0, 2), (PAUSED, 2, 6)]


def test_session_failed_opens_error_until_client_launched(tmp_path):
    recs = [hb.user(T), hb.session_failed(T + 5), hb.client_launched(T + 60)]
    d, st, _ = derive(tmp_path, recs)
    assert spans(st) == [(ERROR, 5, 60)] and d.errors == 1


def test_error_ends_at_next_display_user(tmp_path):
    recs = [hb.session_failed(T), hb.user(T + 30), hb.result(T + 40)]
    _, st, _ = derive(tmp_path, recs)
    assert spans(st) == [(ERROR, 0, 30), (PROCESSING, 30, 40)]


def test_torn_last_line_is_tolerated(tmp_path):
    d, st, _ = derive(tmp_path, [hb.user(T), hb.result(T + 3)], torn='{"type": "user", "time')
    assert spans(st) == [(PROCESSING, 0, 3)] and d.skipped == 0


def test_corrupt_lines_counted_and_limit_stops_scan(tmp_path):
    bad = ['{"type": "user", "broken'] * CORRUPT_LINE_LIMIT
    d, _, _ = derive(tmp_path, [hb.user(T), *bad, hb.result(T + 3)])
    assert d.skipped >= CORRUPT_LINE_LIMIT and d.is_corrupt
    d, st, _ = derive(tmp_path, [hb.user(T), *bad[:3], hb.result(T + 3)])
    assert d.skipped == 3 and spans(st) == [(PROCESSING, 0, 3)]


def test_legacy_format_raises(tmp_path):
    path = hb.write_history(tmp_path / "m.jsonl", ['{"_type": "user", "type": "user", "x": 1}'])
    with pytest.raises(LegacyMessageFormatError):
        list(iter_units(FileMessageHistoryReader(path), Deriver()))


def test_checkpoint_offsets_resume_to_the_same_result(tmp_path):
    recs = []
    for i in range(6):
        recs += [hb.user(T + i * 100), hb.assistant(T + i * 100 + 1), hb.result(T + i * 100 + 5)]
    path = hb.write_history(tmp_path / "m.jsonl", recs)
    full = list(iter_units(FileMessageHistoryReader(path), Deriver()))
    assert len(full) == 6
    mid = full[2].end_offset
    rest = list(iter_units(FileMessageHistoryReader(path), Deriver(), start=mid))
    assert [spans(u.stints) for u in rest] == [spans(u.stints) for u in full[3:]]


def test_resume_after_error_interval_does_not_lose_it(tmp_path):
    recs = [hb.user(T), hb.session_failed(T + 5), hb.user(T + 50), hb.result(T + 60)]
    path = hb.write_history(tmp_path / "m.jsonl", recs)
    full = list(iter_units(FileMessageHistoryReader(path), Deriver()))
    for u in full:
        rest = list(iter_units(FileMessageHistoryReader(path), Deriver(), start=u.end_offset))
        merged = [s for x in full[: full.index(u) + 1] for s in x.stints] + [
            s for x in rest for s in x.stints]
        assert spans(merged) == spans([s for x in full for s in x.stints])


def test_prefilter_false_positive_in_nested_content_is_ignored(tmp_path):
    nested = hb.tool_call(T + 1, "t9", "completed")
    nested["input"] = {"type": "user", "status": "awaiting_permission", "content": "x"}
    _, st, _ = derive(tmp_path, [nested, hb.user(T + 2), hb.result(T + 4)])
    assert spans(st) == [(PROCESSING, 2, 4)]


def test_empty_file_yields_nothing(tmp_path):
    d, st, _ = derive(tmp_path, [])
    assert st == [] and d.turns == 0


def _fixture_files():
    return sorted(glob.glob(str(FIXTURES / "**" / "messages.jsonl"), recursive=True))


@pytest.mark.parametrize("path", _fixture_files(), ids=lambda p: Path(p).parent.name)
def test_committed_fixtures_derive_without_negative_intervals(path):
    d = Deriver()
    units = list(iter_units(FileMessageHistoryReader(Path(path), strict_legacy=False), d))
    stints = [s for u in units for s in u.stints]
    assert all(s.end > s.start for s in stints)
    assert all(a.end <= b.start for a, b in zip(stints, stints[1:], strict=False))
    results = len(re.findall(r'^\{"type": "result"', Path(path).read_text(), re.M))
    assert d.turns <= results + d.unclosed + 1
    assert d.skipped == 0


def late_ts_assistant(ts, pad=2000, text="résumé 日本語 \U0001f600"):
    """Real-shaped assistant line whose timestamp lies beyond the 600-byte header window."""
    return json.dumps({"type": "assistant", "content": text + "x" * pad,
                       "message_id": "m-late", "timestamp": ts}, ensure_ascii=False)


def test_header_regex_miss_falls_back_to_decode_and_is_never_corruption(tmp_path):
    recs = []
    for i in range(150):  # more than the corruption limit
        s = T + i * 100
        recs += [hb.user(s), late_ts_assistant(s + 1), hb.result(s + 9)]
    d, st, _ = derive(tmp_path, recs)
    assert d.skipped == 0 and not d.is_corrupt
    assert d.turns == 150 and d.diag["header_miss_decoded_ok"]["count"] == 150
    assert len(d.diag["header_miss_decoded_ok"]["first"]) == 3
    # an assistant line (timestamp past the window) STARTS a turn when idle
    d, st, _ = derive(tmp_path, [late_ts_assistant(T + 1), hb.result(T + 9)])
    assert spans(st) == [(PROCESSING, 1, 9)]


def test_header_miss_whose_decode_fails_is_counted_as_corrupt_category(tmp_path):
    broken = '{"type": "assistant", "content": "' + "x" * 900 + '", "timest'
    d, _, _ = derive(tmp_path, [hb.user(T), broken, hb.result(T + 3)])
    assert d.skipped == 1 and d.diag["header_miss_decode_failed"]["count"] == 1
    off, length = d.diag["header_miss_decode_failed"]["first"][0]
    assert off > 0 and length == len(broken) + 1


def test_iso_and_string_timestamps_are_used_and_missing_ones_are_not_corruption(tmp_path):
    iso = lambda ts: __import__("datetime").datetime.fromtimestamp(  # noqa: E731
        ts, __import__("datetime").UTC).isoformat()
    recs = [{**hb.user(0), "timestamp": iso(T)}, {**hb.result(0), "timestamp": str(T + 5)}]
    recs += [{**hb.user(0), "timestamp": None}] * 150  # valid JSON, no usable time
    d, st, _ = derive(tmp_path, recs)
    assert spans(st) == [(PROCESSING, 0, 5)]
    assert d.skipped == 0 and d.diag["no_usable_timestamp"]["count"] == 150
    assert not d.is_corrupt


def test_few_torn_lines_in_a_large_file_do_not_mark_corruption(tmp_path):
    good = []
    for i in range(6000):
        good += [hb.user(T + i * 10), hb.result(T + i * 10 + 5)]
    bad = ['{"type": "user", "broken'] * 120
    d, _, _ = derive(tmp_path, [*good[:6000], *bad, *good[6000:]])
    assert d.skipped == 120 and d.lines_seen > 12_000 and not d.is_corrupt
    d, _, _ = derive(tmp_path, [hb.user(T), hb.result(T + 1), *bad])
    assert d.is_corrupt  # mostly garbage


def test_oversized_and_unicode_lines_are_decoded_and_flagged(tmp_path):
    big = hb.user(T + 1, "ü" * 600_000)  # > 1 MiB of UTF-8
    d, st, _ = derive(tmp_path, [hb.user(T), big, hb.result(T + 5)])
    assert spans(st) == [(PROCESSING, 0, 5)] and d.skipped == 0
    assert d.diag["oversized_line"]["count"] == 1


def test_real_shaped_session_mix_has_zero_skipped(tmp_path):
    recs = []
    for i in range(20):
        s = T + i * 50
        recs += [hb.user(s), hb.assistant(s + 1), hb.awaiting(s + 2, f"t{i}"),
                 hb.tool_call(s + 4, f"t{i}", "running", response_at=s + 4),
                 hb.carrier(s + 5), late_ts_assistant(s + 6), hb.result(s + 9)]
    d, _, _ = derive(tmp_path, recs, torn='{"type": "assistant", "timest')
    assert d.skipped == 0 and d.turns == 20 and d.paused == 20
