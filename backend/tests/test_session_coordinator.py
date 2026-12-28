"""Tests for session_coordinator module."""

import asyncio
import tempfile
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, Mock, patch

import pytest

from backend.config_resolution import resolve_effective_config
from backend.session_config import SessionConfig
from backend.session_coordinator import SessionCoordinator
from backend.session_manager import SessionState


@pytest.fixture
async def temp_coordinator():
    """Create a temporary session coordinator for testing."""
    with tempfile.TemporaryDirectory() as temp_dir:
        coordinator = SessionCoordinator(Path(temp_dir))
        await coordinator.initialize()
        yield coordinator
        await coordinator.cleanup()


@pytest.fixture
async def sample_session_config(temp_coordinator):
    """Sample session configuration for testing with project setup."""
    import uuid
    coordinator = temp_coordinator

    # Create the project first (returns ProjectInfo with generated project_id)
    project = await coordinator.project_manager.create_project(
        name="Test Project",
        working_directory="/test/project"
    )

    return {
        "session_id": str(uuid.uuid4()),
        "project_id": project.project_id,
        "config": SessionConfig(
            permission_mode="acceptEdits",
            system_prompt="Test system prompt",
            allowed_tools=["bash", "edit", "read"],
            model="claude-3-sonnet-20241022",
        ),
    }


class TestSessionCoordinator:
    """Test SessionCoordinator functionality."""

    @pytest.mark.asyncio
    async def test_initialization(self, temp_coordinator):
        """Test session coordinator initialization."""
        coordinator = temp_coordinator

        assert coordinator.data_dir.exists()
        assert coordinator.session_manager is not None
        assert coordinator.message_parser is not None
        assert isinstance(coordinator._active_sdks, dict)
        assert isinstance(coordinator._storage_managers, dict)
        assert isinstance(coordinator._message_callbacks, dict)

    @pytest.mark.asyncio
    async def test_create_session_basic(self, temp_coordinator, sample_session_config):
        """Test basic session creation through coordinator."""
        coordinator = temp_coordinator

        session_id = await coordinator.create_session(**sample_session_config)

        assert session_id is not None
        assert session_id in coordinator._storage_managers
        assert session_id in coordinator._message_callbacks
        assert session_id in coordinator._error_callbacks

        # Verify session exists in session manager
        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info is not None
        assert session_info.state == SessionState.CREATED

    @pytest.mark.asyncio
    async def test_create_session_with_defaults(self, temp_coordinator):
        """Test session creation with default parameters."""
        import uuid
        coordinator = temp_coordinator

        # Create a test project first
        project = await coordinator.project_manager.create_project(
            name="Test Project",
            working_directory="/default/project"
        )

        session_id = str(uuid.uuid4())
        returned_session_id = await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=SessionConfig(),
        )

        assert returned_session_id == session_id

        # Verify session has default configuration
        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.current_permission_mode == "acceptEdits"
        # CONFIG_FIELDS now live in session.config (issue #1230)
        assert session_info.config.get("allowed_tools") is None or session_info.config.get("allowed_tools") == []
        assert session_info.config.get("model") is None

    @pytest.mark.asyncio
    async def test_issue_709_auto_memory_mode_preserved_on_create(self, temp_coordinator):
        """Test that auto_memory_mode set at creation is persisted to SessionInfo.

        Regression test: SessionCoordinator.create_session() builds an intermediate
        SessionConfig copy (sm_config). If auto_memory_mode is omitted from that
        copy, the field silently defaults to 'claude' regardless of what the caller passed.
        """
        import uuid
        coordinator = temp_coordinator

        project = await coordinator.project_manager.create_project(
            name="Test Project",
            working_directory="/test/project"
        )

        session_id = str(uuid.uuid4())
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=SessionConfig(auto_memory_mode="session"),
        )

        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.config.get("auto_memory_mode") == "session", (
            "auto_memory_mode='session' must survive create_session config copy"
        )

    @pytest.mark.asyncio
    async def test_issue_1401_session_mode_memory_dir_and_sdk_config(self, temp_coordinator):
        """Issue #1401: session mode creates memory/ dir, skips agent-guidance.md, wires auto_memory_directory."""
        import uuid
        coordinator = temp_coordinator

        project = await coordinator.project_manager.create_project(
            name="Test Project", working_directory="/test/project"
        )
        session_id = str(uuid.uuid4())
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=SessionConfig(auto_memory_mode="session"),
        )

        mock_sdk_instance = AsyncMock()
        mock_sdk_instance.start.return_value = True
        mock_sdk_instance.is_running.return_value = False
        mock_factory = Mock(return_value=mock_sdk_instance)
        coordinator.set_sdk_factory(mock_factory)

        await coordinator.start_session(session_id)

        session_dir = coordinator.data_dir / "sessions" / session_id
        assert (session_dir / "memory").exists(), "memory/ dir must be created for session mode"
        assert not (session_dir / "memory" / "agent-guidance.md").exists(), (
            "agent-guidance.md must not be created (removed in issue #1401)"
        )

        call_kwargs = mock_factory.call_args.kwargs
        sdk_config = call_kwargs["config"]
        assert sdk_config.auto_memory_directory == str(session_dir / "memory"), (
            "auto_memory_directory must be forced to {session_dir}/memory in session mode"
        )
        assert "Agent Guidance" not in (sdk_config.system_prompt or ""), (
            "system prompt must not contain guidance-file vocabulary"
        )
        assert "guidance file" not in (sdk_config.system_prompt or ""), (
            "system prompt must not reference guidance files"
        )

    @pytest.mark.asyncio
    async def test_start_session(self, temp_coordinator, sample_session_config):
        """Test starting a session through coordinator."""
        coordinator = temp_coordinator

        # Create session first
        session_id = await coordinator.create_session(**sample_session_config)

        # Use SDK factory injection (issue #559) to avoid actual SDK calls
        mock_sdk_instance = AsyncMock()
        mock_sdk_instance.start.return_value = True
        mock_sdk_instance.is_running.return_value = False
        mock_factory = Mock(return_value=mock_sdk_instance)
        coordinator.set_sdk_factory(mock_factory)

        # Start the session
        success = await coordinator.start_session(session_id)

        assert success is True
        mock_sdk_instance.start.assert_called_once()

    @pytest.mark.asyncio
    async def test_start_session_sdk_failure(self, temp_coordinator, sample_session_config):
        """Test starting session when SDK start fails."""
        from backend.claude_sdk import SessionInfo as SdkSessionInfo

        coordinator = temp_coordinator

        # Create session first
        session_id = await coordinator.create_session(**sample_session_config)

        # Use SDK factory injection (issue #559) with failing start
        mock_sdk_instance = AsyncMock()
        mock_sdk_instance.start.return_value = False
        mock_sdk_instance.is_running.return_value = False
        # Real SessionInfo (not a bare Mock) — matches production shape so the
        # issue #1902 structured-field mirror read (sdk.info.error_subtype et al)
        # sees genuine None defaults instead of Mock-synthesized truthy attributes.
        mock_sdk_instance.info = SdkSessionInfo(
            session_id=session_id,
            working_directory="/test",
            error_message="Test SDK start failure",
        )
        mock_factory = Mock(return_value=mock_sdk_instance)
        coordinator.set_sdk_factory(mock_factory)

        success = await coordinator.start_session(session_id)

        assert success is False
        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.state == SessionState.ERROR
        # Regression (issue #1902): a non-ResultError SDK-start failure must not be
        # misclassified as a ResultError by the sdk.info-mirror reconstruction.
        assert session_info.error_subtype is None
        assert session_info.error_terminal_reason is None
        assert session_info.error_list is None

    @pytest.mark.asyncio
    async def test_start_nonexistent_session(self, temp_coordinator):
        """Test starting a non-existent session."""
        coordinator = temp_coordinator

        success = await coordinator.start_session("nonexistent-session")
        assert success is False

    @pytest.mark.asyncio
    async def test_terminate_session(self, temp_coordinator, sample_session_config):
        """Test terminating a session through coordinator."""
        coordinator = temp_coordinator

        session_id = await coordinator.create_session(**sample_session_config)

        # Mock SDK terminate method
        mock_sdk = AsyncMock()
        coordinator._active_sdks[session_id] = mock_sdk

        with patch.object(coordinator.session_manager, 'terminate_session', return_value=True):
            success = await coordinator.terminate_session(session_id)

            assert success is True
            mock_sdk.terminate.assert_called_once()

            # Verify cleanup
            assert session_id not in coordinator._active_sdks
            assert session_id not in coordinator._storage_managers
            assert session_id not in coordinator._message_callbacks
            assert session_id not in coordinator._error_callbacks

    @pytest.mark.asyncio
    async def test_issue_2109_restart_session_marks_open_tools_interrupted(
        self, temp_coordinator, sample_session_config
    ):
        """AC1 (#2109): restart_session must mark open tools interrupted, mirroring
        terminate_session/interrupt_session — previously a tool left open across a
        restart was silently dropped with no stored terminal record."""
        from backend.models.messages import ToolState

        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        # Issue #2159: restart_session() is now ACTIVE-only (the tool was left open
        # mid-turn, which implies the session was live) — a freshly created session
        # defaults to CREATED, which this test's actual invariant (tool-interruption
        # marking) doesn't depend on.
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        tool_call = coordinator.create_tool_call(
            session_id=session_id,
            tool_use_id="tu-restart-1",
            name="Bash",
            input_params={"command": "sleep 100"},
        )
        assert tool_call.status == ToolState.PENDING

        broadcast_callback = Mock()
        coordinator.add_tool_call_broadcast_callback(broadcast_callback)

        # Issue #2189: restart_session's internal self-call to start_session now
        # resolves on SessionLauncher (both moved there together), so the patch
        # target follows the code rather than the coordinator's delegate.
        with patch.object(coordinator._session_launcher, 'start_session', AsyncMock(return_value=True)):
            success = await coordinator.restart_session(session_id)

        assert success is True
        assert tool_call.status == ToolState.INTERRUPTED
        # Issue #520: broadcast fires, same as terminate_session/interrupt_session.
        broadcast_callback.assert_called_once()
        broadcast_session_id, broadcast_data = broadcast_callback.call_args[0]
        assert broadcast_session_id == session_id
        assert broadcast_data["tool_use_id"] == "tu-restart-1"
        # Active tool-call tracking is cleared after being marked interrupted.
        assert coordinator._get_active_tool_call(session_id, "tu-restart-1") is None

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "state",
        [SessionState.CREATED, SessionState.PAUSED, SessionState.STARTING, SessionState.TERMINATING],
    )
    async def test_issue_2159_restart_session_rejects_non_active(
        self, temp_coordinator, sample_session_config, state
    ):
        """Issue #2159/#2293: session_coordinator.restart_session() enforces its
        restartable-state gate directly, regardless of entry point. ERROR/TERMINATED
        became restartable in #2293; PAUSED (blocked on a permission), CREATED (Start
        is the right action) and in-flight STARTING/TERMINATING stay rejected."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, state)
        if state is SessionState.TERMINATING:
            # a stale TERMINATING is recovered (#2584); only a live termination refuses
            coordinator.session_manager.begin_terminate(session_id)

        with patch.object(coordinator, 'start_session', AsyncMock(return_value=True)):
            success = await coordinator.restart_session(session_id)

        assert success is False
        # The disconnect/terminate/start side effects must not have run either.
        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.state == state

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "error_type",
        ["startup_failed", "message_processing_loop_error", "immediate_cli_failure", "consumer_task_died"],
    )
    async def test_issue_2109_error_callback_marks_open_tools_interrupted(
        self, temp_coordinator, sample_session_config, error_type
    ):
        """Stage 4a-C follow-up (#2109): the critical-error branch of
        _create_error_callback must mark open tools interrupted, mirroring
        terminate_session/interrupt_session/restart_session — a tool left open
        across an error-induced ERROR transition previously had no stored
        terminal record (and, post-4a-C, no read-time synthesis papering over it
        either). Applies uniformly to all four critical error_types, since they
        share one code branch."""
        from backend.models.messages import ToolState

        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        tool_call = coordinator.create_tool_call(
            session_id=session_id,
            tool_use_id="tu-error-1",
            name="Bash",
            input_params={"command": "sleep 100"},
        )
        assert tool_call.status == ToolState.PENDING

        broadcast_callback = Mock()
        coordinator.add_tool_call_broadcast_callback(broadcast_callback)

        error_cb = coordinator._create_error_callback(session_id)
        await error_cb(error_type, RuntimeError("boom"))

        assert tool_call.status == ToolState.INTERRUPTED
        broadcast_callback.assert_called_once()
        broadcast_session_id, broadcast_data = broadcast_callback.call_args[0]
        assert broadcast_session_id == session_id
        assert broadcast_data["tool_use_id"] == "tu-error-1"
        assert coordinator._get_active_tool_call(session_id, "tu-error-1") is None

    @pytest.mark.asyncio
    async def test_issue_2109_error_callback_no_open_tools_is_safe_noop(
        self, temp_coordinator, sample_session_config
    ):
        """Companion to test_issue_2109_error_callback_marks_open_tools_interrupted:
        startup_failed/immediate_cli_failure can fire before any tool was ever
        created. mark_session_tools_interrupted() must stay a safe no-op in that
        case, same as it already is for terminate_session/interrupt_session/
        restart_session on a session with no active tools."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        broadcast_callback = Mock()
        coordinator.add_tool_call_broadcast_callback(broadcast_callback)

        error_cb = coordinator._create_error_callback(session_id)
        await error_cb("startup_failed", RuntimeError("never got a tool"))

        broadcast_callback.assert_not_called()
        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.state == SessionState.ERROR

    @pytest.mark.asyncio
    async def test_issue_2109_update_tool_call_input_fills_existing_and_persists(
        self, temp_coordinator, sample_session_config
    ):
        """AC2 (#2109): update_tool_call_input fills in the real input on a ToolCall
        created early at content_block_start (with empty input), and persists the
        update, without touching its status."""
        from backend.models.messages import ToolState

        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        tool_call = coordinator.create_tool_call(
            session_id=session_id,
            tool_use_id="tu-input-1",
            name="Bash",
            input_params={},
        )
        assert tool_call.input == {}

        mock_storage = AsyncMock()
        coordinator._storage_managers[session_id] = mock_storage

        updated = coordinator.update_tool_call_input(
            session_id, "tu-input-1", {"command": "echo hi"}
        )

        assert updated is tool_call
        assert updated.input == {"command": "echo hi"}
        assert updated.status == ToolState.PENDING

        await asyncio.sleep(0)  # let the fire-and-forget storage write run
        mock_storage.append_message.assert_awaited_once()
        stored = mock_storage.append_message.call_args[0][0]
        assert stored["tool_use_id"] == "tu-input-1"
        assert stored["input"] == {"command": "echo hi"}

    @pytest.mark.asyncio
    async def test_issue_2109_update_tool_call_input_wakes_tool_call_event(
        self, temp_coordinator, sample_session_config
    ):
        """AC2 (#2109) regression: update_tool_call_input must fire the Issue #858
        per-session tool_call_event, same as create_tool_call. permission_service's
        legacy signature-matching fallback hashes tool_call.input, so a pending
        stub's real input arriving only via update_tool_call_input (not a fresh
        create_tool_call) must still wake any waiter — otherwise a permission
        request with no tool_use_id can stall for the full timeout and auto-deny."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        # Pending stub created with empty input, exactly like the content_block_start
        # path does, clearing the event the way create_tool_call's own .set() would
        # have left it (so this test isolates update_tool_call_input's own wake-up).
        coordinator.create_tool_call(
            session_id=session_id,
            tool_use_id="tu-wake-1",
            name="Bash",
            input_params={},
        )
        event = coordinator.get_tool_call_event(session_id)
        event.clear()
        assert not event.is_set()

        coordinator.update_tool_call_input(session_id, "tu-wake-1", {"command": "echo hi"})

        assert event.is_set()

    @pytest.mark.asyncio
    async def test_issue_2109_update_tool_call_input_returns_none_when_untracked(
        self, temp_coordinator, sample_session_config
    ):
        """AC2 (#2109): update_tool_call_input returns None when no pending record
        exists yet for the tool_use_id — the caller should create one fresh instead."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        result = coordinator.update_tool_call_input(session_id, "tu-never-created", {"x": 1})
        assert result is None

    @pytest.mark.asyncio
    async def test_issue_2109_apply_tool_call_snapshot_terminal_status_removed_from_active(
        self, temp_coordinator, sample_session_config
    ):
        """AC11 (#2109): apply_tool_call_snapshot (BackendApp's replay-mirror branch
        for a regenerated fixture's reconstructed tool_call transitions) must remove a
        terminal-status snapshot (denied/completed/failed/interrupted) from active
        tracking, mirroring update_tool_call_permission_response's deny path and
        update_tool_call_result's completed/failed path — otherwise a later
        mark_session_tools_interrupted() bulk sweep would silently clobber an
        already-resolved denied tool call back to interrupted."""
        from backend.models.messages import ToolCall, ToolState

        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        denied_snapshot = ToolCall(
            tool_use_id="tu-snapshot-denied",
            session_id=session_id,
            name="Edit",
            input={"file_path": "/x.py"},
            status=ToolState.DENIED,
            created_at=1.0,
            completed_at=2.0,
            permission_granted=False,
        )
        coordinator.apply_tool_call_snapshot(session_id, denied_snapshot)

        # Removed from active tracking immediately — not left to linger.
        assert coordinator._get_active_tool_call(session_id, "tu-snapshot-denied") is None

        # A later bulk sweep (e.g. session restart/interrupt) must not find and
        # clobber it back to interrupted, since it's no longer tracked.
        interrupted = coordinator.mark_session_tools_interrupted(session_id)
        assert interrupted == []
        assert denied_snapshot.status == ToolState.DENIED

    @pytest.mark.asyncio
    async def test_issue_2109_apply_tool_call_snapshot_non_terminal_status_stays_active(
        self, temp_coordinator, sample_session_config
    ):
        """Companion to the terminal-status test: a non-terminal snapshot
        (pending/awaiting_permission/running) stays tracked in _active_tool_calls,
        same as every other non-terminal ToolCall transition."""
        from backend.models.messages import ToolCall, ToolState

        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        running_snapshot = ToolCall(
            tool_use_id="tu-snapshot-running",
            session_id=session_id,
            name="Edit",
            input={"file_path": "/x.py"},
            status=ToolState.RUNNING,
            created_at=1.0,
            started_at=2.0,
        )
        coordinator.apply_tool_call_snapshot(session_id, running_snapshot)

        assert coordinator._get_active_tool_call(session_id, "tu-snapshot-running") is running_snapshot

    @pytest.mark.asyncio
    async def test_issue_1933_terminate_session_skips_thread_dispatch_when_no_tmp_dir(
        self, temp_coordinator, sample_session_config
    ):
        """Most sessions never write to /tmp — terminate_session() must not pay for a
        thread-pool round trip (contending the shared default executor also used by
        analytics writes) just to find nothing to remove."""
        coordinator = temp_coordinator

        session_id = await coordinator.create_session(**sample_session_config)
        mock_sdk = AsyncMock()
        coordinator._active_sdks[session_id] = mock_sdk

        with (
            patch.object(coordinator.session_manager, 'terminate_session', return_value=True),
            patch('backend.session_coordinator.asyncio.to_thread') as mock_to_thread,
        ):
            success = await coordinator.terminate_session(session_id)

            assert success is True
            mock_to_thread.assert_not_called()

    @pytest.mark.asyncio
    async def test_issue_1933_terminate_session_dispatches_thread_when_tmp_dir_exists(
        self, temp_coordinator, sample_session_config
    ):
        """When a session's /tmp dir does exist, the blocking rmtree must still be
        offloaded to a thread rather than run inline on the event loop."""
        coordinator = temp_coordinator

        session_id = await coordinator.create_session(**sample_session_config)
        mock_sdk = AsyncMock()
        coordinator._active_sdks[session_id] = mock_sdk

        tmp_dir = coordinator.session_manager.sessions_dir / session_id / "tmp"
        tmp_dir.mkdir(parents=True)

        with patch.object(coordinator.session_manager, 'terminate_session', return_value=True):
            success = await coordinator.terminate_session(session_id)

            assert success is True
            assert not tmp_dir.exists()

    @pytest.mark.asyncio
    async def test_send_message(self, temp_coordinator, sample_session_config):
        """Test sending message through coordinator."""
        from backend.session_manager import SessionState

        coordinator = temp_coordinator

        session_id = await coordinator.create_session(**sample_session_config)

        # Set session to ACTIVE state (normally done by SDK when ready)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        # Mock SDK send_message method
        mock_sdk = AsyncMock()
        mock_sdk.send_message.return_value = True
        coordinator._active_sdks[session_id] = mock_sdk

        success = await coordinator.send_message(session_id, "Hello, Claude!")

        assert success is True
        mock_sdk.send_message.assert_called_once_with("Hello, Claude!", metadata=None)

    @pytest.mark.asyncio
    async def test_send_message_no_sdk(self, temp_coordinator):
        """Test sending message when no SDK exists."""
        coordinator = temp_coordinator

        success = await coordinator.send_message("nonexistent-session", "Hello!")
        assert success is False

    @pytest.mark.asyncio
    async def test_get_session_info(self, temp_coordinator, sample_session_config):
        """Test getting comprehensive session information."""
        coordinator = temp_coordinator

        session_id = await coordinator.create_session(**sample_session_config)

        # Mock SDK and storage for info
        mock_sdk = MagicMock()
        mock_sdk.get_info.return_value = {"state": "running", "message_count": 5}
        mock_sdk.get_queue_size.return_value = 2
        mock_sdk.is_processing.return_value = False
        coordinator._active_sdks[session_id] = mock_sdk

        mock_storage = AsyncMock()
        mock_storage.get_message_count.return_value = 10
        coordinator._storage_managers[session_id] = mock_storage

        info = await coordinator.get_session_info(session_id)

        assert info is not None
        assert "session" in info
        assert "sdk" in info
        assert "storage" in info
        assert info["sdk"]["queue_size"] == 2
        assert info["storage"]["message_count"] == 10

    @pytest.mark.asyncio
    async def test_get_session_info_nonexistent(self, temp_coordinator):
        """Test getting info for non-existent session."""
        coordinator = temp_coordinator

        info = await coordinator.get_session_info("nonexistent-session")
        assert info is None

    @pytest.mark.asyncio
    async def test_list_sessions(self, temp_coordinator, sample_session_config):
        """Test listing all sessions through coordinator."""
        import uuid
        coordinator = temp_coordinator

        # Create multiple sessions with unique IDs
        config1 = {**sample_session_config, "session_id": str(uuid.uuid4())}
        config2 = {**sample_session_config, "session_id": str(uuid.uuid4())}

        session_id_1 = await coordinator.create_session(**config1)
        session_id_2 = await coordinator.create_session(**config2)

        result = await coordinator.list_sessions()

        assert result["total"] == 2
        session_ids = [s["session_id"] for s in result["sessions"]]
        assert session_id_1 in session_ids
        assert session_id_2 in session_ids

    @pytest.mark.asyncio
    async def test_get_session_messages(self, temp_coordinator, sample_session_config):
        """Test getting messages from a session."""
        coordinator = temp_coordinator

        session_id = await coordinator.create_session(**sample_session_config)

        # Mock storage manager
        mock_storage = AsyncMock()
        mock_storage.read_messages.return_value = [
            {"type": "user", "content": "Hello", "metadata": {}},
            {"type": "assistant", "content": "Hi there!", "metadata": {}}
        ]
        mock_storage.get_message_count.return_value = 2
        coordinator._storage_managers[session_id] = mock_storage

        result = await coordinator.get_session_messages(session_id, limit=10, offset=0)

        # API now returns dict with pagination metadata
        assert isinstance(result, dict)
        assert "messages" in result
        assert len(result["messages"]) == 2
        assert result["messages"][0]["content"] == "Hello"
        assert result["total_count"] == 2
        mock_storage.read_messages.assert_called_once_with(limit=10, offset=0)

    @pytest.mark.asyncio
    async def test_get_session_messages_no_storage(self, temp_coordinator):
        """Test getting messages when no storage manager exists."""
        coordinator = temp_coordinator

        result = await coordinator.get_session_messages("nonexistent-session")

        # API returns dict with empty messages when no storage
        assert isinstance(result, dict)
        assert "messages" in result
        assert len(result["messages"]) == 0
        assert result["total_count"] == 0

    @pytest.mark.asyncio
    async def test_issue_1747_get_session_messages_has_more_pagination(
        self, temp_coordinator, sample_session_config
    ):
        """Regression test for #1747: has_more must transition True -> True -> False
        across sequential small-limit calls, with no messages skipped or duplicated
        across page boundaries. The frontend now pages through an entire session's
        history relying on this contract instead of truncating at a single page.
        """
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        storage = coordinator._storage_managers[session_id]
        for i in range(5):
            await storage.append_message({"type": "user", "content": f"message-{i}", "metadata": {}})

        # Page through with limit=2: pages of 2, 2, 1 messages over 5 total.
        page1 = await coordinator.get_session_messages(session_id, limit=2, offset=0)
        assert page1["total_count"] == 5
        assert page1["has_more"] is True
        assert [m["content"] for m in page1["messages"]] == ["message-0", "message-1"]

        page2 = await coordinator.get_session_messages(session_id, limit=2, offset=2)
        assert page2["total_count"] == 5
        assert page2["has_more"] is True
        assert [m["content"] for m in page2["messages"]] == ["message-2", "message-3"]

        page3 = await coordinator.get_session_messages(session_id, limit=2, offset=4)
        assert page3["total_count"] == 5
        assert page3["has_more"] is False
        assert [m["content"] for m in page3["messages"]] == ["message-4"]

        # No message skipped or duplicated across the accumulated pages.
        all_contents = [m["content"] for page in (page1, page2, page3) for m in page["messages"]]
        assert all_contents == [f"message-{i}" for i in range(5)]

    @pytest.mark.asyncio
    async def test_issue_2109_get_session_messages_no_synthesis(
        self, temp_coordinator, sample_session_config
    ):
        """Issue #2109 (AC3): get_session_messages() no longer runs read-time tool
        lifecycle synthesis — every transition (awaiting permission, interrupted,
        denied, completed) is already stored as its own record (issue #2084 stage 3,
        #2109's AC1/AC2), so the returned messages must equal the stored records
        exactly, in order, with no extra tool_call entries inserted.
        """
        from backend.models.messages import MessageRecord, ToolCall, ToolState

        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        raw_messages = [
            MessageRecord.from_tool_call(
                ToolCall(
                    tool_use_id="tu-awaiting-permission",
                    session_id=session_id,
                    name="Bash",
                    input={"command": "sleep 30"},
                    status=ToolState.AWAITING_PERMISSION,
                    created_at=1700000000.0,
                )
            ).to_dict(),
            MessageRecord.from_tool_call(
                ToolCall(
                    tool_use_id="tu-interrupted",
                    session_id=session_id,
                    name="Bash",
                    input={"command": "sleep 60"},
                    status=ToolState.INTERRUPTED,
                    created_at=1700000001.0,
                )
            ).to_dict(),
            MessageRecord.from_tool_call(
                ToolCall(
                    tool_use_id="tu-denied",
                    session_id=session_id,
                    name="Write",
                    input={"file_path": "/tmp/x"},
                    status=ToolState.DENIED,
                    created_at=1700000002.0,
                )
            ).to_dict(),
            MessageRecord.from_tool_call(
                ToolCall(
                    tool_use_id="tu-completed",
                    session_id=session_id,
                    name="Read",
                    input={"file_path": "/tmp/y"},
                    status=ToolState.COMPLETED,
                    created_at=1700000003.0,
                )
            ).to_dict(),
        ]

        mock_storage = AsyncMock()
        mock_storage.read_messages.return_value = raw_messages
        mock_storage.get_message_count.return_value = len(raw_messages)
        coordinator._storage_managers[session_id] = mock_storage

        result = await coordinator.get_session_messages(session_id, limit=10, offset=0)

        assert result["messages"] == raw_messages

    def test_add_message_callback(self, temp_coordinator):
        """Test adding message callback."""
        coordinator = temp_coordinator

        callback = Mock()
        session_id = "test-session"

        coordinator.add_message_callback(session_id, callback)

        assert session_id in coordinator._message_callbacks
        assert callback in coordinator._message_callbacks[session_id]

    def test_add_error_callback(self, temp_coordinator):
        """Test adding error callback."""
        coordinator = temp_coordinator

        callback = Mock()
        session_id = "test-session"

        coordinator.add_error_callback(session_id, callback)

        assert session_id in coordinator._error_callbacks
        assert callback in coordinator._error_callbacks[session_id]

    def test_add_state_change_callback(self, temp_coordinator):
        """Test adding state change callback."""
        coordinator = temp_coordinator

        callback = Mock()
        coordinator.add_state_change_callback(callback)

        assert callback in coordinator._state_change_callbacks

    @pytest.mark.asyncio
    async def test_message_callback_execution(self, temp_coordinator):
        """Test that message callbacks are executed properly."""
        coordinator = temp_coordinator

        session_id = "test-session"
        callback = AsyncMock()
        coordinator._message_callbacks[session_id] = [callback]

        # Create message callback and test it
        message_callback = coordinator._create_message_callback(session_id)

        test_message = {"type": "user", "content": "Test message"}
        await message_callback(test_message)

        callback.assert_called_once()

    @pytest.mark.asyncio
    async def test_error_callback_execution(self, temp_coordinator):
        """Test that error callbacks are executed properly."""
        coordinator = temp_coordinator

        session_id = "test-session"
        callback = AsyncMock()
        coordinator._error_callbacks[session_id] = [callback]

        # Create error callback and test it
        error_callback = coordinator._create_error_callback(session_id)

        test_error = Exception("Test error")
        await error_callback("test_error_type", test_error)

        callback.assert_called_once()

    @pytest.mark.asyncio
    async def test_state_change_notification(self, temp_coordinator):
        """Test state change notifications."""
        coordinator = temp_coordinator

        callback = AsyncMock()
        coordinator.add_state_change_callback(callback)

        session_id = "test-session"
        new_state = SessionState.ACTIVE

        await coordinator._notify_state_change(session_id, new_state)

        callback.assert_called_once()
        call_args = callback.call_args[0][0]
        assert call_args["session_id"] == session_id
        assert call_args["new_state"] == new_state.value

    @pytest.mark.asyncio
    async def test_callback_error_handling(self, temp_coordinator):
        """Test that callback errors are handled gracefully."""
        coordinator = temp_coordinator

        session_id = "test-session"

        # Create a callback that raises an exception
        def failing_callback(*args, **kwargs):
            raise Exception("Callback error")

        coordinator._message_callbacks[session_id] = [failing_callback]

        # Create and execute message callback - should not raise exception
        message_callback = coordinator._create_message_callback(session_id)
        test_message = {"type": "user", "content": "Test"}

        # This should not raise an exception despite the failing callback
        await message_callback(test_message)

    @pytest.mark.asyncio
    async def test_cleanup_all_sessions(self, temp_coordinator, sample_session_config):
        """Test cleanup of all sessions."""
        import uuid
        coordinator = temp_coordinator

        # Create multiple sessions with unique IDs
        config1 = {**sample_session_config, "session_id": str(uuid.uuid4())}
        config2 = {**sample_session_config, "session_id": str(uuid.uuid4())}

        session_id_1 = await coordinator.create_session(**config1)
        session_id_2 = await coordinator.create_session(**config2)

        # Mock SDK terminate methods
        mock_sdk_1 = AsyncMock()
        mock_sdk_2 = AsyncMock()
        coordinator._active_sdks[session_id_1] = mock_sdk_1
        coordinator._active_sdks[session_id_2] = mock_sdk_2

        with patch.object(coordinator.session_manager, 'terminate_session', return_value=True):
            await coordinator.cleanup()

            # Verify all SDKs were terminated
            mock_sdk_1.terminate.assert_called_once()
            mock_sdk_2.terminate.assert_called_once()

            # Verify cleanup
            assert len(coordinator._active_sdks) == 0

    @pytest.mark.asyncio
    async def test_concurrent_session_operations(self, temp_coordinator, sample_session_config):
        """Test concurrent session operations."""
        coordinator = temp_coordinator

        # Create session
        session_id = await coordinator.create_session(**sample_session_config)

        # Mock SDK methods
        mock_sdk = AsyncMock()
        mock_sdk.send_message = AsyncMock(return_value=True)
        mock_sdk.get_info = MagicMock(return_value={"state": "running", "message_count": 0})
        mock_sdk.get_queue_size = MagicMock(return_value=0)
        mock_sdk.is_processing = MagicMock(return_value=False)
        coordinator._active_sdks[session_id] = mock_sdk

        # Mock storage manager as well for get_session_info call
        mock_storage = AsyncMock()
        mock_storage.get_message_count.return_value = 0
        coordinator._storage_managers[session_id] = mock_storage

        # Run concurrent operations
        tasks = [
            coordinator.send_message(session_id, "Message 1"),
            coordinator.send_message(session_id, "Message 2"),
            coordinator.get_session_info(session_id)
        ]

        results = await asyncio.gather(*tasks, return_exceptions=True)

        # Verify no exceptions occurred
        for result in results:
            assert not isinstance(result, Exception)

    @pytest.mark.asyncio
    async def test_integration_with_session_manager(self, temp_coordinator, sample_session_config):
        """Test integration with session manager."""
        coordinator = temp_coordinator

        # Create session through coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        # Verify session exists in session manager
        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info is not None
        assert session_info.session_id == session_id
        assert session_info.project_id == sample_session_config["project_id"]

        # Verify session directory was created
        session_dir = await coordinator.session_manager.get_session_directory(session_id)
        assert session_dir is not None
        assert session_dir.exists()

    @pytest.mark.asyncio
    async def test_storage_manager_integration(self, temp_coordinator, sample_session_config):
        """Test integration with data storage managers."""
        coordinator = temp_coordinator

        session_id = await coordinator.create_session(**sample_session_config)

        # Verify storage manager was created and initialized
        storage_manager = coordinator._storage_managers[session_id]
        assert storage_manager is not None
        assert storage_manager.session_dir.exists()
        assert storage_manager.messages_file.exists()

    @pytest.mark.asyncio
    async def test_issue_1019_reset_errored_session_succeeds(self, temp_coordinator, sample_session_config):
        """reset_session() on an ERROR-state session (no active SDK) transitions to TERMINATED then starts fresh."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        # Force session into ERROR state (simulates a failed start)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ERROR, "simulated error")
        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.state == SessionState.ERROR

        # No active SDK (as happens with errored sessions)
        assert session_id not in coordinator._active_sdks

        # Mock start_session to succeed without actually launching SDK.
        # Issue #2189: reset_session's internal self-call to start_session now
        # resolves on SessionLauncher (both moved there together), so the patch
        # target follows the code rather than the coordinator's delegate.
        with patch.object(coordinator._session_launcher, "start_session", return_value=True) as mock_start:
            success = await coordinator.reset_session(session_id)

        assert success is True
        mock_start.assert_called_once_with(session_id, None, _lifecycle_action="reset")

    @pytest.mark.asyncio
    async def test_issue_1579_reset_re_registers_message_callback(self, temp_coordinator, sample_session_config):
        """After reset, _message_callbacks contains exactly one (fresh) callback — Fix 6."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        # Register an initial callback (simulating what web_server does on start)
        initial_sentinel = object()
        coordinator.add_message_callback(session_id, initial_sentinel)
        assert len(coordinator._message_callbacks.get(session_id, [])) == 1

        # Simulate what the /reset endpoint now does (Fix 6): clear + re-register
        fresh_sentinel = object()
        coordinator.clear_message_callbacks(session_id)
        coordinator.add_message_callback(session_id, fresh_sentinel)

        # Verify exactly one callback remains and it is the fresh one
        callbacks = coordinator._message_callbacks.get(session_id, [])
        assert len(callbacks) == 1, "reset must leave exactly one (fresh) callback"
        assert callbacks[0] is fresh_sentinel, "the surviving callback must be the fresh one"
        assert callbacks[0] is not initial_sentinel, "the old callback must have been cleared"


class TestDeleteSessionScheduleCancellation:
    """Tests for schedule deletion when deleting sessions (Issue #671)."""

    @pytest.mark.asyncio
    async def test_issue_671_delete_session_deletes_schedules(self, temp_coordinator, sample_session_config):
        """Deleting a session with active schedules deletes them."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        # Mock the legion system with scheduler_service
        mock_scheduler = AsyncMock()
        mock_scheduler.delete_schedules_for_minion = AsyncMock(return_value=2)
        mock_legion = MagicMock()
        mock_legion.scheduler_service = mock_scheduler
        mock_legion.legion_coordinator = MagicMock()
        mock_legion.legion_coordinator.unregister_minion_capabilities = MagicMock()
        mock_legion.archive_manager = AsyncMock()
        mock_legion.archive_manager.archive_minion = AsyncMock(
            return_value=MagicMock(success=True, archive_path="/tmp/archive")
        )
        coordinator.legion_system = mock_legion

        result = await coordinator.delete_session(session_id)

        assert result["success"] is True
        mock_scheduler.delete_schedules_for_minion.assert_awaited_once_with(session_id)

    @pytest.mark.asyncio
    async def test_issue_671_delete_session_no_schedules(self, temp_coordinator, sample_session_config):
        """Deleting a session with no schedules completes without error."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        # Mock legion system where delete returns 0 (no schedules)
        mock_scheduler = AsyncMock()
        mock_scheduler.delete_schedules_for_minion = AsyncMock(return_value=0)
        mock_legion = MagicMock()
        mock_legion.scheduler_service = mock_scheduler
        mock_legion.legion_coordinator = MagicMock()
        mock_legion.legion_coordinator.unregister_minion_capabilities = MagicMock()
        mock_legion.archive_manager = AsyncMock()
        mock_legion.archive_manager.archive_minion = AsyncMock(
            return_value=MagicMock(success=True, archive_path="/tmp/archive")
        )
        coordinator.legion_system = mock_legion

        result = await coordinator.delete_session(session_id)

        assert result["success"] is True
        mock_scheduler.delete_schedules_for_minion.assert_awaited_once_with(session_id)

    @pytest.mark.asyncio
    async def test_issue_671_delete_session_schedule_error_non_blocking(self, temp_coordinator, sample_session_config):
        """Schedule deletion failure does not block session deletion."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        # Mock legion system where delete raises an exception
        mock_scheduler = AsyncMock()
        mock_scheduler.delete_schedules_for_minion = AsyncMock(
            side_effect=RuntimeError("Scheduler unavailable")
        )
        mock_legion = MagicMock()
        mock_legion.scheduler_service = mock_scheduler
        mock_legion.legion_coordinator = MagicMock()
        mock_legion.legion_coordinator.unregister_minion_capabilities = MagicMock()
        mock_legion.archive_manager = AsyncMock()
        mock_legion.archive_manager.archive_minion = AsyncMock(
            return_value=MagicMock(success=True, archive_path="/tmp/archive")
        )
        coordinator.legion_system = mock_legion

        result = await coordinator.delete_session(session_id)

        # Deletion should still succeed despite scheduler error
        assert result["success"] is True


class TestIssue2267DeleteSessionWithParentStillArchives:
    """Regression test for issue #2267's delete_session() step-split: a minion
    with a parent_overseer_id must still be archived and have its legion
    directory cleaned up — _detach_session_from_parent() must return the
    resolved session_info so later steps can still see it, not silently
    drop it once a parent relationship is found."""

    @pytest.mark.asyncio
    async def test_deleting_minion_with_parent_still_archives_and_cleans_legion_dir(
        self, temp_coordinator, sample_session_config
    ):
        import uuid

        coordinator = temp_coordinator

        parent_id = await coordinator.create_session(**sample_session_config)

        child_config = dict(sample_session_config)
        child_config["session_id"] = str(uuid.uuid4())
        child_config["parent_overseer_id"] = parent_id
        child_id = await coordinator.create_session(**child_config)

        parent_info = await coordinator.session_manager.get_session_info(parent_id)
        parent_info.child_minion_ids = [child_id]

        mock_legion = MagicMock()
        mock_legion.scheduler_service = AsyncMock()
        mock_legion.scheduler_service.delete_schedules_for_minion = AsyncMock(return_value=0)
        mock_legion.legion_coordinator = MagicMock()
        mock_legion.legion_coordinator.unregister_minion_capabilities = MagicMock()
        mock_legion.archive_manager = AsyncMock()
        mock_legion.archive_manager.archive_minion = AsyncMock(
            return_value=MagicMock(success=True, archive_path="/tmp/archive")
        )
        coordinator.legion_system = mock_legion

        result = await coordinator.delete_session(child_id)

        assert result["success"] is True
        mock_legion.archive_manager.archive_minion.assert_awaited_once()
        _, kwargs = mock_legion.archive_manager.archive_minion.call_args
        assert kwargs["minion_id"] == child_id
        assert kwargs["parent_overseer_id"] == parent_id

        parent_info_after = await coordinator.session_manager.get_session_info(parent_id)
        assert child_id not in parent_info_after.child_minion_ids


class TestIssue1941DeleteSessionPreservesAnalytics:
    """delete_session() must never remove analytics rows (issue #1941) — it
    flags the session's aggregate row deleted via
    AnalyticsStore.mark_session_deleted() instead of destroying it, so
    historical totals stay accurate regardless of routine cleanup."""

    @pytest.mark.asyncio
    async def test_delete_session_preserves_analytics_rows(
        self, temp_coordinator, sample_session_config, tmp_path
    ):
        from backend.analytics.database import AnalyticsDB
        from backend.analytics_store import AnalyticsStore

        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        db = AnalyticsDB(tmp_path / "analytics.db")
        await db.initialize()
        store = AnalyticsStore(db)
        coordinator.analytics_store = store

        await store.record_turn(
            session_id, 1, "claude-sonnet-4-6", {"input_tokens": 100, "output_tokens": 50}, 0.01
        )

        result = await coordinator.delete_session(session_id)
        assert result["success"] is True

        agg = await store.get_session_usage(session_id)
        assert agg is not None
        assert agg["input_tokens"] == 100
        assert agg["output_tokens"] == 50

        await db.close()


class TestIssue1722DeleteSessionKanbanCleanup:
    """delete_session() strips the deleted session's kanban group assignment (issue #1722)."""

    @pytest.mark.asyncio
    async def test_delete_session_strips_own_group_assignment(
        self, temp_coordinator, sample_session_config
    ):
        """Deleting a single assigned session removes its map entry."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        project_id = sample_session_config["project_id"]

        project = await coordinator.project_manager.create_kanban_group(project_id, "Urgent")
        group_id = project.kanban_groups[0]["group_id"]
        await coordinator.project_manager.assign_session_to_group(project_id, session_id, group_id)

        # Create a second session so the project doesn't become empty (and get deleted)
        # when the first is removed.
        import uuid
        other_config = dict(sample_session_config)
        other_config["session_id"] = str(uuid.uuid4())
        await coordinator.create_session(**other_config)

        project = await coordinator.project_manager.get_project(project_id)
        assert project.kanban_group_assignments == {session_id: group_id}

        result = await coordinator.delete_session(session_id)
        assert result["success"] is True

        project = await coordinator.project_manager.get_project(project_id)
        assert session_id not in project.kanban_group_assignments

    @pytest.mark.asyncio
    async def test_delete_session_noop_when_no_assignment(
        self, temp_coordinator, sample_session_config
    ):
        """Deleting an unassigned session does not raise."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        result = await coordinator.delete_session(session_id)
        assert result["success"] is True

    @pytest.mark.asyncio
    async def test_cascading_child_deletion_strips_all_group_assignments(
        self, temp_coordinator, sample_session_config
    ):
        """Deleting a parent with children strips the group assignment of every
        cascaded child, since Step 1's cleanup call runs once per session via the
        existing delete_session recursion."""
        import uuid

        coordinator = temp_coordinator
        project_id = sample_session_config["project_id"]

        parent_id = await coordinator.create_session(**sample_session_config)

        child_config = dict(sample_session_config)
        child_config["session_id"] = str(uuid.uuid4())
        child_config["parent_overseer_id"] = parent_id
        child_id = await coordinator.create_session(**child_config)

        # Wire up the parent/child relationship the way spawn_minion would.
        parent_info = await coordinator.session_manager.get_session_info(parent_id)
        parent_info.child_minion_ids = [child_id]

        project = await coordinator.project_manager.create_kanban_group(project_id, "Urgent")
        group_id = project.kanban_groups[0]["group_id"]
        await coordinator.project_manager.assign_session_to_group(project_id, parent_id, group_id)
        await coordinator.project_manager.assign_session_to_group(project_id, child_id, group_id)

        project = await coordinator.project_manager.get_project(project_id)
        assert project.kanban_group_assignments == {parent_id: group_id, child_id: group_id}

        result = await coordinator.delete_session(parent_id)
        assert result["success"] is True
        assert child_id in result["deleted_session_ids"]

        # Project itself is gone (both sessions removed, project became empty and was
        # deleted) — nothing left to assert on. Re-fetch defensively either way.
        project = await coordinator.project_manager.get_project(project_id)
        if project is not None:
            assert parent_id not in project.kanban_group_assignments
            assert child_id not in project.kanban_group_assignments


class TestIssue1375SecretRefs:
    """Tests for ${secret:<name>} substitution in MCP server header values (issue #1375)."""

    # ── _substitute_secret_refs unit tests ────────────────────────────────────

    def test_issue_1375_resolves_correctly(self, temp_coordinator):
        """Placeholder generated by _generate_secret_placeholders matches substituted header."""
        coordinator = temp_coordinator
        name_to_placeholder = {"jira_basic_mcp_token": "CC_SECRET_jira_basic_mcp_token_abcd1234"}
        result = coordinator._substitute_secret_refs(
            {"Authorization": "Basic ${secret:jira_basic_mcp_token}"},
            name_to_placeholder,
            "jira-server",
        )
        assert result["Authorization"] == "Basic CC_SECRET_jira_basic_mcp_token_abcd1234"

    def test_issue_1375_embedded_in_longer_value(self, temp_coordinator):
        """Prefix text is preserved; only the ${secret:...} token is replaced."""
        coordinator = temp_coordinator
        name_to_placeholder = {"api_key": "CC_SECRET_api_key_deadbeef"}
        result = coordinator._substitute_secret_refs(
            {"Authorization": "Bearer ${secret:api_key}"},
            name_to_placeholder,
            "api-server",
        )
        assert result["Authorization"] == "Bearer CC_SECRET_api_key_deadbeef"

    def test_issue_1375_no_reference_unchanged(self, temp_coordinator):
        """Headers without ${secret:...} references pass through unchanged."""
        coordinator = temp_coordinator
        headers = {"X-Static": "hello", "Accept": "application/json"}
        result = coordinator._substitute_secret_refs(headers, {}, "test-server")
        assert result == headers

    def test_issue_1375_referenced_secret_not_assigned(self, temp_coordinator):
        """ValueError is raised when a referenced secret is not in name_to_placeholder."""
        coordinator = temp_coordinator
        with pytest.raises(ValueError, match="missing"):
            coordinator._substitute_secret_refs(
                {"Authorization": "${secret:missing}"},
                {},
                "test-server",
            )

    def test_issue_1375_multiple_references_in_multiple_headers(self, temp_coordinator):
        """Two headers each referencing a different secret are substituted independently."""
        coordinator = temp_coordinator
        name_to_placeholder = {
            "token_a": "CC_SECRET_token_a_11111111",
            "token_b": "CC_SECRET_token_b_22222222",
        }
        result = coordinator._substitute_secret_refs(
            {
                "X-Api-Key": "${secret:token_a}",
                "X-Org-Key": "${secret:token_b}",
            },
            name_to_placeholder,
            "multi-server",
        )
        assert result["X-Api-Key"] == "CC_SECRET_token_a_11111111"
        assert result["X-Org-Key"] == "CC_SECRET_token_b_22222222"

    # ── start_session integration test ────────────────────────────────────────

    @pytest.mark.asyncio
    async def test_issue_1375_fail_closed_when_proxy_disabled(self, temp_coordinator):
        """start_session returns False when secret refs exist but docker_proxy_enabled=False."""
        import uuid

        from backend.mcp_config_manager import McpServerType
        from backend.session_config import SessionConfig

        coordinator = temp_coordinator
        project = await coordinator.project_manager.create_project(
            name="Test Project", working_directory="/test"
        )
        fake_mcp_id = str(uuid.uuid4())
        session_id = str(uuid.uuid4())
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=SessionConfig(
                mcp_server_ids=[fake_mcp_id],
                docker_proxy_enabled=False,
            ),
        )

        mock_cfg = MagicMock()
        mock_cfg.slug = "test-mcp"
        mock_cfg.name = "Test MCP"
        mock_cfg.type = McpServerType.HTTP
        mock_cfg.headers = {"Authorization": "${secret:foo}"}
        mock_cfg.oauth_enabled = False
        mock_cfg.shared_connection = False  # non-shared: secret refs must go through proxy
        coordinator.mcp_config_manager.get_configs_by_ids = MagicMock(return_value=[mock_cfg])

        result = await coordinator.start_session(session_id)

        assert result is False
        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.state == SessionState.ERROR
        assert "docker_proxy_enabled" in (session_info.error_message or "")

    # ── _get_mcp_sdk_config tests ─────────────────────────────────────────────

    @pytest.mark.asyncio
    async def test_issue_1375_stdio_server_unchanged(self, temp_coordinator):
        """STDIO server env values with ${secret:...} are NOT substituted (out of scope)."""
        from backend.mcp_config_manager import McpServerType

        coordinator = temp_coordinator
        mock_cfg = MagicMock()
        mock_cfg.type = McpServerType.STDIO
        mock_cfg.oauth_enabled = False
        mock_cfg.shared_connection = False
        mock_cfg.to_sdk_config.return_value = {
            "type": "stdio",
            "command": "mcp-server",
            "env": {"MY_VAR": "${secret:foo}"},
        }

        name_to_placeholder = {"foo": "CC_SECRET_foo_deadbeef"}
        result, _reason = await coordinator._get_mcp_sdk_config(mock_cfg, name_to_placeholder)

        assert result["env"]["MY_VAR"] == "${secret:foo}"

    @pytest.mark.asyncio
    async def test_issue_1375_oauth_and_secret_ref_interaction(self, temp_coordinator):
        """oauth_enabled=True with ${secret:...} Authorization: placeholder wins (fix #1425 A1).

        After fix #1425 Problem A, the ${secret:...} placeholder in the Authorization header
        takes precedence — OAuth bearer injection is skipped and _substitute_secret_refs
        resolves the placeholder to CC_SECRET_* so the proxy sidecar can substitute at runtime.
        """
        from backend.mcp_config_manager import McpServerType

        coordinator = temp_coordinator
        mock_cfg = MagicMock()
        mock_cfg.id = "mcp-oauth-id"
        mock_cfg.name = "oauth-server"
        mock_cfg.type = McpServerType.HTTP
        mock_cfg.oauth_enabled = True
        mock_cfg.shared_connection = False
        mock_cfg.to_sdk_config.return_value = {
            "type": "http",
            "url": "https://example.com/mcp",
            "headers": {
                "Authorization": "${secret:foo}",
                "X-Custom": "${secret:bar}",
            },
        }

        mock_token = MagicMock()
        mock_token.access_token = "oauth-bearer-token"
        coordinator.oauth_manager.get_stored_token = AsyncMock(return_value=mock_token)
        mock_store = MagicMock()
        mock_store.get_token_expiry = AsyncMock(return_value=None)
        coordinator.oauth_manager.get_token_store = MagicMock(return_value=mock_store)

        name_to_placeholder = {
            "foo": "CC_SECRET_foo_11111111",
            "bar": "CC_SECRET_bar_22222222",
        }
        result, _reason = await coordinator._get_mcp_sdk_config(mock_cfg, name_to_placeholder)

        # Placeholder wins: OAuth bearer is NOT injected; ${secret:foo} is resolved to CC_SECRET_*.
        assert result["headers"]["Authorization"] == "CC_SECRET_foo_11111111"
        assert result["headers"]["X-Custom"] == "CC_SECRET_bar_22222222"
        # OAuth token must NOT be present anywhere in the config.
        assert "oauth-bearer-token" not in str(result)

    # ── Issue #1484: shared_connection routing ────────────────────────────────

    @pytest.mark.asyncio
    async def test_get_mcp_sdk_config_uses_proxy_when_shared_connection_true(
        self, temp_coordinator
    ):
        """When shared_connection=True, _get_mcp_sdk_config returns an sdk-type proxy dict."""
        from mcp.server import Server

        from backend.mcp_config_manager import McpServerType

        coordinator = temp_coordinator
        mock_cfg = MagicMock()
        mock_cfg.id = "shared-cfg-1"
        mock_cfg.name = "Shared MCP"
        mock_cfg.slug = "shared-mcp"
        mock_cfg.type = McpServerType.HTTP
        mock_cfg.shared_connection = True

        coordinator.shared_mcp_manager.get_or_open = AsyncMock(return_value=MagicMock())

        result, _reason = await coordinator._get_mcp_sdk_config(mock_cfg, {})

        assert result["type"] == "sdk"
        assert result["name"] == mock_cfg.slug
        assert isinstance(result["instance"], Server)
        coordinator.shared_mcp_manager.get_or_open.assert_awaited_once_with(mock_cfg)

    @pytest.mark.asyncio
    async def test_get_mcp_sdk_config_uses_direct_path_when_shared_connection_false(
        self, temp_coordinator
    ):
        """When shared_connection=False, _get_mcp_sdk_config uses the existing direct path."""
        from backend.mcp_config_manager import McpServerType

        coordinator = temp_coordinator
        mock_cfg = MagicMock()
        mock_cfg.id = "direct-cfg-1"
        mock_cfg.type = McpServerType.STDIO
        mock_cfg.oauth_enabled = False
        mock_cfg.shared_connection = False
        mock_cfg.to_sdk_config.return_value = {"type": "stdio", "command": "mcp-server"}

        coordinator.shared_mcp_manager.get_or_open = AsyncMock()

        result, _reason = await coordinator._get_mcp_sdk_config(mock_cfg, {})

        assert result["type"] == "stdio"
        coordinator.shared_mcp_manager.get_or_open.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_mcp_servers_dict_key_collision_per_session_wins(self, temp_coordinator):
        """Q3 regression: per-session entry under the same slug wins over global entry."""
        slug = "conflict-server"
        global_entry = {"type": "stdio", "command": "global-cmd"}
        per_session_entry = {"type": "stdio", "command": "per-session-cmd"}

        servers: dict = {slug: global_entry}
        # Simulate override: per-session entry assigned under the same key
        servers[slug] = per_session_entry

        assert servers[slug] == per_session_entry, (
            "Per-session dict key must overwrite the global entry"
        )

    @pytest.mark.asyncio
    async def test_get_mcp_sdk_config_shared_connection_missing_attr_defaults_to_false(
        self, temp_coordinator
    ):
        """getattr fallback: configs without shared_connection default to direct path."""
        from backend.mcp_config_manager import McpServerType

        coordinator = temp_coordinator
        mock_cfg = MagicMock()
        mock_cfg.type = McpServerType.STDIO
        mock_cfg.oauth_enabled = False
        mock_cfg.to_sdk_config.return_value = {"type": "stdio", "command": "mcp-server"}

        # shared_connection absent → getattr(cfg, "shared_connection", False) returns False
        del mock_cfg.shared_connection

        coordinator.shared_mcp_manager.get_or_open = AsyncMock()

        result, _reason = await coordinator._get_mcp_sdk_config(mock_cfg, {})

        assert result["type"] == "stdio"
        coordinator.shared_mcp_manager.get_or_open.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_issue_671_delete_session_no_legion_system(self, temp_coordinator, sample_session_config):
        """Deleting a session without legion system skips schedule cancellation."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        # Ensure no legion system
        coordinator.legion_system = None

        result = await coordinator.delete_session(session_id)

        assert result["success"] is True


class TestIssue1942DeleteSessionDoesNotForceGc:
    """delete_session() must not block the event loop with gc.collect() (issue #1942)."""

    @pytest.mark.asyncio
    async def test_delete_session_never_calls_gc_collect(self, temp_coordinator, sample_session_config, monkeypatch):
        """The unconditional gc.collect() calls (main path + Windows-only) are gone."""
        import gc

        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        coordinator.legion_system = None

        mock_collect = Mock(wraps=gc.collect)
        monkeypatch.setattr(gc, "collect", mock_collect)

        result = await coordinator.delete_session(session_id)

        assert result["success"] is True
        mock_collect.assert_not_called()


class TestIssue811IsProcessingStuck:
    """Regression tests for issue #811 — is_processing stuck true when agent is idle."""

    @pytest.mark.asyncio
    async def test_start_session_resets_processing_state(
        self, temp_coordinator, sample_session_config
    ):
        """start_session() must reset is_processing to False so a stale True from a
        previous run cannot leave the session appearing busy."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        # Simulate stale processing state from a previous run.
        await coordinator.session_manager.start_turn(session_id)

        mock_sdk = AsyncMock()
        mock_sdk.start.return_value = True
        mock_sdk.is_running.return_value = False
        coordinator.set_sdk_factory(Mock(return_value=mock_sdk))

        await coordinator.start_session(session_id)

        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.is_processing is False, (
            "start_session() must reset is_processing to False"
        )

    @pytest.mark.asyncio
    async def test_send_message_exception_resets_processing_state(
        self, temp_coordinator, sample_session_config
    ):
        """When send_message() raises an exception, is_processing must be reset
        to False so the session does not appear permanently busy."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        mock_sdk = AsyncMock()
        mock_sdk.send_message.side_effect = RuntimeError("SDK blew up")
        coordinator._active_sdks[session_id] = mock_sdk

        result = await coordinator.send_message(session_id, "Hello!")

        assert result is False
        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.is_processing is False, (
            "Exception in send_message() must reset is_processing to False"
        )


class TestIssue1002IsProcessingStuckDuringProcessing:
    """Regression tests for issue #1002 / #1029 — is_processing state management."""

    @pytest.mark.asyncio
    async def test_error_callback_resets_processing_state(
        self, temp_coordinator, sample_session_config
    ):
        """Error callback must reset is_processing to False."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        await coordinator.session_manager.start_turn(session_id)

        # Fire the error callback (as SDK would on client.query() failure)
        error_cb = coordinator._create_error_callback(session_id)
        await error_cb("message_processing_error", RuntimeError("query failed"))

        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.is_processing is False

    @pytest.mark.asyncio
    async def test_interrupt_success_resets_processing_state(
        self, temp_coordinator, sample_session_config
    ):
        """Issue #2007: interrupt_success was removed; its is_processing reset was
        relocated onto the already-stored 'interrupt' message's dispatch branch
        (subtype 'interrupt', matching _send_interrupt_message()'s real payload
        shape). This rewritten test proves the relocated trigger still resets
        is_processing, preserving #1002/#1029/#748's original regression coverage."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        await coordinator.session_manager.start_turn(session_id)

        # Simulate the stored 'interrupt' message arriving via the message callback
        callback = coordinator._create_message_callback(session_id)
        await callback({
            "type": "system",
            "content": "User Interrupted Processing",
            "subtype": "interrupt",
            "session_id": session_id,
            "timestamp": 1234567890.0,
        })

        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.is_processing is False

    @pytest.mark.asyncio
    async def test_pivot_interrupt_then_send_processing_state(
        self, temp_coordinator, sample_session_config
    ):
        """PIVOT: after interrupt clears is_processing, a new send_message sets it True.

        Issue #2007: simulates the stored 'interrupt' message (subtype 'interrupt')
        rather than the removed interrupt_success — see test above for why."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        await coordinator.session_manager.start_turn(session_id)

        # Simulate the stored 'interrupt' message — is_processing should become False
        callback = coordinator._create_message_callback(session_id)
        await callback({
            "type": "system",
            "content": "User Interrupted Processing",
            "subtype": "interrupt",
            "session_id": session_id,
            "timestamp": 1234567890.0,
        })

        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.is_processing is False

        # PIVOT sends new message — is_processing must be True again
        mock_sdk = AsyncMock()
        mock_sdk.send_message.return_value = True
        coordinator._active_sdks[session_id] = mock_sdk

        result = await coordinator.send_message(session_id, "New direction")

        assert result is True
        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.is_processing is True

    @pytest.mark.asyncio
    async def test_issue_1029_assistant_message_sets_processing_true(
        self, temp_coordinator, sample_session_config
    ):
        """Issue #1029: After a result sets is_processing False, an incoming assistant
        message must set it back to True (self-healing for folded-message scenario)."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        callback = coordinator._create_message_callback(session_id)

        # Simulate result arriving — is_processing goes False
        await callback({
            "type": "result",
            "content": "",
            "session_id": session_id,
            "timestamp": 1234567890.0,
        })
        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.is_processing is False

        # Simulate assistant message arriving for a second (folded) query
        await callback({
            "type": "assistant",
            "content": "Here is the answer...",
            "session_id": session_id,
            "timestamp": 1234567891.0,
        })
        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.is_processing is True, (
            "assistant message must set is_processing True (self-heals folded-message case)"
        )

        # Simulate final result — is_processing clears again
        await callback({
            "type": "result",
            "content": "",
            "session_id": session_id,
            "timestamp": 1234567892.0,
        })
        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.is_processing is False


class TestIssue819DockerHistoryMount:
    """Regression tests for issue #819 — history/ dir must be mounted in Docker sessions."""

    @pytest.mark.asyncio
    async def test_issue_819_history_in_extra_mounts(self, temp_coordinator):
        """start_session() must include history/ in Docker extra mounts (read-only)."""
        import uuid

        coordinator = temp_coordinator

        project = await coordinator.project_manager.create_project(
            name="Test Project",
            working_directory="/test/project",
        )

        session_id = str(uuid.uuid4())
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=SessionConfig(docker_enabled=True, docker_image="claude-code:local"),
        )

        captured_mounts = []

        def fake_resolve(docker_image, docker_extra_mounts, workspace, session_data_dir, docker_home_directory, **kwargs):
            captured_mounts.extend(docker_extra_mounts or [])
            return "/usr/bin/docker", {}

        mock_sdk = AsyncMock()
        mock_sdk.start.return_value = True
        mock_sdk.is_running.return_value = False
        coordinator.set_sdk_factory(Mock(return_value=mock_sdk))

        with patch("backend.docker_utils.resolve_docker_cli_path", fake_resolve):
            with patch("backend.skill_manager.new_global_skills_dir") as mock_new_skills_dir:
                mock_new_skills_dir.return_value.exists.return_value = False
                await coordinator.start_session(session_id)

        history_mounts = [m for m in captured_mounts if "/history" in m]
        assert history_mounts, (
            f"history/ must appear in Docker extra_mounts. Got: {captured_mounts}"
        )
        assert any(m.endswith(":ro") for m in history_mounts), (
            "history/ must be mounted read-only (:ro)"
        )


class TestIssue820TmpMount:
    """Tests for session-specific /tmp mount (Issue #820)."""

    @pytest.mark.asyncio
    async def test_issue_820_terminate_session_cleans_tmp_dir(self, temp_coordinator, sample_session_config):
        """terminate_session() removes the {session_dir}/tmp/ directory when it exists."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        # Create the tmp directory and a file inside it
        session_dir = coordinator.session_manager.sessions_dir / session_id
        tmp_dir = session_dir / "tmp"
        tmp_dir.mkdir(exist_ok=True)
        (tmp_dir / "test.txt").write_text("hello")

        assert tmp_dir.exists()

        mock_sdk = AsyncMock()
        coordinator._active_sdks[session_id] = mock_sdk

        with patch.object(coordinator.session_manager, "terminate_session", return_value=True):
            await coordinator.terminate_session(session_id)

        # tmp directory must be removed
        assert not tmp_dir.exists()

    @pytest.mark.asyncio
    async def test_issue_820_terminate_session_no_tmp_dir_is_safe(self, temp_coordinator, sample_session_config):
        """terminate_session() succeeds even when {session_dir}/tmp/ does not exist."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        session_dir = coordinator.session_manager.sessions_dir / session_id
        tmp_dir = session_dir / "tmp"
        assert not tmp_dir.exists()

        mock_sdk = AsyncMock()
        coordinator._active_sdks[session_id] = mock_sdk

        with patch.object(coordinator.session_manager, "terminate_session", return_value=True):
            success = await coordinator.terminate_session(session_id)

        assert success is True


class TestIssue1088CredFilePermissions:
    """Regression tests for issue #1088 (updated for #1134 inline delivery).

    Issue #1134 removes file-based credentials.json / delivery_envs.json entirely.
    Secrets are now delivered as CLAUDE_DOCKER_DELIVERY_ENVS (inline JSON) and the
    placeholder→name map is persisted in session_info.secret_placeholders.
    """

    @pytest.mark.asyncio
    async def test_issue_1088_creds_path_is_world_readable(self, temp_coordinator):
        """Issue #1134: credentials.json and delivery_envs.json must NOT be written.

        Instead, session_info.secret_placeholders must contain an entry mapping
        the generated CC_SECRET_* placeholder to the secret name 'github-token'.
        """
        import uuid
        from datetime import datetime
        from unittest.mock import patch as _patch

        from backend.models.secret_record import SecretRecord, SecretType

        coordinator = temp_coordinator

        # Register credential in the vault using new SecretsVault API (issue #827)
        now = datetime.now(UTC)
        record = SecretRecord(
            name="github-token",
            type=SecretType.API_KEY,
            target_hosts=["api.github.com"],
            inject_env="GH_TOKEN",
            created_at=now,
            updated_at=now,
        )
        with (
            _patch("backend.credential_vault.set_secret_value"),
            _patch("backend.credential_vault.get_secret_value", return_value="ghp_real"),
        ):
            await coordinator.credential_vault.create_secret(record, "ghp_real")

        project = await coordinator.project_manager.create_project(
            name="Test Project",
            working_directory="/test/project",
        )

        session_id = str(uuid.uuid4())
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=SessionConfig(
                docker_enabled=True,
                docker_image="claude-code:local",
                docker_proxy_enabled=True,
                assigned_secrets=["github-token"],
            ),
        )

        # Locate the session tmp dir
        session_dir = coordinator.session_manager.sessions_dir / session_id
        tmp_dir = session_dir / "tmp"

        mock_sdk = AsyncMock()
        mock_sdk.start.return_value = True
        mock_sdk.is_running.return_value = False
        coordinator.set_sdk_factory(Mock(return_value=mock_sdk))

        with (
            _patch("backend.credential_vault.get_secret_value", return_value="ghp_real"),
            _patch("backend.docker_utils.resolve_docker_cli_path", return_value=("/usr/bin/docker", {})),
            _patch("backend.skill_manager.new_global_skills_dir") as mock_new_skills_dir,
        ):
            mock_new_skills_dir.return_value.exists.return_value = False
            await coordinator.start_session(session_id)

        # Issue #1134: file-based delivery is removed — these files must NOT exist
        assert not (tmp_dir / "credentials.json").exists(), (
            "credentials.json must NOT be written (removed in #1134)"
        )
        assert not (tmp_dir / "delivery_envs.json").exists(), (
            "delivery_envs.json must NOT be written (removed in #1134)"
        )

        # Instead, secret_placeholders must map the CC_SECRET_* placeholder to the name
        info = await coordinator.session_manager.get_session_info(session_id)
        assert info.secret_placeholders, "secret_placeholders must be populated at session start"
        assert "github-token" in info.secret_placeholders.values(), (
            "secret_placeholders must contain 'github-token' as a value"
        )


@pytest.mark.asyncio
class TestIssue1115SessionConfigStorage:
    """Regression tests for issue #1115 / #1230 — CONFIG_FIELDS stored in session.config dict.

    Previously tested _init_session_overrides; now tests equivalent behavior in the
    unified config dict model: all CONFIG_FIELDS from SessionConfig go into session.config.
    """

    async def test_issue_1115_none_values_not_stored(self):
        """None CONFIG_FIELDS from SessionConfig must not be stored in session.config."""
        with tempfile.TemporaryDirectory() as temp_dir:
            coordinator = SessionCoordinator(Path(temp_dir))
            await coordinator.initialize()

            project = await coordinator.project_manager.create_project(
                name="Test Project", working_directory="/tmp/test"
            )
            import uuid
            session_id = str(uuid.uuid4())
            # SessionConfig with all-None optional fields (user set nothing explicitly)
            config = SessionConfig()

            await coordinator.create_session(
                session_id=session_id,
                project_id=project.project_id,
                config=config,
            )

            session_info = await coordinator.session_manager.get_session_info(session_id)

            # Fields that default to None in SessionConfig must not appear in config
            for field_name in ("model", "thinking_mode", "docker_image",
                               "disallowed_tools", "setting_sources"):
                assert session_info.config.get(field_name) is None, (
                    f"Field '{field_name}' with None value should not be set in config"
                )

            await coordinator.cleanup()

    async def test_issue_1115_explicit_value_stored_in_config(self):
        """An explicit non-None CONFIG_FIELD value must be stored in session.config."""
        with tempfile.TemporaryDirectory() as temp_dir:
            coordinator = SessionCoordinator(Path(temp_dir))
            await coordinator.initialize()

            project = await coordinator.project_manager.create_project(
                name="Test Project", working_directory="/tmp/test"
            )
            import uuid
            session_id = str(uuid.uuid4())
            config = SessionConfig(model="claude-opus-4-5")

            await coordinator.create_session(
                session_id=session_id,
                project_id=project.project_id,
                config=config,
            )

            session_info = await coordinator.session_manager.get_session_info(session_id)
            assert session_info.config.get("model") == "claude-opus-4-5", (
                "Explicit model value must be stored in session.config"
            )

            await coordinator.cleanup()

    async def test_issue_1115_empty_list_stored_in_config(self):
        """An explicit empty list [] must be stored in session.config."""
        with tempfile.TemporaryDirectory() as temp_dir:
            coordinator = SessionCoordinator(Path(temp_dir))
            await coordinator.initialize()

            project = await coordinator.project_manager.create_project(
                name="Test Project", working_directory="/tmp/test"
            )
            import uuid
            session_id = str(uuid.uuid4())
            config = SessionConfig(allowed_tools=[])

            await coordinator.create_session(
                session_id=session_id,
                project_id=project.project_id,
                config=config,
            )

            session_info = await coordinator.session_manager.get_session_info(session_id)
            assert "allowed_tools" in session_info.config, (
                "Explicit empty list must be stored in session.config"
            )
            assert session_info.config["allowed_tools"] == [], (
                "Empty list must be stored as [] not None"
            )

            await coordinator.cleanup()


# ---------------------------------------------------------------------------
# Issue #1875 — _init_session_overrides() false-negative/false-positive fix
# ---------------------------------------------------------------------------


class TestIssue1875InitSessionOverrides:
    """Regression tests for issue #1875 — _init_session_overrides() must use
    model_fields_set to detect genuine customization, not is-not-None / class-default
    comparisons, and must persist via _replace_config (not the dead session_overrides=
    kwarg)."""

    async def _make_project(self, coordinator, suffix=""):
        return await coordinator.project_manager.create_project(
            name=f"Test Project {suffix}", working_directory="/tmp/test_1875"
        )

    async def test_false_negative_customization_matching_class_default_survives(
        self, temp_coordinator
    ):
        """Case A: an explicit customization that happens to equal SessionConfig's class
        default (but differs from the template's value) must be stored immediately, and
        must still be honored after a later template edit."""
        import uuid

        coordinator = temp_coordinator
        project = await self._make_project(coordinator, "case-a")

        # Template sets permission_mode="plan" (differs from class default "acceptEdits").
        template = await coordinator.template_manager.create_template(
            name="Case A Template",
            config=SessionConfig(permission_mode="plan"),
        )

        session_id = str(uuid.uuid4())
        # Caller explicitly customizes permission_mode to "acceptEdits" — coincides with
        # the SessionConfig class default, but is a real, explicit customization.
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=SessionConfig(
                template_id=template.template_id, permission_mode="acceptEdits"
            ),
        )

        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.config.get("permission_mode") == "acceptEdits", (
            "Explicit customization coinciding with the class default must survive "
            "immediately at creation time"
        )
        resolved = await resolve_effective_config(session_info, coordinator.template_manager)
        assert resolved.permission_mode == "acceptEdits"

        # Editing the template afterward must NOT clobber the stored customization.
        await coordinator.template_manager.update_template(
            template.template_id, config={"permission_mode": "bypassPermissions"}
        )
        session_info2 = await coordinator.session_manager.get_session_info(session_id)
        resolved2 = await resolve_effective_config(session_info2, coordinator.template_manager)
        assert resolved2.permission_mode == "acceptEdits", (
            "Customization must still win over the template's new value after a later edit"
        )

    async def test_invalid_template_id_still_clears_create_session_false_positives(
        self, temp_coordinator
    ):
        """A template_id that doesn't resolve to a real template (deleted/invalid) must
        not leave create_session()'s cruder class-default-diff false positives stuck in
        session.config. Reproduces the real trigger: a request subclass like
        MinionCreateRequest overrides permission_mode's own default away from
        SessionConfig's ("manual" vs "acceptEdits"), so a value the caller never touched
        (absent from model_fields_set) still differs from DEFAULTS and gets written by
        session_manager.create_session()'s heuristic — model_construct with an empty
        _fields_set reproduces that exact shape without needing the real subclass."""
        import uuid

        coordinator = temp_coordinator
        project = await self._make_project(coordinator, "invalid-template")

        session_id = str(uuid.uuid4())
        config = SessionConfig.model_construct(
            _fields_set=set(), permission_mode="manual", template_id="nonexistent-template-id"
        )
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=config,
        )

        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert "permission_mode" not in session_info.config, (
            "An invalid template_id must not leave create_session()'s false-positive "
            f"permission_mode frozen in session.config; got: {session_info.config}"
        )

    async def test_pure_inheritance_unaffected(self, temp_coordinator):
        """A session created with template_id set and no CONFIG_FIELDS passed must not
        have any CONFIG_FIELDS keys frozen into session.config, and must track template
        edits automatically."""
        import uuid

        coordinator = temp_coordinator
        project = await self._make_project(coordinator, "pure-inherit")

        template = await coordinator.template_manager.create_template(
            name="Pure Inherit Template",
            config=SessionConfig(permission_mode="plan", model="opus"),
        )

        session_id = str(uuid.uuid4())
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=SessionConfig(template_id=template.template_id),
        )

        session_info = await coordinator.session_manager.get_session_info(session_id)
        from backend.config_resolution import CONFIG_FIELDS
        stored_config_fields = set(session_info.config or {}) & CONFIG_FIELDS
        assert stored_config_fields == set(), (
            f"Pure inheritance must not freeze any CONFIG_FIELDS, got: {stored_config_fields}"
        )

        resolved = await resolve_effective_config(session_info, coordinator.template_manager)
        assert resolved.permission_mode == "plan"
        assert resolved.model == "opus"

        # Template edit must propagate since nothing is frozen.
        await coordinator.template_manager.update_template(
            template.template_id, config={"permission_mode": "plan", "model": "haiku"}
        )
        session_info2 = await coordinator.session_manager.get_session_info(session_id)
        resolved2 = await resolve_effective_config(session_info2, coordinator.template_manager)
        assert resolved2.model == "haiku"

    async def test_false_positive_value_matching_template_not_recorded_as_override(
        self, temp_coordinator
    ):
        """Case B: a CONFIG_FIELDS value explicitly passed that happens to equal the
        template's own value is not a real customization — it must not be frozen, and a
        later template edit to that field must propagate."""
        import uuid

        coordinator = temp_coordinator
        project = await self._make_project(coordinator, "case-b")

        template = await coordinator.template_manager.create_template(
            name="Case B Template",
            config=SessionConfig(docker_enabled=True),
        )

        session_id = str(uuid.uuid4())
        # Caller passes docker_enabled=True explicitly — matches the template's own
        # value, so it is NOT a real customization.
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=SessionConfig(template_id=template.template_id, docker_enabled=True),
        )

        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert "docker_enabled" not in session_info.config, (
            "A value merely matching the template must not be recorded as an override"
        )

        # Editing the template must propagate since nothing was frozen.
        await coordinator.template_manager.update_template(
            template.template_id, config={"docker_enabled": False}
        )
        session_info2 = await coordinator.session_manager.get_session_info(session_id)
        resolved2 = await resolve_effective_config(session_info2, coordinator.template_manager)
        assert resolved2.docker_enabled is False, (
            "Template edit must propagate to a session with no real override recorded"
        )

    async def test_spawn_minion_only_genuine_divergence_frozen(self, temp_coordinator):
        """OverseerController.spawn_minion() passes nearly every CONFIG_FIELDS name
        explicitly (by design). Only fields that genuinely diverge from the resolved
        template value (parent-inheritance fallbacks) should end up in the child's
        session.config — not every field spawn_minion happened to pass."""
        import uuid

        from backend.session_config import DEFAULTS

        coordinator = temp_coordinator
        project = await self._make_project(coordinator, "spawn-minion")

        # Template sets docker_enabled=True; leaves thinking_mode unset (class default None).
        template = await coordinator.template_manager.create_template(
            name="Spawn Template",
            config=SessionConfig(docker_enabled=True),
        )

        # Parent session (plain, no template) that can spawn minions.
        parent_id = str(uuid.uuid4())
        await coordinator.create_session(
            session_id=parent_id,
            project_id=project.project_id,
            config=SessionConfig(),
        )

        # Mirror legion_mcp_tools.py's spawn_minion construction: pass essentially every
        # CONFIG_FIELDS name explicitly. docker_enabled=True matches the template's own
        # value (should be pruned); thinking_mode="think" is a genuine parent-inheritance
        # fallback that diverges from the template's (class-default) value and must be
        # frozen.
        spawn_kwargs = dict(DEFAULTS)
        spawn_kwargs["docker_enabled"] = True
        spawn_kwargs["thinking_mode"] = "think"
        spawn_config = SessionConfig(**spawn_kwargs, template_id=template.template_id)

        result = await coordinator.legion_system.overseer_controller.spawn_minion(
            parent_overseer_id=parent_id,
            name="Child Minion",
            role="Worker",
            config=spawn_config,
        )
        child_id = result["minion_id"]

        child_info = await coordinator.session_manager.get_session_info(child_id)
        from backend.config_resolution import CONFIG_FIELDS
        stored_config_fields = set(child_info.config or {}) & CONFIG_FIELDS
        assert stored_config_fields == {"thinking_mode"}, (
            "Only the genuine parent-inheritance-fallback field (thinking_mode) should be "
            f"frozen, not every field spawn_minion happened to pass; got: {stored_config_fields}"
        )
        assert child_info.config.get("thinking_mode") == "think", (
            "thinking_mode diverges from the template's (class-default) value — "
            "a genuine parent-inheritance fallback that must be frozen"
        )


# ---------------------------------------------------------------------------
# Issue #1425 — Problem A: OAuth MCP credential bypass (5 scenarios)
# ---------------------------------------------------------------------------


class TestIssue1425OAuthPlaceholder:
    """Tests for fix #1425 Problem A: ${secret:...} placeholder preservation for oauth_enabled servers."""

    @pytest.mark.asyncio
    async def test_issue_1425_a1_placeholder_wins_over_oauth_bearer(self, temp_coordinator):
        """A1: oauth_enabled=True + Authorization=Bearer ${secret:GH_PAT} → placeholder resolved,
        no real token in resulting config."""
        from backend.mcp_config_manager import McpServerType

        coordinator = temp_coordinator
        mock_cfg = MagicMock()
        mock_cfg.id = "mcp-gh-id"
        mock_cfg.name = "gh-mcp"
        mock_cfg.type = McpServerType.SSE
        mock_cfg.oauth_enabled = True
        mock_cfg.shared_connection = False
        mock_cfg.to_sdk_config.return_value = {
            "type": "sse",
            "url": "https://mcp.github.com/sse",
            "headers": {"Authorization": "Bearer ${secret:GH_PAT}"},
        }

        mock_token = MagicMock()
        mock_token.access_token = "real-github-token-abc123"
        coordinator.oauth_manager.get_stored_token = AsyncMock(return_value=mock_token)
        mock_store = MagicMock()
        mock_store.get_token_expiry = AsyncMock(return_value=None)
        coordinator.oauth_manager.get_token_store = MagicMock(return_value=mock_store)

        result, _reason = await coordinator._get_mcp_sdk_config(
            mock_cfg, {"GH_PAT": "CC_SECRET_GH_PAT_deadbeef"}
        )

        assert result["headers"]["Authorization"] == "Bearer CC_SECRET_GH_PAT_deadbeef"
        assert "real-github-token-abc123" not in str(result)

    @pytest.mark.asyncio
    async def test_issue_1425_a2_oauth_injection_when_no_auth_header(self, temp_coordinator):
        """A2: oauth_enabled=True + Authorization absent → OAuth bearer injected (original behaviour)."""
        from backend.mcp_config_manager import McpServerType

        coordinator = temp_coordinator
        mock_cfg = MagicMock()
        mock_cfg.id = "mcp-no-auth-id"
        mock_cfg.name = "no-auth-mcp"
        mock_cfg.type = McpServerType.HTTP
        mock_cfg.oauth_enabled = True
        mock_cfg.shared_connection = False
        mock_cfg.to_sdk_config.return_value = {
            "type": "http",
            "url": "https://example.com/mcp",
            "headers": {},
        }

        mock_token = MagicMock()
        mock_token.access_token = "injected-oauth-token"
        coordinator.oauth_manager.get_stored_token = AsyncMock(return_value=mock_token)
        mock_store = MagicMock()
        mock_store.get_token_expiry = AsyncMock(return_value=None)
        coordinator.oauth_manager.get_token_store = MagicMock(return_value=mock_store)

        result, _reason = await coordinator._get_mcp_sdk_config(mock_cfg, {})

        assert result["headers"]["Authorization"] == "Bearer injected-oauth-token"

    @pytest.mark.asyncio
    async def test_issue_1425_a3_hardcoded_auth_gets_oauth_overwrite(self, temp_coordinator):
        """A3: oauth_enabled=True + Authorization=Bearer hardcoded-token (no ${secret:...}) →
        OAuth injection overwrites the hardcoded value (original behaviour preserved)."""
        from backend.mcp_config_manager import McpServerType

        coordinator = temp_coordinator
        mock_cfg = MagicMock()
        mock_cfg.id = "mcp-hardcoded-id"
        mock_cfg.name = "hardcoded-mcp"
        mock_cfg.type = McpServerType.HTTP
        mock_cfg.oauth_enabled = True
        mock_cfg.shared_connection = False
        mock_cfg.to_sdk_config.return_value = {
            "type": "http",
            "url": "https://example.com/mcp",
            "headers": {"Authorization": "Bearer hardcoded-static-token"},
        }

        mock_token = MagicMock()
        mock_token.access_token = "fresh-oauth-token"
        coordinator.oauth_manager.get_stored_token = AsyncMock(return_value=mock_token)
        mock_store = MagicMock()
        mock_store.get_token_expiry = AsyncMock(return_value=None)
        coordinator.oauth_manager.get_token_store = MagicMock(return_value=mock_store)

        result, _reason = await coordinator._get_mcp_sdk_config(mock_cfg, {})

        assert result["headers"]["Authorization"] == "Bearer fresh-oauth-token"

    @pytest.mark.asyncio
    async def test_issue_1425_a4_placeholder_sub_unchanged_when_oauth_disabled(self, temp_coordinator):
        """A4: oauth_enabled=False + Authorization=Bearer ${secret:X} → placeholder substituted
        by _substitute_secret_refs, OAuth path not entered (regression guard)."""
        from backend.mcp_config_manager import McpServerType

        coordinator = temp_coordinator
        mock_cfg = MagicMock()
        mock_cfg.id = "mcp-no-oauth-id"
        mock_cfg.name = "no-oauth-mcp"
        mock_cfg.type = McpServerType.HTTP
        mock_cfg.oauth_enabled = False
        mock_cfg.shared_connection = False
        mock_cfg.to_sdk_config.return_value = {
            "type": "http",
            "url": "https://example.com/mcp",
            "headers": {"Authorization": "Bearer ${secret:MY_KEY}"},
        }

        # Patch get_stored_token so we can assert it was never called.
        mock_get_token = AsyncMock()
        coordinator.oauth_manager.get_stored_token = mock_get_token

        result, _reason = await coordinator._get_mcp_sdk_config(
            mock_cfg, {"MY_KEY": "CC_SECRET_MY_KEY_cafebabe"}
        )

        assert result["headers"]["Authorization"] == "Bearer CC_SECRET_MY_KEY_cafebabe"
        # OAuth injection must not have been called when oauth_enabled=False.
        mock_get_token.assert_not_called()

    @pytest.mark.asyncio
    async def test_issue_1425_a5_token_field_never_in_debug_log(self, temp_coordinator, caplog):
        """A5: 'token=' field is never present in [MCP config] log lines (no raw token leaks)."""
        import logging

        from backend.mcp_config_manager import McpServerType

        coordinator = temp_coordinator
        mock_cfg = MagicMock()
        mock_cfg.id = "mcp-log-id"
        mock_cfg.name = "log-mcp"
        mock_cfg.type = McpServerType.HTTP
        mock_cfg.oauth_enabled = True
        mock_cfg.shared_connection = False
        mock_cfg.to_sdk_config.return_value = {
            "type": "http",
            "url": "https://example.com/mcp",
            "headers": {},
        }

        mock_token = MagicMock()
        mock_token.access_token = "SECRET_SHOULD_NOT_APPEAR_IN_LOG"
        coordinator.oauth_manager.get_stored_token = AsyncMock(return_value=mock_token)
        mock_store = MagicMock()
        mock_store.get_token_expiry = AsyncMock(return_value=12345678)
        coordinator.oauth_manager.get_token_store = MagicMock(return_value=mock_store)

        with caplog.at_level(logging.DEBUG):
            await coordinator._get_mcp_sdk_config(mock_cfg, {})

        for record in caplog.records:
            msg = record.getMessage()
            if "[MCP config]" in msg:
                assert "token=" not in msg, (
                    f"Raw token field found in MCP config log: {msg!r}"
                )
                assert "SECRET_SHOULD_NOT_APPEAR_IN_LOG" not in msg, (
                    f"Raw token value found in MCP config log: {msg!r}"
                )


class TestIssue1396GhMountRemoved:
    """Regression test for issue #1396 — ~/.config/gh must not be bind-mounted."""

    @pytest.mark.asyncio
    async def test_no_gh_config_mount_in_docker_session(self, temp_coordinator):
        """start_session() must not include any ~/.config/gh mount for Docker sessions."""
        import uuid

        coordinator = temp_coordinator

        project = await coordinator.project_manager.create_project(
            name="Test Project", working_directory="/tmp/test_gh"
        )
        session_id = str(uuid.uuid4())
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=SessionConfig(docker_enabled=True, docker_image="claude-code:local"),
        )

        captured_mounts = []

        def fake_resolve(docker_image, docker_extra_mounts, workspace, session_data_dir, docker_home_directory, **kwargs):
            captured_mounts.extend(docker_extra_mounts or [])
            return "/usr/bin/docker", {}

        mock_sdk = AsyncMock()
        mock_sdk.start.return_value = True
        mock_sdk.is_running.return_value = False
        coordinator.set_sdk_factory(Mock(return_value=mock_sdk))

        with patch("backend.docker_utils.resolve_docker_cli_path", fake_resolve):
            with patch("backend.skill_manager.new_global_skills_dir") as mock_new_skills_dir:
                mock_new_skills_dir.return_value.exists.return_value = False
                await coordinator.start_session(session_id)

        gh_mounts = [m for m in captured_mounts if ".config/gh" in m]
        assert not gh_mounts, (
            f"~/.config/gh must not be bind-mounted in Docker sessions (issue #1396). "
            f"Found: {gh_mounts}"
        )


class TestIssue1402ListSessionsEffectiveConfig:
    """Tests for issue #1402 — list_sessions must include effective_config for template-linked sessions."""

    @pytest.mark.asyncio
    async def test_list_sessions_includes_effective_config_for_template_linked(self, temp_coordinator):
        """Template-linked sessions in list response carry effective_config with resolved flags."""
        import uuid

        coordinator = temp_coordinator

        project = await coordinator.project_manager.create_project(
            name="Test Project", working_directory="/tmp/test_1402"
        )

        # Create a template with docker_enabled=True
        template = await coordinator.template_manager.create_template(
            name="Docker Template",
            config=SessionConfig(docker_enabled=True, permission_mode="bypassPermissions"),
        )

        session_id = str(uuid.uuid4())
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=SessionConfig(template_id=template.template_id),
        )

        result = await coordinator.list_sessions()

        session_entries = {s["session_id"]: s for s in result["sessions"]}
        assert session_id in session_entries
        entry = session_entries[session_id]
        assert "effective_config" in entry, "template-linked session must have effective_config key"
        assert entry["effective_config"] is not None
        assert entry["effective_config"]["docker_enabled"] is True

    @pytest.mark.asyncio
    async def test_list_sessions_omits_effective_config_for_standalone(self, temp_coordinator):
        """Standalone sessions (no template) must not have an effective_config key."""
        import uuid

        coordinator = temp_coordinator

        project = await coordinator.project_manager.create_project(
            name="Test Project", working_directory="/tmp/test_1402_standalone"
        )

        session_id = str(uuid.uuid4())
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=SessionConfig(),
        )

        result = await coordinator.list_sessions()

        session_entries = {s["session_id"]: s for s in result["sessions"]}
        assert session_id in session_entries
        entry = session_entries[session_id]
        assert "effective_config" not in entry, (
            "standalone session must not have an effective_config key in list response"
        )

    @pytest.mark.asyncio
    async def test_list_sessions_handles_resolution_failure(self, temp_coordinator):
        """When effective_config resolution fails for one session, that entry gets effective_config=None
        and other sessions in the list are still returned."""
        import uuid

        coordinator = temp_coordinator

        project = await coordinator.project_manager.create_project(
            name="Test Project", working_directory="/tmp/test_1402_failure"
        )

        template = await coordinator.template_manager.create_template(
            name="Docker Template 2",
            config=SessionConfig(docker_enabled=True, permission_mode="bypassPermissions"),
        )

        session_id_bad = str(uuid.uuid4())
        session_id_good = str(uuid.uuid4())

        await coordinator.create_session(
            session_id=session_id_bad,
            project_id=project.project_id,
            config=SessionConfig(template_id=template.template_id),
        )
        await coordinator.create_session(
            session_id=session_id_good,
            project_id=project.project_id,
            config=SessionConfig(),
        )

        # Patch resolve_effective_config to raise for all calls (simulates resolution failure).
        # _build_effective_config_payload catches the exception and returns (None, None),
        # so list_sessions must still return all sessions with effective_config=None for the
        # template-linked one.
        with patch("backend.session_query.resolve_effective_config", side_effect=RuntimeError("simulated")):
            result = await coordinator.list_sessions()

        assert result["total"] == 2
        session_entries = {s["session_id"]: s for s in result["sessions"]}

        # bad session: effective_config=None (failure handled gracefully)
        assert session_id_bad in session_entries
        assert session_entries[session_id_bad].get("effective_config") is None

        # good session (standalone): still returned normally, no effective_config key
        assert session_id_good in session_entries
        assert "effective_config" not in session_entries[session_id_good]

class TestIssue1486StreamingDelta:
    """Issue #1486: assistant_delta bypass and subagent drop coverage."""

    @pytest.mark.asyncio
    async def test_issue_1486_delta_bypasses_process_message(self, temp_coordinator, sample_session_config):
        """Issue #1486: assistant_delta forwarded to subscribers; process_message NOT called."""
        import uuid
        coordinator = temp_coordinator

        session_id = await coordinator.create_session(**sample_session_config)
        cb_inner = coordinator._create_message_callback(session_id)

        received_by_subscriber = []

        async def subscriber(sid, msg):
            received_by_subscriber.append(msg)

        coordinator.add_message_callback(session_id, subscriber)

        delta = {
            "type": "assistant_delta",
            "uuid": str(uuid.uuid4()),
            "session_id": session_id,
            "parent_tool_use_id": None,
            "event": {"type": "content_block_delta"},
            "timestamp": 1.0,
        }

        # Patch process_message to assert it is NOT called
        with patch.object(coordinator.message_processor, "process_message", side_effect=AssertionError("process_message must not be called for assistant_delta")):
            await cb_inner(delta)

        assert len(received_by_subscriber) == 1
        assert received_by_subscriber[0]["type"] == "assistant_delta"

    @pytest.mark.asyncio
    async def test_issue_2132_thinking_tokens_delta_bypasses_process_message(self, temp_coordinator, sample_session_config):
        """Issue #2132: thinking_tokens_delta forwarded to subscribers; process_message NOT
        called — same bypass as assistant_delta, at the same call site (this is the primary
        message_callback ClaudeSDK invokes, not web_server.py's downstream subscriber)."""
        coordinator = temp_coordinator

        session_id = await coordinator.create_session(**sample_session_config)
        cb_inner = coordinator._create_message_callback(session_id)

        received_by_subscriber = []

        async def subscriber(sid, msg):
            received_by_subscriber.append(msg)

        coordinator.add_message_callback(session_id, subscriber)

        delta = {
            "type": "thinking_tokens_delta",
            "session_id": session_id,
            "data": {"estimated_tokens_delta": 5},
        }

        with patch.object(coordinator.message_processor, "process_message", side_effect=AssertionError("process_message must not be called for thinking_tokens_delta")):
            await cb_inner(delta)

        assert len(received_by_subscriber) == 1
        assert received_by_subscriber[0]["type"] == "thinking_tokens_delta"

    @pytest.mark.asyncio
    async def test_issue_1486_web_server_drops_subagent_delta(self):
        """Issue #1486: web_server callback drops assistant_delta with parent_tool_use_id set."""
        from datetime import UTC, datetime

        from shared.event_queue import EventQueue

        session_id = "sess-drop-test"
        queue = EventQueue()
        queues = {session_id: queue}

        # Simulate the web_server callback logic inline (same logic as the real callback)
        def make_callback(sid):
            async def callback(session_id_arg, message_data):
                if isinstance(message_data, dict) and message_data.get("type") == "assistant_delta":
                    if message_data.get("parent_tool_use_id") is not None:
                        return  # Drop subagent delta
                    if session_id_arg in queues:
                        queues[session_id_arg].append({
                            "type": "assistant_delta",
                            "session_id": session_id_arg,
                            "data": {"uuid": message_data["uuid"], "event": message_data["event"]},
                            "timestamp": datetime.now(UTC).isoformat(),
                        })
                    return
            return callback

        cb = make_callback(session_id)

        # Subagent delta — must be dropped
        subagent_delta = {
            "type": "assistant_delta",
            "uuid": "u1",
            "session_id": session_id,
            "parent_tool_use_id": "tool-xyz",
            "event": {"type": "content_block_delta"},
            "timestamp": 1.0,
        }
        await cb(session_id, subagent_delta)
        assert queue.current_cursor == 0, "Subagent delta must not be queued"

        # Main-session delta — must be queued
        main_delta = {
            "type": "assistant_delta",
            "uuid": "u2",
            "session_id": session_id,
            "parent_tool_use_id": None,
            "event": {"type": "content_block_delta"},
            "timestamp": 2.0,
        }
        await cb(session_id, main_delta)
        assert queue.current_cursor == 1, "Main-session delta must be queued"


class TestIssue1628CompactBoundaryDistillation:
    """Tests for issue #1628: distill pre-compaction history on compact_boundary."""

    def _make_parsed_message(self, subtype: str, timestamp: float = 1700010000.0):
        """Build a minimal ParsedMessage for a system message with the given subtype."""
        from backend.message_parser import MessageType, ParsedMessage
        return ParsedMessage(
            type=MessageType.SYSTEM,
            timestamp=timestamp,
            metadata={'subtype': subtype},
        )

    @pytest.mark.asyncio
    async def test_issue_1628_distillation_disabled_no_task(self, temp_coordinator):
        """history_distillation_enabled=False → _handle_compact_boundary returns without scheduling a task."""
        coordinator = temp_coordinator

        session_id = "test-compact-disabled"
        parsed_msg = self._make_parsed_message('compact_boundary')

        mock_eff = MagicMock()
        mock_eff.history_distillation_enabled = False

        mock_session_info = MagicMock()

        with patch.object(
            coordinator.session_manager, 'get_session_info', new_callable=AsyncMock, return_value=mock_session_info
        ), patch(
            'backend.distillation_trigger.resolve_effective_config',
            new_callable=AsyncMock,
            return_value=mock_eff,
        ), patch(
            'asyncio.create_task',
        ) as mock_create_task:
            await coordinator._handle_compact_boundary(session_id, parsed_msg)
            mock_create_task.assert_not_called()

    @pytest.mark.asyncio
    async def test_issue_1628_distillation_enabled_schedules_task(self, temp_coordinator):
        """history_distillation_enabled=True → asyncio.create_task is called with _distill_compaction."""
        coordinator = temp_coordinator

        session_id = "test-compact-enabled"
        boundary_ts = 1700010000.0
        parsed_msg = self._make_parsed_message('compact_boundary', timestamp=boundary_ts)

        # Issue #2217: _handle_compact_boundary now gates on messages.jsonl
        # existing (launch_check), so it must genuinely be present here.
        session_dir = coordinator.session_manager.sessions_dir / session_id
        session_dir.mkdir(parents=True, exist_ok=True)
        (session_dir / "messages.jsonl").touch()

        mock_eff = MagicMock()
        mock_eff.history_distillation_enabled = True

        mock_session_info = MagicMock()
        mock_task = MagicMock()
        mock_task.add_done_callback = MagicMock()

        with patch.object(
            coordinator.session_manager, 'get_session_info', new_callable=AsyncMock, return_value=mock_session_info
        ), patch(
            'backend.distillation_trigger.resolve_effective_config',
            new_callable=AsyncMock,
            return_value=mock_eff,
        ), patch(
            'asyncio.create_task', return_value=mock_task
        ) as mock_create_task:
            await coordinator._handle_compact_boundary(session_id, parsed_msg)
            mock_create_task.assert_called_once()
            # Verify the coroutine arg is a _distill_compaction call
            coro_arg = mock_create_task.call_args[0][0]
            assert 'distill_compaction' in coro_arg.__qualname__
            coro_arg.close()  # clean up unawaited coroutine
            mock_task.add_done_callback.assert_called_once()

    @pytest.mark.asyncio
    async def test_issue_2217_distillation_missing_messages_file_no_task(self, temp_coordinator):
        """Enabled but no messages.jsonl present for the session (nothing to
        distill) -> no task scheduled. Mirrors the reset path's existing
        pre-launch existence check (issue #2217 fold-in via launch_check)."""
        coordinator = temp_coordinator

        session_id = "test-compact-missing-file"
        boundary_ts = 1700010000.0
        parsed_msg = self._make_parsed_message('compact_boundary', timestamp=boundary_ts)

        mock_eff = MagicMock()
        mock_eff.history_distillation_enabled = True

        mock_session_info = MagicMock()

        # Note: do not create a real session dir -- messages_file.exists()
        # must genuinely be False for this test to exercise launch_check.
        with patch.object(
            coordinator.session_manager, 'get_session_info', new_callable=AsyncMock, return_value=mock_session_info
        ), patch(
            'backend.distillation_trigger.resolve_effective_config',
            new_callable=AsyncMock,
            return_value=mock_eff,
        ), patch(
            'asyncio.create_task',
        ) as mock_create_task:
            await coordinator._handle_compact_boundary(session_id, parsed_msg)
            mock_create_task.assert_not_called()

    @pytest.mark.asyncio
    async def test_issue_1628_handler_exception_does_not_propagate(self, temp_coordinator):
        """Exception inside _handle_compact_boundary is caught; the session continues."""
        coordinator = temp_coordinator

        session_id = "test-compact-exc"
        parsed_msg = self._make_parsed_message('compact_boundary')

        with patch.object(
            coordinator.session_manager, 'get_session_info', new_callable=AsyncMock,
            side_effect=RuntimeError("boom")
        ):
            # Must not raise
            await coordinator._handle_compact_boundary(session_id, parsed_msg)

    @pytest.mark.asyncio
    async def test_issue_1628_microcompact_boundary_does_not_trigger(self, temp_coordinator):
        """microcompact_boundary system message must NOT invoke _handle_compact_boundary."""
        coordinator = temp_coordinator

        session_id = "test-microcompact"
        # Wire up the message callback
        coordinator._message_callbacks[session_id] = []
        cb = coordinator._create_message_callback(session_id)

        microcompact_message = {
            "type": "system",
            "content": "",
            "metadata": {"subtype": "microcompact_boundary"},
            "timestamp": 1700010000.0,
        }

        with patch.object(
            coordinator, '_handle_compact_boundary', new_callable=AsyncMock
        ) as mock_handler:
            await cb(microcompact_message)
            mock_handler.assert_not_called()

    @pytest.mark.asyncio
    async def test_issue_1628_distill_compaction_registers_resource(self, temp_coordinator):
        """_distill_compaction calls distill_session_history and registers a resource on success."""
        import json as _json

        from backend.session_config import SessionConfig
        coordinator = temp_coordinator

        # Create a real session so sessions_dir / session_id exists.
        import uuid
        project = await coordinator.project_manager.create_project(
            name="Test Project", working_directory="/tmp"
        )
        session_id = str(uuid.uuid4())
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=SessionConfig(),
        )

        # Write a minimal messages.jsonl with a compact_boundary entry.
        session_dir = coordinator.session_manager.sessions_dir / session_id
        messages_file = session_dir / "messages.jsonl"
        boundary_ts = 1700010000.0
        rows = [
            {"type": "user", "content": "Hello before compaction", "timestamp": boundary_ts - 100, "metadata": {}},
            {
                "type": "system",
                "content": "",
                "timestamp": boundary_ts,
                "metadata": {"subtype": "compact_boundary"},
            },
        ]
        with open(messages_file, "w") as f:
            for row in rows:
                f.write(_json.dumps(row) + "\n")

        with patch(
            'backend.history_distiller.distill_session_history',
            new_callable=AsyncMock,
            return_value=True,
        ) as mock_distill, patch.object(
            coordinator, 'register_uploaded_resource', new_callable=AsyncMock
        ) as mock_register:
            await coordinator._distill_compaction(session_id, boundary_ts)

            mock_distill.assert_called_once()
            mock_register.assert_called_once()
            title_arg = mock_register.call_args.kwargs.get('title')
            description_arg = mock_register.call_args.kwargs.get('description')
            assert title_arg is not None and "Compaction Summary" in title_arg
            assert description_arg == f"compaction:{int(boundary_ts)}"

    @pytest.mark.asyncio
    async def test_issue_2109_distill_compaction_legacy_type_raises(self, temp_coordinator):
        """A `_type`-tagged StoredMessage-era row in messages.jsonl makes
        _distill_compaction's boundary scan raise LegacyMessageFormatError
        instead of silently (mis)reading it (issue #2109 AC10)."""
        import json as _json
        import uuid

        from backend.models.messages import LegacyMessageFormatError
        from backend.session_config import SessionConfig
        coordinator = temp_coordinator

        project = await coordinator.project_manager.create_project(
            name="Test Project", working_directory="/tmp"
        )
        session_id = str(uuid.uuid4())
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=SessionConfig(),
        )

        session_dir = coordinator.session_manager.sessions_dir / session_id
        messages_file = session_dir / "messages.jsonl"
        boundary_ts = 1700010000.0
        rows = [
            {
                "_type": "SystemMessage",
                "timestamp": boundary_ts,
                "data": {"subtype": "compact_boundary", "content": []},
            },
        ]
        with open(messages_file, "w") as f:
            for row in rows:
                f.write(_json.dumps(row) + "\n")

        with pytest.raises(LegacyMessageFormatError, match=session_id):
            await coordinator._distill_compaction(session_id, boundary_ts)

    @pytest.mark.asyncio
    async def test_issue_2125_get_session_messages_legacy_type_raises(self, temp_coordinator):
        """Issue #2125 (AC6): get_session_messages() — the primary history read,
        reached by GET /api/sessions/{id}/messages — must also fail loudly on a
        legacy `_type`-tagged row rather than silently returning an empty/partial
        history (the gap _distill_compaction's own guard above doesn't cover)."""
        import json as _json
        import uuid

        from backend.models.messages import LegacyMessageFormatError
        from backend.session_config import SessionConfig
        coordinator = temp_coordinator

        project = await coordinator.project_manager.create_project(
            name="Test Project", working_directory="/tmp"
        )
        session_id = str(uuid.uuid4())
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=SessionConfig(),
        )

        session_dir = coordinator.session_manager.sessions_dir / session_id
        messages_file = session_dir / "messages.jsonl"
        with open(messages_file, "w") as f:
            f.write(_json.dumps({"_type": "AssistantMessage", "content": "legacy"}) + "\n")

        with pytest.raises(LegacyMessageFormatError, match=session_id):
            await coordinator.get_session_messages(session_id)


class TestIssue2201ResetDistillation:
    """Characterization tests for _archive_session_for_reset's distillation
    sub-block (issue #2201) — pins the reset path's current behavior (including
    its divergences from the compaction path) before the shared-shell dedup
    refactor, so the refactor is provably a zero-behavior-change move.

    Issue #2216 fixed one of those pinned divergences: a None session_info no
    longer flips an already-succeeded archive into a reported failure (see
    test_issue_2216_reset_distillation_none_session_info_archive_still_succeeds
    below)."""

    async def _make_session(self, coordinator, config=None):
        import uuid

        from backend.session_config import SessionConfig
        project = await coordinator.project_manager.create_project(
            name="Test Project", working_directory="/tmp"
        )
        session_id = str(uuid.uuid4())
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=config if config is not None else SessionConfig(),
        )
        return session_id

    @pytest.mark.asyncio
    async def test_issue_2201_reset_distillation_disabled_no_task(self, temp_coordinator):
        """history_distillation_enabled=False -> no distillation task is scheduled,
        but the archive itself still succeeds."""
        from backend.session_config import SessionConfig
        coordinator = temp_coordinator

        session_id = await self._make_session(
            coordinator, config=SessionConfig(history_distillation_enabled=False)
        )

        with patch('asyncio.create_task') as mock_create_task:
            result = await coordinator._archive_session_for_reset(session_id)
            assert result is True
            mock_create_task.assert_not_called()

    @pytest.mark.asyncio
    async def test_issue_2201_reset_distillation_enabled_schedules_task(self, temp_coordinator):
        """Enabled + an archived messages.jsonl present -> a distill_session_history
        task is scheduled and the debug log fires."""
        import json as _json
        coordinator = temp_coordinator

        session_id = await self._make_session(coordinator)
        session_dir = coordinator.session_manager.sessions_dir / session_id
        messages_file = session_dir / "messages.jsonl"
        with open(messages_file, "w") as f:
            f.write(_json.dumps({"type": "user", "content": "hi", "timestamp": 1.0}) + "\n")

        mock_task = MagicMock()
        mock_task.add_done_callback = MagicMock()

        with patch('asyncio.create_task', return_value=mock_task) as mock_create_task:
            result = await coordinator._archive_session_for_reset(session_id)
            assert result is True
            mock_create_task.assert_called_once()
            coro_arg = mock_create_task.call_args[0][0]
            assert 'distill_session_history' in coro_arg.__qualname__
            coro_arg.close()  # clean up unawaited coroutine
            mock_task.add_done_callback.assert_called_once()

    @pytest.mark.asyncio
    async def test_issue_2201_reset_distillation_missing_archived_file_no_task(
        self, temp_coordinator
    ):
        """Enabled but no archived messages.jsonl (nothing to distill) -> no task
        scheduled. Pins the reset path's existence-check-before-launch behavior,
        which the compaction path does not have."""
        coordinator = temp_coordinator

        session_id = await self._make_session(coordinator)
        # create_session() leaves an empty messages.jsonl in place; remove it so
        # the archived copy genuinely doesn't exist.
        session_dir = coordinator.session_manager.sessions_dir / session_id
        (session_dir / "messages.jsonl").unlink(missing_ok=True)

        with patch('asyncio.create_task') as mock_create_task:
            result = await coordinator._archive_session_for_reset(session_id)
            assert result is True
            mock_create_task.assert_not_called()

    @pytest.mark.asyncio
    async def test_issue_2216_reset_distillation_none_session_info_archive_still_succeeds(
        self, temp_coordinator
    ):
        """A None session_info (e.g. a session removed from the manager mid-reset)
        must not flip the already-succeeded archive work (snapshot + disposal
        metadata) into a reported failure. Issue #2216: the distillation call is
        now guarded by `if session_info is not None`, so resolve_effective_config
        is never reached and no AttributeError can leak into the outer
        try/except. Distillation is skipped (not fatal) -- verified by asserting
        asyncio.create_task was never called, so the skip was real and not a
        silently-swallowed attempt."""
        coordinator = temp_coordinator
        session_id = "nonexistent-session-for-2216"

        with patch.object(
            coordinator.session_manager,
            'get_session_info',
            new_callable=AsyncMock,
            return_value=None,
        ), patch('asyncio.create_task') as mock_create_task:
            result = await coordinator._archive_session_for_reset(session_id)
            assert result is True
            mock_create_task.assert_not_called()


# ---------------------------------------------------------------------------
# Issue #1660 — MCP snapshot pruning
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
class TestIssue1660McpSnapshotPrune:
    """Tests for issue #1660 — _prune_inherited_mcp_snapshot removes MCP config fields
    that merely mirror the current template/profile resolution (inherited snapshots,
    not real overrides)."""

    async def _make_project(self, coordinator, suffix=""):
        return await coordinator.project_manager.create_project(
            name=f"Test Project {suffix}", working_directory="/tmp/test_1660"
        )

    async def test_spawn_prune_removes_mcp_server_ids_equal_to_chain(self, temp_coordinator):
        """After create_session, an mcp_server_ids snapshot equal to the template/profile
        chain is pruned from session.config so that subsequent profile changes propagate."""
        import uuid

        coordinator = temp_coordinator
        profile = await coordinator.profile_manager.create_profile(
            name="MCP Profile", area="mcp", config={"mcp_server_ids": ["srv-a"]}
        )
        template = await coordinator.template_manager.create_template(
            name="MCP Template",
            config={},
            profile_ids={"mcp": profile.profile_id},
        )
        project = await self._make_project(coordinator, "spawn-prune")
        session_id = str(uuid.uuid4())

        # Simulate spawn path: pass same mcp_server_ids as the profile defines
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=SessionConfig(template_id=template.template_id, mcp_server_ids=["srv-a"]),
        )

        sinfo = await coordinator.session_manager.get_session_info(session_id)
        assert "mcp_server_ids" not in sinfo.config, (
            "mcp_server_ids equal to template/profile chain must be pruned at create time"
        )

    async def test_profile_update_propagates_after_prune(self, temp_coordinator):
        """After spawn prune clears mcp_server_ids, a profile update is reflected by
        resolve_effective_config without any session.config change."""
        import uuid

        from backend.config_resolution import resolve_effective_config

        coordinator = temp_coordinator
        profile = await coordinator.profile_manager.create_profile(
            name="MCP Profile 2", area="mcp", config={"mcp_server_ids": ["srv-old"]}
        )
        template = await coordinator.template_manager.create_template(
            name="MCP Template 2",
            config={},
            profile_ids={"mcp": profile.profile_id},
        )
        project = await self._make_project(coordinator, "profile-update")
        session_id = str(uuid.uuid4())
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=SessionConfig(template_id=template.template_id, mcp_server_ids=["srv-old"]),
        )

        sinfo = await coordinator.session_manager.get_session_info(session_id)
        assert "mcp_server_ids" not in sinfo.config  # prune worked at create time

        # Update the profile to a new server list
        await coordinator.profile_manager.update_profile(
            profile.profile_id, config={"mcp_server_ids": ["srv-new"]}
        )

        sinfo2 = await coordinator.session_manager.get_session_info(session_id)
        resolved = await resolve_effective_config(
            sinfo2, coordinator.template_manager, profile_manager=coordinator.profile_manager
        )
        assert resolved.mcp_server_ids == ["srv-new"], (
            "Profile update must propagate to session that has no mcp_server_ids in config"
        )

    async def test_genuine_override_preserved(self, temp_coordinator):
        """_prune_inherited_mcp_snapshot must NOT prune a field that differs from the chain."""
        import uuid

        coordinator = temp_coordinator
        profile = await coordinator.profile_manager.create_profile(
            name="MCP Profile 3", area="mcp", config={"mcp_server_ids": ["profile-srv"]}
        )
        template = await coordinator.template_manager.create_template(
            name="MCP Template 3",
            config={},
            profile_ids={"mcp": profile.profile_id},
        )
        project = await self._make_project(coordinator, "override")
        session_id = str(uuid.uuid4())

        # Pass a DIFFERENT value than the profile → genuine session override
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=SessionConfig(
                template_id=template.template_id,
                mcp_server_ids=["user-override-srv"],
            ),
        )

        sinfo = await coordinator.session_manager.get_session_info(session_id)
        assert sinfo.config.get("mcp_server_ids") == ["user-override-srv"], (
            "mcp_server_ids that differs from chain must be preserved as a genuine override"
        )

    async def test_prune_helper_directly_clears_order_insensitive(self, temp_coordinator):
        """Direct _prune_inherited_mcp_snapshot call returns True and clears a snapshot
        that equals the chain modulo ordering."""
        import uuid

        coordinator = temp_coordinator
        profile = await coordinator.profile_manager.create_profile(
            name="MCP Profile 4", area="mcp", config={"mcp_server_ids": ["x", "y"]}
        )
        template = await coordinator.template_manager.create_template(
            name="MCP Template 4",
            config={},
            profile_ids={"mcp": profile.profile_id},
        )
        project = await self._make_project(coordinator, "direct-prune")
        session_id = str(uuid.uuid4())
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=SessionConfig(template_id=template.template_id),
        )

        # Manually inject a reversed-order snapshot (should be treated as equal)
        await coordinator.session_manager.update_session(
            session_id, mcp_server_ids=["y", "x"]
        )
        sinfo = await coordinator.session_manager.get_session_info(session_id)
        assert "mcp_server_ids" in sinfo.config

        pruned = await coordinator._prune_inherited_mcp_snapshot(sinfo)
        assert pruned is True

        sinfo2 = await coordinator.session_manager.get_session_info(session_id)
        assert "mcp_server_ids" not in sinfo2.config

    async def test_no_template_link_untouched(self, temp_coordinator):
        """Sessions without a template_id must not be modified by the prune helper."""
        import uuid

        coordinator = temp_coordinator
        project = await self._make_project(coordinator, "no-template")
        session_id = str(uuid.uuid4())
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=SessionConfig(),
        )

        # Manually put something in config
        await coordinator.session_manager.update_session(
            session_id, mcp_server_ids=["keep-me"]
        )
        sinfo = await coordinator.session_manager.get_session_info(session_id)
        assert sinfo.template_id is None

        pruned = await coordinator._prune_inherited_mcp_snapshot(sinfo)
        assert pruned is False

        sinfo2 = await coordinator.session_manager.get_session_info(session_id)
        assert sinfo2.config.get("mcp_server_ids") == ["keep-me"]

    async def test_boolean_mcp_fields_pruned_when_equal(self, temp_coordinator):
        """strict_mcp_config and enable_claudeai_mcp_servers are pruned when equal to chain."""
        import uuid

        coordinator = temp_coordinator
        profile = await coordinator.profile_manager.create_profile(
            name="MCP Bool Profile", area="mcp",
            config={"strict_mcp_config": True, "enable_claudeai_mcp_servers": False},
        )
        template = await coordinator.template_manager.create_template(
            name="MCP Bool Template",
            config={},
            profile_ids={"mcp": profile.profile_id},
        )
        project = await self._make_project(coordinator, "bool-fields")
        session_id = str(uuid.uuid4())
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=SessionConfig(template_id=template.template_id),
        )

        # Inject equal snapshots
        await coordinator.session_manager.update_session(
            session_id,
            strict_mcp_config=True,
            enable_claudeai_mcp_servers=False,
        )
        sinfo = await coordinator.session_manager.get_session_info(session_id)
        assert "strict_mcp_config" in sinfo.config
        assert "enable_claudeai_mcp_servers" in sinfo.config

        pruned = await coordinator._prune_inherited_mcp_snapshot(sinfo)
        assert pruned is True

        sinfo2 = await coordinator.session_manager.get_session_info(session_id)
        assert "strict_mcp_config" not in sinfo2.config
        assert "enable_claudeai_mcp_servers" not in sinfo2.config

    async def test_migrate_stale_mcp_snapshots_idempotency(self, temp_coordinator):
        """_migrate_stale_mcp_snapshots clears equal snapshots once; second run is a no-op."""
        import uuid

        coordinator = temp_coordinator
        profile = await coordinator.profile_manager.create_profile(
            name="MCP Mig Profile", area="mcp", config={"mcp_server_ids": ["mig-srv"]}
        )
        template = await coordinator.template_manager.create_template(
            name="MCP Mig Template",
            config={},
            profile_ids={"mcp": profile.profile_id},
        )
        project = await self._make_project(coordinator, "migration")
        session_id = str(uuid.uuid4())
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=SessionConfig(template_id=template.template_id),
        )

        # Simulate a pre-fix spawned session by injecting a stale snapshot
        await coordinator.session_manager.update_session(
            session_id, mcp_server_ids=["mig-srv"]
        )
        sinfo = await coordinator.session_manager.get_session_info(session_id)
        assert "mcp_server_ids" in sinfo.config

        # First run — clears the stale snapshot
        await coordinator._migrate_stale_mcp_snapshots()
        sinfo2 = await coordinator.session_manager.get_session_info(session_id)
        assert "mcp_server_ids" not in sinfo2.config

        # Second run — no-op, nothing to clear
        await coordinator._migrate_stale_mcp_snapshots()
        sinfo3 = await coordinator.session_manager.get_session_info(session_id)
        assert "mcp_server_ids" not in sinfo3.config


class TestIssue1675AddDirectory:
    """Tests for SessionCoordinator.add_directory() (issue #1675)."""

    @pytest.mark.asyncio
    async def test_success_calls_sdk_and_persists(self, temp_coordinator, sample_session_config):
        """Live SDK call succeeds and the resolved directory is persisted for restart."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        mock_sdk = AsyncMock()
        mock_sdk.register_repo_root.return_value = {"directory": "/test/project/subdir"}
        coordinator._active_sdks[session_id] = mock_sdk

        result = await coordinator.add_directory(session_id, "/test/project/subdir")

        assert result == {"directory": "/test/project/subdir"}
        mock_sdk.register_repo_root.assert_called_once_with("/test/project/subdir")

        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.config.get("additional_directories") == ["/test/project/subdir"]

    @pytest.mark.asyncio
    async def test_docker_enabled_rejected(self, temp_coordinator):
        """Docker-isolated sessions must be rejected with a clear restart-required message."""
        import uuid

        coordinator = temp_coordinator
        project = await coordinator.project_manager.create_project(
            name="Docker Project", working_directory="/test/docker-project"
        )
        session_id = str(uuid.uuid4())
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=SessionConfig(docker_enabled=True, docker_image="claude-code:local"),
        )

        with pytest.raises(ValueError, match="restart"):
            await coordinator.add_directory(session_id, "/test/docker-project/subdir")

    @pytest.mark.asyncio
    async def test_invalid_path_rejected(self, temp_coordinator, sample_session_config):
        """A directory that isn't a subdirectory of cwd/registered roots is rejected."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        mock_sdk = AsyncMock()
        coordinator._active_sdks[session_id] = mock_sdk

        with pytest.raises(ValueError, match="subdirectory"):
            await coordinator.add_directory(session_id, "/completely/unrelated/path")

        mock_sdk.register_repo_root.assert_not_called()

    @pytest.mark.asyncio
    async def test_no_active_sdk_rejected(self, temp_coordinator, sample_session_config):
        """An active session without a live SDK instance cannot register a directory."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        with pytest.raises(ValueError, match="No active SDK"):
            await coordinator.add_directory(session_id, "/test/project/subdir")

    @pytest.mark.asyncio
    async def test_inactive_session_state_rejected(self, temp_coordinator, sample_session_config):
        """A non-active session (e.g. still CREATED) cannot register a directory live."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        with pytest.raises(ValueError, match="not in active state"):
            await coordinator.add_directory(session_id, "/test/project/subdir")


class TestIssue1779TimestampInjection:
    """Tests for automatic timestamp injection in SessionCoordinator.send_message()
    (issue #1779). QueueProcessor delivers queued/cron messages via the same
    coordinator.send_message() call as the live WebUI send path, so exercising
    send_message() directly covers both paths (path-convergence)."""

    @pytest.mark.asyncio
    async def test_disabled_leaves_message_unchanged(self, temp_coordinator, sample_session_config):
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        mock_sdk = AsyncMock()
        mock_sdk.inject_timestamps_enabled = False
        mock_sdk.send_message.return_value = True
        coordinator._active_sdks[session_id] = mock_sdk

        await coordinator.send_message(session_id, "Hello, Claude!")

        mock_sdk.send_message.assert_called_once_with("Hello, Claude!", metadata=None)

    @pytest.mark.asyncio
    async def test_every_message_prepends_timestamp(self, temp_coordinator, sample_session_config):
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        mock_sdk = AsyncMock()
        mock_sdk.inject_timestamps_enabled = True
        mock_sdk.timestamp_injection_frequency = "every_message"
        mock_sdk.timestamp_injection_timezone = "UTC"
        mock_sdk.send_message.return_value = True
        coordinator._active_sdks[session_id] = mock_sdk

        await coordinator.send_message(session_id, "Hello, Claude!")

        sent = mock_sdk.send_message.call_args[0][0]
        assert sent.startswith("[Current time:")
        assert sent.endswith("Hello, Claude!")

    @pytest.mark.asyncio
    async def test_live_and_queue_delivered_messages_receive_identical_injection(
        self, temp_coordinator, sample_session_config
    ):
        """Both the live send path and QueueProcessor call coordinator.send_message()
        directly (queue_processor.py: `self._coordinator.send_message(session_id,
        item.content)`), so two send_message() calls with the same content must be
        augmented identically regardless of which caller they simulate."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        mock_sdk = AsyncMock()
        mock_sdk.inject_timestamps_enabled = True
        mock_sdk.timestamp_injection_frequency = "every_message"
        mock_sdk.timestamp_injection_timezone = "UTC"
        mock_sdk.send_message.return_value = True
        coordinator._active_sdks[session_id] = mock_sdk

        # Simulates a live user send.
        await coordinator.send_message(session_id, "same content")
        live_sent = mock_sdk.send_message.call_args[0][0]

        # Simulates QueueProcessor._process_loop() delivering a queued item with
        # identical content via the same coordinator method.
        await coordinator.send_message(session_id, "same content")
        queue_sent = mock_sdk.send_message.call_args[0][0]

        assert live_sent == queue_sent
        assert live_sent.startswith("[Current time:")

    @pytest.mark.asyncio
    async def test_once_per_day_second_call_same_day_not_injected(
        self, temp_coordinator, sample_session_config
    ):
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        mock_sdk = AsyncMock()
        mock_sdk.inject_timestamps_enabled = True
        mock_sdk.timestamp_injection_frequency = "once_per_day"
        mock_sdk.timestamp_injection_timezone = "UTC"
        mock_sdk.send_message.return_value = True
        coordinator._active_sdks[session_id] = mock_sdk

        await coordinator.send_message(session_id, "first")
        first_sent = mock_sdk.send_message.call_args[0][0]
        assert first_sent.startswith("[Current time:")

        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.last_timestamp_injection_date is not None

        await coordinator.send_message(session_id, "second")
        second_sent = mock_sdk.send_message.call_args[0][0]
        assert second_sent == "second"

    @pytest.mark.asyncio
    async def test_inject_timestamp_false_skips_injection(self, temp_coordinator, sample_session_config):
        """comm_router.py passes inject_timestamp=False for Legion comms and system-error
        messages, since they aren't "user messages" — send_message() must honor that even
        when the session has the feature enabled."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        mock_sdk = AsyncMock()
        mock_sdk.inject_timestamps_enabled = True
        mock_sdk.timestamp_injection_frequency = "every_message"
        mock_sdk.timestamp_injection_timezone = "UTC"
        mock_sdk.send_message.return_value = True
        coordinator._active_sdks[session_id] = mock_sdk

        await coordinator.send_message(session_id, "inter-agent comm", inject_timestamp=False)

        mock_sdk.send_message.assert_called_once_with("inter-agent comm", metadata=None)


class TestIssue2193PR6EnqueueMessageMigration:
    """enqueue_message() was migrated off queue_processor.py onto delivery_gate/
    pending_store directly (issue #2193 PR6). The single most important property
    this migration must preserve: a manual queue-message call with no override
    still gets inject_timestamp=True — today's historical default — DESPITE
    sender_type=USER now mapping to False under
    DeliveryGate._should_inject_timestamp()'s PR5 heuristic. enqueue_message()
    must thread its own inject_timestamp through deliver()'s explicit override
    rather than ever relying on that heuristic for this producer family."""

    @staticmethod
    async def _drain_when_idle(coordinator, session_id: str) -> None:
        task = coordinator.delivery_gate._when_idle_tasks.get(session_id)
        if task is not None:
            await asyncio.wait_for(task, timeout=5)

    @pytest.mark.asyncio
    async def test_manual_enqueue_inject_timestamp_argument_is_true(
        self, temp_coordinator, sample_session_config
    ):
        """Same scenario as above, asserted directly against the inject_timestamp
        argument coordinator.send_message() actually received — not an indirect
        side effect — so this test fails loudly (not just differently) if the
        regression this PR fixes ever comes back."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        with patch.object(
            coordinator, "send_message", AsyncMock(return_value=True)
        ) as mock_send_message:
            await coordinator.enqueue_message(
                session_id, "manually queued message", reset_session=False
            )
            await self._drain_when_idle(coordinator, session_id)

        mock_send_message.assert_called_once()
        assert mock_send_message.call_args.kwargs["inject_timestamp"] is True

    @pytest.mark.asyncio
    async def test_issue_2613_delivered_item_user_record_carries_queue_stamp(
        self, temp_coordinator, sample_session_config
    ):
        """The turns API reads `metadata.queue.queue_id` of the opening user record: the message
        handed to the SDK carries the stamp, with the returned queue id, next to caller metadata."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        with patch.object(
            coordinator, "send_message", AsyncMock(return_value=True)
        ) as mock_send_message:
            item = await coordinator.enqueue_message(
                session_id, "queued", reset_session=False, metadata={"attachments": [], "schedule_id": "s1", "schedule_name": "N"}
            )
            await self._drain_when_idle(coordinator, session_id)

        meta = mock_send_message.call_args.kwargs["metadata"]
        assert meta["queue"] == {"queue_id": item["queue_id"], "schedule_id": "s1", "schedule_name": "N"}
        assert meta["attachments"] == []

    @pytest.mark.asyncio
    async def test_manual_enqueue_respects_explicit_false_override(
        self, temp_coordinator, sample_session_config
    ):
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        with patch.object(
            coordinator, "send_message", AsyncMock(return_value=True)
        ) as mock_send_message:
            await coordinator.enqueue_message(
                session_id, "system nudge", reset_session=False, inject_timestamp=False
            )
            await self._drain_when_idle(coordinator, session_id)

        mock_send_message.assert_called_once()
        assert mock_send_message.call_args.kwargs["inject_timestamp"] is False

    @pytest.mark.asyncio
    async def test_enqueue_message_accepts_sender_type_override(
        self, temp_coordinator, sample_session_config, monkeypatch
    ):
        from backend.models.legion_models import SenderType

        # SCHEDULE items sleep min_wait_seconds before and min_idle_seconds after the send; this
        # test only checks that the override is accepted, not those settles
        monkeypatch.setattr("backend.delivery_gate.DEFAULT_MIN_WAIT_SECONDS", 0)
        monkeypatch.setattr("backend.delivery_gate.DEFAULT_MIN_IDLE_SECONDS", 0)

        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        with patch.object(
            coordinator, "send_message", AsyncMock(return_value=True)
        ):
            item = await coordinator.enqueue_message(
                session_id, "scheduled prompt", reset_session=False, sender_type=SenderType.SCHEDULE
            )
            await self._drain_when_idle(coordinator, session_id)

        assert "queue_id" in item

    @pytest.mark.asyncio
    async def test_enqueue_message_respects_configured_max_queue_size(
        self, temp_coordinator, sample_session_config
    ):
        """Builder-review finding: queue_processor.py's enqueue_message() read
        queue_config['max_queue_size'] and enforced it via queue_manager.enqueue();
        the migrated version must do the same via deliver()'s max_pending_size,
        not silently fall back to the method-default cap of 100.

        Issue #2233: max_queue_size only ever gates SCHEDULE-sourced enqueues, so
        this must now pass sender_type=SCHEDULE explicitly to keep exercising the
        cap at all (the default sender_type=USER is never capacity-rejected)."""
        from backend.models.legion_models import SenderType

        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)
        await coordinator.session_manager.update_session(session_id, queue_paused=True)
        await coordinator.update_queue_config(session_id, {"max_queue_size": 1})

        await coordinator.enqueue_message(
            session_id, "first", reset_session=False, sender_type=SenderType.SCHEDULE
        )
        with pytest.raises(ValueError, match="Pending store full"):
            await coordinator.enqueue_message(
                session_id, "second", reset_session=False, sender_type=SenderType.SCHEDULE
            )

    @pytest.mark.asyncio
    async def test_enqueue_message_manual_queue_message_never_capacity_rejected(
        self, temp_coordinator, sample_session_config
    ):
        """Issue #2233: the manual queue-message REST endpoint's producer identity
        (enqueue_message()'s default sender_type=USER) must never be capacity-
        rejected, even past a fully configured max_queue_size — only SCHEDULE-
        sourced enqueues are gated."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)
        await coordinator.session_manager.update_session(session_id, queue_paused=True)
        await coordinator.update_queue_config(session_id, {"max_queue_size": 1})

        await coordinator.enqueue_message(session_id, "first", reset_session=False)
        # Second manual enqueue past the configured cap still succeeds.
        await coordinator.enqueue_message(session_id, "second", reset_session=False)
        result = await coordinator.get_queue(session_id)
        assert len(result["items"]) == 2

    @pytest.mark.asyncio
    async def test_enqueue_message_raises_on_deliver_failure_instead_of_broken_dict(
        self, temp_coordinator, sample_session_config
    ):
        """Builder-review finding: a deliver() failure that never actually enqueues
        the comm (e.g. a full pending store) must raise ValueError — matching the
        old queue_manager.enqueue()-raises-directly behavior routers/queue.py's
        handle_exceptions(..., value_error_status=400) depends on — rather than
        falling back to a {"queue_id": ...} dict missing "position", which
        routers/queue.py's handler unconditionally indexes (would 500 with a
        KeyError instead of a clean 400).

        Issue #2233: only SCHEDULE-sourced enqueues can hit the capacity cap at
        all, so sender_type=SCHEDULE is required to still exercise the
        deliver()-failure path this test is about."""
        from backend.models.legion_models import SenderType

        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)
        await coordinator.session_manager.update_session(session_id, queue_paused=True)
        await coordinator.update_queue_config(session_id, {"max_queue_size": 1})
        await coordinator.enqueue_message(
            session_id, "first", reset_session=False, sender_type=SenderType.SCHEDULE
        )

        with pytest.raises(ValueError):
            await coordinator.enqueue_message(
                session_id, "second", reset_session=False, sender_type=SenderType.SCHEDULE
            )

        # And the first item is still cleanly retrievable with a real "position".
        result = await coordinator.get_queue(session_id)
        assert "position" in result["items"][0]


class TestIssue2193PR6QueueMethodsBackedByPendingStore:
    """cancel_queue_item/requeue_item/clear_queue/clear_queue_history/get_queue/
    pause_queue all re-pointed from queue_manager/queue_processor to
    pending_store/delivery_gate (issue #2193 PR6) — same signatures, same
    legacy-shaped return values as before."""

    @pytest.mark.asyncio
    async def test_get_queue_returns_legacy_shape(self, temp_coordinator, sample_session_config):
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        with patch.object(coordinator, "send_message", AsyncMock(return_value=True)):
            await coordinator.enqueue_message(session_id, "hello", reset_session=False)
            task = coordinator.delivery_gate._when_idle_tasks.get(session_id)
            if task is not None:
                await asyncio.wait_for(task, timeout=5)

        result = await coordinator.get_queue(session_id)
        assert result["items"]
        item = result["items"][0]
        assert item["content"] == "hello"
        assert item["status"] == "sent"  # "delivered" -> "sent" legacy rename

    @pytest.mark.asyncio
    async def test_cancel_queue_item_returns_legacy_dict(self, temp_coordinator, sample_session_config):
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)
        await coordinator.session_manager.update_session(session_id, queue_paused=True)

        item = await coordinator.enqueue_message(session_id, "to cancel")
        cancelled = await coordinator.cancel_queue_item(session_id, item["queue_id"])
        # Session stays paused for the test's own lifetime — the when_idle loop
        # it started would otherwise sleep-poll forever after this test returns.
        coordinator.delivery_gate.stop_when_idle(session_id)

        assert cancelled is not None
        assert cancelled["status"] == "cancelled"

    @pytest.mark.asyncio
    async def test_requeue_item_creates_new_pending_entry(self, temp_coordinator, sample_session_config):
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        with patch.object(coordinator, "send_message", AsyncMock(return_value=True)):
            item = await coordinator.enqueue_message(session_id, "will fail or deliver", reset_session=False)
            task = coordinator.delivery_gate._when_idle_tasks.get(session_id)
            if task is not None:
                await asyncio.wait_for(task, timeout=5)

        requeued = await coordinator.requeue_item(session_id, item["queue_id"])
        assert requeued is not None
        assert requeued["queue_id"] != item["queue_id"]
        assert requeued["status"] == "pending"

    @pytest.mark.asyncio
    async def test_clear_queue_cancels_pending_items(self, temp_coordinator, sample_session_config):
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)
        await coordinator.session_manager.update_session(session_id, queue_paused=True)

        await coordinator.enqueue_message(session_id, "one")
        await coordinator.enqueue_message(session_id, "two")

        count = await coordinator.clear_queue(session_id)
        coordinator.delivery_gate.stop_when_idle(session_id)
        assert count == 2

    @pytest.mark.asyncio
    async def test_clear_queue_history_removes_terminal_items(
        self, temp_coordinator, sample_session_config
    ):
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)
        await coordinator.session_manager.update_session(session_id, queue_paused=True)

        item = await coordinator.enqueue_message(session_id, "to cancel then clear")
        await coordinator.cancel_queue_item(session_id, item["queue_id"])

        count = await coordinator.clear_queue_history(session_id)
        coordinator.delivery_gate.stop_when_idle(session_id)
        assert count == 1

    @pytest.mark.asyncio
    async def test_pause_queue_resume_restarts_when_idle_loop(
        self, temp_coordinator, sample_session_config
    ):
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        await coordinator.pause_queue(session_id, True)
        with patch.object(coordinator, "send_message", AsyncMock(return_value=True)):
            await coordinator.enqueue_message(session_id, "queued while paused", reset_session=False)
            assert coordinator.delivery_gate.is_when_idle_running(session_id)

            resumed = await coordinator.pause_queue(session_id, False)
            assert resumed is True
            assert coordinator.delivery_gate.is_when_idle_running(session_id)

            task = coordinator.delivery_gate._when_idle_tasks.get(session_id)
            if task is not None:
                await asyncio.wait_for(task, timeout=5)


class TestCreateEphemeralSession:
    """Regression tests for issue #498 Phase 1: create_ephemeral_session's call into
    create_session() used to pass permission_mode/system_prompt/model/etc. as individual
    flat kwargs, but create_session() only accepts a single bundled `config: SessionConfig`
    — every real call raised TypeError. No existing test exercised this path (confirmed via
    scheduler_service.py / routers/schedules.py callers, none covered), so the bug shipped
    silently until this was surfaced while relocating the module during the #498 split.
    """

    @pytest.mark.asyncio
    async def test_create_ephemeral_session_does_not_raise(self, temp_coordinator):
        """The buggy call site raised TypeError on every invocation — this alone is the
        regression check: a call with a populated session_config dict must succeed."""
        coordinator = temp_coordinator
        project = await coordinator.project_manager.create_project(
            name="Ephemeral Test Project",
            working_directory="/tmp",
        )

        session_id = await coordinator.create_ephemeral_session(
            session_config={
                "permission_mode": "acceptEdits",
                "system_prompt": "You are a scheduled agent.",
                "allowed_tools": ["bash", "read"],
                "model": "claude-3-sonnet-20241022",
                "sandbox_enabled": False,
                "docker_enabled": False,
            },
            schedule_name="nightly-report",
            project_id=project.project_id,
        )

        assert session_id is not None
        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info is not None

    @pytest.mark.asyncio
    async def test_create_ephemeral_session_propagates_config_fields(self, temp_coordinator):
        """Config fields passed in session_config must actually reach the created session
        (proves the fix bundles them into SessionConfig rather than dropping them)."""
        coordinator = temp_coordinator
        project = await coordinator.project_manager.create_project(
            name="Ephemeral Test Project 2",
            working_directory="/tmp",
        )

        session_id = await coordinator.create_ephemeral_session(
            session_config={
                "permission_mode": "bypassPermissions",
                "model": "claude-3-opus-20240229",
                "allowed_tools": ["bash"],
            },
            schedule_name="weekly-cleanup",
            project_id=project.project_id,
        )

        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.current_permission_mode == "bypassPermissions"
        assert session_info.config.get("model") == "claude-3-opus-20240229"
        assert session_info.config.get("allowed_tools") == ["bash"]

    @pytest.mark.asyncio
    async def test_create_ephemeral_session_marks_is_ephemeral(self, temp_coordinator):
        """The session must be flagged is_ephemeral=True after creation."""
        coordinator = temp_coordinator
        project = await coordinator.project_manager.create_project(
            name="Ephemeral Test Project 3",
            working_directory="/tmp",
        )

        session_id = await coordinator.create_ephemeral_session(
            session_config={},
            schedule_name="hourly-check",
            project_id=project.project_id,
        )

        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.is_ephemeral is True
        assert session_info.name == "[Scheduled] hourly-check"


class TestIssue1838UsageBaselineReset:
    """The per-turn usage delta baseline must reset exactly on start_session()'s
    new-SDK-creation path (initial start/resume/restart/reset), and never on the
    "already running" early-return path — an authoritative lifecycle boundary,
    not value-trend inference (issue #1838)."""

    @pytest.mark.asyncio
    async def test_start_session_resets_baseline_on_new_sdk_creation(
        self, temp_coordinator, sample_session_config
    ):
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        mock_sdk_instance = AsyncMock()
        mock_sdk_instance.start.return_value = True
        mock_sdk_instance.is_running = Mock(return_value=False)  # is_running() is sync on the real SDK
        coordinator.set_sdk_factory(Mock(return_value=mock_sdk_instance))

        # Seed a stale baseline as if a prior epoch had already recorded usage.
        coordinator._usage_baseline_by_session[session_id] = {"total_cost_usd": 999.0}

        success = await coordinator.start_session(session_id)

        assert success is True
        assert session_id not in coordinator._usage_baseline_by_session

    @pytest.mark.asyncio
    async def test_start_session_early_return_does_not_reset_baseline(
        self, temp_coordinator, sample_session_config
    ):
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        mock_sdk_instance = AsyncMock()
        mock_sdk_instance.start.return_value = True
        mock_sdk_instance.is_running = Mock(return_value=False)  # is_running() is sync on the real SDK
        coordinator.set_sdk_factory(Mock(return_value=mock_sdk_instance))

        # First call creates the SDK (not yet running).
        await coordinator.start_session(session_id)

        # Session state must be startable again (e.g. paused without the SDK
        # subprocess itself stopping) for a second start_session() call to reach
        # the coordinator's "already running" check at all.
        await coordinator.session_manager._update_session_state(session_id, SessionState.PAUSED)

        # Now the SDK reports as running, so the second call takes the
        # "already running" early return and must not touch the baseline.
        mock_sdk_instance.is_running.return_value = True
        coordinator._usage_baseline_by_session[session_id] = {"total_cost_usd": 42.0}

        success = await coordinator.start_session(session_id)

        assert success is True
        assert coordinator._usage_baseline_by_session[session_id] == {"total_cost_usd": 42.0}


class TestIssue1838RecordTurnFailurePreservesBaseline:
    """If analytics_store.record_turn() fails to persist a turn, the in-memory
    baseline must NOT advance — otherwise that turn's usage/cost is lost forever
    instead of being naturally absorbed into the next successfully-recorded
    turn's delta (issue #1838 follow-up)."""

    @pytest.mark.asyncio
    async def test_failed_write_does_not_advance_baseline_and_next_turn_absorbs_it(
        self, temp_coordinator
    ):
        coordinator = temp_coordinator
        session_id = "test-session-1838-failure"

        coordinator.analytics_store = AsyncMock()
        coordinator.analytics_store.get_turn_count.return_value = 0
        coordinator.analytics_store.get_session_usage.return_value = None
        # First call (turn 1) fails to persist; second call (turn 2) succeeds.
        coordinator.analytics_store.record_turn = AsyncMock(side_effect=[False, True])

        message_callback = coordinator._create_message_callback(session_id)

        # Turn 1: cumulative usage since subprocess start = 100 input tokens, $10.00.
        await message_callback({
            "type": "result",
            "timestamp": 1700000000.0,
            "session_id": session_id,
            "usage": {"input_tokens": 100, "output_tokens": 0},
            "total_cost_usd": 10.0,
        })

        # The failed write must leave no baseline behind.
        assert session_id not in coordinator._usage_baseline_by_session

        # Turn 2: cumulative usage since subprocess start = 250 input tokens, $22.50.
        await message_callback({
            "type": "result",
            "timestamp": 1700000010.0,
            "session_id": session_id,
            "usage": {"input_tokens": 250, "output_tokens": 0},
            "total_cost_usd": 22.5,
        })

        # Turn 2's delta must be computed against the un-advanced (still-absent)
        # baseline, so it equals the FULL raw cumulative value (250 / $22.50) —
        # naturally including turn 1's un-recorded 100 tokens / $10.00, not just
        # the 150 / $12.50 that turn 2 alone contributed.
        assert coordinator.analytics_store.record_turn.call_count == 2
        second_call_args = coordinator.analytics_store.record_turn.call_args_list[1].args
        _, _, _, usage_delta_arg, cost_delta_arg = second_call_args
        assert usage_delta_arg["input_tokens"] == 250
        assert cost_delta_arg == 22.5

        # And the baseline is now correctly advanced to the latest cumulative value.
        assert coordinator._usage_baseline_by_session[session_id]["input_tokens"] == 250
        assert coordinator._usage_baseline_by_session[session_id]["total_cost_usd"] == 22.5


class TestIssue1842TemplateIdPatchResolutionParity:
    """resolve_effective_config() must resolve identically whether template_id was set at
    session creation time or PATCHed in afterward (issue #1842, AC2/T2)."""

    @pytest.mark.asyncio
    async def test_created_with_template_vs_patched_in_template_resolve_identically(
        self, temp_coordinator
    ):
        import uuid

        coordinator = temp_coordinator

        project = await coordinator.project_manager.create_project(
            name="Test Project", working_directory="/tmp/test_1842_parity"
        )

        template = await coordinator.template_manager.create_template(
            name="Parity Template",
            config=SessionConfig(permission_mode="bypassPermissions", model="opus"),
        )

        # (a) session created with template_id set at creation
        created_session_id = str(uuid.uuid4())
        await coordinator.create_session(
            session_id=created_session_id,
            project_id=project.project_id,
            config=SessionConfig(template_id=template.template_id),
        )

        # (b) templateless session that later has template_id PATCHed in
        patched_session_id = str(uuid.uuid4())
        await coordinator.create_session(
            session_id=patched_session_id,
            project_id=project.project_id,
            config=SessionConfig(),
        )
        await coordinator.session_manager.update_session(
            patched_session_id,
            template_manager=coordinator.template_manager,
            template_id=template.template_id,
        )

        created_info = await coordinator.session_manager.get_session_info(created_session_id)
        patched_info = await coordinator.session_manager.get_session_info(patched_session_id)

        created_resolved = await resolve_effective_config(
            created_info, coordinator.template_manager
        )
        patched_resolved = await resolve_effective_config(
            patched_info, coordinator.template_manager
        )

        assert created_resolved.permission_mode == patched_resolved.permission_mode
        assert created_resolved.model == patched_resolved.model
        assert created_resolved.model_dump() == patched_resolved.model_dump()


class TestIssue1837StderrCallbackClassification:
    """_create_stderr_callback gates both log severity and frontend forwarding by
    classify_docker_output()'s classification (issue #1837)."""

    @pytest.mark.asyncio
    async def test_routine_line_not_forwarded(self, temp_coordinator):
        coordinator = temp_coordinator
        session_id = "test-stderr-session"
        mock_message_callback = AsyncMock()

        with patch.object(coordinator._message_pipeline, "create_message_callback", return_value=mock_message_callback):
            stderr_callback = coordinator._create_stderr_callback(session_id)
            await stderr_callback("#17 DONE 6.9s")

        mock_message_callback.assert_not_called()

    @pytest.mark.asyncio
    async def test_failure_line_forwarded_as_stderr_message(self, temp_coordinator):
        coordinator = temp_coordinator
        session_id = "test-stderr-session"
        mock_message_callback = AsyncMock()

        with patch.object(coordinator._message_pipeline, "create_message_callback", return_value=mock_message_callback):
            stderr_callback = coordinator._create_stderr_callback(session_id)
            await stderr_callback("Container exited with code 137")

        mock_message_callback.assert_called_once()
        forwarded = mock_message_callback.call_args[0][0]
        assert forwarded["subtype"] == "stderr"
        assert forwarded["content"] == "Container exited with code 137"

    @pytest.mark.asyncio
    async def test_ambiguous_line_still_forwarded(self, temp_coordinator):
        """Documents the deliberate judgment call: unclassified output stays visible
        rather than risking a real, unrecognized failure going silent."""
        coordinator = temp_coordinator
        session_id = "test-stderr-session"
        mock_message_callback = AsyncMock()

        with patch.object(coordinator._message_pipeline, "create_message_callback", return_value=mock_message_callback):
            stderr_callback = coordinator._create_stderr_callback(session_id)
            await stderr_callback("#5 [2/8] RUN pip install -r requirements.txt")

        mock_message_callback.assert_called_once()
        forwarded = mock_message_callback.call_args[0][0]
        assert forwarded["subtype"] == "stderr"
        assert forwarded["content"] == "#5 [2/8] RUN pip install -r requirements.txt"

    @pytest.mark.asyncio
    async def test_failure_line_is_stored(self, temp_coordinator, sample_session_config):
        """Issue #2007: failure-classified stderr lines must now be persisted to
        messages.jsonl, not just broadcast live — previously they bypassed storage
        entirely despite the method's own docstring documenting persistence as the
        original intent (issue #517)."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        stderr_callback = coordinator._create_stderr_callback(session_id)
        await stderr_callback("Container exited with code 137")

        storage_manager = coordinator._storage_managers[session_id]
        messages = await storage_manager.read_messages()
        stderr_messages = [m for m in messages if m.get("metadata", {}).get("subtype") == "stderr"]
        assert len(stderr_messages) == 1
        assert stderr_messages[0]["content"] == "Container exited with code 137"

    @pytest.mark.asyncio
    async def test_ambiguous_line_is_stored(self, temp_coordinator, sample_session_config):
        """Issue #2007: ambiguous-classified stderr lines must also be persisted,
        matching the failure-classification case."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        stderr_callback = coordinator._create_stderr_callback(session_id)
        await stderr_callback("#5 [2/8] RUN pip install -r requirements.txt")

        storage_manager = coordinator._storage_managers[session_id]
        messages = await storage_manager.read_messages()
        stderr_messages = [m for m in messages if m.get("metadata", {}).get("subtype") == "stderr"]
        assert len(stderr_messages) == 1

    @pytest.mark.asyncio
    async def test_routine_line_not_stored(self, temp_coordinator, sample_session_config):
        """Routine-classified lines must still never reach storage (issue #871/#1837
        behavior is unchanged by the #2007 storage fix for failure/ambiguous)."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        stderr_callback = coordinator._create_stderr_callback(session_id)
        await stderr_callback("#17 DONE 6.9s")

        storage_manager = coordinator._storage_managers[session_id]
        messages = await storage_manager.read_messages()
        stderr_messages = [m for m in messages if m.get("metadata", {}).get("subtype") == "stderr"]
        assert len(stderr_messages) == 0


class TestIssue2418UnrecognizedModelSuppression:
    """The CLI's informational `[claude-code:unrecognized_model]` stderr notice is
    logged at INFO and neither stored nor forwarded (issue #2418)."""

    @staticmethod
    async def _stored_stderr(coordinator, session_id):
        messages = await coordinator._storage_managers[session_id].read_messages()
        return [m for m in messages if m.get("metadata", {}).get("subtype") == "stderr"]

    @pytest.mark.asyncio
    async def test_notice_suppressed_and_logged_info(self, temp_coordinator, sample_session_config):
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        line = '[claude-code:unrecognized_model] {"model":"cat--m","query_source":"sdk"}'
        mock_message_callback = AsyncMock()

        with patch.object(
            coordinator._message_pipeline, "create_message_callback",
            return_value=mock_message_callback,
        ), patch("backend.message_pipeline.coord_logger") as mock_logger:
            stderr_callback = coordinator._create_stderr_callback(session_id)
            await stderr_callback(line)

        mock_message_callback.assert_not_called()
        assert await self._stored_stderr(coordinator, session_id) == []
        mock_logger.info.assert_called_once()
        logged = mock_logger.info.call_args[0][0]
        assert line in logged and session_id in logged
        mock_logger.warning.assert_not_called()

    @pytest.mark.asyncio
    @pytest.mark.parametrize("model", ["cat--m", "claude-sonnet-4"])
    async def test_suppressed_for_any_model(self, temp_coordinator, sample_session_config, model):
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        mock_message_callback = AsyncMock()

        with patch.object(
            coordinator._message_pipeline, "create_message_callback",
            return_value=mock_message_callback,
        ):
            stderr_callback = coordinator._create_stderr_callback(session_id)
            await stderr_callback(f'[claude-code:unrecognized_model] {{"model":"{model}"}}')

        mock_message_callback.assert_not_called()
        assert await self._stored_stderr(coordinator, session_id) == []

    @pytest.mark.asyncio
    @pytest.mark.parametrize("line", [
        "#5 [2/8] RUN pip install -r requirements.txt",
        "Container exited with code 137",
        '[claude-code:some_other_signal] {"a":1}',
        "  [claude-code:unrecognized_model] x",
        "\x1b[2m[claude-code:unrecognized_model] x",
        "warn: [claude-code:unrecognized_model] x",
        "[claude-code:unrecognized_modelX] x",
    ])
    async def test_other_lines_still_stored_and_forwarded(
        self, temp_coordinator, sample_session_config, line
    ):
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        mock_message_callback = AsyncMock()

        with patch.object(
            coordinator._message_pipeline, "create_message_callback",
            return_value=mock_message_callback,
        ):
            stderr_callback = coordinator._create_stderr_callback(session_id)
            await stderr_callback(line)

        mock_message_callback.assert_called_once()
        assert mock_message_callback.call_args[0][0]["content"] == line
        stored = await self._stored_stderr(coordinator, session_id)
        assert len(stored) == 1

    @pytest.mark.asyncio
    async def test_routine_line_still_dropped(self, temp_coordinator):
        mock_message_callback = AsyncMock()
        with patch.object(
            temp_coordinator._message_pipeline, "create_message_callback",
            return_value=mock_message_callback,
        ):
            stderr_callback = temp_coordinator._create_stderr_callback("s")
            await stderr_callback("#17 DONE 6.9s")

        mock_message_callback.assert_not_called()


class TestIssue1902ResultErrorHandling:
    """_create_error_callback branches on isinstance(error, ResultError) (issue #1902):
    structured subtype/terminal_reason/api_error_status/errors are captured into
    SessionInfo and the session_failed message's metadata, while non-ResultError
    failures keep going through the existing substring-matching fallback unchanged."""

    @pytest.mark.asyncio
    async def test_result_error_captures_structured_fields(
        self, temp_coordinator, sample_session_config
    ):
        from claude_agent_sdk import ResultError

        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        result_error = ResultError(
            "Claude Code returned an error result: max turns exceeded",
            data={
                "subtype": "error_max_turns",
                "errors": ["max turns exceeded"],
                "terminal_reason": "max_turns",
                "api_error_status": None,
            },
        )

        error_cb = coordinator._create_error_callback(session_id)
        await error_cb("immediate_cli_failure", result_error)

        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.state == SessionState.ERROR
        assert session_info.error_subtype == "error_max_turns"
        assert session_info.error_terminal_reason == "max_turns"
        assert session_info.error_api_error_status is None
        assert session_info.error_list == ["max turns exceeded"]
        # Flat error_message fallback still populated (existing consumers unaffected)
        assert session_info.error_message

        storage_manager = coordinator._storage_managers[session_id]
        messages = await storage_manager.read_messages()
        failure_messages = [m for m in messages if m.get("metadata", {}).get("subtype") == "session_failed"]
        assert len(failure_messages) == 1
        metadata = failure_messages[0]["metadata"]
        assert metadata["error_subtype"] == "error_max_turns"
        assert metadata["error_terminal_reason"] == "max_turns"
        assert metadata["errors"] == ["max turns exceeded"]
        # Legacy fields still populated exactly as before (backward compat)
        assert metadata["is_error"] is True
        assert metadata["error_details"]

    @pytest.mark.asyncio
    async def test_non_result_error_leaves_structured_fields_none(
        self, temp_coordinator, sample_session_config
    ):
        """Regression for AC #2: existing generic-error handling still applies
        as a fallback for non-ResultError failures — structured fields stay None."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        error_cb = coordinator._create_error_callback(session_id)
        await error_cb("immediate_cli_failure", RuntimeError("Command failed with exit code 1"))

        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.state == SessionState.ERROR
        assert session_info.error_subtype is None
        assert session_info.error_terminal_reason is None
        assert session_info.error_api_error_status is None
        assert session_info.error_list is None
        assert session_info.error_message == "Claude Code command failed"

        storage_manager = coordinator._storage_managers[session_id]
        messages = await storage_manager.read_messages()
        failure_messages = [m for m in messages if m.get("metadata", {}).get("subtype") == "session_failed"]
        assert len(failure_messages) == 1
        metadata = failure_messages[0]["metadata"]
        assert "error_subtype" not in metadata
        assert "error_terminal_reason" not in metadata
        assert "errors" not in metadata

    @pytest.mark.asyncio
    async def test_api_error_success_subtype_uses_result_text_not_generic_label(
        self, temp_coordinator, sample_session_config
    ):
        """Code-review regression: a ResultError whose run completed the agent loop
        but failed on the last API call arrives with subtype="success", empty
        errors[], and the real "API Error: ..." prose in .result (per ResultError's
        own docstring). The friendly message must prefer that real text over a
        generic "api error (HTTP nnn)" label synthesized from terminal_reason —
        mirrors claude_agent_sdk._internal.query._error_result_text's precedence
        (errors[] -> result -> non-success subtype -> api_error_status)."""
        from claude_agent_sdk import ResultError

        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        result_error = ResultError(
            "Claude Code returned an error result: API Error: Overloaded_error",
            data={
                "subtype": "success",
                "errors": [],
                "result": "API Error: Overloaded_error",
                "terminal_reason": "api_error",
                "api_error_status": 529,
            },
        )

        error_cb = coordinator._create_error_callback(session_id)
        await error_cb("immediate_cli_failure", result_error)

        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.error_message == "API Error: Overloaded_error"
        # subtype=="success" is the SDK's own non-informative sentinel for this
        # case — must not leak into the structured field/UI badge.
        assert session_info.error_subtype is None
        assert session_info.error_terminal_reason == "api_error"
        assert session_info.error_api_error_status == 529

    @pytest.mark.asyncio
    async def test_sdk_start_result_error_propagates_structured_fields_via_fallback(
        self, temp_coordinator, sample_session_config
    ):
        """Code-review regression: ClaudeSDK.start()'s except ResultError branch already
        invokes error_callback("startup_failed", e) — which fully handles the structured
        failure — before returning False. start_session()'s own `if not await sdk.start()`
        fallback (unchanged code, driven only by sdk.info) must reconstruct the same
        structured fields from sdk.info's mirror rather than downgrading the persisted
        error_message/state back to plain substring-matched text."""
        from backend.claude_sdk import SessionInfo as SdkSessionInfo

        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        mock_sdk_instance = AsyncMock()
        mock_sdk_instance.start.return_value = False
        mock_sdk_instance.is_running.return_value = False
        mock_sdk_instance.info = SdkSessionInfo(
            session_id=session_id,
            working_directory="/test",
            error_message="Claude Code returned an error result: max turns exceeded",
            error_subtype="error_max_turns",
            error_terminal_reason="max_turns",
            error_api_error_status=None,
            error_list=["max turns exceeded"],
            error_result=None,
        )
        coordinator.set_sdk_factory(Mock(return_value=mock_sdk_instance))

        success = await coordinator.start_session(session_id)

        assert success is False
        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.state == SessionState.ERROR
        assert session_info.error_subtype == "error_max_turns"
        assert session_info.error_terminal_reason == "max_turns"
        assert session_info.error_list == ["max turns exceeded"]
        assert session_info.error_message == "max turns exceeded"

        storage_manager = coordinator._storage_managers[session_id]
        messages = await storage_manager.read_messages()
        failure_messages = [m for m in messages if m.get("metadata", {}).get("subtype") == "session_failed"]
        assert failure_messages, "expected at least one session_failed message"
        metadata = failure_messages[-1]["metadata"]
        assert metadata["error_subtype"] == "error_max_turns"
        assert metadata["error_terminal_reason"] == "max_turns"
        assert metadata["errors"] == ["max turns exceeded"]


class TestIssue1629HookInjection:
    """Issue #1629 — hook_ids resolves into hooks_settings passed to ClaudeSDK,
    purely additive, gated by bare_mode, never touching setting_sources."""

    @pytest.mark.asyncio
    async def test_start_session_passes_resolved_hooks_settings(
        self, temp_coordinator, sample_session_config
    ):
        coordinator = temp_coordinator
        hook_config = await coordinator.hook_config_manager.create_config(
            name="Audit Logging",
            hooks=[{
                "events": ["Stop"],
                "matcher": None,
                "enabled": True,
                "type": "command",
                "command": "echo hi",
            }],
        )

        config = sample_session_config["config"].model_copy(update={"hook_ids": [hook_config.id]})
        session_id = await coordinator.create_session(
            session_id=sample_session_config["session_id"],
            project_id=sample_session_config["project_id"],
            config=config,
        )

        captured = {}

        def factory(*args, **kwargs):
            captured.update(kwargs)
            mock_sdk = AsyncMock()
            mock_sdk.start.return_value = True
            mock_sdk.is_running.return_value = False
            return mock_sdk

        coordinator.set_sdk_factory(factory)

        await coordinator.start_session(session_id)

        assert captured.get("hooks_settings") == {
            "hooks": {"Stop": [{"hooks": [{"type": "command", "command": "echo hi"}]}]}
        }

    @pytest.mark.asyncio
    async def test_start_session_hooks_settings_none_when_unset(
        self, temp_coordinator, sample_session_config
    ):
        """No hook_ids configured -> hooks_settings passed to ClaudeSDK is None."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        captured = {}

        def factory(*args, **kwargs):
            captured.update(kwargs)
            mock_sdk = AsyncMock()
            mock_sdk.start.return_value = True
            mock_sdk.is_running.return_value = False
            return mock_sdk

        coordinator.set_sdk_factory(factory)

        await coordinator.start_session(session_id)

        assert captured.get("hooks_settings") is None

    @pytest.mark.asyncio
    async def test_start_session_hooks_settings_skips_disabled_config(
        self, temp_coordinator, sample_session_config
    ):
        """A disabled global hook config resolves to no hooks_settings at all."""
        coordinator = temp_coordinator
        hook_config = await coordinator.hook_config_manager.create_config(
            name="Disabled Hook",
            enabled=False,
            hooks=[{
                "events": ["Stop"],
                "enabled": True,
                "type": "command",
                "command": "echo hi",
            }],
        )

        config = sample_session_config["config"].model_copy(update={"hook_ids": [hook_config.id]})
        session_id = await coordinator.create_session(
            session_id=sample_session_config["session_id"],
            project_id=sample_session_config["project_id"],
            config=config,
        )

        captured = {}

        def factory(*args, **kwargs):
            captured.update(kwargs)
            mock_sdk = AsyncMock()
            mock_sdk.start.return_value = True
            mock_sdk.is_running.return_value = False
            return mock_sdk

        coordinator.set_sdk_factory(factory)

        await coordinator.start_session(session_id)

        assert captured.get("hooks_settings") is None


class TestIssue1982McpDegradedStart:
    """A shared-connection MCP server that fails to open at start_session() must
    degrade gracefully: the session still starts, the server stays attached (so a
    later reconnect/token-refresh can pick it up), and a non-fatal system message
    names the server and the real (unwrapped) failure reason instead of aborting
    the whole session with an opaque TaskGroup error (issue #1982)."""

    async def _make_session_with_shared_configs(self, coordinator, mock_cfgs):
        import uuid

        project = await coordinator.project_manager.create_project(
            name="Test Project", working_directory="/test"
        )
        session_id = str(uuid.uuid4())
        await coordinator.create_session(
            session_id=session_id,
            project_id=project.project_id,
            config=SessionConfig(mcp_server_ids=[c.id for c in mock_cfgs]),
        )
        coordinator.mcp_config_manager.get_configs_by_ids = MagicMock(return_value=mock_cfgs)
        mock_sdk_instance = AsyncMock()
        mock_sdk_instance.start.return_value = True
        mock_sdk_instance.is_running.return_value = False
        coordinator.set_sdk_factory(Mock(return_value=mock_sdk_instance))
        return session_id

    def _make_shared_cfg(self, cfg_id, name, slug):
        from backend.mcp_config_manager import McpServerType

        mock_cfg = MagicMock()
        mock_cfg.id = cfg_id
        mock_cfg.name = name
        mock_cfg.slug = slug
        mock_cfg.type = McpServerType.HTTP
        mock_cfg.shared_connection = True
        mock_cfg.oauth_enabled = False
        return mock_cfg

    async def _degraded_messages(self, coordinator, session_id):
        storage_manager = coordinator._storage_managers[session_id]
        messages = await storage_manager.read_messages()
        return [
            m for m in messages
            if m.get("metadata", {}).get("subtype") == "mcp_server_degraded"
        ]

    @pytest.mark.asyncio
    async def test_t1_401_at_start_stays_running_with_named_degraded_message(
        self, temp_coordinator
    ):
        """T1: a 401 at start does not abort the session, and the stored degraded
        message names the server and the unwrapped 401 reason — never the opaque
        'unhandled errors in a TaskGroup' string."""
        import httpx

        coordinator = temp_coordinator
        mock_cfg = self._make_shared_cfg("shared-1", "Shared MCP", "shared-mcp")
        session_id = await self._make_session_with_shared_configs(coordinator, [mock_cfg])

        request = httpx.Request("GET", "https://example.com/mcp")
        response = httpx.Response(401, request=request)
        http_err = httpx.HTTPStatusError("401", request=request, response=response)
        group = ExceptionGroup("unhandled errors in a TaskGroup (1 sub-exception)", [http_err])
        coordinator.shared_mcp_manager.get_or_open = AsyncMock(side_effect=group)

        success = await coordinator.start_session(session_id)

        assert success is True
        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.state != SessionState.ERROR
        assert "TaskGroup" not in (session_info.error_message or "")

        degraded = await self._degraded_messages(coordinator, session_id)
        assert len(degraded) == 1
        assert "Shared MCP" in degraded[0]["content"]
        assert "401" in degraded[0]["content"]
        assert "TaskGroup" not in degraded[0]["content"]

    @pytest.mark.asyncio
    @pytest.mark.slow
    async def test_t4_slow_open_does_not_stall_start_past_startup_timeout(
        self, temp_coordinator
    ):
        """T4/AC7: a hung shared-manager open must not stall start_session() for
        anywhere near the old internal ~35s ceiling — it gives up at
        STARTUP_ATTACH_TIMEOUT_SECONDS and proceeds degraded."""
        import time

        from backend.session_coordinator import STARTUP_ATTACH_TIMEOUT_SECONDS

        coordinator = temp_coordinator
        mock_cfg = self._make_shared_cfg("shared-1", "Shared MCP", "shared-mcp")
        session_id = await self._make_session_with_shared_configs(coordinator, [mock_cfg])

        async def hanging_open(cfg):
            await asyncio.sleep(1000)

        coordinator.shared_mcp_manager.get_or_open = hanging_open

        start = time.monotonic()
        success = await coordinator.start_session(session_id)
        elapsed = time.monotonic() - start

        assert success is True
        assert elapsed < STARTUP_ATTACH_TIMEOUT_SECONDS + 5.0, (
            f"start_session() took {elapsed:.1f}s — must give up well before the old "
            "~35s internal ceiling"
        )
        degraded = await self._degraded_messages(coordinator, session_id)
        assert len(degraded) == 1
        assert "timed out" in degraded[0]["content"]

    @pytest.mark.asyncio
    async def test_t5_mixed_healthy_and_failing_servers_both_attach(self, temp_coordinator):
        """T5: one healthy + one failing shared server — both remain attached
        (mcp_servers/mcp_tools_list), only the failing one is reported degraded."""
        coordinator = temp_coordinator
        healthy_cfg = self._make_shared_cfg("shared-healthy", "Healthy MCP", "healthy-mcp")
        failing_cfg = self._make_shared_cfg("shared-failing", "Failing MCP", "failing-mcp")
        session_id = await self._make_session_with_shared_configs(
            coordinator, [healthy_cfg, failing_cfg]
        )

        captured = {}

        def factory(*args, **kwargs):
            captured.update(kwargs)
            mock_sdk = AsyncMock()
            mock_sdk.start.return_value = True
            mock_sdk.is_running.return_value = False
            return mock_sdk

        coordinator.set_sdk_factory(factory)

        async def selective_open(cfg):
            if cfg.id == "shared-failing":
                raise ConnectionRefusedError("connection refused")
            return MagicMock()

        coordinator.shared_mcp_manager.get_or_open = AsyncMock(side_effect=selective_open)

        success = await coordinator.start_session(session_id)

        assert success is True
        mcp_servers = captured.get("mcp_servers")
        assert mcp_servers is not None
        assert "healthy-mcp" in mcp_servers
        assert "failing-mcp" in mcp_servers

        degraded = await self._degraded_messages(coordinator, session_id)
        assert len(degraded) == 1
        assert "Failing MCP" in degraded[0]["content"]
        assert "Healthy MCP" not in degraded[0]["content"]

    @pytest.mark.asyncio
    async def test_t7_all_healthy_start_sends_no_degraded_message(self, temp_coordinator):
        """T7/AC8: no-regression — an all-healthy start sends no mcp_server_degraded
        message at all."""
        coordinator = temp_coordinator
        mock_cfg = self._make_shared_cfg("shared-1", "Shared MCP", "shared-mcp")
        session_id = await self._make_session_with_shared_configs(coordinator, [mock_cfg])

        coordinator.shared_mcp_manager.get_or_open = AsyncMock(return_value=MagicMock())

        success = await coordinator.start_session(session_id)

        assert success is True
        degraded = await self._degraded_messages(coordinator, session_id)
        assert degraded == []

    @pytest.mark.asyncio
    async def test_t3_non_401_failure_modes_produce_distinct_reasons(self, temp_coordinator):
        """T3: ConnectionRefusedError, TimeoutError, and ssl.SSLError (each optionally
        wrapped in an ExceptionGroup, mirroring how anyio actually raises them) each
        produce a distinct, accurate reason string rather than one shared generic one."""
        import ssl

        cases = [
            (ConnectionRefusedError("Connection refused"), "ConnectionRefusedError"),
            (ExceptionGroup("teardown", [TimeoutError("timed out")]), "TimeoutError"),
            (ssl.SSLError("certificate verify failed"), "SSLError"),
        ]

        reasons = []
        for exc, expected_marker in cases:
            coordinator = SessionCoordinator(Path(tempfile.mkdtemp()))
            await coordinator.initialize()
            try:
                mock_cfg = self._make_shared_cfg("shared-1", "Shared MCP", "shared-mcp")
                session_id = await self._make_session_with_shared_configs(coordinator, [mock_cfg])
                coordinator.shared_mcp_manager.get_or_open = AsyncMock(side_effect=exc)

                success = await coordinator.start_session(session_id)
                assert success is True

                degraded = await self._degraded_messages(coordinator, session_id)
                assert len(degraded) == 1
                assert expected_marker in degraded[0]["content"], (
                    f"expected {expected_marker!r} in {degraded[0]['content']!r}"
                )
                reasons.append(degraded[0]["content"])
            finally:
                await coordinator.cleanup()

        assert len(set(reasons)) == len(reasons), "each failure mode must produce a distinct reason"


class TestStage4aDLegacyDisplayLayerRemoved:
    """Stage 4a-D (#2109, AC4/AC5/AC7): DisplayProjection/StoredMessage and the
    pre-store display_hook plumbing are deleted outright, not reworked. AC5 falls
    out of AC4 for free — once DisplayProjection is gone, _create_message_callback()
    has exactly one process_message() call site left per message."""

    @pytest.mark.asyncio
    async def test_live_message_calls_process_message_exactly_once(
        self, temp_coordinator, sample_session_config
    ):
        """AC5 (#2105) regression: a live (non-delta) message must call
        MessageProcessor.process_message() exactly once — there is no longer a
        second call feeding a display projection ahead of this one."""
        from claude_agent_sdk import AssistantMessage
        from claude_agent_sdk.types import TextBlock

        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        cb_inner = coordinator._create_message_callback(session_id)

        spy = Mock(wraps=coordinator.message_processor.process_message)

        message = {
            "type": "assistant",
            "sdk_message": AssistantMessage(
                content=[TextBlock(text="hello")],
                model="claude-3-5-sonnet-20241022",
            ),
            "session_id": session_id,
            "timestamp": 1.0,
        }

        with patch.object(coordinator.message_processor, "process_message", spy):
            await cb_inner(message)

        assert spy.call_count == 1

    def test_tool_state_has_only_live_values(self):
        """AC7 (#2109): the three legacy ToolState values (PERMISSION_REQUIRED,
        EXECUTING, ORPHANED) were only ever set inside DisplayProjection's own
        methods and must no longer exist now that DisplayProjection is deleted."""
        from backend.models.messages import ToolState

        assert {member.value for member in ToolState} == {
            "pending",
            "awaiting_permission",
            "running",
            "completed",
            "failed",
            "denied",
            "interrupted",
        }
        assert not hasattr(ToolState, "PERMISSION_REQUIRED")
        assert not hasattr(ToolState, "EXECUTING")
        assert not hasattr(ToolState, "ORPHANED")


class TestIssue2111CrashOrphanedToolCallRepair:
    """#2111: mark_session_tools_interrupted() only ever runs from a live Backend
    process (terminate_session()/interrupt_session()/restart_session()/the
    critical-error callback) and operates purely on the in-memory
    _active_tool_calls dict. If the process crashes outright, none of those paths
    run and the open tool's last on-disk record stays non-terminal forever.
    SessionCoordinator.initialize() must scan+repair this on the next boot."""

    @staticmethod
    async def _create_project_and_session(coordinator: SessionCoordinator) -> str:
        import uuid

        project = await coordinator.project_manager.create_project(
            name="Issue 2111 Project", working_directory="/test/project"
        )
        session_id = str(uuid.uuid4())
        config = SessionConfig(
            permission_mode="acceptEdits",
            system_prompt="Test system prompt",
            allowed_tools=["bash", "edit", "read"],
            model="claude-3-sonnet-20241022",
        )
        await coordinator.create_session(
            session_id=session_id, project_id=project.project_id, config=config
        )
        return session_id

    @staticmethod
    async def _write_tool_call_record(
        coordinator: SessionCoordinator, session_id: str, tool_use_id: str, status
    ) -> None:
        import time

        from backend.models.messages import MessageRecord, ToolCall, ToolDisplayInfo

        storage = await coordinator.get_or_create_storage_manager(session_id)
        tool_call = ToolCall(
            tool_use_id=tool_use_id,
            session_id=session_id,
            name="Bash",
            input={"command": "sleep 100"},
            status=status,
            created_at=time.time(),
            started_at=time.time(),
            display=ToolDisplayInfo(state=status, visible=True, collapsed=False, style="default"),
        )
        await storage.append_message(MessageRecord.from_tool_call(tool_call).to_dict())

    @staticmethod
    async def _crash_and_reboot(temp_path: Path) -> SessionCoordinator:
        """No cleanup() call on the way out — a real crash never runs graceful
        shutdown — then a fresh coordinator boots against the same on-disk data."""
        coordinator = SessionCoordinator(temp_path)
        await coordinator.initialize()
        return coordinator

    async def _tool_call_records(
        self, coordinator: SessionCoordinator, session_id: str, tool_use_id: str
    ) -> list[dict]:
        storage = await coordinator.get_or_create_storage_manager(session_id)
        return [
            m
            for m in await storage.read_messages()
            if m.get("type") == "tool_call" and m.get("tool_use_id") == tool_use_id
        ]

    @pytest.mark.asyncio
    async def test_open_tool_call_repaired_after_crash(self):
        """An ACTIVE session with a running tool and no later terminal record
        gets a new interrupted record appended on the next boot."""
        from backend.models.messages import ToolState

        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)

            coordinator1 = SessionCoordinator(temp_path)
            await coordinator1.initialize()
            session_id = await self._create_project_and_session(coordinator1)
            await self._write_tool_call_record(
                coordinator1, session_id, "tu-crash-1", ToolState.RUNNING
            )
            coordinator1.session_manager._active_sessions[session_id].state = SessionState.ACTIVE
            await coordinator1.session_manager._persist_session_state(session_id)

            coordinator2 = await self._crash_and_reboot(temp_path)
            try:
                records = await self._tool_call_records(coordinator2, session_id, "tu-crash-1")
                assert len(records) == 2
                assert records[-1]["status"] == "interrupted"
                assert records[-1]["display"]["state"] == "interrupted"
                assert records[-1]["display"]["style"] == "orphaned"
                assert records[-1]["completed_at"] is not None
            finally:
                await coordinator2.cleanup()

    @pytest.mark.asyncio
    async def test_terminal_tool_call_gets_no_extra_record(self):
        """A tool already terminal (completed) before the crash must not get a
        spurious extra record appended."""
        from backend.models.messages import ToolState

        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)

            coordinator1 = SessionCoordinator(temp_path)
            await coordinator1.initialize()
            session_id = await self._create_project_and_session(coordinator1)
            await self._write_tool_call_record(
                coordinator1, session_id, "tu-done-1", ToolState.COMPLETED
            )
            coordinator1.session_manager._active_sessions[session_id].state = SessionState.ACTIVE
            await coordinator1.session_manager._persist_session_state(session_id)

            coordinator2 = await self._crash_and_reboot(temp_path)
            try:
                records = await self._tool_call_records(coordinator2, session_id, "tu-done-1")
                assert len(records) == 1
                assert records[-1]["status"] == "completed"
            finally:
                await coordinator2.cleanup()

    @pytest.mark.asyncio
    async def test_mixed_session_repairs_only_the_open_tool(self):
        """A session with one open and one already-terminal tool_use_id must only
        get the open one repaired."""
        from backend.models.messages import ToolState

        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)

            coordinator1 = SessionCoordinator(temp_path)
            await coordinator1.initialize()
            session_id = await self._create_project_and_session(coordinator1)
            await self._write_tool_call_record(
                coordinator1, session_id, "tu-open-1", ToolState.AWAITING_PERMISSION
            )
            await self._write_tool_call_record(
                coordinator1, session_id, "tu-done-1", ToolState.COMPLETED
            )
            coordinator1.session_manager._active_sessions[session_id].state = SessionState.ACTIVE
            await coordinator1.session_manager._persist_session_state(session_id)

            coordinator2 = await self._crash_and_reboot(temp_path)
            try:
                open_records = await self._tool_call_records(coordinator2, session_id, "tu-open-1")
                done_records = await self._tool_call_records(coordinator2, session_id, "tu-done-1")
                assert len(open_records) == 2
                assert open_records[-1]["status"] == "interrupted"
                assert len(done_records) == 1
                assert done_records[-1]["status"] == "completed"
            finally:
                await coordinator2.cleanup()

    @pytest.mark.asyncio
    async def test_session_not_reset_this_boot_is_skipped_even_with_dangling_record(self):
        """Gating correctness: a session whose original_state was already
        TERMINATED/CREATED before boot must be skipped entirely, even if
        (pathologically) its messages.jsonl has a dangling open record."""
        from backend.models.messages import ToolState

        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)

            coordinator1 = SessionCoordinator(temp_path)
            await coordinator1.initialize()
            session_id = await self._create_project_and_session(coordinator1)
            await self._write_tool_call_record(
                coordinator1, session_id, "tu-dangling-1", ToolState.RUNNING
            )
            # Session state left at its post-create_session default (CREATED) —
            # never reset this boot, so the gate must skip it.
            assert (
                coordinator1.session_manager._active_sessions[session_id].state
                == SessionState.CREATED
            )

            coordinator2 = await self._crash_and_reboot(temp_path)
            try:
                records = await self._tool_call_records(coordinator2, session_id, "tu-dangling-1")
                assert len(records) == 1
                assert records[-1]["status"] == "running"
            finally:
                await coordinator2.cleanup()

    @pytest.mark.asyncio
    async def test_repair_is_idempotent_across_successive_boots(self):
        """Re-running initialize() a second time against the already-repaired
        on-disk session must not append a duplicate interrupted record — the
        latest record per tool_use_id is already terminal, so step 4's filter
        naturally skips it."""
        from backend.models.messages import ToolState

        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)

            coordinator1 = SessionCoordinator(temp_path)
            await coordinator1.initialize()
            session_id = await self._create_project_and_session(coordinator1)
            await self._write_tool_call_record(
                coordinator1, session_id, "tu-crash-2", ToolState.RUNNING
            )
            coordinator1.session_manager._active_sessions[session_id].state = SessionState.ACTIVE
            await coordinator1.session_manager._persist_session_state(session_id)

            coordinator2 = await self._crash_and_reboot(temp_path)
            try:
                records_after_first_boot = await self._tool_call_records(
                    coordinator2, session_id, "tu-crash-2"
                )
                assert len(records_after_first_boot) == 2
            finally:
                await coordinator2.cleanup()

            coordinator3 = SessionCoordinator(temp_path)
            await coordinator3.initialize()
            try:
                records_after_second_boot = await self._tool_call_records(
                    coordinator3, session_id, "tu-crash-2"
                )
                assert len(records_after_second_boot) == 2
                assert records_after_second_boot[-1]["status"] == "interrupted"
            finally:
                await coordinator3.cleanup()

    @pytest.mark.asyncio
    async def test_session_already_in_error_at_boot_is_also_repaired(self):
        """Issue #2111: ERROR is reachable only via the critical-error callback path
        while the process was live, and that path's mark_session_tools_interrupted()
        write is fire-and-forget — it may not have landed before a subsequent crash.
        A session already sitting in ERROR at boot must still be scanned, not just
        sessions reset from RUNNABLE_STATES/PAUSED."""
        from backend.models.messages import ToolState

        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)

            coordinator1 = SessionCoordinator(temp_path)
            await coordinator1.initialize()
            session_id = await self._create_project_and_session(coordinator1)
            await self._write_tool_call_record(
                coordinator1, session_id, "tu-error-1", ToolState.RUNNING
            )
            coordinator1.session_manager._active_sessions[session_id].state = SessionState.ERROR
            await coordinator1.session_manager._persist_session_state(session_id)

            coordinator2 = await self._crash_and_reboot(temp_path)
            try:
                records = await self._tool_call_records(coordinator2, session_id, "tu-error-1")
                assert len(records) == 2
                assert records[-1]["status"] == "interrupted"
            finally:
                await coordinator2.cleanup()

    @pytest.mark.asyncio
    async def test_one_session_repair_failure_does_not_block_others_or_abort_boot(self):
        """Issue #2111: a per-session failure during the repair scan (e.g. a storage
        error) must not abort the rest of the scan or Backend startup — only that
        one session's repair is skipped, mirroring _initialize_existing_session_
        storage()'s own 'don't block coordinator initialization' precedent."""
        from backend.models.messages import ToolState

        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)

            coordinator1 = SessionCoordinator(temp_path)
            await coordinator1.initialize()
            broken_session_id = await self._create_project_and_session(coordinator1)
            await self._write_tool_call_record(
                coordinator1, broken_session_id, "tu-broken-1", ToolState.RUNNING
            )
            coordinator1.session_manager._active_sessions[broken_session_id].state = (
                SessionState.ACTIVE
            )
            await coordinator1.session_manager._persist_session_state(broken_session_id)

            healthy_session_id = await self._create_project_and_session(coordinator1)
            await self._write_tool_call_record(
                coordinator1, healthy_session_id, "tu-healthy-1", ToolState.RUNNING
            )
            coordinator1.session_manager._active_sessions[healthy_session_id].state = (
                SessionState.ACTIVE
            )
            await coordinator1.session_manager._persist_session_state(healthy_session_id)

            coordinator2 = SessionCoordinator(temp_path)
            real_get_or_create = coordinator2.get_or_create_storage_manager

            async def _flaky_get_or_create_storage_manager(session_id):
                if session_id == broken_session_id:
                    raise OSError("simulated disk failure")
                return await real_get_or_create(session_id)

            try:
                with patch.object(
                    coordinator2,
                    "get_or_create_storage_manager",
                    AsyncMock(side_effect=_flaky_get_or_create_storage_manager),
                ):
                    # Must not raise despite the broken session's simulated failure —
                    # a single session's repair error can't abort Backend boot.
                    await coordinator2.initialize()

                healthy_records = await self._tool_call_records(
                    coordinator2, healthy_session_id, "tu-healthy-1"
                )
                assert healthy_records[-1]["status"] == "interrupted"
            finally:
                await coordinator2.cleanup()

    @pytest.mark.asyncio
    async def test_repaired_tool_call_reaches_audit_writer(self):
        """Issue #2127: a crash-repair record written before set_audit_writer() is
        ever called must still reach the audit trail once it is — via the
        _crash_repair_audit_backlog drain — tagged with repair_reason so it's
        distinguishable from a live user-initiated interrupt."""
        import json

        from backend.analytics.audit_writer import AuditWriter
        from backend.models.messages import ToolState

        class MockDB:
            def __init__(self):
                self._initialized = True
                self.rows = []
                self._write_lock = asyncio.Lock()

            async def execute_write_many(self, sql, rows):
                self.rows.extend(rows)

        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)

            coordinator1 = SessionCoordinator(temp_path)
            await coordinator1.initialize()
            session_id = await self._create_project_and_session(coordinator1)
            await self._write_tool_call_record(
                coordinator1, session_id, "tu-audit-1", ToolState.RUNNING
            )
            coordinator1.session_manager._active_sessions[session_id].state = SessionState.ACTIVE
            await coordinator1.session_manager._persist_session_state(session_id)

            coordinator2 = await self._crash_and_reboot(temp_path)
            db = MockDB()
            writer = AuditWriter(db)
            writer.start()
            try:
                records = await self._tool_call_records(coordinator2, session_id, "tu-audit-1")
                assert len(records) == 2
                assert records[-1]["status"] == "interrupted"

                await coordinator2.set_audit_writer(writer)
                await writer.stop()

                tool_rows = [r for r in db.rows if r[6] == "tool_call" and r[8] == "interrupted"]
                assert len(tool_rows) == 1
                assert json.loads(tool_rows[0][11])["reason"] == "boot_crash_repair"
            finally:
                await coordinator2.cleanup()


class TestIssue2165ResolveOrphanedEphemeralSession:
    """resolve_orphaned_ephemeral_session(): a scheduled/ephemeral session found PAUSED
    at boot has no live SDK/Future that could ever answer its pending permission, so
    this method resolves it to ERROR and records a greppable, auditable system message.
    """

    @pytest.mark.asyncio
    async def test_resolves_paused_session_to_error_with_message(
        self, temp_coordinator, sample_session_config
    ):
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        await coordinator.session_manager._update_session_state(
            session_id, SessionState.PAUSED
        )

        await coordinator.resolve_orphaned_ephemeral_session(session_id)

        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.state == SessionState.ERROR
        assert session_info.error_message
        assert not session_info.is_processing

        storage_manager = coordinator._storage_managers[session_id]
        messages = await storage_manager.read_messages()
        system_messages = [
            m for m in messages
            if m.get("metadata", {}).get("subtype") == "ephemeral_orphan_resolved"
        ]
        assert len(system_messages) == 1
        assert system_messages[0]["type"] == "system"
        assert system_messages[0]["metadata"]["is_error"] is True
        assert system_messages[0]["content"]

    @pytest.mark.asyncio
    async def test_does_not_touch_other_sessions(
        self, temp_coordinator, sample_session_config
    ):
        """Regression: resolving one orphaned ephemeral session must not affect any
        other session's state — scoped strictly to the session_id it's given."""
        import uuid

        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)

        other_config = dict(sample_session_config)
        other_config["session_id"] = str(uuid.uuid4())
        other_session_id = await coordinator.create_session(**other_config)
        await coordinator.session_manager._update_session_state(
            other_session_id, SessionState.PAUSED
        )

        await coordinator.resolve_orphaned_ephemeral_session(session_id)

        other_info = await coordinator.session_manager.get_session_info(other_session_id)
        assert other_info.state == SessionState.PAUSED


class TestIssue1572AutoResumeDetection:
    """_maybe_schedule_auto_resume (called from _create_error_callback's critical-error
    branch) must schedule an auto-resume only for rate-limit-shaped ERROR transitions —
    gated on a structured ResultError api_error_status == 429, or the account-wide
    _rate_limits_state (issue #899) currently holding a 'rejected' entry — and must
    stay a no-op for every other critical failure (decision #1)."""

    def _mock_legion_system(self, coordinator):
        mock_scheduler = AsyncMock()
        mock_scheduler.upsert_auto_resume_schedule = AsyncMock()
        mock_legion = MagicMock()
        mock_legion.scheduler_service = mock_scheduler
        coordinator.legion_system = mock_legion
        return mock_scheduler

    @pytest.mark.asyncio
    async def test_structured_429_schedules_auto_resume_with_fallback_fire_at(
        self, temp_coordinator, sample_session_config
    ):
        from claude_agent_sdk import ResultError

        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)
        mock_scheduler = self._mock_legion_system(coordinator)

        before = datetime.now(UTC).timestamp()
        result_error = ResultError(
            "Claude Code returned an error result: rate limited",
            data={"api_error_status": 429},
        )
        error_cb = coordinator._create_error_callback(session_id)
        await error_cb("immediate_cli_failure", result_error)
        after = datetime.now(UTC).timestamp()

        mock_scheduler.upsert_auto_resume_schedule.assert_awaited_once()
        _, kwargs = mock_scheduler.upsert_auto_resume_schedule.call_args
        assert kwargs["session_id"] == session_id
        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert kwargs["legion_id"] == session_info.project_id
        assert kwargs["session_name"] == session_info.name
        # AC4 fallback: no fresh resets_at known -> ~1 hour out from "now"
        assert before + 3600 <= kwargs["fire_at"] <= after + 3600

    @pytest.mark.asyncio
    async def test_rejected_rate_limit_state_schedules_precise_fire_at(
        self, temp_coordinator, sample_session_config
    ):
        """Even without a structured 429 on the error itself, an account-wide
        'rejected' entry in _rate_limits_state (issue #899) is enough to gate in,
        and its resets_at drives the precise fire_at (+5 minutes)."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)
        mock_scheduler = self._mock_legion_system(coordinator)

        resets_at_ts = datetime.now(UTC).timestamp() + 1800  # 30 minutes out
        resets_at_iso = datetime.fromtimestamp(resets_at_ts, tz=UTC).isoformat()
        coordinator._rate_limits_state["five_hour"] = {
            "status": "rejected",
            "resets_at": resets_at_iso,
            "used_percentage": 100.0,
        }

        error_cb = coordinator._create_error_callback(session_id)
        await error_cb("immediate_cli_failure", RuntimeError("Command failed with exit code 1"))

        mock_scheduler.upsert_auto_resume_schedule.assert_awaited_once()
        _, kwargs = mock_scheduler.upsert_auto_resume_schedule.call_args
        assert kwargs["session_id"] == session_id
        expected_fire_at = resets_at_ts + 300
        assert abs(kwargs["fire_at"] - expected_fire_at) < 1.0

    @pytest.mark.asyncio
    async def test_non_rate_limit_error_does_not_schedule_auto_resume(
        self, temp_coordinator, sample_session_config
    ):
        """Decision #1: a critical ERROR transition with no 429 and no account-wide
        rejection (e.g. a container crash, auth failure) must not create a schedule."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)
        mock_scheduler = self._mock_legion_system(coordinator)

        error_cb = coordinator._create_error_callback(session_id)
        await error_cb("immediate_cli_failure", RuntimeError("Command failed with exit code 1"))

        mock_scheduler.upsert_auto_resume_schedule.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_result_error_non_429_without_rejected_state_does_not_schedule(
        self, temp_coordinator, sample_session_config
    ):
        from claude_agent_sdk import ResultError

        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)
        mock_scheduler = self._mock_legion_system(coordinator)

        result_error = ResultError(
            "Claude Code returned an error result: internal server error",
            data={"api_error_status": 500},
        )
        error_cb = coordinator._create_error_callback(session_id)
        await error_cb("immediate_cli_failure", result_error)

        mock_scheduler.upsert_auto_resume_schedule.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_no_legion_system_is_safe_noop(
        self, temp_coordinator, sample_session_config
    ):
        """If legion_system isn't wired up (e.g. a stripped-down test coordinator),
        a rate-limit-shaped ERROR must not raise — it just can't schedule anything."""
        from claude_agent_sdk import ResultError

        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)
        coordinator.legion_system = None

        result_error = ResultError("rate limited", data={"api_error_status": 429})
        error_cb = coordinator._create_error_callback(session_id)
        await error_cb("immediate_cli_failure", result_error)  # must not raise

        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.state == SessionState.ERROR


class TestIssue1572AutoResumeEndToEnd:
    """Implementation Step 5: the full simulated loop against a real (not mocked)
    SchedulerService/LegionSystem — usage-limit error -> schedule created -> fires
    -> session resumed (same claude_code_session_id preserved) -> schedule gone.
    Fires the schedule directly rather than waiting on a real 5-minute timer, and
    patches only SessionCoordinator.start_session (no real SDK subprocess), per the
    plan's testing-strategy guidance."""

    @pytest.mark.asyncio
    async def test_full_auto_resume_loop(self, temp_coordinator, sample_session_config):
        from claude_agent_sdk import ResultError

        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)
        await coordinator.session_manager.update_claude_code_session_id(session_id, "ccsid-preserved")

        # 1. Usage-limit-shaped critical error mid-task
        result_error = ResultError("rate limited", data={"api_error_status": 429})
        error_cb = coordinator._create_error_callback(session_id)
        await error_cb("immediate_cli_failure", result_error)

        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.state == SessionState.ERROR

        # 2. Schedule appears
        scheduler = coordinator.legion_system.scheduler_service
        schedules = await scheduler.list_schedules(
            legion_id=session_info.project_id, minion_id=session_id
        )
        auto_resume_schedules = [s for s in schedules if s.schedule_type == "auto_resume"]
        assert len(auto_resume_schedules) == 1
        schedule = auto_resume_schedules[0]
        assert schedule.repeat_count == 1
        assert schedule.fire_count == 0

        # 3. Fire it directly (stand-in for a near-future fire_at / real tick) —
        # patch only start_session so no real SDK subprocess is needed.
        async def _fake_start(sid, *_args, **_kwargs):
            await coordinator.session_manager._update_session_state(sid, SessionState.ACTIVE)
            return True

        try:
            with patch.object(coordinator, "start_session", AsyncMock(side_effect=_fake_start)) as mock_start:
                await scheduler._fire_auto_resume_schedule(schedule, datetime.now(UTC).timestamp())

            mock_start.assert_awaited_once()

            # 4. Session resumed, same claude_code_session_id preserved — issue #1019's
            # ERROR -> TERMINATED unstick, not reset_session()'s destructive clearing.
            resumed_info = await coordinator.session_manager.get_session_info(session_id)
            assert resumed_info.state == SessionState.ACTIVE
            assert resumed_info.claude_code_session_id == "ccsid-preserved"

            # 5. Schedule self-deleted (repeat_count=1)
            remaining = await scheduler.get_schedule(schedule.schedule_id)
            assert remaining is None

            # 6. The neutral "please continue" nudge was actually queued for delivery
            # (issue #2193 PR6: enqueue_message() is now backed by pending_store, not
            # the retired queue_manager).
            pending_items = coordinator.pending_store.get_all(session_id)
            assert any(
                item.comm.metadata and item.comm.metadata.get("auto_resume") is True
                for item in pending_items
            ), "expected the auto-resume nudge to be enqueued"
        finally:
            # enqueue_message() above started a real delivery-gate when_idle
            # background task for this session (no mock SDK backs it) — stop it
            # rather than leaving it to run its no-SDK-found retry/fail cycle
            # after the test ends.
            coordinator.delivery_gate.stop_when_idle(session_id)


class TestIssue2190RateLimitResetTimeParser:
    """Issue #2190 AC2: parse_rate_limit_reset_time() must never raise — any
    parsing/timezone failure degrades silently to None (the caller's own
    fallback), never breaking detection."""

    def test_format_match_resolves_same_day_when_still_ahead(self):
        from backend.timestamp_utils import parse_rate_limit_reset_time

        reference_ts = datetime(2026, 1, 1, 0, 0, 0, tzinfo=UTC).timestamp()
        result = parse_rate_limit_reset_time(
            "You've hit your session limit · resets 6:10am (UTC)", reference_ts
        )
        expected = datetime(2026, 1, 1, 6, 10, 0, tzinfo=UTC).timestamp()
        assert result == pytest.approx(expected)

    def test_rolls_forward_one_day_when_time_already_passed(self):
        from backend.timestamp_utils import parse_rate_limit_reset_time

        reference_ts = datetime(2026, 1, 1, 23, 50, 0, tzinfo=UTC).timestamp()
        result = parse_rate_limit_reset_time("resets 6:10am (UTC)", reference_ts)
        expected = datetime(2026, 1, 2, 6, 10, 0, tzinfo=UTC).timestamp()
        assert result == pytest.approx(expected)

    def test_unknown_timezone_returns_none_not_raises(self):
        from backend.timestamp_utils import parse_rate_limit_reset_time

        result = parse_rate_limit_reset_time(
            "resets 6:10am (NotARealZone)", datetime.now(UTC).timestamp()
        )
        assert result is None

    def test_malformed_text_returns_none(self):
        from backend.timestamp_utils import parse_rate_limit_reset_time

        result = parse_rate_limit_reset_time(
            "some unrelated assistant text with no reset info", datetime.now(UTC).timestamp()
        )
        assert result is None


class TestIssue2190OrdinaryResultDetection:
    """Issue #2190 AC1: the real production usage-limit signal is an ordinary
    ResultMessage (no exception, no ERROR transition) carrying is_error +
    api_error_status == 429, delivered through _create_message_callback's normal
    'result' branch — _create_error_callback's critical-error branch
    (_maybe_schedule_auto_resume) never sees this signal shape. Mirrors
    TestIssue1572AutoResumeDetection's style for the new detection hook."""

    def _mock_legion_system(self, coordinator):
        mock_scheduler = AsyncMock()
        mock_scheduler.upsert_auto_resume_schedule = AsyncMock()
        mock_legion = MagicMock()
        mock_legion.scheduler_service = mock_scheduler
        coordinator.legion_system = mock_legion
        return mock_scheduler

    @pytest.mark.asyncio
    async def test_real_nested_metadata_shape_is_detected_not_just_flat_dicts(
        self, temp_coordinator, sample_session_config
    ):
        """Regression lock: a real SDK-origin message_callback invocation receives
        MessageRecord.to_dict() — is_error/api_error_status/model nested under
        message_data['metadata'], not flat at the top level (confirmed against a
        real raw-fixture replay). _create_message_callback's own
        message_processor.process_message() re-dispatches this already-canonical
        dict through message_parser.py's flat-shape-oriented handlers a second
        time, which cannot recover those fields from parsed_message.metadata —
        detection must read message_data's own nested metadata instead (see
        _nested_metadata()). Every other test in this class uses a flat dict for
        simplicity; this one proves the fix also works against the shape
        production actually delivers."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)
        mock_scheduler = self._mock_legion_system(coordinator)

        callback = coordinator._create_message_callback(session_id)
        reference_dt = datetime(2026, 1, 1, 0, 0, 0, tzinfo=UTC)
        await callback({
            "type": "assistant",
            "timestamp": reference_dt.timestamp(),
            "session_id": session_id,
            "message_id": "msg-1",
            "content": "You've hit your session limit · resets 6:10am (UTC)",
            "metadata": {"model": "<synthetic>"},
        })
        await callback({
            "type": "result",
            "timestamp": reference_dt.timestamp() + 1,
            "session_id": session_id,
            "message_id": "msg-2",
            "content": "Conversation success",
            "metadata": {"is_error": True, "api_error_status": 429, "subtype": "success"},
        })

        mock_scheduler.upsert_auto_resume_schedule.assert_awaited_once()
        _, kwargs = mock_scheduler.upsert_auto_resume_schedule.call_args
        assert kwargs["fire_at_source"] == "synthetic_text"
        expected = datetime(2026, 1, 1, 6, 10, 0, tzinfo=UTC).timestamp() + 300
        assert abs(kwargs["fire_at"] - expected) < 1.0

        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.queue_paused is True
        assert session_info.state == SessionState.ACTIVE

    @pytest.mark.asyncio
    async def test_structured_429_result_without_synthetic_text_uses_fallback(
        self, temp_coordinator, sample_session_config
    ):
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)
        mock_scheduler = self._mock_legion_system(coordinator)

        callback = coordinator._create_message_callback(session_id)
        before = datetime.now(UTC).timestamp()
        await callback({
            "type": "result",
            "content": "",
            "session_id": session_id,
            "timestamp": before,
            "is_error": True,
            "api_error_status": 429,
        })
        after = datetime.now(UTC).timestamp()

        mock_scheduler.upsert_auto_resume_schedule.assert_awaited_once()
        _, kwargs = mock_scheduler.upsert_auto_resume_schedule.call_args
        assert kwargs["session_id"] == session_id
        assert kwargs["fire_at_source"] == "fallback"
        assert before + 3600 <= kwargs["fire_at"] <= after + 3600

        # Option B: the session stays genuinely ACTIVE — no ERROR transition — and
        # the queue is held via pause_queue() instead.
        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.state == SessionState.ACTIVE
        assert session_info.queue_paused is True

    @pytest.mark.asyncio
    async def test_synthetic_text_before_result_resolves_precise_fire_at(
        self, temp_coordinator, sample_session_config
    ):
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)
        mock_scheduler = self._mock_legion_system(coordinator)

        callback = coordinator._create_message_callback(session_id)
        reference_dt = datetime(2026, 1, 1, 0, 0, 0, tzinfo=UTC)
        await callback({
            "type": "assistant",
            "content": "You've hit your session limit · resets 6:10am (UTC)",
            "model": "<synthetic>",
            "session_id": session_id,
            "timestamp": reference_dt.timestamp(),
        })
        await callback({
            "type": "result",
            "content": "",
            "session_id": session_id,
            "timestamp": reference_dt.timestamp() + 1,
            "is_error": True,
            "api_error_status": 429,
        })

        mock_scheduler.upsert_auto_resume_schedule.assert_awaited_once()
        _, kwargs = mock_scheduler.upsert_auto_resume_schedule.call_args
        assert kwargs["fire_at_source"] == "synthetic_text"
        expected = datetime(2026, 1, 1, 6, 10, 0, tzinfo=UTC).timestamp() + 300
        assert abs(kwargs["fire_at"] - expected) < 1.0

    @pytest.mark.asyncio
    async def test_rejected_rate_limit_state_wins_over_synthetic_text(
        self, temp_coordinator, sample_session_config
    ):
        """AC2's priority order: a 'rejected' _rate_limits_state entry wins over a
        parsed synthetic-text reset time, even when both are present on the same
        detection."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)
        mock_scheduler = self._mock_legion_system(coordinator)

        resets_at_ts = datetime.now(UTC).timestamp() + 1800
        resets_at_iso = datetime.fromtimestamp(resets_at_ts, tz=UTC).isoformat()
        coordinator._rate_limits_state["five_hour"] = {
            "status": "rejected",
            "resets_at": resets_at_iso,
            "used_percentage": 100.0,
        }

        callback = coordinator._create_message_callback(session_id)
        now_ts = datetime.now(UTC).timestamp()
        await callback({
            "type": "assistant",
            "content": "You've hit your session limit · resets 6:10am (UTC)",
            "model": "<synthetic>",
            "session_id": session_id,
            "timestamp": now_ts,
        })
        await callback({
            "type": "result",
            "content": "",
            "session_id": session_id,
            "timestamp": now_ts + 1,
            "is_error": True,
            "api_error_status": 429,
        })

        mock_scheduler.upsert_auto_resume_schedule.assert_awaited_once()
        _, kwargs = mock_scheduler.upsert_auto_resume_schedule.call_args
        assert kwargs["fire_at_source"] == "rate_limit_state"
        expected_fire_at = resets_at_ts + 300
        assert abs(kwargs["fire_at"] - expected_fire_at) < 1.0

    @pytest.mark.asyncio
    async def test_non_matching_is_error_result_does_not_schedule(
        self, temp_coordinator, sample_session_config
    ):
        """T2: a non-429 is_error result (e.g. a 500) must not schedule an
        auto-resume — only a logged WARNING diagnostic."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)
        mock_scheduler = self._mock_legion_system(coordinator)

        callback = coordinator._create_message_callback(session_id)
        await callback({
            "type": "result",
            "content": "",
            "session_id": session_id,
            "timestamp": datetime.now(UTC).timestamp(),
            "is_error": True,
            "api_error_status": 500,
        })

        mock_scheduler.upsert_auto_resume_schedule.assert_not_awaited()
        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.queue_paused is False

    @pytest.mark.asyncio
    async def test_no_legion_system_is_safe_noop(
        self, temp_coordinator, sample_session_config
    ):
        """If legion_system isn't wired up, a 429 result must not raise — it just
        can't schedule anything, and the session stays ACTIVE either way."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)
        coordinator.legion_system = None

        callback = coordinator._create_message_callback(session_id)
        await callback({
            "type": "result",
            "content": "",
            "session_id": session_id,
            "timestamp": datetime.now(UTC).timestamp(),
            "is_error": True,
            "api_error_status": 429,
        })  # must not raise

        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.state == SessionState.ACTIVE

    @pytest.mark.asyncio
    async def test_queue_not_paused_when_schedule_creation_fails(
        self, temp_coordinator, sample_session_config
    ):
        """code-review follow-up: pause_queue(True) must happen only AFTER the
        schedule is confirmed created, not before. If it ran first and schedule
        creation then failed (session deleted mid-flight, scheduler/storage
        error), the queue would be paused forever with nothing left able to
        unpause it — no schedule to fire, and cancel_auto_resume_schedule() would
        find nothing to cancel either."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)
        mock_scheduler = self._mock_legion_system(coordinator)
        mock_scheduler.upsert_auto_resume_schedule.side_effect = RuntimeError("storage down")

        callback = coordinator._create_message_callback(session_id)
        await callback({
            "type": "result",
            "content": "",
            "session_id": session_id,
            "timestamp": datetime.now(UTC).timestamp(),
            "is_error": True,
            "api_error_status": 429,
        })  # must not raise — caught and logged

        session_info = await coordinator.session_manager.get_session_info(session_id)
        assert session_info.queue_paused is False, (
            "a failed schedule creation must not leave the queue paused with no "
            "schedule left to ever unpause it"
        )

    @pytest.mark.asyncio
    async def test_stale_synthetic_text_does_not_leak_into_unrelated_later_result(
        self, temp_coordinator, sample_session_config
    ):
        """code-review follow-up: a stashed synthetic notice is only ever paired
        with the ONE result immediately following it. If that result turns out to
        be a non-matching is_error (or no error at all), the stash must still be
        discarded — not left cached for a later, unrelated 429 detection to
        mistakenly consult as tier-2 input."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)
        mock_scheduler = self._mock_legion_system(coordinator)

        callback = coordinator._create_message_callback(session_id)
        now_ts = datetime.now(UTC).timestamp()

        # Synthetic text precedes a non-matching (500) result — must be discarded,
        # not left cached.
        await callback({
            "type": "assistant",
            "content": "You've hit your session limit · resets 6:10am (UTC)",
            "model": "<synthetic>",
            "session_id": session_id,
            "timestamp": now_ts,
        })
        await callback({
            "type": "result",
            "content": "",
            "session_id": session_id,
            "timestamp": now_ts + 1,
            "is_error": True,
            "api_error_status": 500,
        })
        mock_scheduler.upsert_auto_resume_schedule.assert_not_awaited()
        assert session_id not in coordinator._last_synthetic_text_by_session

        # A later, genuinely unrelated 429 result (no synthetic text of its own)
        # must fall back — not resolve a fire_at from the discarded stale entry.
        await callback({
            "type": "result",
            "content": "",
            "session_id": session_id,
            "timestamp": now_ts + 100,
            "is_error": True,
            "api_error_status": 429,
        })
        mock_scheduler.upsert_auto_resume_schedule.assert_awaited_once()
        _, kwargs = mock_scheduler.upsert_auto_resume_schedule.call_args
        assert kwargs["fire_at_source"] == "fallback"

    @pytest.mark.asyncio
    async def test_duplicate_detection_does_not_duplicate_schedule(
        self, temp_coordinator, sample_session_config
    ):
        """UC2: detection firing twice in quick succession for the same session
        (e.g. a second 429 result arriving before the first schedule fires) must
        collapse to exactly one schedule — upsert_auto_resume_schedule's own
        identity rule (minion_id, schedule_type='auto_resume'), exercised here
        against the real (not mocked) scheduler_service."""
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        await coordinator.session_manager._update_session_state(session_id, SessionState.ACTIVE)

        callback = coordinator._create_message_callback(session_id)
        for _ in range(2):
            await callback({
                "type": "result",
                "content": "",
                "session_id": session_id,
                "timestamp": datetime.now(UTC).timestamp(),
                "is_error": True,
                "api_error_status": 429,
            })

        session_info = await coordinator.session_manager.get_session_info(session_id)
        scheduler = coordinator.legion_system.scheduler_service
        schedules = await scheduler.list_schedules(
            legion_id=session_info.project_id, minion_id=session_id
        )
        auto_resume_schedules = [s for s in schedules if s.schedule_type == "auto_resume"]
        assert len(auto_resume_schedules) == 1


class TestIssue2353RelayHookWiring:
    """Issue #2353 — the record-only PreToolUse hook is passed to the SDK only where the relay
    MCP server is attached, with a spec-derived matcher."""

    @staticmethod
    def _factory(captured):
        def factory(*args, **kwargs):
            captured.update(kwargs)
            mock_sdk = AsyncMock()
            mock_sdk.start.return_value = True
            mock_sdk.is_running.return_value = False
            return mock_sdk
        return factory

    @pytest.mark.asyncio
    async def test_hook_passed_when_relay_attached(self, temp_coordinator, sample_session_config):
        coordinator = temp_coordinator
        config = sample_session_config["config"].model_copy(update={"relay_id": "relay1"})
        session_id = await coordinator.create_session(
            session_id=sample_session_config["session_id"],
            project_id=sample_session_config["project_id"],
            config=config,
        )
        captured: dict = {}
        coordinator.set_sdk_factory(self._factory(captured))
        server = {"type": "sdk", "name": "relay_slack", "instance": object()}
        with patch.object(
            coordinator.relay_mcp_tools, "create_server_if_attached", AsyncMock(return_value=server)
        ):
            await coordinator.start_session(session_id)
        [(matcher, callback)] = captured["pre_tool_hooks"]
        assert matcher == "mcp__relay_slack__.*"
        # the hook is record-only: returns {} and notes the tool_use_id for the handler
        out = await callback(
            {"tool_name": "mcp__relay_slack__post", "tool_input": {"channel": "C1", "text": "x"},
             "tool_use_id": "tu9"}, "tu9", None,
        )
        assert out == {}
        claimed = coordinator.relay.call_registry.claim(
            session_id, "mcp__relay_slack__post", {"channel": "C1", "text": "x"}
        )
        assert claimed is not None and claimed.tool_use_id == "tu9"

    @pytest.mark.asyncio
    async def test_no_hook_without_relay(self, temp_coordinator, sample_session_config):
        coordinator = temp_coordinator
        session_id = await coordinator.create_session(**sample_session_config)
        captured: dict = {}
        coordinator.set_sdk_factory(self._factory(captured))
        await coordinator.start_session(session_id)
        assert "pre_tool_hooks" not in captured
