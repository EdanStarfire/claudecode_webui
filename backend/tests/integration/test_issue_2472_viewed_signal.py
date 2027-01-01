"""Issue #2472: "viewed" comes only from POST /api/sessions/{id}/viewed, never from a poll
subscription, so Mark unread is not reverted by the next poll and a session that completes
while merely subscribed stays unread."""

from datetime import UTC, datetime


def _info(webui, sid):
    return webui.coordinator.session_manager._active_sessions[sid]


async def _setup(env):
    project = await env["create_test_project"]()
    session = await env["create_test_session"](project["project_id"])
    return env["client"], env["webui"], session["session_id"]


async def _poll(client, sid):
    resp = await client.post("/api/poll", json={"timeout": 0, "sessions": {sid: {"since": 0}}})
    assert resp.status_code == 200


class TestIssue2472ViewedSignal:
    async def test_issue_2472_mark_unread_then_immediate_poll_stays_unread(
        self, api_integration_env
    ):
        client, webui, sid = await _setup(api_integration_env)
        mgr = webui.coordinator.session_manager
        await mgr.mark_completion(sid, datetime.now(UTC))
        assert (await client.post(f"/api/sessions/{sid}/viewed", json={"turn": 1})).status_code == 200
        assert _info(webui, sid).read_through_at is not None

        assert (await client.post(f"/api/sessions/{sid}/mark-unread")).json()["success"]
        for _ in range(3):  # the owner's repro: next poll starts ~100 ms later
            await _poll(client, sid)

        info = _info(webui, sid)
        assert info.read_through_at is None
        assert info.last_completion_at is not None

    async def test_issue_2472_completion_while_only_subscribed_becomes_and_stays_unread(
        self, api_integration_env
    ):
        client, webui, sid = await _setup(api_integration_env)
        mgr = webui.coordinator.session_manager
        await mgr.mark_completion(sid, datetime.now(UTC))
        await client.post(f"/api/sessions/{sid}/viewed", json={"turn": 1})
        await _poll(client, sid)

        await mgr.mark_completion(sid, datetime.now(UTC))  # turn finishes, only subscribed
        await _poll(client, sid)
        await _poll(client, sid)

        info = _info(webui, sid)
        assert info.last_completion_at > info.read_through_at

    async def test_issue_2472_viewed_route_marks_read_when_completion_newer(
        self, api_integration_env
    ):
        client, webui, sid = await _setup(api_integration_env)
        await webui.coordinator.session_manager.mark_completion(sid, datetime.now(UTC))
        assert _info(webui, sid).read_through_at is None

        resp = await client.post(f"/api/sessions/{sid}/viewed", json={"turn": 1})

        assert resp.status_code == 200
        info = _info(webui, sid)
        assert info.read_through_at >= info.last_completion_at

    async def test_issue_2472_viewed_route_noop_without_completion_or_when_read(
        self, api_integration_env
    ):
        client, webui, sid = await _setup(api_integration_env)
        await client.post(f"/api/sessions/{sid}/viewed", json={"turn": 1})
        assert _info(webui, sid).read_through_at is None

        await webui.coordinator.session_manager.mark_completion(sid, datetime.now(UTC))
        await client.post(f"/api/sessions/{sid}/viewed", json={"turn": 1})
        first = _info(webui, sid).read_through_at
        await client.post(f"/api/sessions/{sid}/viewed", json={"turn": 1})
        assert _info(webui, sid).read_through_at == first

    async def test_issue_2472_viewed_route_unknown_session_404(self, api_integration_env):
        client = api_integration_env["client"]
        resp = await client.post("/api/sessions/does-not-exist/viewed", json={"turn": 1})
        assert resp.status_code == 404
