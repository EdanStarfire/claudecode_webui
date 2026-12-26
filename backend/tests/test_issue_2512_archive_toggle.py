"""Issue #2512: archive_on_reset_delete (clear / reset / delete archiving toggle)."""

import asyncio
import json
import tempfile
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest

from backend.config_resolution import (
    archive_on_reset_delete_enabled,
    resolve_effective_config,
)
from backend.session_config import CONFIG_FIELDS, SessionConfig
from backend.session_coordinator import SessionCoordinator


async def _drain_distillation_tasks(timeout: float = 10.0) -> None:
    """Await the fire-and-forget history-distillation tasks (issue #2575): they write into
    the session's history/ directory after the reset step returns, so a tmp dir removed first
    races the write ("Directory not empty")."""
    pending = [
        t for t in asyncio.all_tasks()
        if t is not asyncio.current_task() and not t.done()
        and getattr(t.get_coro(), "__qualname__", "").split(".")[-1]
        in ("_distill_and_cleanup", "distill_session_history", "slow_distill")
    ]
    if pending:
        await asyncio.wait(pending, timeout=timeout)


@pytest.fixture
async def coordinator():
    with tempfile.TemporaryDirectory() as temp_dir:
        c = SessionCoordinator(Path(temp_dir))
        await c.initialize()
        yield c
        await _drain_distillation_tasks()
        await c.cleanup()


async def _make(c, project_id, config=None, parent=None):
    sid = str(uuid.uuid4())
    await c.create_session(
        session_id=sid, project_id=project_id,
        config=config or SessionConfig(), parent_overseer_id=parent,
    )
    return sid


async def _project(c):
    p = await c.project_manager.create_project(name="P", working_directory="/tmp")
    return p.project_id


def _archives(c, sid) -> list[str]:
    d = c.data_dir / "archives" / "minions" / sid
    return sorted(x.name for x in d.iterdir()) if d.exists() else []


def _write_messages(c, sid):
    f = c.session_manager.sessions_dir / sid / "messages.jsonl"
    f.write_text(json.dumps({"type": "user", "content": "hi", "timestamp": 1.0}) + "\n")


class TestResolution:
    def test_field_registered_default_on(self):
        assert "archive_on_reset_delete" in CONFIG_FIELDS
        assert SessionConfig().archive_on_reset_delete is True

    @pytest.mark.asyncio
    async def test_cascade_sources(self):
        """T4: profile only, template overrides, session overrides."""
        profile = SimpleNamespace(config={"archive_on_reset_delete": False})
        tmpl = SimpleNamespace(config={}, profile_ids={"features": "p1"})
        tm = SimpleNamespace(get_template=AsyncMock(return_value=tmpl))
        pm = SimpleNamespace(get_profile=AsyncMock(return_value=profile))

        def info(cfg):
            return SimpleNamespace(session_id="s", template_id="t", config=cfg)

        assert await archive_on_reset_delete_enabled(info({}), tm, pm) is False  # profile
        tmpl.config = {"archive_on_reset_delete": True}
        assert await archive_on_reset_delete_enabled(info({}), tm, pm) is True  # template wins
        assert await archive_on_reset_delete_enabled(
            info({"archive_on_reset_delete": False}), tm, pm
        ) is False  # session wins

    @pytest.mark.asyncio
    async def test_missing_field_loads_on_and_failure_fails_open(self):
        tm = SimpleNamespace(get_template=AsyncMock(return_value=None))
        info = SimpleNamespace(session_id="s", template_id=None, config={})
        assert (await resolve_effective_config(info, tm)).archive_on_reset_delete is True
        boom = SimpleNamespace(get_template=AsyncMock(side_effect=RuntimeError("x")))
        info2 = SimpleNamespace(session_id="s", template_id="t", config={})
        assert await archive_on_reset_delete_enabled(info2, boom) is True


class TestPersistence:
    @pytest.mark.asyncio
    async def test_value_survives_restart_and_template_round_trip(self):
        """T7."""
        with tempfile.TemporaryDirectory() as d:
            c = SessionCoordinator(Path(d))
            await c.initialize()
            pid = await _project(c)
            sid = await _make(c, pid, SessionConfig(archive_on_reset_delete=False))
            t = await c.template_manager.create_template(
                name="t2512", config=SessionConfig(archive_on_reset_delete=False)
            )
            prof = await c.profile_manager.create_profile(
                "p2512", "features", {"archive_on_reset_delete": False}
            )
            await c.cleanup()

            c2 = SessionCoordinator(Path(d))
            await c2.initialize()
            info = await c2.session_manager.get_session_info(sid)
            assert info.config.get("archive_on_reset_delete") is False
            assert (await c2.template_manager.get_template(t.template_id)).config[
                "archive_on_reset_delete"
            ] is False
            assert (await c2.profile_manager.get_profile(prof.profile_id)).config[
                "archive_on_reset_delete"
            ] is False
            await c2.cleanup()


class TestResetClearDelete:
    @pytest.mark.asyncio
    async def test_reset_step_off_writes_nothing_on_writes_archive(self, coordinator):
        """T1/T2 (reset step; archive_and_clear_session shares it)."""
        pid = await _project(coordinator)
        off = await _make(coordinator, pid, SessionConfig(archive_on_reset_delete=False))
        on = await _make(coordinator, pid)
        with patch.object(
            coordinator.legion_system.archive_manager, "snapshot_artifacts",
            wraps=coordinator.legion_system.archive_manager.snapshot_artifacts,
        ) as snap:
            assert await coordinator._archive_session_for_reset(off) is False
            snap.assert_not_called()
            assert await coordinator._archive_session_for_reset(on) is True
        assert _archives(coordinator, off) == []
        assert len(_archives(coordinator, on)) == 1

    @pytest.mark.asyncio
    async def test_clear_off_still_clears_without_archive(self, coordinator):
        pid = await _project(coordinator)
        sid = await _make(coordinator, pid, SessionConfig(archive_on_reset_delete=False))
        _write_messages(coordinator, sid)
        assert await coordinator.archive_and_clear_session(sid) is True
        assert _archives(coordinator, sid) == []
        msgs = coordinator.session_manager.sessions_dir / sid / "messages.jsonl"
        assert not msgs.exists() or msgs.read_text() == ""

    @pytest.mark.asyncio
    async def test_skip_logs_one_info_line(self, coordinator):
        pid = await _project(coordinator)
        sid = await _make(coordinator, pid, SessionConfig(archive_on_reset_delete=False))
        from backend import session_launcher
        with patch.object(session_launcher.coord_logger, "info") as info:
            await coordinator._archive_session_for_reset(sid)
        assert any("Archiving skipped" in str(c.args[0]) for c in info.call_args_list)

    @pytest.mark.asyncio
    async def test_issue_2575_background_distillation_finishes_before_teardown(
        self, monkeypatch, coordinator
    ):
        """Issue #2575: the fire-and-forget distillation writes into history/ after the reset
        step returns; the fixture drains it so the tmp dir is never removed under a live write."""
        pid = await _project(coordinator)
        sid = await _make(coordinator, pid, SessionConfig(archive_on_reset_delete=False))
        _write_messages(coordinator, sid)
        written = []

        async def slow_distill(source, output, session_id, archive_ts):
            await asyncio.sleep(0.2)
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_text("distilled")
            written.append(output)
            return True

        # `monkeypatch` is requested before `coordinator`, so it is undone after the fixture's
        # drain, and the patched distiller is the one the background task runs.
        monkeypatch.setattr("backend.history_distiller.distill_session_history", slow_distill)
        await coordinator._archive_session_for_reset(sid)
        assert written == []  # still running; the fixture teardown drains it
        await _drain_distillation_tasks()
        assert [p.read_text() for p in written] == ["distilled"]

    @pytest.mark.asyncio
    async def test_delete_off_and_on(self, coordinator):
        """T1/T2 delete."""
        pid = await _project(coordinator)
        off = await _make(coordinator, pid, SessionConfig(archive_on_reset_delete=False))
        on = await _make(coordinator, pid)
        assert (await coordinator.delete_session(off))["success"] is True
        assert (await coordinator.delete_session(on))["success"] is True
        assert _archives(coordinator, off) == []
        assert len(_archives(coordinator, on)) == 1
        assert await coordinator.session_manager.get_session_info(off) is None

    @pytest.mark.asyncio
    async def test_cascade_each_child_uses_own_value(self, coordinator):
        """T3."""
        pid = await _project(coordinator)
        parent = await _make(coordinator, pid)
        a = await _make(coordinator, pid, SessionConfig(archive_on_reset_delete=False), parent)
        b = await _make(coordinator, pid, SessionConfig(), parent)
        info = await coordinator.session_manager.get_session_info(parent)
        info.child_minion_ids = [a, b]
        result = await coordinator.delete_session(parent, archive_reason="parent_initiated")
        assert result["success"] is True
        assert set(result["deleted_session_ids"]) == {parent, a, b}
        assert _archives(coordinator, a) == []
        assert len(_archives(coordinator, b)) == 1
        assert len(_archives(coordinator, parent)) == 1

    @pytest.mark.asyncio
    async def test_live_evaluation(self, coordinator):
        """AC5: changing the setting takes effect for the next operation."""
        pid = await _project(coordinator)
        sid = await _make(coordinator, pid)
        await coordinator.session_manager.update_session(sid, archive_on_reset_delete=False)
        assert await coordinator._archive_session_for_reset(sid) is False
        await coordinator.session_manager.update_session(sid, archive_on_reset_delete=True)
        assert await coordinator._archive_session_for_reset(sid) is True

    @pytest.mark.asyncio
    async def test_views_degrade_without_archives(self, coordinator):
        """AC7: no archive -> empty listings, no errors."""
        pid = await _project(coordinator)
        sid = await _make(coordinator, pid, SessionConfig(archive_on_reset_delete=False))
        await coordinator.delete_session(sid)
        am = coordinator.legion_system.archive_manager
        assert await am.get_archives(sid) == []
        assert await am.list_project_deleted_agents(pid) == []


class TestDistillationMatrix:
    """T6 / AC6: distillation is independent of archiving."""

    @pytest.mark.parametrize("dist", [True, False])
    @pytest.mark.parametrize("archive", [True, False])
    @pytest.mark.asyncio
    async def test_matrix(self, coordinator, dist, archive):
        pid = await _project(coordinator)
        sid = await _make(
            coordinator, pid,
            SessionConfig(history_distillation_enabled=dist, archive_on_reset_delete=archive),
        )
        _write_messages(coordinator, sid)
        seen = {}

        async def fake(src, out, session_id, ts):
            seen["src"] = Path(src)
            seen["existed"] = Path(src).exists()

        with patch("backend.history_distiller.distill_session_history", side_effect=fake):
            await coordinator._archive_session_for_reset(sid)
            for _ in range(20):
                await asyncio.sleep(0.01)
        session_dir = coordinator.session_manager.sessions_dir / sid
        if not dist:
            assert seen == {}
        else:
            assert seen["existed"] is True
            if archive:
                assert "archives" in seen["src"].parts
            else:
                assert seen["src"].parent == session_dir
                assert not seen["src"].exists()  # transient copy removed
        assert bool(_archives(coordinator, sid)) is archive
