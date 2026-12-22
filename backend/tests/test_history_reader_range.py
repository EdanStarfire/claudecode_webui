"""Issue #2459: bounded forward reads (``end=``) and newest-first line reads of the history reader."""

from __future__ import annotations

import json


def _reader_file(tmp_path, n=50, torn=False):
    from backend.message_history_reader import FileMessageHistoryReader

    path = tmp_path / "messages.jsonl"
    lines = [json.dumps({"type": "user", "message_id": f"m{i}", "content": "x" * 40}) for i in range(n)]
    data = "\n".join(lines) + "\n"
    if torn:
        data += '{"type": "user", "message_id": "torn'
    path.write_text(data)
    offsets, pos = [], 0
    for line in lines:
        offsets.append(pos)
        pos += len(line) + 1
    return FileMessageHistoryReader(path, label="t"), offsets, pos


def test_forward_scan_end_bound_reads_only_whole_lines_before_end(tmp_path):
    reader, offsets, _size = _reader_file(tmp_path)
    got = [r["message_id"] for _s, _e, r in reader.iter_records_with_offsets(
        ('"user"',), start=offsets[10], end=offsets[15])]
    assert got == [f"m{i}" for i in range(10, 15)]
    mid = offsets[15] + 7  # not a line boundary: the partial line is never yielded
    got = [r["message_id"] for _s, _e, r in reader.iter_records_with_offsets(
        ('"user"',), start=offsets[10], end=mid)]
    assert got == [f"m{i}" for i in range(10, 15)]


def test_backward_lines_are_newest_first_bounded_and_count_bytes(tmp_path):
    reader, offsets, size = _reader_file(tmp_path, torn=True)
    stats = [0]
    lines = list(reader.iter_lines_backward(offsets[40], offsets[45], stats=stats))
    assert [json.loads(line)["message_id"] for _s, _e, line in lines] == [
        f"m{i}" for i in range(44, 39, -1)]
    assert lines[0][0] == offsets[44] and lines[0][1] == offsets[45]
    assert 0 < stats[0] <= size
    # the torn trailing line is outside any complete range
    assert all(b"torn" not in line for _s, _e, line in reader.iter_lines_backward(0, offsets[-1] + 50))
    assert reader.parse_line(b"not json") is None
    stop = reader.iter_lines_backward(0, offsets[49], cancel=type("C", (), {"is_set": lambda self: True})())
    assert list(stop) == []

