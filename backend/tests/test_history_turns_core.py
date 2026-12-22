"""Issue #2459: pure helpers of the turns API (paging numbers, trigger classification, resource
versions) — no I/O."""

from __future__ import annotations

import pytest

from backend.history_turns import (
    TAIL_SCAN_BYTES,
    clamp_limit,
    classify_trigger,
    group_resources,
    resources_for_turn,
    select_numbers,
)

SID = "turns-session"


def test_select_numbers_paging_and_clamps():
    assert select_numbers(10, before=None, after=None, limit=3) == [10, 9, 8]
    assert select_numbers(10, before=8, after=None, limit=3) == [7, 6, 5]
    assert select_numbers(10, before=99, after=None, limit=2) == [10, 9]
    assert select_numbers(10, before=2, after=None, limit=5) == [1]
    assert select_numbers(10, before=1, after=None, limit=5) == []
    assert select_numbers(10, before=None, after=7, limit=5) == [10, 9, 8]
    assert select_numbers(10, before=None, after=2, limit=3) == [10, 9, 8]
    assert select_numbers(10, before=None, after=10, limit=3) == []
    assert select_numbers(0, before=None, after=None, limit=3) == []


def test_clamp_limit():
    assert clamp_limit("full", None) == 1 and clamp_limit("full", 99) == 10
    assert clamp_limit("headlines", None) == 20 and clamp_limit("headlines", 500) == 50
    assert clamp_limit("full", 0) == 1


@pytest.mark.parametrize(
    ("meta", "expected"),
    [
        ({}, ("user", None)),
        ({"comm": {"from_display_name": "Alice", "from_name": "alice"}}, ("comm", "Alice")),
        ({"relay_inbound": {"mode": "digest"}}, ("comm", "relay:digest")),
        ({"relay_inbound": {"kind": "instruction"}}, ("comm", "relay:instruction")),
        ({"schedule_id": "s1", "schedule_name": "Nightly"}, ("schedule", "Nightly")),
        ({"queue": {"queue_id": "q1"}}, ("queue", None)),
        ({"queue": {"queue_id": "q1", "schedule_id": "s2", "schedule_name": "Hourly"}},
         ("schedule", "Hourly")),
        ({"queue": {"queue_id": "q"}, "comm": {"from_name": "bob"}}, ("comm", "bob")),
    ],
)
def test_classify_trigger(meta, expected):
    assert classify_trigger({"type": "user", "metadata": meta}) == expected


def test_classify_trigger_without_metadata_and_detail_cap():
    assert classify_trigger({"type": "user"}) == ("user", None)
    source, detail = classify_trigger(
        {"type": "user", "metadata": {"comm": {"from_display_name": "x" * 500}}}
    )
    assert source == "comm" and len(detail) <= 120




def test_resource_versions_markers_and_half_open_boundaries():
    res = [
        {"resource_id": "r1", "original_name": "Report.md", "timestamp": 10.0, "title": "t",
         "original_path": "/host/secret/path"},
        {"resource_id": "r2", "original_name": "report.md", "timestamp": 20.0},
        {"resource_id": "r3", "original_name": "img.png", "timestamp": 20.0, "is_image": True},
    ]
    versioned = group_resources(res)
    first = resources_for_turn(versioned, SID, 5.0, 20.0)
    assert [(r["resource_id"], r["marker"], r["version_count"]) for r in first] == [
        ("r1", "new", 2)]
    assert "original_path" not in first[0]
    second = resources_for_turn(versioned, SID, 20.0, None)
    assert [(r["resource_id"], r["marker"]) for r in second] == [("r2", "v2"), ("r3", "new")]
    assert second[0]["preview_url"] == f"/api/sessions/{SID}/resources/r2"
    assert second[0]["download_url"].endswith("/r2/download")
    assert second[0]["add_to_chat"]["resource_id"] == "r2"
    assert resources_for_turn(versioned, SID, None, None) == []



def test_tail_cap_constant_is_bounded():
    assert TAIL_SCAN_BYTES == 2 * 1024 * 1024


