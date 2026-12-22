"""Issue #2461 (D7): POST /api/sessions/{sid}/permission/{rid} resolves a request only through the session that
raised it. Real PermissionService + real ApplicationService methods + the real router, same event loop."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import patch

import httpx
import pytest
from fastapi import FastAPI

from backend.application_service import ApplicationService
from backend.routers import session_runtime
from backend.tests.test_permission_service_session_grouping import (
    _make_context,
    _make_coordinator,
    _make_tool_call,
)


def _build(coord):
    from backend.permission_service import PermissionService

    svc = PermissionService(coordinator=coord, session_queues={})
    service = object.__new__(ApplicationService)
    service.coordinator = SimpleNamespace(permission_service=svc)
    app = FastAPI()
    app.include_router(session_runtime.build_router(SimpleNamespace(service=service)))
    client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t")
    return svc, client


async def _raise(svc, coord, session_id, tool="Bash", params=None, suggestions=None):
    params = params or {"command": "ls"}
    coord._tool_calls[tool + session_id] = _make_tool_call(session_id, tool, params)
    ctx = _make_context(tool)
    ctx.suggestions = suggestions or []
    task = asyncio.create_task(svc.create_permission_callback(session_id)(tool, params, ctx))
    for _ in range(50):
        await asyncio.sleep(0.01)
        if svc.open_permission_count(session_id) and svc.pending_by_session[session_id] <= set(svc.pending_permissions):
            break
    return task, next(iter(svc.pending_by_session[session_id]))


@pytest.fixture
def patched():
    with (
        patch("backend.permission_service.PermissionRequestMessage"),
        patch("backend.permission_service.PermissionInfo"),
    ):
        yield


@pytest.mark.asyncio
async def test_own_session_resolves(patched):
    coord = _make_coordinator()
    svc, client = _build(coord)
    task, rid = await _raise(svc, coord, "sess-a")
    r = await client.post(f"/api/sessions/sess-a/permission/{rid}", json={"decision": "allow"})
    assert r.status_code == 200
    assert (await task)["behavior"] == "allow"


@pytest.mark.asyncio
async def test_other_session_gets_404_and_the_request_stays_pending(patched):
    coord = _make_coordinator()
    svc, client = _build(coord)
    task, rid = await _raise(svc, coord, "sess-a")
    r = await client.post(f"/api/sessions/sess-b/permission/{rid}", json={"decision": "allow"})
    assert r.status_code == 404
    assert r.json()["detail"] == "No pending permission with that ID"
    assert not task.done()
    assert rid in svc.pending_permissions and not svc.pending_permissions[rid].done()
    # the owner can still answer it
    ok = await client.post(f"/api/sessions/sess-a/permission/{rid}", json={"decision": "deny"})
    assert ok.status_code == 200
    assert (await task)["behavior"] == "deny"


@pytest.mark.asyncio
async def test_unknown_request_id_is_404(patched):
    svc, client = _build(_make_coordinator())
    assert (await client.post("/api/sessions/sess-a/permission/nope", json={"decision": "allow"})).status_code == 404


@pytest.mark.asyncio
async def test_second_answer_is_404_after_resolution_and_409_when_raced(patched):
    coord = _make_coordinator()
    svc, client = _build(coord)
    task, rid = await _raise(svc, coord, "sess-a")
    assert (await client.post(f"/api/sessions/sess-a/permission/{rid}", json={"decision": "allow"})).status_code == 200
    await task
    assert (await client.post(f"/api/sessions/sess-a/permission/{rid}", json={"decision": "allow"})).status_code == 404
    # raced: the future is registered for the session but already done -> the existing 409 path
    fut = asyncio.get_running_loop().create_future()
    fut.set_result({"behavior": "deny"})
    svc.pending_permissions["raced"] = fut
    svc.pending_by_session.setdefault("sess-a", set()).add("raced")
    assert (await client.post("/api/sessions/sess-a/permission/raced", json={"decision": "allow"})).status_code == 409


@pytest.mark.asyncio
async def test_two_sessions_each_answerable_only_by_their_own_path(patched):
    coord = _make_coordinator()
    svc, client = _build(coord)
    ta, ra = await _raise(svc, coord, "sess-a")
    tb, rb = await _raise(svc, coord, "sess-b")
    assert (await client.post(f"/api/sessions/sess-a/permission/{rb}", json={"decision": "allow"})).status_code == 404
    assert (await client.post(f"/api/sessions/sess-b/permission/{ra}", json={"decision": "allow"})).status_code == 404
    assert (await client.post(f"/api/sessions/sess-a/permission/{ra}", json={"decision": "allow"})).status_code == 200
    assert (await client.post(f"/api/sessions/sess-b/permission/{rb}", json={"decision": "deny"})).status_code == 200
    assert (await ta)["behavior"] == "allow" and (await tb)["behavior"] == "deny"
