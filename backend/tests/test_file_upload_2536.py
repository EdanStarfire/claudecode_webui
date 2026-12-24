"""Issue #2536: any file type is accepted; MIME is server-derived; serving is safe."""
from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock
from urllib.parse import quote

import httpx
import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

import backend.file_upload as fu
from backend.file_upload import FileUploadError, FileUploadManager, guess_mime_type
from backend.http_range import content_disposition, safe_serving_headers


@pytest.fixture
def mgr(tmp_path):
    return FileUploadManager(tmp_path)


@pytest.mark.asyncio
@pytest.mark.parametrize("name,mime", [
    ("a.zip", "application/zip"), ("a.exe", None), ("a.dll", None), ("a.pdf", "application/pdf"),
    ("x.PDF", "application/pdf"), ("a.docx", None), ("a.parquet", "application/octet-stream"),
    ("a.sqlite", "application/octet-stream"), ("a.weird123", "application/octet-stream"),
    ("Dockerfile", "application/octet-stream"), ("Makefile", "application/octet-stream"),
    ("core", "application/octet-stream"), ("a.tar.gz", None), ("файл_😀.txt", "text/plain"),
    ("n" * 300 + ".bin", "application/octet-stream"),
])
async def test_any_type_accepted(mgr, name, mime):
    info = await mgr.upload_file("s1", name, b"data")
    assert info.mime_type == (mime or guess_mime_type(name))
    assert (await mgr.get_file_info("s1", info.file_id)).mime_type == info.mime_type
    assert [f.mime_type for f in await mgr.list_files("s1")] == [info.mime_type]
    assert info.original_name == name


@pytest.mark.asyncio
async def test_gate_removed_and_files_not_executable(mgr):
    assert not hasattr(fu, "ALLOWED_EXTENSIONS")
    assert not hasattr(mgr, "_validate_file_extension")
    for name in ("a.exe", "a.sh"):
        info = await mgr.upload_file("s1", name, b"#!/bin/sh")
        from pathlib import Path
        assert Path(info.stored_path).stat().st_mode & 0o111 == 0


@pytest.mark.asyncio
async def test_size_limit_unchanged(mgr):
    await mgr.upload_file("s1", "ok.bin", b"x" * fu.MAX_FILE_SIZE_BYTES)
    with pytest.raises(FileUploadError) as e:
        await mgr.upload_file("s1", "big.bin", b"x" * (fu.MAX_FILE_SIZE_BYTES + 1))
    assert e.value.error_code == "FILE_TOO_LARGE"


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["../../x", "..\\..\\x", "a/b/c.txt", "a\x00b\x01.txt", "..", "", "   "])
async def test_sanitized_inside_attachments(mgr, tmp_path, name):
    from pathlib import Path
    info = await mgr.upload_file("s1", name, b"d")
    p = Path(info.stored_path).resolve()
    assert p.parent == (tmp_path / "s1" / "attachments").resolve()


@pytest.mark.asyncio
async def test_empty_name_and_case_variants(mgr):
    assert (await mgr.upload_file("s1", "", b"d")).stored_name.endswith("_unnamed_file")
    a = await mgr.upload_file("s1", "A.txt", b"1")
    b = await mgr.upload_file("s1", "a.txt", b"2")
    assert a.stored_path != b.stored_path


def test_guess_mime_type():
    assert guess_mime_type("x.PDF") == "application/pdf"
    assert guess_mime_type("noext") == "application/octet-stream"
    assert guess_mime_type("x.html") == "text/html"


# ---- router ----

def _app(tmp_path):
    from backend.routers.files import build_router
    webui = MagicMock()
    webui.service.get_session_exists = AsyncMock(side_effect=lambda sid: sid == "s1")
    webui.service.get_data_dir = MagicMock(return_value=tmp_path)
    webui.service.register_uploaded_file = AsyncMock()
    webui.service.register_uploaded_resource = AsyncMock(
        return_value={"resource_id": "r1", "markdown": "![x](y)"})
    app = FastAPI()
    app.include_router(build_router(webui))
    return app


@pytest.mark.asyncio
async def test_router_zip_client_type_ignored(tmp_path):
    async with AsyncClient(transport=ASGITransport(app=_app(tmp_path)), base_url="http://t") as c:
        r = await c.post("/api/sessions/s1/files", files={"file": ("a.zip", b"PK", "application/zip")})
        assert r.status_code == 200
        assert r.json()["file"]["resource_id"] == "r1"
        r = await c.post("/api/sessions/s1/files", files={"file": ("x.bin", b"d", "text/html")})
        assert r.json()["file"]["mime_type"] == "application/octet-stream"
        assert (await c.post("/api/sessions/nope/files", files={"file": ("a.zip", b"PK")})).status_code == 404
        r = await c.post("/api/sessions/s1/files", files={"file": ("a.bin", b"x" * (fu.MAX_FILE_SIZE_BYTES + 1))})
        assert r.status_code == 400
        assert "exceeds maximum" in r.text and "supported" not in r.text.lower()


# ---- serving policy ----

@pytest.mark.parametrize("mime,disp,csp", [
    ("image/png", "inline", False), ("video/mp4", "inline", False), ("text/plain", "inline", False),
    ("application/pdf", "inline", False), ("application/json; charset=utf-8", "inline", False),
    ("text/html", "inline", True), ("image/svg+xml", "inline", True),
    ("application/xhtml+xml", "inline", True), ("TEXT/HTML", "inline", True),
    ("application/zip", "attachment", False), ("application/octet-stream", "attachment", False),
    ("application/x-msdownload", "attachment", False), ("", "attachment", False),
])
def test_inline_policy(mime, disp, csp):
    d, h = safe_serving_headers(mime, "inline")
    assert d == disp
    assert h["X-Content-Type-Options"] == "nosniff"
    assert ("Content-Security-Policy" in h) is csp
    if csp:
        assert "allow-same-origin" not in h["Content-Security-Policy"]
        assert "allow-scripts" in h["Content-Security-Policy"]


def test_attachment_request_unchanged_even_for_html():
    d, h = safe_serving_headers("text/html", "attachment")
    assert d == "attachment" and "Content-Security-Policy" not in h


def test_content_disposition_filenames():
    assert content_disposition("inline", 'a"b\r\nc.txt') == "inline; filename=\"a'bc.txt\""
    v = content_disposition("attachment", "файл😀.txt")
    assert v.isascii() and "filename*=UTF-8''" + quote("файл😀.txt", safe="") in v


def _resource_app(mime, name, content=b"0123456789"):
    from backend.routers.files import build_router
    webui = MagicMock()
    webui.service.get_session_exists = AsyncMock(return_value=True)
    webui.service.get_session_resource_by_id = AsyncMock(
        return_value={"mime_type": mime, "original_name": name})
    webui.service.get_session_resource_file = AsyncMock(return_value=content)
    app = FastAPI()
    app.include_router(build_router(webui))
    return app


@pytest.mark.asyncio
@pytest.mark.parametrize("mime,name,disp,csp", [
    ("text/html", "p.html", "inline", True), ("image/svg+xml", "p.svg", "inline", True),
    ("application/zip", "p.zip", "attachment", False), ("application/octet-stream", "Makefile", "attachment", False),
    ("image/png", "p.png", "inline", False), ("text/plain", "p.txt", "inline", False),
    ("text/html", "файл.html", "inline", True),
])
async def test_resource_route_headers(mime, name, disp, csp):
    async with AsyncClient(transport=ASGITransport(app=_resource_app(mime, name)), base_url="http://t") as c:
        for hdr, status in (({}, 200), ({"Range": "bytes=2-4"}, 206), ({"Range": "bytes=50-60"}, 416)):
            r = await c.get("/api/sessions/s1/resources/r1", headers=hdr)
            assert r.status_code == status
            assert r.headers["x-content-type-options"] == "nosniff"
            if status != 416:
                assert r.headers["content-disposition"].startswith(disp)
                assert ("content-security-policy" in r.headers) is csp
        r = await c.get("/api/sessions/s1/resources/r1/download")
        assert r.headers["content-disposition"].startswith("attachment")
        assert r.headers["x-content-type-options"] == "nosniff"
        assert "content-security-policy" not in r.headers


@pytest.mark.asyncio
async def test_tmp_route_nosniff(tmp_path):
    (tmp_path / "sessions" / "s1" / "tmp").mkdir(parents=True)
    (tmp_path / "sessions" / "s1" / "tmp" / "p.html").write_text("<script>1</script>")
    async with AsyncClient(transport=ASGITransport(app=_app(tmp_path)), base_url="http://t") as c:
        r = await c.get("/api/sessions/s1/tmp/p.html")
        assert r.headers["x-content-type-options"] == "nosniff"
        assert r.headers["content-disposition"].startswith("attachment")


@pytest.mark.asyncio
async def test_archive_routes_headers():
    from backend.routers.archives import build_router
    webui = MagicMock()
    webui.service.validate_project_exists = AsyncMock(return_value=True)
    webui.service.archive_exists = AsyncMock(return_value=True)
    webui.service.get_archive_resource_by_id = AsyncMock(
        return_value={"mime_type": "application/zip", "original_name": "a.zip"})
    webui.service.get_archive_resource_file = AsyncMock(return_value=b"PK")
    webui.service.get_archive_attachment_file = AsyncMock(return_value=(b"<b>", "text/html"))
    app = FastAPI()
    app.include_router(build_router(webui))
    base = "/api/projects/p/archives/s/a"
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as c:
        r = await c.get(f"{base}/attachments/x.html")
        assert r.status_code == 200
        assert r.headers["x-content-type-options"] == "nosniff"
        assert r.headers["content-disposition"].startswith("attachment")
        r = await c.get(f"{base}/resources/r1")
        assert r.status_code == 200
        assert r.headers["x-content-type-options"] == "nosniff"
        assert r.headers["content-disposition"].startswith("attachment")  # zip forced down


# ---- relay passes the headers through (Frontend API) ----

class _Stream(httpx.AsyncByteStream):
    async def __aiter__(self):
        yield b"<b>"


@pytest.mark.asyncio
async def test_relay_keeps_security_headers():
    from src.backend_client import BackendClient

    def handler(request):
        return httpx.Response(200, stream=_Stream(), headers={
            "content-type": "text/html", "x-content-type-options": "nosniff",
            "content-security-policy": "sandbox allow-scripts",
            "content-disposition": "inline; filename=\"p.html\"",
        })

    client = BackendClient("http://b", "t", transport=httpx.MockTransport(handler))
    req = MagicMock()
    req.headers = {}
    req.method = "GET"
    req.query_params = {}
    req.body = AsyncMock(return_value=b"")
    resp = await client.relay(req, "/api/sessions/s1/resources/r1")
    assert resp.headers["x-content-type-options"] == "nosniff"
    assert resp.headers["content-security-policy"] == "sandbox allow-scripts"
    assert resp.headers["content-disposition"].startswith("inline")
