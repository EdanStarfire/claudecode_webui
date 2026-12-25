"""Issue #2548: the turns API over an archived run (read-only, nothing live)."""
from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from backend.history_index import HistoryIndexBuildingError
from backend.models.messages import LegacyMessageFormatError
from backend.session_query import TurnsBusyError
from backend.tests.test_history_turns import (
    SID,
    Clock,
    assistant,
    awaiting,
    build,
    simple_turn,
    user,
)

ARCHIVE = "20261201_100000_000001"


def write_archive(tmp_path, records, raw_tail=b""):
    d = tmp_path / "archives" / SID / ARCHIVE
    d.mkdir(parents=True)
    f = d / "messages.jsonl"
    f.write_bytes("".join(json.dumps(r) + "\n" for r in records).encode() + raw_tail)
    return f


def attach(coordinator, tmp_path):
    coordinator.legion_system = SimpleNamespace(archive_manager=SimpleNamespace(
        archive_messages_path=lambda s, a: _path(tmp_path, s, a)))


def _path(tmp_path, s, a):
    from backend.legion.archive_manager import ArchiveManager
    m = ArchiveManager.__new__(ArchiveManager)
    m._archives_dir = tmp_path / "archives"
    return m.archive_messages_path(s, a)


def app_for(coordinator):
    from backend.application_service import ApplicationService
    from backend.routers.archives import build_router

    webui = MagicMock()
    webui.service = ApplicationService(coordinator)
    webui.service.validate_project_exists = AsyncMock(return_value=True)
    app = FastAPI()
    app.include_router(build_router(webui))
    return app, webui


async def get(app, path):
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as c:
        return await c.get(path)


URL = f"/api/projects/p1/archives/{SID}/{ARCHIVE}/turns"


@pytest.mark.asyncio
async def test_archive_pages_equal_the_live_pages_of_the_same_history(tmp_path):
    c = Clock()
    records = simple_turn(1, c, "First.", ("t1",)) + simple_turn(2, c, "Second.") + simple_turn(3, c, "Third.")
    coordinator, _ = await build(tmp_path / "live", records)
    live = await coordinator.get_session_turns(SID, limit=10)
    write_archive(tmp_path, records)
    attach(coordinator, tmp_path)
    arch = await coordinator.get_archive_turns(SID, ARCHIVE, limit=10)
    assert arch["archived"] is True and arch["archive_id"] == ARCHIVE
    assert [t["number"] for t in arch["turns"]] == [3, 2, 1]
    for a, b in zip(arch["turns"], live["turns"], strict=True):
        for key in ("number", "status", "headline", "ended_by", "trigger", "message_id", "tool_calls", "final_message", "duration_s"):
            assert a[key] == b[key], key
        assert a["resources"] == []
    assert arch["total_turns"] == live["total_turns"] == 3
    one = await coordinator.get_archive_turns(SID, ARCHIVE, before=3, limit=1)
    assert [t["number"] for t in one["turns"]] == [2] and one["has_more_before"] is True and one["next_before"] == 2
    heads = await coordinator.get_archive_turns(SID, ARCHIVE, view="headlines", limit=20)
    assert [t["number"] for t in heads["turns"]] == [3, 2, 1] and "final_message" not in heads["turns"][0]


@pytest.mark.asyncio
async def test_an_unfinished_last_turn_reads_interrupted_never_live(tmp_path):
    c = Clock()
    records = simple_turn(1, c) + [user(2, c), assistant("2a", c, "working on it")]
    pending = simple_turn(1, c) + [user(2, c), assistant("2a", c, "asking", has_tool_uses=True),
                                   awaiting("tp", "Bash", {"command": "ls"}, c)]
    for name, recs in (("running", records), ("waiting", pending)):
        sub = tmp_path / name
        coordinator, _ = await build(sub / "live", recs)
        live_last = (await coordinator.get_session_turns(SID, limit=1))["turns"][0]
        assert live_last["status"] in ("running", "waiting_on_you")
        write_archive(sub, recs)
        attach(coordinator, sub)
        last = (await coordinator.get_archive_turns(SID, ARCHIVE, limit=1))["turns"][0]
        assert last["status"] == "interrupted" and last["ended_by"] == "archive"
        assert last["pending_prompts"] == [] and last["ended_at"] is not None
        assert last["headline"]["rule"] != "pending"


@pytest.mark.asyncio
async def test_the_archive_file_is_never_modified(tmp_path):
    c = Clock()
    f = write_archive(tmp_path, simple_turn(1, c) + simple_turn(2, c))
    before = (f.read_bytes(), f.stat().st_mtime_ns)
    coordinator, _ = await build(tmp_path / "live", [])
    attach(coordinator, tmp_path)
    await coordinator.get_archive_turns(SID, ARCHIVE, limit=10)
    await coordinator.get_archive_turns(SID, ARCHIVE, view="headlines", limit=10)
    assert (f.read_bytes(), f.stat().st_mtime_ns) == before


@pytest.mark.asyncio
async def test_route_errors(tmp_path):
    c = Clock()
    coordinator, _ = await build(tmp_path / "live", [])
    attach(coordinator, tmp_path)
    app, webui = app_for(coordinator)
    assert (await get(app, URL)).status_code == 404  # no archive directory
    assert (await get(app, f"/api/projects/p1/archives/{SID}/..%2Fx/turns")).status_code == 404
    write_archive(tmp_path, simple_turn(1, c) + simple_turn(2, c))
    ok = await get(app, URL + "?limit=1")
    assert ok.status_code == 200 and ok.json()["turns"][0]["number"] == 2
    assert (await get(app, URL + "?before=3&after=1")).status_code == 400
    assert (await get(app, URL + "?before=abc")).status_code == 422
    assert (await get(app, URL + "?view=zzz")).status_code == 422
    webui.service.validate_project_exists = AsyncMock(return_value=False)
    assert (await get(app, URL)).status_code == 404
    webui.service.validate_project_exists = AsyncMock(return_value=True)
    for exc, status, detail in (
        (HistoryIndexBuildingError(SID), 503, "index_building"),
        (TurnsBusyError(SID), 503, "turns_busy"),
        (LegacyMessageFormatError(SID, "x"), 422, {"code": "legacy_format"}),
    ):
        webui.service.get_archive_turns = AsyncMock(side_effect=exc)
        r = await get(app, URL)
        assert (r.status_code, r.json()["detail"]) == (status, detail)
        if status == 503:
            assert "retry-after" in r.headers


@pytest.mark.asyncio
async def test_a_legacy_format_archive_reads_as_no_turns_not_an_error(tmp_path):
    """Archives are read leniently (strict_legacy=False): an archive that predates turn records has no turns."""
    coordinator, _ = await build(tmp_path / "live", [])
    write_archive(tmp_path, [], raw_tail=b'{"_type": "UserMessage", "role": "user", "content": "old"}\n')
    attach(coordinator, tmp_path)
    app, _ = app_for(coordinator)
    r = await get(app, URL)
    assert r.status_code == 200 and r.json()["total_turns"] == 0 and r.json()["turns"] == []
