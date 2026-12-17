"""Issue #2415: compaction groups with interleaved hooks / repeated statuses.

Drives the `compaction_hooks` fixture through the real production wiring (MockClaudeSDK ->
SessionCoordinator._create_message_callback -> BackendApp callback -> event queue) and checks
that (a) the live event order equals the stored order (so the browser sees the same sequence live
and after a refresh) and (b) the stored sequence is the interleaved shape the issue reports, which
the server history index must reduce to ONE group per compaction.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from backend.data_storage import DataStorageManager
from backend.history_index import reduce_records
from backend.mock_sdk import MockClaudeSDK
from backend.web_server import BackendApp
from shared.event_queue import EventQueue

FIXTURE_DIR = Path(__file__).parent / "fixtures" / "compaction_hooks"
CONTINUATION = "This session is being continued from a previous conversation"


def _fixture_records() -> list[dict]:
    return [
        json.loads(line)
        for line in (FIXTURE_DIR / "messages.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]


def _shape(record: dict) -> tuple:
    """Order-sensitive identity of a record that does not depend on generated ids."""
    metadata = record.get("metadata") or {}
    init_data = metadata.get("init_data") or {}
    content = record.get("content")
    return (
        record.get("type"),
        record.get("subtype") or metadata.get("subtype"),
        init_data.get("status", "-"),
        init_data.get("hook_event"),
        content[:30] if isinstance(content, str) else None,
    )


async def _replay(tmp_path: Path) -> tuple[list[dict], list[dict]]:
    session_id = "sess-2415-replay"
    webui = BackendApp(data_dir=tmp_path)
    webui.session_queues[session_id] = EventQueue()
    coordinator = webui.coordinator
    coordinator.add_message_callback(session_id, webui._create_message_callback(session_id))
    sdk_callback = coordinator._create_message_callback(session_id)

    session_dir = tmp_path / "sessions" / session_id
    session_dir.mkdir(parents=True)
    storage = DataStorageManager(session_dir)

    # raw_log.jsonl is the SDK-level stream: start() drives every frame through a real
    # ClaudeSDK._process_sdk_message (the production conversion + storage + callback path).
    mock = MockClaudeSDK(
        session_id=session_id,
        working_directory=str(tmp_path),
        session_dir=str(FIXTURE_DIR),
        message_callback=sdk_callback,
        speed_factor=0.0,
        storage_manager=storage,
    )
    assert await mock.start()

    events = webui.session_queues[session_id].events_since(0)[0]
    live = [
        e["data"]
        for e in events
        if e.get("type") == "message" and isinstance(e.get("data"), dict)
    ]
    stored = await storage.read_messages()
    return live, stored


@pytest.mark.asyncio
async def test_issue_2415_live_order_equals_stored_order(tmp_path):
    live, stored = await _replay(tmp_path)
    live = [r for r in live if r.get("type") != "tool_call"]
    stored = [r for r in stored if r.get("type") != "tool_call"]
    assert stored, "nothing was stored by the replay"
    assert [_shape(r) for r in live] == [_shape(r) for r in stored]


@pytest.mark.asyncio
async def test_issue_2415_stored_sequence_is_the_interleaved_issue_shape(tmp_path):
    _, stored = await _replay(tmp_path)
    stored = [r for r in stored if r.get("type") != "tool_call"]
    # Same sequence as the committed canonical messages.jsonl (ids are minted per replay).
    assert [_shape(r) for r in stored] == [_shape(r) for r in _fixture_records()]
    # The first compaction: 3 compacting, hooks between, null status, boundary, continuation.
    kinds = [_shape(r)[1] or _shape(r)[0] for r in stored[3:13]]
    assert kinds == [
        "status", "status", "status",
        "hook_started", "hook_started", "hook_response", "hook_response",
        "status", "compact_boundary", "user",
    ]
    assert stored[12]["content"].startswith(CONTINUATION)


def test_issue_2415_fixture_reduces_to_one_group_per_compaction():
    records = _fixture_records()
    ids = [r["message_id"] for r in records]
    state = reduce_records(records)
    # A (issue shape), B (PreCompact + init + SessionStart), C (failed), E (in progress);
    # D (microcompact_boundary alone) is not a group, continuations are not turns.
    assert state.compactions == [ids[3], ids[15], ids[26], ids[34]]
    assert state.turn_ids() == [ids[1], ids[14], ids[25], ids[30], ids[33]]
