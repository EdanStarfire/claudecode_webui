"""Tests for session_manager module."""

import asyncio
import json
import subprocess
import tempfile
import uuid
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest

from backend.models.minion_template import MinionTemplate
from backend.session_config import SessionConfig
from backend.session_manager import SessionInfo, SessionManager, SessionState


@pytest.fixture
async def temp_session_manager():
    """Create a temporary session manager for testing."""
    with tempfile.TemporaryDirectory() as temp_dir:
        manager = SessionManager(Path(temp_dir))
        await manager.initialize()
        yield manager


@pytest.fixture
def sample_session_config():
    """Sample session configuration for testing."""
    return SessionConfig(
        working_directory="/test/project",
        permission_mode="acceptEdits",
        system_prompt="Test system prompt",
        allowed_tools=["bash", "edit", "read"],
        model="claude-3-sonnet-20241022",
    )


class TestSessionInfo:
    """Test SessionInfo dataclass."""

    def test_session_info_creation(self):
        """Test SessionInfo creation and default values."""
        session_id = "test-session-123"
        now = datetime.now(UTC)

        info = SessionInfo(
            session_id=session_id,
            state=SessionState.CREATED,
            created_at=now,
            updated_at=now
        )

        assert info.session_id == session_id
        assert info.state == SessionState.CREATED
        assert info.created_at == now
        assert info.updated_at == now
        assert info.working_directory is None
        assert info.current_permission_mode == "acceptEdits"
        assert info.config == {}  # CONFIG_FIELDS live in config dict, not flat

    def test_session_info_to_dict(self):
        """Test SessionInfo to_dict conversion."""
        session_id = "test-session-123"
        now = datetime.now(UTC)

        info = SessionInfo(
            session_id=session_id,
            state=SessionState.ACTIVE,
            created_at=now,
            updated_at=now,
            working_directory="/test/path"
        )

        data = info.to_dict()

        assert data["session_id"] == session_id
        assert data["state"] == "active"
        assert data["created_at"] == now.isoformat()
        assert data["updated_at"] == now.isoformat()
        assert data["working_directory"] == "/test/path"

    def test_session_info_from_dict(self):
        """Test SessionInfo from_dict creation."""
        session_id = "test-session-123"
        now = datetime.now(UTC)

        data = {
            "session_id": session_id,
            "state": "active",
            "created_at": now.isoformat(),
            "updated_at": now.isoformat(),
            "working_directory": "/test/path",
            "current_permission_mode": "acceptEdits",
            "error_message": None,
            "config": {"allowed_tools": ["bash", "edit"], "model": "claude-3-sonnet-20241022"},
        }

        info = SessionInfo.from_dict(data)

        assert info.session_id == session_id
        assert info.state == SessionState.ACTIVE
        assert info.created_at == now
        assert info.updated_at == now
        assert info.working_directory == "/test/path"
        assert info.config.get("allowed_tools") == ["bash", "edit"]

    def test_bare_mode_persists(self):
        """Test bare_mode=True round-trips through config → to_dict → from_dict."""
        now = datetime.now(UTC)
        info = SessionInfo(
            session_id="test-bare-123",
            state=SessionState.CREATED,
            created_at=now,
            updated_at=now,
            config={"bare_mode": True},
        )
        restored = SessionInfo.from_dict(info.to_dict())
        assert restored.config.get("bare_mode") is True

    def test_bare_mode_default_false(self):
        """Test bare_mode absent from config dict defaults to None/False."""
        now = datetime.now(UTC)
        data = {
            "session_id": "test-bare-456",
            "state": "created",
            "created_at": now.isoformat(),
            "updated_at": now.isoformat(),
        }
        info = SessionInfo.from_dict(data)
        assert info.config.get("bare_mode", False) is False

    # --- Issue #1059: template_id / session_overrides schema tests ---

    def test_session_info_template_id_default(self):
        """template_id defaults to None when not provided."""
        now = datetime.now(UTC)
        info = SessionInfo(
            session_id="test-tmpl-default",
            state=SessionState.CREATED,
            created_at=now,
            updated_at=now,
        )
        assert info.template_id is None

    def test_session_info_config_default(self):
        """config defaults to {} when not provided."""
        now = datetime.now(UTC)
        info = SessionInfo(
            session_id="test-config-default",
            state=SessionState.CREATED,
            created_at=now,
            updated_at=now,
        )
        assert info.config == {}

    def test_session_info_to_dict_template_fields(self):
        """to_dict includes template_id and config."""
        now = datetime.now(UTC)
        info = SessionInfo(
            session_id="test-tmpl-dict",
            state=SessionState.CREATED,
            created_at=now,
            updated_at=now,
            template_id="tmpl-1",
            config={"model": "opus"},
        )
        data = info.to_dict()
        assert data["template_id"] == "tmpl-1"
        assert data["config"]["model"] == "opus"

    def test_session_info_from_dict_backward_compat(self):
        """from_dict with missing template fields defaults to None / {}."""
        now = datetime.now(UTC)
        data = {
            "session_id": "test-backward-compat",
            "state": "created",
            "created_at": now.isoformat(),
            "updated_at": now.isoformat(),
        }
        info = SessionInfo.from_dict(data)
        assert info.template_id is None
        assert info.config == {}

    def test_session_info_from_dict_with_template_fields(self):
        """from_dict preserves explicit template_id and config."""
        now = datetime.now(UTC)
        data = {
            "session_id": "test-from-dict-tmpl",
            "state": "created",
            "created_at": now.isoformat(),
            "updated_at": now.isoformat(),
            "template_id": "tmpl-42",
            "config": {"effort": "high"},
        }
        info = SessionInfo.from_dict(data)
        assert info.template_id == "tmpl-42"
        assert info.config.get("effort") == "high"

    def test_session_info_round_trip_template_fields(self):
        """to_dict() → from_dict() round-trip preserves template_id and config."""
        now = datetime.now(UTC)
        info = SessionInfo(
            session_id="test-round-trip",
            state=SessionState.CREATED,
            created_at=now,
            updated_at=now,
            template_id="tmpl-rt",
            config={"model": "haiku", "thinking_mode": "adaptive"},
        )
        restored = SessionInfo.from_dict(info.to_dict())
        assert restored.template_id == "tmpl-rt"
        assert restored.config == {"model": "haiku", "thinking_mode": "adaptive"}

    # --- Issue #1779: last_timestamp_injection_date round trip ---

    def test_last_timestamp_injection_date_default_none(self):
        now = datetime.now(UTC)
        info = SessionInfo(
            session_id="test-tsinj-default",
            state=SessionState.CREATED,
            created_at=now,
            updated_at=now,
        )
        assert info.last_timestamp_injection_date is None

    def test_last_timestamp_injection_date_round_trip(self):
        now = datetime.now(UTC)
        info = SessionInfo(
            session_id="test-tsinj-rt",
            state=SessionState.CREATED,
            created_at=now,
            updated_at=now,
            last_timestamp_injection_date="2026-08-18",
        )
        data = info.to_dict()
        assert data["last_timestamp_injection_date"] == "2026-08-18"
        restored = SessionInfo.from_dict(data)
        assert restored.last_timestamp_injection_date == "2026-08-18"

    def test_last_timestamp_injection_date_backward_compat(self):
        """Old state.json fixtures missing the field default to None instead of KeyError."""
        now = datetime.now(UTC)
        data = {
            "session_id": "test-tsinj-old-fixture",
            "state": "created",
            "created_at": now.isoformat(),
            "updated_at": now.isoformat(),
        }
        info = SessionInfo.from_dict(data)
        assert info.last_timestamp_injection_date is None

    # --- Issue #1902: structured ResultError fields round trip / backward compat ---

    def test_result_error_fields_default_none(self):
        now = datetime.now(UTC)
        info = SessionInfo(
            session_id="test-resulterr-default",
            state=SessionState.CREATED,
            created_at=now,
            updated_at=now,
        )
        assert info.error_subtype is None
        assert info.error_terminal_reason is None
        assert info.error_api_error_status is None
        assert info.error_list is None

    def test_result_error_fields_round_trip(self):
        now = datetime.now(UTC)
        info = SessionInfo(
            session_id="test-resulterr-rt",
            state=SessionState.CREATED,
            created_at=now,
            updated_at=now,
            error_subtype="error_max_turns",
            error_terminal_reason="max_turns",
            error_api_error_status=529,
            error_list=["max turns exceeded"],
        )
        data = info.to_dict()
        assert data["error_subtype"] == "error_max_turns"
        assert data["error_terminal_reason"] == "max_turns"
        assert data["error_api_error_status"] == 529
        assert data["error_list"] == ["max turns exceeded"]

        restored = SessionInfo.from_dict(data)
        assert restored.error_subtype == "error_max_turns"
        assert restored.error_terminal_reason == "max_turns"
        assert restored.error_api_error_status == 529
        assert restored.error_list == ["max turns exceeded"]

    def test_result_error_fields_backward_compat_old_state_json(self):
        """An old state.json written before issue #1902 (missing these keys entirely)
        must deserialize without error, defaulting the new fields to None."""
        now = datetime.now(UTC)
        data = {
            "session_id": "test-resulterr-old-fixture",
            "state": "error",
            "created_at": now.isoformat(),
            "updated_at": now.isoformat(),
            "error_message": "Claude Code command failed",
        }
        info = SessionInfo.from_dict(data)
        assert info.error_message == "Claude Code command failed"
        assert info.error_subtype is None
        assert info.error_terminal_reason is None
        assert info.error_api_error_status is None
        assert info.error_list is None


class TestSessionManager:
    """Test SessionManager functionality."""

    @pytest.mark.asyncio
    async def test_initialization(self, temp_session_manager):
        """Test session manager initialization."""
        manager = temp_session_manager

        # Check that data directories were created
        assert manager.data_dir.exists()
        assert manager.sessions_dir.exists()
        assert isinstance(manager._active_sessions, dict)
        assert isinstance(manager._session_locks, dict)

    @pytest.mark.asyncio
    async def test_create_session_basic(self, temp_session_manager, sample_session_config):
        """Test basic session creation."""
        manager = temp_session_manager

        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=sample_session_config)

        assert session_id is not None
        assert len(session_id) > 0
        assert session_id in manager._active_sessions

        session_info = manager._active_sessions[session_id]
        assert session_info.session_id == session_id
        assert session_info.state == SessionState.CREATED
        assert session_info.working_directory == sample_session_config.working_directory
        assert session_info.current_permission_mode == sample_session_config.permission_mode

        # Check that session directory and state file were created
        session_dir = manager.sessions_dir / session_id
        assert session_dir.exists()

        state_file = session_dir / "state.json"
        assert state_file.exists()

    @pytest.mark.asyncio
    async def test_create_session_with_defaults(self, temp_session_manager):
        """Test session creation with default values."""
        manager = temp_session_manager

        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=SessionConfig())

        session_info = manager._active_sessions[session_id]
        assert session_info.current_permission_mode == "acceptEdits"
        # CONFIG_FIELDS live in session.config, not as flat attributes
        assert session_info.config.get("allowed_tools") is None
        assert session_info.config.get("model") is None

    @pytest.mark.asyncio
    async def test_start_session(self, temp_session_manager, sample_session_config):
        """Test session start functionality."""
        manager = temp_session_manager

        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=sample_session_config)
        success = await manager.start_session(session_id)

        assert success is True

        session_info = manager._active_sessions[session_id]
        # State is STARTING immediately after start_session() - transitions to ACTIVE when SDK actually starts
        assert session_info.state == SessionState.STARTING

    @pytest.mark.asyncio
    async def test_start_nonexistent_session(self, temp_session_manager):
        """Test starting a non-existent session."""
        manager = temp_session_manager

        success = await manager.start_session("nonexistent-session")
        assert success is False

    @pytest.mark.asyncio
    async def test_pause_session(self, temp_session_manager, sample_session_config):
        """Test session pause functionality (internal use for permission prompts)."""
        manager = temp_session_manager

        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=sample_session_config)
        await manager.start_session(session_id)

        # Manually transition to ACTIVE state to simulate SDK fully started
        await manager._update_session_state(session_id, SessionState.ACTIVE)

        success = await manager.pause_session(session_id)

        assert success is True

        session_info = manager._active_sessions[session_id]
        assert session_info.state == SessionState.PAUSED

    @pytest.mark.asyncio
    async def test_pause_invalid_state(self, temp_session_manager, sample_session_config):
        """Test pausing session in invalid state."""
        manager = temp_session_manager

        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=sample_session_config)
        # Try to pause without starting
        success = await manager.pause_session(session_id)

        assert success is False

    @pytest.mark.asyncio
    async def test_terminate_session(self, temp_session_manager, sample_session_config):
        """Test session termination."""
        manager = temp_session_manager

        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=sample_session_config)
        await manager.start_session(session_id)
        success = await manager.terminate_session(session_id)

        assert success is True

        session_info = manager._active_sessions[session_id]
        assert session_info.state == SessionState.TERMINATED

    @pytest.mark.asyncio
    async def test_terminate_session_sets_disposed_at(self, temp_session_manager, sample_session_config):
        """Issue #2259 AC4: disposed_at is stamped on the TERMINATED transition
        so the hierarchy view can show "Disposed Xm ago" activity."""
        manager = temp_session_manager

        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=sample_session_config)
        session_info = manager._active_sessions[session_id]
        assert session_info.disposed_at is None

        await manager.start_session(session_id)
        assert session_info.disposed_at is None

        await manager.terminate_session(session_id)
        assert session_info.disposed_at is not None
        assert session_info.disposed_at == session_info.updated_at

    @pytest.mark.asyncio
    async def test_disposed_at_clears_on_transition_away_from_terminated(
        self, temp_session_manager, sample_session_config
    ):
        """disposed_at tracks "is currently disposed", not "was ever disposed" —
        a session reactivated after TERMINATED (restart_session()/reset_session()
        route back through TERMINATED before reactivating) must not keep showing
        a stale "Disposed" fallback in the hierarchy view."""
        manager = temp_session_manager

        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=sample_session_config)
        await manager.start_session(session_id)
        await manager.terminate_session(session_id)

        session_info = manager._active_sessions[session_id]
        assert session_info.disposed_at is not None

        await manager._update_session_state(session_id, SessionState.ACTIVE)
        assert session_info.disposed_at is None

    @pytest.mark.asyncio
    async def test_pause_session_leaves_disposed_at_none(self, temp_session_manager, sample_session_config):
        """disposed_at must only be set by a TERMINATED transition, not any
        other state change."""
        manager = temp_session_manager

        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=sample_session_config)
        await manager.start_session(session_id)
        # Manually transition to ACTIVE state to simulate SDK fully started
        await manager._update_session_state(session_id, SessionState.ACTIVE)
        success = await manager.pause_session(session_id)
        assert success is True

        session_info = manager._active_sessions[session_id]
        assert session_info.state == SessionState.PAUSED
        assert session_info.disposed_at is None

    @pytest.mark.asyncio
    async def test_get_session_info(self, temp_session_manager, sample_session_config):
        """Test getting session information."""
        manager = temp_session_manager

        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=sample_session_config)
        session_info = await manager.get_session_info(session_id)

        assert session_info is not None
        assert session_info.session_id == session_id
        assert session_info.state == SessionState.CREATED

    @pytest.mark.asyncio
    async def test_get_nonexistent_session_info(self, temp_session_manager):
        """Test getting info for non-existent session."""
        manager = temp_session_manager

        session_info = await manager.get_session_info("nonexistent")
        assert session_info is None

    @pytest.mark.asyncio
    async def test_list_sessions(self, temp_session_manager, sample_session_config):
        """Test listing all sessions."""
        manager = temp_session_manager

        # Create multiple sessions
        session_id_1 = str(uuid.uuid4())
        await manager.create_session(session_id_1, config=sample_session_config)
        session_id_2 = str(uuid.uuid4())
        await manager.create_session(session_id_2, config=sample_session_config)

        sessions = await manager.list_sessions()

        assert len(sessions) == 2
        session_ids = [s.session_id for s in sessions]
        assert session_id_1 in session_ids
        assert session_id_2 in session_ids

    @pytest.mark.asyncio
    async def test_get_session_directory(self, temp_session_manager, sample_session_config):
        """Test getting session directory path."""
        manager = temp_session_manager

        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=sample_session_config)
        session_dir = await manager.get_session_directory(session_id)

        assert session_dir is not None
        assert session_dir == manager.sessions_dir / session_id
        assert session_dir.exists()

    @pytest.mark.asyncio
    async def test_persistence_across_restarts(self, sample_session_config):
        """Test that sessions persist across manager restarts."""
        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)

            # Create first manager and session
            manager1 = SessionManager(temp_path)
            await manager1.initialize()

            session_id = str(uuid.uuid4())
            await manager1.create_session(session_id, config=sample_session_config)
            await manager1.start_session(session_id)

            # Create second manager (simulating restart)
            manager2 = SessionManager(temp_path)
            await manager2.initialize()

            # Check that session was loaded
            assert session_id in manager2._active_sessions
            session_info = manager2._active_sessions[session_id]
            assert session_info.session_id == session_id
            assert session_info.working_directory == sample_session_config.working_directory

    @pytest.mark.asyncio
    async def test_stale_in_progress_migration_status_resets_on_startup(
        self, sample_session_config
    ):
        """Issue #2084 (stage 3-D-prep, §1): a crash/restart while
        message_migration_status was left at "in_progress" (the now-deleted
        MessageMigrationService's claim/complete/quarantine methods are what used
        to set this historically) must not leave it stuck there forever — the
        startup self-heal resets it to None so a later open can start clean."""
        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)

            manager1 = SessionManager(temp_path)
            await manager1.initialize()
            session_id = str(uuid.uuid4())
            await manager1.create_session(session_id, config=sample_session_config)
            manager1._active_sessions[session_id].message_migration_status = {
                "state": "in_progress",
                "started_at": datetime.now(UTC).isoformat(),
                "completed_at": None,
                "error": None,
                "materialized_tool_calls": 0,
            }
            await manager1._persist_session_state(session_id)

            # Simulate a crash/restart: a fresh manager loads the same on-disk state.
            manager2 = SessionManager(temp_path)
            await manager2.initialize()

            reloaded = manager2._active_sessions[session_id]
            assert reloaded.message_migration_status is None

    @pytest.mark.asyncio
    async def test_non_in_progress_migration_status_untouched_on_startup(
        self, sample_session_config
    ):
        """Sanity check: "quarantined" and "completed" statuses must survive a
        restart unchanged — only "in_progress" is a crash orphan."""
        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)

            manager1 = SessionManager(temp_path)
            await manager1.initialize()
            session_id = str(uuid.uuid4())
            await manager1.create_session(session_id, config=sample_session_config)
            manager1._active_sessions[session_id].message_migration_status = {
                "state": "quarantined",
                "started_at": datetime.now(UTC).isoformat(),
                "completed_at": datetime.now(UTC).isoformat(),
                "error": "boom",
                "materialized_tool_calls": 0,
            }
            await manager1._persist_session_state(session_id)

            manager2 = SessionManager(temp_path)
            await manager2.initialize()

            reloaded = manager2._active_sessions[session_id]
            assert reloaded.message_migration_status["state"] == "quarantined"

    @pytest.mark.asyncio
    async def test_below_current_schema_version_fails_to_load_on_startup(
        self, sample_session_config, caplog
    ):
        """Issue #2125 (AC6): promoted from a warn-only early signal (issue #2109
        AC10) to enforced — a session below CURRENT_MESSAGE_SCHEMA_VERSION fails to
        load (raises LegacyMessageFormatError, caught by this loop's own per-session
        except) rather than loading normally with only a logged warning. Only this
        one session is skipped — the startup scan itself must not crash."""
        import logging

        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)

            manager1 = SessionManager(temp_path)
            await manager1.initialize()
            session_id = str(uuid.uuid4())
            await manager1.create_session(session_id, config=sample_session_config)
            manager1._active_sessions[session_id].message_schema_version = 0
            await manager1._persist_session_state(session_id)

            manager2 = SessionManager(temp_path)
            with caplog.at_level(logging.ERROR):
                await manager2.initialize()

            assert session_id not in manager2._active_sessions
            assert any(
                session_id in record.message and "message_schema_version" in record.message
                for record in caplog.records
            )

    @pytest.mark.asyncio
    async def test_current_schema_version_no_warning_on_startup(
        self, sample_session_config, caplog
    ):
        """Sanity check: a session already at CURRENT_MESSAGE_SCHEMA_VERSION logs
        nothing (issue #2109 AC10)."""
        import logging

        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)

            manager1 = SessionManager(temp_path)
            await manager1.initialize()
            session_id = str(uuid.uuid4())
            await manager1.create_session(session_id, config=sample_session_config)

            manager2 = SessionManager(temp_path)
            with caplog.at_level(logging.WARNING):
                await manager2.initialize()

            assert not any(
                session_id in record.message and "message_schema_version" in record.message
                for record in caplog.records
            )

    @pytest.mark.asyncio
    async def test_sessions_reset_from_runnable_states_surfaced_for_tool_repair_scan(
        self, sample_session_config
    ):
        """Issue #2111: a session reset from ACTIVE/STARTING (RUNNABLE_STATES) on
        startup — i.e. one that was live when whatever stopped the process
        happened — must be surfaced via get_sessions_needing_tool_repair_scan()
        so SessionCoordinator knows to scan it for crash-orphaned tool calls."""
        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)

            manager1 = SessionManager(temp_path)
            await manager1.initialize()
            session_id = str(uuid.uuid4())
            await manager1.create_session(session_id, config=sample_session_config)
            manager1._active_sessions[session_id].state = SessionState.ACTIVE
            await manager1._persist_session_state(session_id)

            manager2 = SessionManager(temp_path)
            await manager2.initialize()

            assert manager2.get_sessions_needing_tool_repair_scan() == [session_id]
            assert manager2._active_sessions[session_id].state == SessionState.CREATED

    @pytest.mark.asyncio
    async def test_sessions_reset_from_paused_surfaced_for_tool_repair_scan(
        self, sample_session_config
    ):
        """Issue #2111/#2159: a PAUSED session (awaiting a permission response) at
        boot must be surfaced for the tool-repair scan — it was live when the
        process stopped too — but issue #2159 (UC3) fixes the state itself to stay
        PAUSED rather than being force-rewritten to TERMINATED. The old
        force-rewrite made scheduler_service's own PAUSED-recovery branch (#1918)
        dead code, since by the time it ran this had already clobbered the state."""
        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)

            manager1 = SessionManager(temp_path)
            await manager1.initialize()
            session_id = str(uuid.uuid4())
            await manager1.create_session(session_id, config=sample_session_config)
            manager1._active_sessions[session_id].state = SessionState.PAUSED
            await manager1._persist_session_state(session_id)

            manager2 = SessionManager(temp_path)
            await manager2.initialize()

            assert manager2.get_sessions_needing_tool_repair_scan() == [session_id]
            assert manager2._active_sessions[session_id].state == SessionState.PAUSED

    @pytest.mark.asyncio
    async def test_untouched_session_excluded_from_tool_repair_scan(
        self, sample_session_config
    ):
        """Sanity check: a session already CREATED (never reset this boot) must not
        be surfaced — bounds the #2111 repair scan to sessions that could plausibly
        have an open tool call."""
        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)

            manager1 = SessionManager(temp_path)
            await manager1.initialize()
            session_id = str(uuid.uuid4())
            await manager1.create_session(session_id, config=sample_session_config)
            assert manager1._active_sessions[session_id].state == SessionState.CREATED

            manager2 = SessionManager(temp_path)
            await manager2.initialize()

            assert manager2.get_sessions_needing_tool_repair_scan() == []

    @pytest.mark.asyncio
    async def test_session_already_in_error_surfaced_for_tool_repair_scan(
        self, sample_session_config
    ):
        """Issue #2111: ERROR is reachable only via the critical-error callback path
        while the process was live, and that path's mark_session_tools_interrupted()
        cleanup write is fire-and-forget — it may not have landed before a
        subsequent crash. Unlike RUNNABLE_STATES/PAUSED, _load_existing_sessions()
        never resets ERROR (it stays ERROR), so it must be surfaced by a dedicated
        check, not the state_changed reset branches."""
        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)

            manager1 = SessionManager(temp_path)
            await manager1.initialize()
            session_id = str(uuid.uuid4())
            await manager1.create_session(session_id, config=sample_session_config)
            manager1._active_sessions[session_id].state = SessionState.ERROR
            await manager1._persist_session_state(session_id)

            manager2 = SessionManager(temp_path)
            await manager2.initialize()

            assert manager2.get_sessions_needing_tool_repair_scan() == [session_id]
            assert manager2._active_sessions[session_id].state == SessionState.ERROR

    @pytest.mark.asyncio
    async def test_concurrent_session_operations(self, temp_session_manager, sample_session_config):
        """Test concurrent session operations."""
        manager = temp_session_manager

        # Create session
        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=sample_session_config)

        # Run concurrent operations
        tasks = [
            manager.start_session(session_id),
            manager.get_session_info(session_id),
            manager.list_sessions()
        ]

        results = await asyncio.gather(*tasks, return_exceptions=True)

        # Check that no exceptions occurred
        for result in results:
            assert not isinstance(result, Exception)

    @pytest.mark.asyncio
    async def test_invalid_state_transitions(self, temp_session_manager, sample_session_config):
        """Test invalid state transitions are handled properly."""
        manager = temp_session_manager

        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=sample_session_config)

        # Try to pause without starting — should fail gracefully
        success = await manager.pause_session(session_id)
        assert success is False

        session_info = manager._active_sessions[session_id]
        assert session_info.state == SessionState.CREATED  # State unchanged

    @pytest.mark.asyncio
    async def test_session_state_persistence(self, temp_session_manager, sample_session_config):
        """Test that session state changes are persisted."""
        manager = temp_session_manager

        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=sample_session_config)
        session_dir = manager.sessions_dir / session_id
        state_file = session_dir / "state.json"

        # Start session and check persistence
        await manager.start_session(session_id)

        with open(state_file) as f:
            state_data = json.load(f)

        # State is persisted as 'starting' immediately after start_session()
        assert state_data["state"] == "starting"


# --- Issue #1059 Phase 2 / Issue #1230: Config dict update tests ---


def _make_template(template_id: str = "tmpl-001", permission_mode: str = "acceptEdits", **kwargs) -> MinionTemplate:
    """Build a test MinionTemplate. CONFIG_FIELDS go into config dict."""
    from backend.session_config import CONFIG_FIELDS as _CF
    config = {"permission_mode": permission_mode}
    config.update({k: v for k, v in kwargs.items() if k in _CF})
    identity = {k: v for k, v in kwargs.items() if k not in _CF}
    return MinionTemplate(template_id=template_id, name="Test Template", config=config, **identity)


def _make_template_manager(template: MinionTemplate | None) -> AsyncMock:
    tm = AsyncMock()
    tm.get_template = AsyncMock(return_value=template)
    return tm


@pytest.mark.asyncio
class TestConfigDictUpdates:
    """Tests for config dict write behavior in update_session/update_permission_mode (issue #1230)."""

    async def test_config_field_update_writes_to_config_dict(self, temp_session_manager):
        """update_session with a CONFIG_FIELD writes to session.config."""
        manager = temp_session_manager
        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=SessionConfig())

        await manager.update_session(session_id, model="claude-opus-4-5")

        session = await manager.get_session_info(session_id)
        assert session.config.get("model") == "claude-opus-4-5"

    async def test_non_config_field_not_written_to_config(self, temp_session_manager):
        """update_session with a non-CONFIG_FIELD (e.g. queue_paused) does NOT write to config."""
        manager = temp_session_manager
        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=SessionConfig())

        await manager.update_session(session_id, queue_paused=True)

        session = await manager.get_session_info(session_id)
        assert "queue_paused" not in session.config
        assert session.queue_paused is True

    async def test_update_permission_mode_writes_to_config_and_flat(self, temp_session_manager):
        """update_permission_mode writes to both config['permission_mode'] and current_permission_mode."""
        manager = temp_session_manager
        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=SessionConfig())

        await manager.update_permission_mode(session_id, "bypassPermissions")

        session = await manager.get_session_info(session_id)
        assert session.config.get("permission_mode") == "bypassPermissions"
        assert session.current_permission_mode == "bypassPermissions"

    async def test_update_model_writes_to_config_and_flat(self, temp_session_manager):
        """update_model writes to both config['model'] and current_model (issue #1673)."""
        manager = temp_session_manager
        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=SessionConfig())

        result = await manager.update_model(session_id, "opus")

        assert result is True
        session = await manager.get_session_info(session_id)
        assert session.config.get("model") == "opus"
        assert session.current_model == "opus"

    async def test_update_model_accepts_arbitrary_model(self, temp_session_manager):
        """update_model accepts (trimmed) arbitrary model strings, not just the 4 aliases."""
        manager = temp_session_manager
        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=SessionConfig())

        result = await manager.update_model(session_id, "  not-a-real-model  ")

        assert result is True
        session = await manager.get_session_info(session_id)
        assert session.config.get("model") == "not-a-real-model"
        assert session.current_model == "not-a-real-model"

    async def test_update_model_rejects_empty_model(self, temp_session_manager):
        """update_model returns False and does not persist an empty/whitespace-only model."""
        manager = temp_session_manager
        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=SessionConfig())

        result = await manager.update_model(session_id, "   ")

        assert result is False
        session = await manager.get_session_info(session_id)
        assert session.current_model is None

    async def test_update_session_multiple_config_fields(self, temp_session_manager):
        """update_session writes multiple CONFIG_FIELDS to config dict."""
        manager = temp_session_manager
        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=SessionConfig())

        await manager.update_session(session_id, model="claude-opus-4-5", sandbox_enabled=True)

        session = await manager.get_session_info(session_id)
        assert session.config.get("model") == "claude-opus-4-5"
        assert session.config.get("sandbox_enabled") is True

    async def test_update_queue_config_merges_persists_and_notifies(self, temp_session_manager):
        """update_queue_config merges into session.queue_config (not config), persists, and notifies.

        Issue #2189 PR 8: this is a rewrite (not a verbatim move) of the coordinator's old
        read-via-get_session_info-then-generic-update_session body, matching the sibling
        update_X methods' lock/persist/notify shape instead. Confirms behavior equivalence.
        """
        manager = temp_session_manager
        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=SessionConfig())

        metadata_changes = []

        async def _capture_change(sid):
            metadata_changes.append(sid)

        manager.add_metadata_change_callback(_capture_change)

        result = await manager.update_queue_config(session_id, {"max_queue_size": 50})
        assert result is True

        session = await manager.get_session_info(session_id)
        assert session.queue_config == {"max_queue_size": 50}
        assert "queue_config" not in session.config  # not a CONFIG_FIELD

        # Merge semantics (not replace): a second call merges onto the existing dict
        result2 = await manager.update_queue_config(session_id, {"min_wait_seconds": 5})
        assert result2 is True
        session = await manager.get_session_info(session_id)
        assert session.queue_config == {"max_queue_size": 50, "min_wait_seconds": 5}

        # Persisted shape survives reload
        data_dir = manager.sessions_dir.parent
        manager2 = SessionManager(data_dir)
        await manager2.initialize()
        reloaded = await manager2.get_session_info(session_id)
        assert reloaded.queue_config == {"max_queue_size": 50, "min_wait_seconds": 5}

        # Notification fired for both calls
        assert metadata_changes.count(session_id) == 2

    async def test_update_queue_config_missing_session_returns_false(self, temp_session_manager):
        manager = temp_session_manager
        result = await manager.update_queue_config("nonexistent-session-id", {"max_queue_size": 50})
        assert result is False


# --- Issue #1059 / #1230: Session config storage tests ---


@pytest.mark.asyncio
class TestSessionConfigStorage:
    """Tests for issue #1230 — CONFIG_FIELDS stored in session.config dict."""

    @pytest.fixture
    def config_with_template(self):
        return SessionConfig(
            working_directory="/test/project",
            permission_mode="acceptEdits",
            system_prompt="Stored in config dict",
            allowed_tools=["bash", "edit"],
            model="claude-opus-4-5",
            template_id="tmpl-test-001",
        )

    @pytest.fixture
    def config_without_template(self):
        return SessionConfig(
            working_directory="/test/project",
            permission_mode="acceptEdits",
            system_prompt="Stored in config dict",
            allowed_tools=["bash", "edit"],
            model="claude-opus-4-5",
        )

    async def test_config_fields_stored_in_config_dict(
        self, temp_session_manager, config_with_template
    ):
        """CONFIG_FIELDS from SessionConfig are stored in session.config dict (not flat)."""
        manager = temp_session_manager
        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=config_with_template)
        session = await manager.get_session_info(session_id)

        assert session.template_id == "tmpl-test-001"
        # CONFIG_FIELDS are in session.config
        assert session.config.get("model") == "claude-opus-4-5"
        assert session.config.get("system_prompt") == "Stored in config dict"
        assert session.config.get("allowed_tools") == ["bash", "edit"]

    async def test_session_state_fields_remain_flat(
        self, temp_session_manager, config_with_template
    ):
        """Non-CONFIG_FIELDS (runtime state) remain as flat attributes."""
        manager = temp_session_manager
        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=config_with_template)
        session = await manager.get_session_info(session_id)

        # Runtime-state fields stay flat
        assert session.current_permission_mode == "acceptEdits"
        assert session.initial_permission_mode == "acceptEdits"
        assert session.working_directory == "/test/project"
        assert session.template_id == "tmpl-test-001"

    async def test_config_fields_stored_without_template(
        self, temp_session_manager, config_without_template
    ):
        """Non-template sessions also store CONFIG_FIELDS in config dict."""
        manager = temp_session_manager
        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=config_without_template)
        session = await manager.get_session_info(session_id)

        assert session.template_id is None
        assert session.config.get("model") == "claude-opus-4-5"
        assert session.config.get("system_prompt") == "Stored in config dict"
        assert session.config.get("allowed_tools") == ["bash", "edit"]

    async def test_update_session_writes_config_field_to_config_dict(
        self, temp_session_manager
    ):
        """update_session() writes CONFIG_FIELDS into session.config."""
        manager = temp_session_manager
        config = SessionConfig(template_id="tmpl-x")
        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=config)

        await manager.update_session(session_id, model="claude-opus-4-5")

        session = await manager.get_session_info(session_id)
        assert session.config.get("model") == "claude-opus-4-5"

    async def test_update_session_non_config_field_stays_flat(
        self, temp_session_manager
    ):
        """update_session() for non-CONFIG_FIELD sets flat attribute, not config dict."""
        manager = temp_session_manager
        config = SessionConfig()
        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=config)

        await manager.update_session(session_id, queue_paused=True)

        session = await manager.get_session_info(session_id)
        assert session.queue_paused is True
        assert "queue_paused" not in session.config


# --- Issue #1230: Session migration tests ---


class TestMigrateSessionToConfigDict:
    """Test _migrate_session_to_config_dict — pre-1230 flat fields → config dict."""

    def test_template_linked_session_overrides_promoted_flat_fields_dropped(self):
        """Template-linked session: session_overrides promoted; flat CONFIG_FIELDS dropped."""
        from backend.session_manager import _migrate_session_to_config_dict

        raw = {
            "session_id": "sess-001",
            "template_id": "tmpl-abc",
            "name": "Worker",
            "state": "active",
            "created_at": "2024-01-01T00:00:00+00:00",
            "updated_at": "2024-01-01T00:00:00+00:00",
            # Stale flat CONFIG_FIELDS (should be dropped, not promoted)
            "permission_mode": "acceptEdits",
            "model": "claude-sonnet-4-20250514",
            # session_overrides are the real user intent (should be promoted)
            "session_overrides": {
                "model": "claude-opus-4-7",
                "bare_mode": True,
            },
        }

        migrated, changed = _migrate_session_to_config_dict(raw)

        assert changed is True
        config = migrated["config"]
        # session_overrides promoted
        assert config["model"] == "claude-opus-4-7"
        assert config["bare_mode"] is True
        # Stale flat fields NOT promoted (template-linked)
        assert "permission_mode" not in config
        # Flat keys removed from top level
        assert "permission_mode" not in migrated
        assert "session_overrides" not in migrated

    def test_non_template_session_non_default_flat_fields_promoted(self):
        """Non-template session: non-default flat CONFIG_FIELDS are promoted."""
        from backend.session_manager import _migrate_session_to_config_dict

        raw = {
            "session_id": "sess-002",
            "name": "Standalone",
            "state": "active",
            "created_at": "2024-01-01T00:00:00+00:00",
            "updated_at": "2024-01-01T00:00:00+00:00",
            "permission_mode": "bypassPermissions",  # non-default — promote
            "docker_enabled": True,                 # non-default — promote
            "history_distillation_enabled": True,   # default — drop
        }

        migrated, changed = _migrate_session_to_config_dict(raw)

        assert changed is True
        config = migrated["config"]
        assert config["permission_mode"] == "bypassPermissions"
        assert config["docker_enabled"] is True
        # Default value dropped
        assert "history_distillation_enabled" not in config

    def test_idempotent_when_config_already_present(self):
        """Migration is a no-op when 'config' key already exists."""
        from backend.session_manager import _migrate_session_to_config_dict

        raw = {
            "session_id": "sess-003",
            "config": {"permission_mode": "acceptEdits"},
            "created_at": "2024-01-01T00:00:00+00:00",
            "updated_at": "2024-01-01T00:00:00+00:00",
        }

        migrated, changed = _migrate_session_to_config_dict(raw)

        assert changed is False
        assert migrated is raw  # Same object returned unchanged

    @pytest.mark.asyncio
    async def test_orphan_key_in_config_does_not_fail_resolution(self):
        """Config dict with an unknown/removed field does not cause AttributeError at resolution.

        At resolution time, CONFIG_FIELDS filter silently drops orphan keys.
        """
        from backend.config_resolution import resolve_effective_config

        now = datetime(2024, 1, 1, tzinfo=__import__("datetime").timezone.utc)
        session = SessionInfo(
            session_id="sess-orphan",
            state=SessionState.CREATED,
            created_at=now,
            updated_at=now,
            config={
                "permission_mode": "acceptEdits",
                "removed_field_from_future_version": "some_value",
            },
        )

        result = await resolve_effective_config(session, template_manager=None)
        assert result.permission_mode == "acceptEdits"
        # Orphan key not in effective config
        assert not hasattr(result, "removed_field_from_future_version")


# ---------------------------------------------------------------------------
# Issue #1530: upsert_link tests
# ---------------------------------------------------------------------------

class TestUpsertLink:
    @pytest.mark.asyncio
    async def test_issue_1530_upsert_link_appends_new(
        self, temp_session_manager, sample_session_config
    ):
        """A new label is appended to session.links."""
        manager = temp_session_manager
        sid = str(uuid.uuid4())
        await manager.create_session(sid, config=sample_session_config)

        entry = await manager.upsert_link(sid, "GH Issue", "https://github.com/issues/1")
        assert entry["label"] == "GH Issue"
        assert entry["url"] == "https://github.com/issues/1"
        assert "registered_at" in entry

        session = await manager.get_session_info(sid)
        assert len(session.links) == 1
        assert session.links[0]["label"] == "GH Issue"

    @pytest.mark.asyncio
    async def test_issue_1530_upsert_link_updates_existing_label(
        self, temp_session_manager, sample_session_config
    ):
        """Re-registering the same label updates URL in-place (no duplicate)."""
        manager = temp_session_manager
        sid = str(uuid.uuid4())
        await manager.create_session(sid, config=sample_session_config)

        await manager.upsert_link(sid, "Dashboard", "https://v1.example.com")
        await manager.upsert_link(sid, "Dashboard", "https://v2.example.com")

        session = await manager.get_session_info(sid)
        assert len(session.links) == 1
        assert session.links[0]["url"] == "https://v2.example.com"

    @pytest.mark.asyncio
    async def test_issue_1530_upsert_link_persists_across_reload(
        self, sample_session_config
    ):
        """Links written to state.json survive a SessionManager reload."""
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            manager1 = SessionManager(data_dir)
            await manager1.initialize()

            sid = str(uuid.uuid4())
            await manager1.create_session(sid, config=sample_session_config)
            await manager1.upsert_link(sid, "Docs", "https://docs.example.com")

            # Reload from disk
            manager2 = SessionManager(data_dir)
            await manager2.initialize()

            session = await manager2.get_session_info(sid)
            assert len(session.links) == 1
            assert session.links[0]["label"] == "Docs"
            assert session.links[0]["url"] == "https://docs.example.com"

    @pytest.mark.asyncio
    async def test_issue_1530_upsert_link_concurrent_no_dup(
        self, temp_session_manager, sample_session_config
    ):
        """Concurrent upserts of the same label produce exactly one entry (last writer wins)."""
        manager = temp_session_manager
        sid = str(uuid.uuid4())
        await manager.create_session(sid, config=sample_session_config)

        # Run two concurrent upserts with same label but different URLs
        await asyncio.gather(
            manager.upsert_link(sid, "Race", "https://url-a.example.com"),
            manager.upsert_link(sid, "Race", "https://url-b.example.com"),
        )

        session = await manager.get_session_info(sid)
        assert len(session.links) == 1, "Concurrent upsert must not create duplicates"

    @pytest.mark.asyncio
    async def test_issue_1530_upsert_link_raises_for_missing_session(
        self, temp_session_manager
    ):
        """upsert_link raises ValueError if session_id does not exist."""
        manager = temp_session_manager
        with pytest.raises(ValueError):
            await manager.upsert_link("nonexistent-id", "X", "https://example.com")

    @pytest.mark.asyncio
    async def test_issue_1530_links_default_empty_on_new_session(
        self, temp_session_manager, sample_session_config
    ):
        """A freshly created session has an empty links list."""
        manager = temp_session_manager
        sid = str(uuid.uuid4())
        await manager.create_session(sid, config=sample_session_config)
        session = await manager.get_session_info(sid)
        assert session.links == []

    def test_issue_1530_from_dict_backward_compat_no_links_key(self):
        """from_dict succeeds when the stored dict has no 'links' key (legacy data)."""
        now = datetime.now(UTC).isoformat()
        data = {
            "session_id": "abc",
            "state": "created",
            "created_at": now,
            "updated_at": now,
            "config": {},
        }
        info = SessionInfo.from_dict(data)
        assert info.links == []

    def test_issue_1530_to_dict_includes_links(self):
        """to_dict includes the links field."""
        now = datetime.now(UTC)
        links = [{"label": "X", "url": "https://x.example.com", "registered_at": now.isoformat()}]
        info = SessionInfo(
            session_id="abc",
            state=SessionState.CREATED,
            created_at=now,
            updated_at=now,
            links=links,
        )
        d = info.to_dict()
        assert d["links"] == links


# ---------------------------------------------------------------------------
# Issue #1597: mark_unread tests
# ---------------------------------------------------------------------------


class TestMarkUnread:
    """Tests for SessionManager.mark_unread() (issue #1597)."""

    @pytest.mark.asyncio
    async def test_mark_unread_clears_read_through_at(
        self, temp_session_manager, sample_session_config
    ):
        """Happy path: session with completion+viewed → mark_unread clears read_through_at."""
        manager = temp_session_manager
        sid = str(uuid.uuid4())
        await manager.create_session(sid, config=sample_session_config)

        # Record completion and viewed timestamps
        completion_ts = datetime.now(UTC)
        await manager.mark_completion(sid, completion_ts)
        await manager.mark_viewed(sid, 1)

        session = manager._active_sessions.get(sid)
        assert session.read_through_at is not None, "Expected read_through_at set after mark_viewed"

        # Issue #2159: mark_unread is a metadata-only update, not a SessionState
        # transition — it fires the metadata-change callback, not state-change.
        metadata_changes = []

        async def _capture_change(session_id):
            metadata_changes.append(session_id)

        manager.add_metadata_change_callback(_capture_change)

        result = await manager.mark_unread(sid)

        assert result is True
        session = manager._active_sessions.get(sid)
        assert session.read_through_at is None, "read_through_at must be None after mark_unread"

        # Confirm persisted to disk (reload and check)
        data_dir = manager.sessions_dir.parent
        manager2 = SessionManager(data_dir)
        await manager2.initialize()
        reloaded = await manager2.get_session_info(sid)
        assert reloaded.read_through_at is None, "read_through_at must persist as None"

        # Metadata-change broadcast fired
        assert sid in metadata_changes, "mark_unread must broadcast metadata change"

    @pytest.mark.asyncio
    async def test_mark_unread_no_completion_returns_false(
        self, temp_session_manager, sample_session_config
    ):
        """Session without any completion: mark_unread returns False, no write."""
        manager = temp_session_manager
        sid = str(uuid.uuid4())
        await manager.create_session(sid, config=sample_session_config)

        session = manager._active_sessions.get(sid)
        assert session.last_completion_at is None

        result = await manager.mark_unread(sid)

        assert result is False
        session = manager._active_sessions.get(sid)
        assert session.read_through_at is None  # unchanged (was already None)

    @pytest.mark.asyncio
    async def test_mark_unread_missing_session_returns_false(self, temp_session_manager):
        """Missing session: mark_unread returns False."""
        manager = temp_session_manager
        result = await manager.mark_unread("nonexistent-session-id")
        assert result is False


# ---------------------------------------------------------------------------
# Issue #1646: mark_read tests
# ---------------------------------------------------------------------------


class TestMarkRead:
    """Tests for SessionManager.mark_read() (issue #1646)."""

    @pytest.mark.asyncio
    async def test_mark_read_sets_viewed_to_completion(
        self, temp_session_manager, sample_session_config
    ):
        """Happy path: session with completion → mark_read sets read_through_at == last_completion_at."""
        manager = temp_session_manager
        sid = str(uuid.uuid4())
        await manager.create_session(sid, config=sample_session_config)

        completion_ts = datetime.now(UTC)
        await manager.mark_completion(sid, completion_ts)

        session = manager._active_sessions.get(sid)
        assert session.last_completion_at == completion_ts

        result = await manager.mark_read(sid)

        assert result is True
        session = manager._active_sessions.get(sid)
        assert session.read_through_at == completion_ts, "read_through_at must equal last_completion_at"

    @pytest.mark.asyncio
    async def test_mark_read_no_completion_returns_false(
        self, temp_session_manager, sample_session_config
    ):
        """Session without any completion: mark_read returns False, no write."""
        manager = temp_session_manager
        sid = str(uuid.uuid4())
        await manager.create_session(sid, config=sample_session_config)

        session = manager._active_sessions.get(sid)
        assert session.last_completion_at is None

        result = await manager.mark_read(sid)

        assert result is False
        session = manager._active_sessions.get(sid)
        assert session.read_through_at is None  # unchanged

    @pytest.mark.asyncio
    async def test_mark_read_missing_session_returns_false(self, temp_session_manager):
        """Missing session: mark_read returns False."""
        manager = temp_session_manager
        result = await manager.mark_read("nonexistent-session-id")
        assert result is False

    @pytest.mark.asyncio
    async def test_mark_read_persists_state_and_broadcasts(
        self, temp_session_manager, sample_session_config
    ):
        """mark_read must persist to disk and broadcast the metadata-change callback
        (issue #2159: it's a metadata-only update, not a SessionState transition)."""
        manager = temp_session_manager
        sid = str(uuid.uuid4())
        await manager.create_session(sid, config=sample_session_config)

        completion_ts = datetime.now(UTC)
        await manager.mark_completion(sid, completion_ts)

        metadata_changes = []

        async def _capture_change(session_id):
            metadata_changes.append(session_id)

        manager.add_metadata_change_callback(_capture_change)

        result = await manager.mark_read(sid)

        assert result is True
        assert sid in metadata_changes, "mark_read must broadcast metadata change"

        # Confirm persisted: reload and verify
        data_dir = manager.sessions_dir.parent
        manager2 = SessionManager(data_dir)
        await manager2.initialize()
        reloaded = await manager2.get_session_info(sid)
        assert reloaded.read_through_at == completion_ts, "read_through_at must persist"

    @pytest.mark.asyncio
    async def test_mark_read_is_idempotent(
        self, temp_session_manager, sample_session_config
    ):
        """Calling mark_read twice produces identical state."""
        manager = temp_session_manager
        sid = str(uuid.uuid4())
        await manager.create_session(sid, config=sample_session_config)

        completion_ts = datetime.now(UTC)
        await manager.mark_completion(sid, completion_ts)

        await manager.mark_read(sid)
        session_after_first = manager._active_sessions.get(sid)
        viewed_after_first = session_after_first.read_through_at

        await manager.mark_read(sid)
        session_after_second = manager._active_sessions.get(sid)
        assert session_after_second.read_through_at == viewed_after_first, "idempotent"


class TestIssue1942WindowsRmtreeFallbackDispatch:
    """delete_session()'s Windows rmtree fallback stays event-loop-safe (issue #1942)."""

    @pytest.mark.asyncio
    async def test_happy_path_never_dispatches_to_thread(
        self, temp_session_manager, sample_session_config
    ):
        """On the normal (non-failing) deletion path, the Windows fallback is dead weight."""
        manager = temp_session_manager
        sid = str(uuid.uuid4())
        await manager.create_session(sid, config=sample_session_config)

        with patch("backend.session_manager.asyncio.to_thread") as mock_to_thread:
            success = await manager.delete_session(sid)

        assert success is True
        mock_to_thread.assert_not_called()

    @pytest.mark.asyncio
    async def test_windows_fallback_dispatches_via_to_thread(
        self, temp_session_manager, sample_session_config
    ):
        """When shutil.rmtree fails on Windows, the fallback runs via asyncio.to_thread."""
        manager = temp_session_manager
        sid = str(uuid.uuid4())
        await manager.create_session(sid, config=sample_session_config)
        session_dir = manager.sessions_dir / sid

        fake_result = subprocess.CompletedProcess(args=[], returncode=0, stdout="", stderr="")

        with (
            patch("backend.session_manager.os.name", "nt"),
            patch("backend.session_manager.shutil.rmtree", side_effect=OSError("locked")),
            patch(
                "backend.session_manager.asyncio.to_thread",
                AsyncMock(return_value=fake_result),
            ) as mock_to_thread,
        ):
            success = await manager.delete_session(sid)

        assert success is True
        mock_to_thread.assert_awaited_once_with(manager._windows_rmtree_fallback, session_dir)

    @pytest.mark.asyncio
    async def test_windows_fallback_returncode_nonzero_fails_deletion(
        self, temp_session_manager, sample_session_config
    ):
        """A failing Windows rmdir (non-zero returncode) must still surface as a failed deletion."""
        manager = temp_session_manager
        sid = str(uuid.uuid4())
        await manager.create_session(sid, config=sample_session_config)

        fake_result = subprocess.CompletedProcess(args=[], returncode=1, stdout="", stderr="access denied")

        with (
            patch("backend.session_manager.os.name", "nt"),
            patch("backend.session_manager.shutil.rmtree", side_effect=OSError("locked")),
            patch("backend.session_manager.asyncio.to_thread", AsyncMock(return_value=fake_result)),
        ):
            success = await manager.delete_session(sid)

        assert success is False
        assert sid in manager._active_sessions

    def test_windows_rmtree_fallback_body_runs_gc_sleep_and_rmdir(
        self, temp_session_manager, tmp_path
    ):
        """_windows_rmtree_fallback() itself must gc.collect, sleep, then run the Windows rmdir command."""
        manager = temp_session_manager
        target_dir = tmp_path / "direct_fallback_test"
        target_dir.mkdir()
        fake_result = subprocess.CompletedProcess(args=[], returncode=0, stdout="", stderr="")

        with (
            patch("backend.session_manager.gc.collect") as mock_gc_collect,
            patch("backend.session_manager.time.sleep") as mock_sleep,
            patch("backend.session_manager.subprocess.run", return_value=fake_result) as mock_run,
        ):
            result = manager._windows_rmtree_fallback(target_dir)

        mock_gc_collect.assert_called_once()
        mock_sleep.assert_called_once_with(0.5)
        mock_run.assert_called_once_with(
            ['rmdir', '/s', '/q', str(target_dir)],
            shell=True,
            capture_output=True,
            text=True
        )
        assert result is fake_result


class TestIssue2084MessageSchemaVersion:
    """Issue #2084 stage 3-B, §7: message_schema_version is the per-session flag
    that marks a session's stored records as always the canonical MessageRecord
    shape — 0 (legacy/unknown) is the correct default for every session that
    predates this field."""

    @pytest.mark.asyncio
    async def test_create_session_stamps_current_version(
        self, temp_session_manager, sample_session_config
    ):
        from backend.models.messages import CURRENT_MESSAGE_SCHEMA_VERSION

        manager = temp_session_manager
        session_id = str(uuid.uuid4())
        await manager.create_session(session_id, config=sample_session_config)

        session_info = manager._active_sessions[session_id]
        assert session_info.message_schema_version == CURRENT_MESSAGE_SCHEMA_VERSION

    def test_to_dict_includes_message_schema_version(self):
        session_id = "test-session-schema"
        now = datetime.now(UTC)
        info = SessionInfo(
            session_id=session_id, state=SessionState.CREATED,
            created_at=now, updated_at=now, message_schema_version=1,
        )
        assert info.to_dict()["message_schema_version"] == 1

    def test_from_dict_round_trips_message_schema_version(self):
        session_id = "test-session-schema-2"
        now = datetime.now(UTC)
        info = SessionInfo(
            session_id=session_id, state=SessionState.CREATED,
            created_at=now, updated_at=now, message_schema_version=1,
        )
        restored = SessionInfo.from_dict(info.to_dict())
        assert restored.message_schema_version == 1

    def test_from_dict_defaults_missing_key_to_zero(self):
        """A pre-existing state.json written before this field existed must load
        with message_schema_version == 0 (legacy/unknown), not crash or default
        to the current version."""
        session_id = "test-session-schema-legacy"
        now = datetime.now(UTC)
        legacy_dict = SessionInfo(
            session_id=session_id, state=SessionState.CREATED,
            created_at=now, updated_at=now,
        ).to_dict()
        del legacy_dict["message_schema_version"]

        restored = SessionInfo.from_dict(legacy_dict)
        assert restored.message_schema_version == 0

    def test_to_dict_includes_message_migration_status(self):
        session_id = "test-session-migration-status"
        now = datetime.now(UTC)
        status = {"state": "completed", "started_at": None, "completed_at": None,
                   "error": None, "materialized_tool_calls": 3}
        info = SessionInfo(
            session_id=session_id, state=SessionState.CREATED,
            created_at=now, updated_at=now, message_migration_status=status,
        )
        assert info.to_dict()["message_migration_status"] == status

    def test_from_dict_round_trips_message_migration_status(self):
        session_id = "test-session-migration-status-2"
        now = datetime.now(UTC)
        status = {"state": "quarantined", "started_at": None, "completed_at": None,
                   "error": "boom", "materialized_tool_calls": 0}
        info = SessionInfo(
            session_id=session_id, state=SessionState.CREATED,
            created_at=now, updated_at=now, message_migration_status=status,
        )
        restored = SessionInfo.from_dict(info.to_dict())
        assert restored.message_migration_status == status

    def test_from_dict_defaults_missing_migration_status_key_to_none(self):
        """A pre-existing state.json written before this field existed (every
        session that predates issue #2084 stage 3-C) must load with
        message_migration_status == None, not crash."""
        session_id = "test-session-migration-status-legacy"
        now = datetime.now(UTC)
        legacy_dict = SessionInfo(
            session_id=session_id, state=SessionState.CREATED,
            created_at=now, updated_at=now,
        ).to_dict()
        del legacy_dict["message_migration_status"]

        restored = SessionInfo.from_dict(legacy_dict)
        assert restored.message_migration_status is None
