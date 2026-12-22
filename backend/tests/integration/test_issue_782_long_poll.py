"""
Issue #782: Integration tests for HTTP long-polling endpoints and REST inbound actions.

Tests:
- EventQueue: append, events_since (normal cursor, too-old cursor snapshot), MAX_SIZE eviction
- POST /api/poll (ui block): returns events, correct next_cursor
- POST /api/poll (sessions block): returns events for that session only
- POST /api/sessions/{id}/interrupt: calls coordinator interrupt
- POST /api/sessions/{id}/permission/{request_id}: resolves Future with allow/deny

Epic #1990 stage 5c phase 5: TestPollUI/TestPollSession originally covered the
legacy single-stream GET /api/poll/ui and GET /api/poll/session/{id} endpoints,
removed in this phase — migrated here to POST /api/poll, same regression intent
(issues #1984/#1988's reset/evicted semantics, session isolation).
"""

import asyncio

# ===========================================================================
# EventQueue unit tests (no HTTP client needed)
# ===========================================================================

class TestEventQueue:
    def _make_queue(self):
        from shared.event_queue import EventQueue
        return EventQueue()

    def test_append_returns_cursor(self):
        q = self._make_queue()
        c1 = q.append({"type": "a"})
        c2 = q.append({"type": "b"})
        assert c1 == 1
        assert c2 == 2

    def test_events_since_normal_cursor(self):
        q = self._make_queue()
        q.append({"type": "a"})
        q.append({"type": "b"})
        q.append({"type": "c"})
        events, next_cur, evicted = q.events_since(1)
        assert len(events) == 2
        assert events[0]["type"] == "b"
        assert events[1]["type"] == "c"
        assert next_cur == 3
        assert evicted is False

    def test_events_since_zero_returns_all(self):
        q = self._make_queue()
        q.append({"type": "x"})
        q.append({"type": "y"})
        events, next_cur, evicted = q.events_since(0)
        assert len(events) == 2
        assert next_cur == 2
        assert evicted is False

    def test_events_since_too_old_cursor_returns_full_snapshot(self):
        """Cursor predating the buffer returns all buffered events, flagged evicted."""
        from shared.event_queue import EventQueue
        q = EventQueue()
        q.MAX_SIZE = 3  # tiny buffer for this test
        # Append 5 events — oldest 2 are evicted
        for i in range(5):
            q.append({"type": str(i), "i": i})
        # Oldest buffered cursor is 3 (events 3,4,5)
        # Request cursor=0 (too old) → full snapshot, evicted=True
        events, next_cur, evicted = q.events_since(0)
        assert len(events) == 3
        assert next_cur == 5
        assert evicted is True

    def test_events_since_not_evicted_when_cursor_still_valid(self):
        """Issue #1988: a cursor still inside the retained window must not be
        flagged evicted, even after eviction has occurred elsewhere in the buffer."""
        from shared.event_queue import EventQueue
        q = EventQueue()
        q.MAX_SIZE = 3
        for i in range(5):
            q.append({"type": str(i), "i": i})
        # Oldest buffered cursor is 3 — requesting since=3 is still valid (not evicted).
        events, next_cur, evicted = q.events_since(3)
        assert [e["i"] for e in events] == [3, 4]
        assert next_cur == 5
        assert evicted is False

    def test_max_size_eviction(self):
        from shared.event_queue import EventQueue
        q = EventQueue()
        q.MAX_SIZE = 3
        for i in range(10):
            q.append({"i": i})
        # Only last 3 remain
        events, _, _ = q.events_since(0)
        assert len(events) == 3
        assert events[-1]["i"] == 9

    def test_empty_queue(self):
        q = self._make_queue()
        events, cur, evicted = q.events_since(0)
        assert events == []
        assert cur == 0
        assert evicted is False

    async def test_wait_for_events_returns_immediately_if_available(self):
        q = self._make_queue()
        q.append({"type": "ready"})
        # Should return immediately (no timeout needed)
        await asyncio.wait_for(q.wait_for_events(0, timeout=5.0), timeout=1.0)

    async def test_wait_for_events_wakes_on_append(self):
        q = self._make_queue()

        async def _appender():
            await asyncio.sleep(0.05)
            q.append({"type": "wakeup"})

        appender = asyncio.create_task(_appender())
        await asyncio.wait_for(q.wait_for_events(0, timeout=5.0), timeout=2.0)
        events, _, _ = q.events_since(0)
        assert len(events) == 1
        await appender

    async def test_concurrent_pollers_all_wake(self):
        """Multiple concurrent pollers all wake when an event arrives."""
        q = self._make_queue()
        results = []

        async def _poller():
            await q.wait_for_events(0, timeout=5.0)
            results.append(True)

        pollers = [asyncio.create_task(_poller()) for _ in range(5)]
        await asyncio.sleep(0.05)
        q.append({"type": "broadcast"})
        await asyncio.gather(*pollers)
        assert len(results) == 5


# ===========================================================================
# Poll endpoint tests
# ===========================================================================

async def _poll_multiplex(client, *, ui_since=None, sessions=None):
    """Helper shared by TestPollUI/TestPollSession below: builds a POST /api/poll
    body with timeout=0 (no real waiting needed for these direct-injection tests)."""
    body: dict = {"timeout": 0}
    if ui_since is not None:
        body["ui"] = {"since": ui_since}
    if sessions:
        body["sessions"] = sessions
    return await client.post("/api/poll", json=body)


class TestPollUI:
    async def test_poll_ui_returns_empty_on_no_events(self, api_integration_env):
        client = api_integration_env["client"]
        # Use short timeout to avoid long wait in tests
        resp = await _poll_multiplex(client, ui_since=0)
        assert resp.status_code == 200
        data = resp.json()["ui"]
        assert "events" in data
        assert "next_cursor" in data
        assert isinstance(data["events"], list)

    async def test_poll_ui_returns_events_after_cursor(self, api_integration_env):
        client = api_integration_env["client"]
        webui = api_integration_env["webui"]

        # Inject an event directly into the queue
        webui.ui_queue.append({"type": "test_event", "value": 42})
        webui.ui_queue.append({"type": "test_event_2", "value": 99})

        resp = await _poll_multiplex(client, ui_since=0)
        assert resp.status_code == 200
        data = resp.json()["ui"]
        assert len(data["events"]) >= 2
        assert data["next_cursor"] >= 2

    async def test_poll_ui_respects_cursor(self, api_integration_env):
        client = api_integration_env["client"]
        webui = api_integration_env["webui"]

        c1 = webui.ui_queue.append({"type": "first"})
        webui.ui_queue.append({"type": "second"})

        # Poll since c1 — should only get second
        resp = await _poll_multiplex(client, ui_since=c1)
        assert resp.status_code == 200
        data = resp.json()["ui"]
        assert len(data["events"]) == 1
        assert data["events"][0]["type"] == "second"

    async def test_poll_ui_next_cursor_advances(self, api_integration_env):
        client = api_integration_env["client"]
        webui = api_integration_env["webui"]

        webui.ui_queue.append({"type": "evt"})
        resp1 = await _poll_multiplex(client, ui_since=0)
        cursor1 = resp1.json()["ui"]["next_cursor"]

        webui.ui_queue.append({"type": "evt2"})
        resp2 = await _poll_multiplex(client, ui_since=cursor1)
        assert resp2.json()["ui"]["next_cursor"] > cursor1

    async def test_poll_ui_state_change_event_appears(self, api_integration_env):
        """State change events from session creation appear in the UI queue."""
        client = api_integration_env["client"]
        webui = api_integration_env["webui"]

        # Get current cursor before creating project+session
        _, cursor_before, _ = webui.ui_queue.events_since(0)

        project = await api_integration_env["create_test_project"]("Poll UI Test")
        await api_integration_env["create_test_session"](project["project_id"])

        resp = await _poll_multiplex(client, ui_since=cursor_before)
        assert resp.status_code == 200
        data = resp.json()["ui"]
        event_types = [e.get("type") for e in data["events"]]
        # state_change event should appear when session is created
        assert "state_change" in event_types

    async def test_poll_ui_queue_instance_swap_loses_no_data(self, api_integration_env):
        """Issue #1984: simulates a Backend restart replacing the queue instance
        with a fresh EventQueue() at cursor 0. A stale, still-high `since` held by
        an already-connected browser must get the full post-reset buffer — never
        an empty batch with a silently-adopted next_cursor."""
        client = api_integration_env["client"]
        webui = api_integration_env["webui"]

        webui.ui_queue.append({"type": "pre_reset_a"})
        webui.ui_queue.append({"type": "pre_reset_b"})
        webui.ui_queue.append({"type": "pre_reset_c"})
        stale_cursor = webui.ui_queue.current_cursor

        from shared.event_queue import EventQueue
        webui.ui_queue = EventQueue()
        webui.ui_queue.append({"type": "post_reset_1"})
        webui.ui_queue.append({"type": "post_reset_2"})

        resp = await _poll_multiplex(client, ui_since=stale_cursor)
        assert resp.status_code == 200
        data = resp.json()["ui"]
        # Epic #1990 stage 5c: the legacy same-process `reset_occurred()` signal
        # (cursor-magnitude based) this test originally asserted is retired on the
        # new endpoint by design — `reset` is purely marker-based now (Backend
        # never emits a stream_reset marker on its own queues; only the Frontend
        # relay does, on an observed cross-process epoch change) and `evicted` is
        # a genuine retained-window check (`cursor < oldest_retained - 1`), which
        # this scenario doesn't trigger either (the stale cursor is simply ahead
        # of the fresh queue's own still-low cursor, the "cursor > current" branch
        # of events_since(), not a retained-window miss). Nothing in real Backend
        # code ever replaces an existing EventQueue instance mid-process (only a
        # genuine process restart does, caught by the relay's own PROCESS_EPOCH
        # comparison) — this was always a same-process white-box simulation, not
        # a reachable production path. The property that still matters, and is
        # still correctly preserved, is asserted below: no data loss, and the
        # cursor is resumable.
        assert data["reset"] is False
        assert data["evicted"] is False
        assert [e["type"] for e in data["events"]] == ["post_reset_1", "post_reset_2"]
        assert data["next_cursor"] == 2

    async def test_poll_ui_reset_false_in_normal_case(self, api_integration_env):
        client = api_integration_env["client"]
        webui = api_integration_env["webui"]

        webui.ui_queue.append({"type": "evt"})

        resp = await _poll_multiplex(client, ui_since=0)
        assert resp.status_code == 200
        data = resp.json()["ui"]
        assert data["reset"] is False
        assert data["evicted"] is False


class TestPollSession:
    async def test_poll_session_unknown_omitted_from_response(self, api_integration_env):
        """Epic #1990 stage 5c: the multiplexed endpoint omits an unknown session
        from its response rather than 404ing the whole request — see
        backend/routers/poll.py's poll_multiplex() for why."""
        client = api_integration_env["client"]
        resp = await _poll_multiplex(client, sessions={"nonexistent-id": {"since": 0}})
        assert resp.status_code == 200
        assert "nonexistent-id" not in resp.json()["sessions"]

    async def test_poll_session_returns_empty_on_no_events(self, api_integration_env):
        client = api_integration_env["client"]
        webui = api_integration_env["webui"]
        project = await api_integration_env["create_test_project"]()
        session = await api_integration_env["create_test_session"](project["project_id"])
        sid = session["session_id"]

        assert sid in webui.session_queues

        resp = await _poll_multiplex(client, sessions={sid: {"since": 0}})
        assert resp.status_code == 200
        data = resp.json()["sessions"][sid]
        assert "events" in data
        assert "next_cursor" in data

    async def test_poll_session_returns_injected_events(self, api_integration_env):
        client = api_integration_env["client"]
        webui = api_integration_env["webui"]
        project = await api_integration_env["create_test_project"]()
        session = await api_integration_env["create_test_session"](project["project_id"])
        sid = session["session_id"]

        webui.session_queues[sid].append({"type": "message", "data": {"text": "hello"}})

        resp = await _poll_multiplex(client, sessions={sid: {"since": 0}})
        assert resp.status_code == 200
        data = resp.json()["sessions"][sid]
        assert len(data["events"]) == 1
        assert data["events"][0]["type"] == "message"

    async def test_poll_session_isolated_from_other_sessions(self, api_integration_env):
        """Events in session A do not appear in session B's poll."""
        client = api_integration_env["client"]
        webui = api_integration_env["webui"]
        project = await api_integration_env["create_test_project"]()
        session_a = await api_integration_env["create_test_session"](project["project_id"], "Session A")
        session_b = await api_integration_env["create_test_session"](project["project_id"], "Session B")
        sid_a = session_a["session_id"]
        sid_b = session_b["session_id"]

        webui.session_queues[sid_a].append({"type": "only_for_a"})

        resp = await _poll_multiplex(client, sessions={sid_b: {"since": 0}})
        assert resp.status_code == 200
        data = resp.json()["sessions"][sid_b]
        types = [e["type"] for e in data["events"]]
        assert "only_for_a" not in types

    async def test_session_queue_created_on_session_create(self, api_integration_env):
        webui = api_integration_env["webui"]
        project = await api_integration_env["create_test_project"]()
        session = await api_integration_env["create_test_session"](project["project_id"])
        sid = session["session_id"]
        assert sid in webui.session_queues

    async def test_poll_session_queue_instance_swap_loses_no_data(self, api_integration_env):
        """Issue #1984: mirrors the UI-queue case for a session queue — see
        test_poll_ui_reset_true_with_full_events_after_queue_reset's comment for
        why neither `reset` nor `evicted` fire for this same-process (not a real
        restart) queue-instance swap under the new endpoint's semantics, and why
        that's correct rather than a regression. What still matters, and is still
        correctly preserved: no data loss, and the cursor is resumable."""
        client = api_integration_env["client"]
        webui = api_integration_env["webui"]
        project = await api_integration_env["create_test_project"]()
        session = await api_integration_env["create_test_session"](project["project_id"])
        sid = session["session_id"]

        webui.session_queues[sid].append({"type": "pre_reset_a"})
        webui.session_queues[sid].append({"type": "pre_reset_b"})
        webui.session_queues[sid].append({"type": "pre_reset_c"})
        stale_cursor = webui.session_queues[sid].current_cursor

        from shared.event_queue import EventQueue
        webui.session_queues[sid] = EventQueue()
        webui.session_queues[sid].append({"type": "post_reset_1"})
        webui.session_queues[sid].append({"type": "post_reset_2"})

        resp = await _poll_multiplex(client, sessions={sid: {"since": stale_cursor}})
        assert resp.status_code == 200
        data = resp.json()["sessions"][sid]
        assert data["reset"] is False
        assert data["evicted"] is False
        assert [e["type"] for e in data["events"]] == ["post_reset_1", "post_reset_2"]
        assert data["next_cursor"] == 2

    async def test_poll_session_reset_false_in_normal_case(self, api_integration_env):
        client = api_integration_env["client"]
        webui = api_integration_env["webui"]
        project = await api_integration_env["create_test_project"]()
        session = await api_integration_env["create_test_session"](project["project_id"])
        sid = session["session_id"]

        webui.session_queues[sid].append({"type": "evt"})

        resp = await _poll_multiplex(client, sessions={sid: {"since": 0}})
        assert resp.status_code == 200
        data = resp.json()["sessions"][sid]
        assert data["reset"] is False
        assert data["evicted"] is False

    async def test_poll_session_evicted_true_when_cursor_predates_buffer(self, api_integration_env):
        """Issue #1988: a cursor older than the retained window must surface
        evicted=true, independent of the reset signal, so the frontend's
        stall-heal can distinguish genuinely-lost history from a normal reset."""
        client = api_integration_env["client"]
        webui = api_integration_env["webui"]
        project = await api_integration_env["create_test_project"]()
        session = await api_integration_env["create_test_session"](project["project_id"])
        sid = session["session_id"]

        queue = webui.session_queues[sid]
        queue.MAX_SIZE = 3
        for i in range(5):
            queue.append({"type": str(i), "i": i})

        resp = await _poll_multiplex(client, sessions={sid: {"since": 0}})
        assert resp.status_code == 200
        data = resp.json()["sessions"][sid]
        assert data["reset"] is False
        assert data["evicted"] is True

    async def test_session_queue_removed_on_session_delete(self, api_integration_env):
        client = api_integration_env["client"]
        webui = api_integration_env["webui"]
        project = await api_integration_env["create_test_project"]()
        session = await api_integration_env["create_test_session"](project["project_id"])
        sid = session["session_id"]
        assert sid in webui.session_queues

        resp = await client.delete(f"/api/sessions/{sid}")
        assert resp.status_code == 200
        assert sid not in webui.session_queues


# ===========================================================================
# REST inbound: interrupt
# ===========================================================================

class TestInterruptEndpoint:
    async def test_interrupt_returns_success(self, api_integration_env):
        client = api_integration_env["client"]
        project = await api_integration_env["create_test_project"]()
        session = await api_integration_env["create_test_session"](project["project_id"])
        sid = session["session_id"]

        resp = await client.post(f"/api/sessions/{sid}/interrupt")
        assert resp.status_code == 200
        assert "success" in resp.json()

    async def test_interrupt_unknown_session_returns_error(self, api_integration_env):
        client = api_integration_env["client"]
        resp = await client.post("/api/sessions/nonexistent-id/interrupt")
        # interrupt_session_rest now returns 404 for unknown sessions
        assert resp.status_code == 404


# ===========================================================================
# REST inbound: permission response
# ===========================================================================

class TestPermissionEndpoint:
    async def test_permission_allow_resolves_future(self, api_integration_env):
        client = api_integration_env["client"]
        webui = api_integration_env["webui"]

        loop = asyncio.get_event_loop()
        future = loop.create_future()
        request_id = "test-perm-allow-001"
        project = await api_integration_env["create_test_project"]()
        session = await api_integration_env["create_test_session"](project["project_id"])
        sid = session["session_id"]
        # #2461 D7: a pending request is registered under the session that raised it
        webui.permission_service.pending_permissions[request_id] = future
        webui.permission_service.pending_by_session.setdefault(sid, set()).add(request_id)

        resp = await client.post(
            f"/api/sessions/{sid}/permission/{request_id}",
            json={"decision": "allow"}
        )
        assert resp.status_code == 200
        assert resp.json()["success"] is True
        assert future.done()
        result = future.result()
        assert result["behavior"] == "allow"

    async def test_permission_deny_resolves_future(self, api_integration_env):
        client = api_integration_env["client"]
        webui = api_integration_env["webui"]

        loop = asyncio.get_event_loop()
        future = loop.create_future()
        request_id = "test-perm-deny-001"
        project = await api_integration_env["create_test_project"]()
        session = await api_integration_env["create_test_session"](project["project_id"])
        sid = session["session_id"]
        # #2461 D7: a pending request is registered under the session that raised it
        webui.permission_service.pending_permissions[request_id] = future
        webui.permission_service.pending_by_session.setdefault(sid, set()).add(request_id)

        resp = await client.post(
            f"/api/sessions/{sid}/permission/{request_id}",
            json={"decision": "deny", "clarification_message": "Not allowed"}
        )
        assert resp.status_code == 200
        assert future.done()
        result = future.result()
        assert result["behavior"] == "deny"
        assert "Not allowed" in result["message"]

    async def test_permission_unknown_request_id_returns_404(self, api_integration_env):
        client = api_integration_env["client"]
        project = await api_integration_env["create_test_project"]()
        session = await api_integration_env["create_test_session"](project["project_id"])
        sid = session["session_id"]

        resp = await client.post(
            f"/api/sessions/{sid}/permission/nonexistent-id",
            json={"decision": "allow"}
        )
        assert resp.status_code == 404

    async def test_permission_allow_with_updated_input(self, api_integration_env):
        client = api_integration_env["client"]
        webui = api_integration_env["webui"]

        loop = asyncio.get_event_loop()
        future = loop.create_future()
        request_id = "test-perm-input-001"
        project = await api_integration_env["create_test_project"]()
        session = await api_integration_env["create_test_session"](project["project_id"])
        sid = session["session_id"]
        # #2461 D7: a pending request is registered under the session that raised it
        webui.permission_service.pending_permissions[request_id] = future
        webui.permission_service.pending_by_session.setdefault(sid, set()).add(request_id)

        updated_input = {"questions": [{"answer": "yes"}]}
        resp = await client.post(
            f"/api/sessions/{sid}/permission/{request_id}",
            json={"decision": "allow", "updated_input": updated_input}
        )
        assert resp.status_code == 200
        result = future.result()
        assert result["behavior"] == "allow"
        assert result.get("updated_input") == updated_input

    async def test_permission_cannot_respond_twice(self, api_integration_env):
        client = api_integration_env["client"]
        webui = api_integration_env["webui"]

        loop = asyncio.get_event_loop()
        future = loop.create_future()
        request_id = "test-perm-double-001"
        project = await api_integration_env["create_test_project"]()
        session = await api_integration_env["create_test_session"](project["project_id"])
        sid = session["session_id"]
        # #2461 D7: a pending request is registered under the session that raised it
        webui.permission_service.pending_permissions[request_id] = future
        webui.permission_service.pending_by_session.setdefault(sid, set()).add(request_id)

        # First response succeeds
        resp1 = await client.post(
            f"/api/sessions/{sid}/permission/{request_id}",
            json={"decision": "allow"}
        )
        assert resp1.status_code == 200

        # Second response: request_id is already removed from pending_permissions
        resp2 = await client.post(
            f"/api/sessions/{sid}/permission/{request_id}",
            json={"decision": "deny"}
        )
        assert resp2.status_code == 404
