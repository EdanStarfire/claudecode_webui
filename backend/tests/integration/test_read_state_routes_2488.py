"""Issue #2488: POST /viewed with and without a turn number, payload fields."""

from datetime import UTC, datetime, timedelta

T0 = datetime(2026, 1, 1, tzinfo=UTC)


async def _setup(env, completions=3):
    project = await env["create_test_project"]()
    session = await env["create_test_session"](project["project_id"])
    sid = session["session_id"]
    mgr = env["webui"].coordinator.session_manager
    for i in range(completions):
        await mgr.mark_completion(sid, T0 + timedelta(minutes=i), result_id=f"r{i}")
    return env["client"], mgr._active_sessions[sid], sid


async def test_viewed_with_turn_partially_reads(api_integration_env):
    client, info, sid = await _setup(api_integration_env)
    resp = await client.post(f"/api/sessions/{sid}/viewed", json={"turn": 2})
    assert resp.status_code == 200 and resp.json() == {"success": True}
    assert info.read_up_to == 2
    got = (await client.get(f"/api/sessions/{sid}")).json()
    body = got.get("session", got)
    assert body["finished_turn_count"] == 3 and body["read_up_to"] == 2 and body["unread"] is True


async def test_viewed_old_tab_without_body_reads_all(api_integration_env):
    client, info, sid = await _setup(api_integration_env)
    assert (await client.post(f"/api/sessions/{sid}/viewed")).status_code == 200
    assert info.read_up_to == 3
    mgr = api_integration_env["webui"].coordinator.session_manager
    assert mgr.viewed_without_turn_total == 1


async def test_viewed_empty_and_invalid_body_treated_as_bodyless(api_integration_env):
    client, info, sid = await _setup(api_integration_env)
    r = await client.post(f"/api/sessions/{sid}/viewed", content=b"{not json",
                          headers={"content-type": "application/json"})
    assert r.status_code == 200 and info.read_up_to == 3
    await api_integration_env["webui"].coordinator.session_manager.mark_unread(sid)
    r = await client.post(f"/api/sessions/{sid}/viewed", json={})
    assert r.status_code == 200 and info.read_up_to == 3


async def test_viewed_rejects_bad_turn(api_integration_env):
    client, info, sid = await _setup(api_integration_env)
    for bad in (-1, True, "2", 1.5, [1]):
        r = await client.post(f"/api/sessions/{sid}/viewed", json={"turn": bad})
        assert r.status_code == 422, bad
    assert info.read_up_to == 0


async def test_viewed_unknown_session_404(api_integration_env):
    r = await api_integration_env["client"].post("/api/sessions/nope/viewed", json={"turn": 1})
    assert r.status_code == 404


async def test_mark_read_and_unread_shapes_unchanged(api_integration_env):
    client, info, sid = await _setup(api_integration_env)
    assert (await client.post(f"/api/sessions/{sid}/mark-read")).json() == {"success": True}
    assert info.read_up_to == 3
    assert (await client.post(f"/api/sessions/{sid}/mark-unread")).json() == {"success": True}
    assert info.read_up_to == 2 and info.finished_turn_count == 3
