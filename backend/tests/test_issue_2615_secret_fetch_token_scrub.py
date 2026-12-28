"""Issue #2615: secret_fetch_token stays in state.json, never in public payloads."""

import json
import uuid

import pytest

from backend.session_config import SessionConfig
from backend.session_manager import SessionManager

TOKEN = "tok-live-2615"


async def _mgr(tmp_path):
    mgr = SessionManager(tmp_path)
    await mgr.initialize()
    sid = str(uuid.uuid4())
    await mgr.create_session(sid, config=SessionConfig(working_directory="/p"))
    await mgr.update_session(sid, secret_fetch_token=TOKEN)
    return mgr, sid


def _disk(tmp_path, sid):
    return json.loads((tmp_path / "sessions" / sid / "state.json").read_text())


@pytest.mark.asyncio
async def test_issue_2615_public_dict_omits_token_state_keeps_it(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    info = await mgr.get_session_info(sid)
    assert "secret_fetch_token" not in info.to_dict()
    assert TOKEN not in json.dumps(info.to_dict())
    assert info.to_state_dict()["secret_fetch_token"] == TOKEN
    assert _disk(tmp_path, sid)["secret_fetch_token"] == TOKEN


@pytest.mark.asyncio
async def test_issue_2615_update_does_not_clear_token(tmp_path):
    mgr, sid = await _mgr(tmp_path)
    await mgr.update_session(sid, name="renamed", model="x", secret_fetch_token=None)
    await mgr.update_session(sid, secret_fetch_token="")
    await mgr.update_session(sid, _replace_config={"model": "y"})
    assert _disk(tmp_path, sid)["secret_fetch_token"] == TOKEN
    reloaded = SessionManager(tmp_path)
    await reloaded.initialize()
    assert (await reloaded.get_session_info(sid)).secret_fetch_token == TOKEN


@pytest.mark.asyncio
async def test_issue_2615_query_payloads_and_events_omit_token(tmp_path):
    from backend.session_coordinator import SessionCoordinator

    coord = SessionCoordinator(tmp_path)
    await coord.session_manager.initialize()
    sid = str(uuid.uuid4())
    await coord.session_manager.create_session(sid, config=SessionConfig(working_directory="/p"))
    await coord.session_manager.update_session(sid, secret_fetch_token=TOKEN)

    single = await coord.get_session_info(sid)
    listing = await coord.list_sessions()
    assert TOKEN not in json.dumps(single, default=str)
    assert TOKEN not in json.dumps(listing, default=str)
    assert _disk(tmp_path, sid)["secret_fetch_token"] == TOKEN
