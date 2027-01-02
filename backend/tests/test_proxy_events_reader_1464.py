"""Issue #1464 (PR 4): merged ``log_type=events`` reader, archive view, legacy views unchanged."""

from __future__ import annotations

import json
import tempfile
from pathlib import Path
from unittest.mock import Mock

import pytest

from backend import proxy_events_reader as reader
from backend.legion.archive_manager import ArchiveManager
from backend.session_resources import SessionResources


def _v2(ts, source="http", event="allow", **kw):
    return json.dumps({"v": 2, "ts": ts, "session_id": "s", "source": source, "event": event,
                       "routed_via_litellm": False, **kw})


def _write(path: Path, *lines: str, trailing_newline=True):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(lines) + ("\n" if trailing_newline else ""))


@pytest.fixture
def proxy_dir(tmp_path):
    return tmp_path / "sessions" / "sess" / "docker_claude_data" / "proxy"


@pytest.fixture
def resources(tmp_path):
    coord = Mock()
    coord.data_dir = tmp_path
    return SessionResources(coordinator=coord)


def test_merge_orders_two_files_by_ms_timestamp(proxy_dir):
    _write(proxy_dir / "access.log",
           _v2("2027-01-02T10:00:00.100+00:00", path="/a"),
           _v2("2027-01-02T10:00:00.500+00:00", path="/c"))
    _write(proxy_dir / "litellm.log",
           _v2("2027-01-02T10:00:00.300+00:00", source="litellm", litellm_model="c--m"),
           _v2("2027-01-02T10:00:00.900+00:00", source="litellm", litellm_model="c--n"))
    out = reader.read_events(proxy_dir, 10)
    assert [(e["file"], e["ts"][-12:]) for e in out["entries"]] == [
        ("access.log", "00.100+00:00"), ("litellm.log", "00.300+00:00"),
        ("access.log", "00.500+00:00"), ("litellm.log", "00.900+00:00")]
    assert out["total_lines"] == 4 and out["truncated"] is False


def test_legacy_only_and_mixed_lines_are_normalized(proxy_dir):
    legacy = {"ts": "2027-01-02T10:00:00+0000", "session_id": "s", "scheme": "https",
              "host": "api.github.com", "port": 443, "method": "GET", "path": "/x", "status": 200,
              "bytes": 5, "allowed": True, "credential_used": "gh", "routed_via_litellm": False,
              "original_host": "api.github.com", "rewrite_failed": None}
    denied = {**legacy, "ts": "2027-01-02T10:00:01+0000", "host": "evil", "original_host": None,
              "allowed": False, "status": 0}
    failed = {**legacy, "ts": "2027-01-02T10:00:02+0000", "rewrite_failed": "invalid_json"}
    _write(proxy_dir / "access.log", *(json.dumps(x) for x in (legacy, denied, failed)),
           _v2("2027-01-02T10:00:02.500+00:00", source="routing", event="startup",
               detail={"routing_enabled": False}))
    out = reader.read_events(proxy_dir, 10)["entries"]
    assert [e["v"] for e in out] == [1, 1, 1, 2]
    assert out[0]["source"] == "http" and out[0]["event"] == "allow"
    assert out[0]["ts"] == "2027-01-02T10:00:00.000+00:00" and out[0]["original_host"] == "api.github.com"
    assert out[1]["event"] == "deny" and out[1]["original_host"] == "evil" and out[1]["status"] is None
    assert out[2]["event"] == "error" and out[2]["error_code"] == "invalid_json"
    assert out[3]["source"] == "routing" and out[3]["detail"] == {"routing_enabled": False}


def test_legacy_socks5_style_access_lines_and_unknown_fields(proxy_dir):
    _write(proxy_dir / "access.log",
           json.dumps({"ts": "2027-01-02T10:00:00+0000", "host": "h", "allowed": False,
                       "secret_header": "Bearer x", "future_field": 1}))
    (entry,) = reader.read_events(proxy_dir, 5)["entries"]
    assert "secret_header" not in entry and "future_field" not in entry
    assert entry["event"] == "deny"


def test_corrupt_partial_and_missing_files_are_tolerated(proxy_dir):
    _write(proxy_dir / "access.log", _v2("2027-01-02T10:00:00.100+00:00"), "not json {", "[1,2]",
           '{"v":2,"ts":"2027-01-02T10:00:01.0', trailing_newline=False)  # half-written last line
    out = reader.read_events(proxy_dir, 10)  # litellm.log missing
    assert len(out["entries"]) == 1
    assert reader.read_events(proxy_dir / "nope", 10) == {"entries": [], "total_lines": 0,
                                                          "truncated": False}


def test_line_without_timestamp_keeps_its_place(proxy_dir):
    _write(proxy_dir / "access.log", _v2("2027-01-02T10:00:00.100+00:00", path="/a"),
           json.dumps({"v": 2, "source": "http", "event": "allow", "path": "/nots"}),
           _v2("2027-01-02T10:00:00.200+00:00", path="/b"))
    assert [e["path"] for e in reader.read_events(proxy_dir, 10)["entries"]] == ["/a", "/nots", "/b"]


def test_huge_file_is_bounded_by_scan_window_and_limit(proxy_dir, monkeypatch):
    proxy_dir.mkdir(parents=True)
    line = _v2("2027-01-02T10:00:00.100+00:00", path="/" + "p" * 200) + "\n"
    with open(proxy_dir / "access.log", "w") as fh:
        for _ in range(20000):  # about 5 MiB
            fh.write(line)
    monkeypatch.setattr(reader, "MAX_SCAN_BYTES", 64 * 1024)
    lines, more = reader.tail_lines(proxy_dir / "access.log", 100000, max_scan=64 * 1024)
    assert more is True and 100 < len(lines) < 1000 and all(x.startswith("{") for x in lines)
    out = reader.read_events(proxy_dir, 50)
    assert len(out["entries"]) == 50 and out["truncated"] is True and out["total_lines"] == 20000
    assert len(reader.read_events(proxy_dir, 10**9)["entries"]) <= reader.MAX_LIMIT


def test_tail_lines_exact(tmp_path):
    p = tmp_path / "f.log"
    p.write_text("".join(f"l{i}\n" for i in range(10)))
    assert reader.tail_lines(p, 3) == (["l7", "l8", "l9"], True)
    assert reader.tail_lines(p, 50) == ([f"l{i}" for i in range(10)], False)
    assert reader.tail_lines(tmp_path / "missing", 3) == ([], False)


async def test_get_proxy_logs_events_type(resources, proxy_dir):
    _write(proxy_dir / "access.log", _v2("2027-01-02T10:00:00.100+00:00"))
    _write(proxy_dir / "litellm.log", _v2("2027-01-02T10:00:00.200+00:00", source="litellm"))
    out = await resources.get_proxy_logs("sess", log_type="events", limit=10)
    assert out["log_type"] == "events" and [e["source"] for e in out["entries"]] == ["http", "litellm"]
    empty = await resources.get_proxy_logs("nosuch", log_type="events")
    assert empty["entries"] == [] and empty["log_type"] == "events"


# ── Legacy views (golden): http / socks5 / dns unchanged, v2 lines do not pollute http ─────────

async def test_http_view_golden_and_filters_other_sources(resources, proxy_dir):
    legacy = {"ts": "2027-01-02T10:00:00+0000", "host": "api.github.com", "method": "GET",
              "path": "/r", "status": 200, "allowed": True, "credential_used": "gh",
              "scheme": "https", "port": 443, "bytes": 9, "routed_via_litellm": False,
              "original_host": "api.github.com"}
    _write(proxy_dir / "access.log", json.dumps(legacy),
           _v2("2027-01-02T10:00:01.000+00:00", host="h", method="GET", path="/v2", status=200,
               allowed=True, scheme="https", port=443, original_host="h"),
           _v2("2027-01-02T10:00:02.000+00:00", source="socks5", event="deny", host="x", allowed=False),
           _v2("2027-01-02T10:00:03.000+00:00", source="routing", event="startup"),
           _v2("2027-01-02T10:00:04.000+00:00", event="log_capped", allowed=True))
    out = await resources.get_proxy_logs("sess", log_type="http", limit=50)
    assert out["log_type"] == "http" and out["total_lines"] == 5
    assert out["entries"][0] == {
        "ts": "2027-01-02T10:00:00+0000", "host": "api.github.com", "method": "GET", "path": "/r",
        "status": 200, "allowed": True, "credential_used": "gh", "scheme": "https", "port": 443,
        "bytes": 9, "routed_via_litellm": False, "original_host": "api.github.com"}
    assert [e["path"] for e in out["entries"]] == ["/r", "/v2"]


async def test_socks5_and_dns_views_golden(resources, proxy_dir):
    _write(proxy_dir / "socks5.log",
           json.dumps({"ts": "t", "host": "h", "port": 22, "allowed": True, "reason": "ok"}))
    _write(proxy_dir / "dns.log",
           '[INFO] 10.0.0.2:54312 - 12345 "A IN api.github.com. udp 128 false 4096" NOERROR qr,rd 73 0.02s')
    s = await resources.get_proxy_logs("sess", log_type="socks5")
    assert s == {"entries": [{"ts": "t", "host": "h", "port": 22, "allowed": True, "reason": "ok"}],
                 "total_lines": 1, "log_type": "socks5"}
    d = await resources.get_proxy_logs("sess", log_type="dns")
    assert d["entries"] == [{"query_type": "A", "hostname": "api.github.com", "result": "NOERROR"}]


# ── Archive view ────────────────────────────────────────────────────────────────────────────

@pytest.fixture
def archive_manager():
    system = Mock()
    temp = Path(tempfile.mkdtemp())
    system.session_port = Mock()
    system.session_port.session_manager = Mock(data_dir=temp, sessions_dir=temp / "sessions")
    return ArchiveManager(system)


async def test_archive_events_view_and_plain_names_unchanged(archive_manager):
    pdir = archive_manager.archives_dir / "s" / "a1" / "proxy"
    _write(pdir / "access.log", _v2("2027-01-02T10:00:00.100+00:00", path="/a"))
    _write(pdir / "litellm.log", _v2("2027-01-02T10:00:00.050+00:00", source="litellm"))
    out = await archive_manager.get_archive_proxy_log_content("s", "a1", "events", from_end=True, limit=10)
    rows = [json.loads(x) for x in out["lines"]]
    assert [r["file"] for r in rows] == ["litellm.log", "access.log"] and out["total_lines"] == 2
    raw = await archive_manager.get_archive_proxy_log_content("s", "a1", "litellm.log")
    assert raw["total_lines"] == 1 and json.loads(raw["lines"][0])["source"] == "litellm"
    listed = {x["name"] for x in await archive_manager.get_archive_proxy_logs("s", "a1")}
    assert listed == {"access.log", "litellm.log"}  # the virtual "events" name is not listed
    with pytest.raises(ValueError):
        await archive_manager.get_archive_proxy_log_content("s", "a1", "../etc/passwd")
    empty = await archive_manager.get_archive_proxy_log_content("s", "nope", "events")
    assert empty == {"lines": [], "total_lines": 0, "start_line": 0, "end_line": 0}
