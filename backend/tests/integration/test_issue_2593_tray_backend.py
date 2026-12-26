"""Issue #2593 PR A: link first_registered_at, DELETE links + event, resources limit/path."""

import uuid

import pytest

from backend.data_storage import DataStorageManager


async def _session(env):
    project = await env["create_test_project"]("Tray Test")
    return (await env["create_test_session"](project["project_id"], "TraySession"))["session_id"]


class TestFirstRegisteredAt:
    async def test_issue_2593_first_registered_at_preserved_on_update(self, api_integration_env):
        sm = api_integration_env["coordinator"].session_manager
        sid = await _session(api_integration_env)
        first = await sm.upsert_link(sid, "Docs", "https://a.example.com")
        assert first["first_registered_at"] == first["registered_at"]
        second = await sm.upsert_link(sid, "Docs", "https://b.example.com")
        assert second["first_registered_at"] == first["first_registered_at"]
        assert second["registered_at"] >= first["registered_at"]

    async def test_issue_2593_legacy_link_falls_back_to_registered_at(self, api_integration_env):
        client = api_integration_env["client"]
        sm = api_integration_env["coordinator"].session_manager
        sid = await _session(api_integration_env)
        info = await sm.get_session_info(sid)
        info.links.append({"label": "Old", "url": "https://o.example.com",
                           "registered_at": "2026-01-01T00:00:00+00:00"})
        links = (await client.get(f"/api/sessions/{sid}/links")).json()["links"]
        assert links[0]["first_registered_at"] == "2026-01-01T00:00:00+00:00"
        # Updating a legacy link keeps its previous update time as the first time
        updated = await sm.upsert_link(sid, "Old", "https://n.example.com")
        assert updated["first_registered_at"] == "2026-01-01T00:00:00+00:00"


class TestDeleteLink:
    async def test_issue_2593_delete_link_removes_persists_and_emits(self, api_integration_env):
        client = api_integration_env["client"]
        coordinator = api_integration_env["coordinator"]
        sid = await _session(api_integration_env)
        await coordinator.session_manager.upsert_link(sid, "A b/c?", "https://a.example.com")
        await coordinator.session_manager.upsert_link(sid, "Keep", "https://k.example.com")
        queue = coordinator.session_queues.get(sid)
        before = queue.current_cursor if queue is not None else 0

        resp = await client.delete(f"/api/sessions/{sid}/links", params={"label": "A b/c?"})
        assert resp.status_code == 200
        links = (await client.get(f"/api/sessions/{sid}/links")).json()["links"]
        assert [lk["label"] for lk in links] == ["Keep"]

        queue = coordinator.session_queues.get(sid)
        if queue is not None:
            events, _, _ = queue.events_since(before)
            assert any(e.get("type") == "link_removed" for e in events) or any(
                "link_removed" in str(e) for e in events
            )

        # Persisted to state.json
        state = (coordinator.data_dir / "sessions" / sid / "state.json").read_text()
        assert "A b/c?" not in state

    async def test_issue_2593_delete_link_exact_match_and_404(self, api_integration_env):
        client = api_integration_env["client"]
        coordinator = api_integration_env["coordinator"]
        sid = await _session(api_integration_env)
        await coordinator.session_manager.upsert_link(sid, "Docs", "https://d.example.com")
        resp = await client.delete(f"/api/sessions/{sid}/links", params={"label": "docs"})
        assert resp.status_code == 404
        resp = await client.delete(f"/api/sessions/{uuid.uuid4()}/links", params={"label": "Docs"})
        assert resp.status_code == 404
        assert len((await client.get(f"/api/sessions/{sid}/links")).json()["links"]) == 1


class TestResourcesList:
    @pytest.mark.parametrize(("limit", "expected"), [(0, 1), (-5, 1), (9999, 500), (7, 7)])
    async def test_issue_2593_limit_clamped(self, api_integration_env, limit, expected):
        client = api_integration_env["client"]
        sid = await _session(api_integration_env)
        resp = await client.get(f"/api/sessions/{sid}/resources", params={"limit": limit})
        assert resp.status_code == 200
        assert resp.json()["limit"] == expected

    async def test_issue_2593_original_path_not_exposed(self, api_integration_env):
        client = api_integration_env["client"]
        coordinator = api_integration_env["coordinator"]
        sid = await _session(api_integration_env)
        storage = DataStorageManager(coordinator.data_dir / "sessions" / sid)
        await storage.initialize()
        for i, ts in enumerate((1, 2)):
            await storage.append_resource({
                "resource_id": f"r{i}", "session_id": sid, "title": "T", "format": "md",
                "mime_type": "text/markdown", "is_image": False, "is_video": False,
                "size_bytes": 1, "original_path": "/host/secret/report.md",
                "original_name": "report.md", "timestamp": ts,
            })
        body = (await client.get(f"/api/sessions/{sid}/resources")).json()
        assert body["total"] == 1
        group = body["resources"][0]
        assert group["version_count"] == 2
        assert "original_path" not in group
        assert all("original_path" not in v for v in group["versions"])
        assert "/host/secret" not in str(body)


def test_issue_2593_strip_original_path_helper_covers_versions():
    from backend.session_resources import _strip_original_path

    out = _strip_original_path({
        "resource_id": "a", "original_path": "/x",
        "versions": [{"resource_id": "a", "original_path": "/x"}],
    })
    assert "original_path" not in out
    assert "original_path" not in out["versions"][0]
