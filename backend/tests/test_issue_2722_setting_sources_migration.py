"""Issue #2722: the one-time conversion of stored empty setting_sources lists."""

import json

from backend.setting_sources_migration import MARKER_DIR, MARKER_NAME, migrate_empty_setting_sources


def _write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data))


def _read(path):
    return json.loads(path.read_text())


def _populate(root):
    _write(root / "sessions" / "a" / "state.json",
           {"session_id": "a", "config": {"setting_sources": [], "model": "m"}})
    _write(root / "sessions" / "b" / "state.json",
           {"session_id": "b", "config": {"setting_sources": ["project"]}})
    _write(root / "sessions" / "c" / "state.json", {"session_id": "c", "config": {}})
    _write(root / "sessions" / "legacy" / "state.json",
           {"session_id": "legacy", "setting_sources": []})
    _write(root / "templates" / "t.json", {"name": "t", "config": {"setting_sources": []}})
    _write(root / "profiles" / "p.json",
           {"name": "p", "area": "permissions", "config": {"setting_sources": [], "effort": "high"}})
    _write(root / "legions" / "l1" / "schedules.json",
           [{"schedule_id": "s1", "session_config": {"setting_sources": []}},
            {"schedule_id": "s2", "session_config": None}])
    _write(root / "archives" / "minions" / "m" / "20260101" / "state.json",
           {"config": {"setting_sources": []}})


def test_issue_2722_empty_lists_become_unset(tmp_path):
    _populate(tmp_path)
    counts = migrate_empty_setting_sources(tmp_path)

    assert counts == {"converted": 6, "errors": 0, "skipped": 0}
    assert "setting_sources" not in _read(tmp_path / "sessions/a/state.json")["config"]
    assert _read(tmp_path / "sessions/a/state.json")["config"]["model"] == "m"
    assert "setting_sources" not in _read(tmp_path / "sessions/legacy/state.json")
    assert _read(tmp_path / "sessions/b/state.json")["config"]["setting_sources"] == ["project"]
    assert "setting_sources" not in _read(tmp_path / "templates/t.json")["config"]
    assert _read(tmp_path / "profiles/p.json")["config"] == {"effort": "high"}
    schedules = _read(tmp_path / "legions/l1/schedules.json")
    assert "setting_sources" not in schedules[0]["session_config"]
    assert schedules[1]["session_config"] is None
    assert "setting_sources" not in _read(
        tmp_path / "archives/minions/m/20260101/state.json")["config"]


def test_issue_2722_conversion_is_idempotent_and_keeps_later_choices(tmp_path):
    _populate(tmp_path)
    migrate_empty_setting_sources(tmp_path)
    assert (tmp_path / MARKER_DIR / MARKER_NAME).exists()

    # the owner now deliberately chooses "no sources"; a later start must not undo it
    _write(tmp_path / "sessions" / "d" / "state.json",
           {"session_id": "d", "config": {"setting_sources": []}})
    again = migrate_empty_setting_sources(tmp_path)

    assert again == {"converted": 0, "errors": 0, "skipped": 1}
    assert _read(tmp_path / "sessions/d/state.json")["config"]["setting_sources"] == []


def test_issue_2722_failed_file_blocks_the_marker_and_is_retried(tmp_path):
    _populate(tmp_path)
    bad = tmp_path / "templates" / "bad.json"
    bad.write_text("{not json")

    counts = migrate_empty_setting_sources(tmp_path)

    assert counts["errors"] == 1 and counts["converted"] == 6
    assert not (tmp_path / MARKER_DIR / MARKER_NAME).exists()

    # the file becomes readable; the next start converts it and only then writes the marker
    _write(bad, {"name": "bad", "config": {"setting_sources": []}})
    again = migrate_empty_setting_sources(tmp_path)

    assert again == {"converted": 1, "errors": 0, "skipped": 0}
    assert "setting_sources" not in _read(bad)["config"]
    assert (tmp_path / MARKER_DIR / MARKER_NAME).exists()


def test_issue_2722_fresh_data_dir(tmp_path):
    assert migrate_empty_setting_sources(tmp_path) == {"converted": 0, "errors": 0, "skipped": 0}


async def test_issue_2722_session_manager_start_converts_stored_files(tmp_path):
    from backend.session_manager import SessionManager

    _write(tmp_path / "sessions" / "a" / "state.json",
           {"session_id": "a", "state": "created", "created_at": "2026-01-01T00:00:00+00:00", "updated_at": "2026-01-01T00:00:00+00:00", "config": {"setting_sources": [], "model": "m"}})
    manager = SessionManager(data_dir=tmp_path)
    await manager.initialize()

    assert "setting_sources" not in _read(tmp_path / "sessions/a/state.json")["config"]
