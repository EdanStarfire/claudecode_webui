"""Tests for video resource support in ResourceMCPTools (issue #1546)."""

import pytest

from backend.file_upload import guess_mime_type
from backend.mcp.resource_mcp_tools import VIDEO_EXTENSIONS, ResourceMCPTools


async def _get_tools_by_name(server_config):
    """Introspect a session MCP server's registered tool schemas (issue #1912)."""
    entry = server_config["instance"].get_request_handler("tools/list")
    result = await entry.handler(None, None)
    return {t.name: t for t in result.tools}

# Minimal WebM bytes: EBML header magic + padding
VALID_WEBM_BYTES = b'\x1a\x45\xdf\xa3' + b'\x00' * 100

# Minimal MP4 bytes: ftyp box at offset 4
VALID_MP4_BYTES = b'\x00\x00\x00\x18' + b'ftyp' + b'isom' + b'\x00' * 100

# Invalid bytes (text file renamed to .mp4)
INVALID_VIDEO_BYTES = b'This is not a video file.\n' + b'x' * 100


# ---- Constants ----

def test_video_extensions_constant():
    assert '.webm' in VIDEO_EXTENSIONS
    assert '.mp4' in VIDEO_EXTENSIONS


def test_video_mime_types():
    assert guess_mime_type('a.webm') == 'video/webm'
    assert guess_mime_type('a.mp4') == 'video/mp4'


# ---- _detect_video_format ----

class TestDetectVideoFormat:
    def setup_method(self):
        # ResourceMCPTools needs session_coordinator but _detect_video_format doesn't use it
        self.tools = ResourceMCPTools.__new__(ResourceMCPTools)

    def test_webm_magic_bytes(self):
        result = self.tools._detect_video_format(VALID_WEBM_BYTES)
        assert result == "webm"

    def test_mp4_ftyp_box(self):
        result = self.tools._detect_video_format(VALID_MP4_BYTES)
        assert result == "mp4"

    def test_invalid_bytes_returns_none(self):
        result = self.tools._detect_video_format(INVALID_VIDEO_BYTES)
        assert result is None

    def test_too_short_bytes_returns_none(self):
        result = self.tools._detect_video_format(b'\x1a\x45')
        assert result is None

    def test_empty_bytes_returns_none(self):
        result = self.tools._detect_video_format(b'')
        assert result is None


# ---- _handle_register_resource integration (via mocked storage) ----

class FakeStorageManager:
    def __init__(self):
        self.saved_files = {}
        self.appended_resources = []

    async def save_resource_file(self, resource_id, file_bytes):
        self.saved_files[resource_id] = file_bytes

    async def append_resource(self, metadata):
        self.appended_resources.append(metadata)


class FakeSessionCoordinator:
    def __init__(self, storage):
        self._active_sdks = {}
        self._storage = storage
        self.session_manager = self

    async def get_session_info(self, session_id):
        return {"session_id": session_id}


@pytest.fixture
def storage():
    return FakeStorageManager()


@pytest.fixture
def tools(tmp_path, storage):
    coordinator = FakeSessionCoordinator(storage)
    t = ResourceMCPTools.__new__(ResourceMCPTools)
    t.session_coordinator = coordinator
    t.broadcast_callback = None
    # Monkeypatch _get_storage_manager to return our fake
    async def _get_storage_manager(session_id):
        return storage
    t._get_storage_manager = _get_storage_manager
    return t


@pytest.mark.asyncio
async def test_register_valid_webm(tmp_path, tools, storage):
    webm_file = tmp_path / "recording.webm"
    webm_file.write_bytes(VALID_WEBM_BYTES)

    result = await tools._handle_register_resource("sess1", {"file_path": str(webm_file), "title": "Recording"})

    assert not result["is_error"]
    assert storage.appended_resources
    meta = storage.appended_resources[0]
    assert meta["is_video"] is True
    assert meta["is_image"] is False
    assert meta["mime_type"] == "video/webm"
    assert meta["format"] == "webm"
    assert "Markdown" in result["content"][0]["text"]


@pytest.mark.asyncio
async def test_register_valid_mp4(tmp_path, tools, storage):
    mp4_file = tmp_path / "video.mp4"
    mp4_file.write_bytes(VALID_MP4_BYTES)

    result = await tools._handle_register_resource("sess1", {"file_path": str(mp4_file), "title": "Video"})

    assert not result["is_error"]
    meta = storage.appended_resources[0]
    assert meta["is_video"] is True
    assert meta["mime_type"] == "video/mp4"
    assert meta["format"] == "mp4"


@pytest.mark.asyncio
async def test_register_invalid_video_bytes_rejected(tmp_path, tools):
    bad_file = tmp_path / "fake.mp4"
    bad_file.write_bytes(INVALID_VIDEO_BYTES)

    result = await tools._handle_register_resource("sess1", {"file_path": str(bad_file), "title": "Fake Video"})

    assert result["is_error"]
    assert "valid video" in result["content"][0]["text"]


@pytest.mark.asyncio
async def test_register_oversized_video_rejected(tmp_path, tools):
    big_file = tmp_path / "big.mp4"
    # 11 MB — just over the 10 MB limit
    big_file.write_bytes(b'x' * (11 * 1024 * 1024))

    result = await tools._handle_register_resource("sess1", {"file_path": str(big_file), "title": "Big Video"})

    assert result["is_error"]
    assert "too large" in result["content"][0]["text"].lower()


@pytest.mark.asyncio
@pytest.mark.parametrize("name,mime,fmt", [
    ("video.mov", "video/quicktime", "mov"),
    ("a.zip", "application/zip", "zip"),
    ("a.exe", None, "exe"),
    ("Makefile", "application/octet-stream", "file"),
])
async def test_register_any_file_type_accepted_2536(tmp_path, tools, storage, name, mime, fmt):
    f = tmp_path / name
    f.write_bytes(b"PK\x03\x04 not really" if name.endswith("zip") else b"payload bytes")

    result = await tools._handle_register_resource("sess1", {"file_path": str(f), "title": "T"})

    assert not result.get("is_error")
    meta = storage.appended_resources[0]
    assert meta["format"] == fmt
    assert meta["is_image"] is False and meta["is_video"] is False
    assert meta["mime_type"] == (mime or guess_mime_type(name))


@pytest.mark.asyncio
async def test_register_png_with_non_image_bytes_still_errors_2536(tmp_path, tools):
    f = tmp_path / "fake.png"
    f.write_bytes(b"not an image at all")

    result = await tools._handle_register_resource("sess1", {"file_path": str(f), "title": "T"})

    assert result["is_error"]


# ---- _handle_get_resource newest-match (issue #1680) ----

class ReadResourcesStorageManager:
    """Fake storage manager whose read_resources() returns fixed, oldest-first data."""

    def __init__(self, resources):
        self._resources = resources

    async def read_resources(self):
        return self._resources


def _tools_with_fixed_resources(resources):
    storage = ReadResourcesStorageManager(resources)
    coordinator = FakeSessionCoordinator(storage)
    t = ResourceMCPTools.__new__(ResourceMCPTools)
    t.session_coordinator = coordinator
    t.broadcast_callback = None

    async def _get_storage_manager(session_id):
        return storage

    t._get_storage_manager = _get_storage_manager
    return t


@pytest.mark.asyncio
async def test_get_resource_by_filename_returns_newest_version():
    resources = [
        {"resource_id": "r1", "original_name": "report.md", "timestamp": 100},
        {"resource_id": "r2", "original_name": "report.md", "timestamp": 300},
        {"resource_id": "r3", "original_name": "report.md", "timestamp": 200},
    ]
    t = _tools_with_fixed_resources(resources)

    result = await t._handle_get_resource("sess1", {"filename": "report.md"})

    assert not result["is_error"]
    assert '"resource_id": "r2"' in result["content"][0]["text"]


@pytest.mark.asyncio
async def test_get_resource_by_filename_case_insensitive_newest():
    resources = [
        {"resource_id": "r1", "original_name": "Report.MD", "timestamp": 200},
        {"resource_id": "r2", "original_name": "report.md", "timestamp": 100},
    ]
    t = _tools_with_fixed_resources(resources)

    result = await t._handle_get_resource("sess1", {"filename": "report.md"})

    assert not result["is_error"]
    assert '"resource_id": "r1"' in result["content"][0]["text"]


# ---- register_resource tool description carries versioning guidance ----

def test_register_resource_description_mentions_versioning():
    from backend.mcp import resource_mcp_tools as mod

    coordinator = FakeSessionCoordinator(FakeStorageManager())
    t = mod.ResourceMCPTools(coordinator)

    captured = {}
    original_tool = mod.tool

    def capturing_tool(name, description, *args, **kwargs):
        captured[name] = description
        return original_tool(name, description, *args, **kwargs)

    mod.tool = capturing_tool
    try:
        t.create_mcp_server_for_session("sess1")
    finally:
        mod.tool = original_tool

    description = captured["register_resource"]
    assert "version" in description.lower()
    assert "_v2" in description or "_final" in description


# ---- Schema shape (issue #1912) ----

@pytest.mark.asyncio
async def test_schema_required_fields():
    """Issue #1912: declared `required` sets must match actual handler behavior."""
    coordinator = FakeSessionCoordinator(FakeStorageManager())
    t = ResourceMCPTools(coordinator)
    server_config = t.create_mcp_server_for_session("sess1")
    tools_by_name = await _get_tools_by_name(server_config)

    assert set(tools_by_name["register_resource"].input_schema.get("required", [])) == {
        "file_path", "title"
    }
    assert set(tools_by_name["register_image"].input_schema.get("required", [])) == {
        "file_path", "title"
    }
    assert list(tools_by_name["list_resources"].input_schema.get("required", [])) == []
    # get_resource's "exactly one of" constraint is handler-only, not schema-expressible.
    assert list(tools_by_name["get_resource"].input_schema.get("required", [])) == []


# ---- register_resource/register_image title required (issue #1912) ----

@pytest.mark.asyncio
async def test_register_resource_without_title_fails(tmp_path, tools):
    file_path = tmp_path / "screenshot.png"
    file_path.write_bytes(b'\x89PNG\r\n\x1a\n' + b'\x00' * 100)

    result = await tools._handle_register_resource("sess1", {"file_path": str(file_path)})

    assert result["is_error"] is True
    assert "title" in result["content"][0]["text"].lower()


# ---- get_resource exactly-one-of (issue #1912) ----

@pytest.mark.asyncio
async def test_get_resource_both_ids_provided_fails():
    t = _tools_with_fixed_resources([
        {"resource_id": "r1", "original_name": "report.md", "timestamp": 100},
    ])

    result = await t._handle_get_resource("sess1", {"resource_id": "r1", "filename": "report.md"})

    assert result["is_error"] is True
    assert "only one" in result["content"][0]["text"].lower()
