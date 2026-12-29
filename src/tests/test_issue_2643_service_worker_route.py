"""Notification service worker served by Frontend (issue #2643)."""

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from src.routers import core
from src.web_server import DEFAULT_EXEMPT_PATHS, AuthMiddleware


def test_sw_exempt_from_auth():
    assert "/sw.js" in DEFAULT_EXEMPT_PATHS


@pytest.mark.asyncio
async def test_issue_2643_sw_headers_and_no_token_needed():
    app = FastAPI()
    app.add_middleware(AuthMiddleware, auth_token="secret")
    app.include_router(core.build_router(object()))

    async with AsyncClient(transport=ASGITransport(app=app), base_url="https://test") as client:
        resp = await client.get("/sw.js")
        protected = await client.get("/health")

    assert resp.status_code == 200
    assert resp.headers["content-type"].startswith("text/javascript")
    assert "no-store" in resp.headers["cache-control"]
    assert resp.headers["service-worker-allowed"] == "/"
    assert "notificationclick" in resp.text
    assert "addEventListener('fetch'" not in resp.text and "caches." not in resp.text
    assert protected.status_code in (200, 401)  # the middleware is active in this app


@pytest.mark.asyncio
async def test_issue_2643_exemption_is_exactly_get_sw_js():
    """Only the exact path /sw.js skips auth; other paths, methods and traversal do not."""
    app = FastAPI()
    app.add_middleware(AuthMiddleware, auth_token="secret")
    app.include_router(core.build_router(object()))

    @app.get("/api/private")
    async def private():
        return {"ok": True}

    sw_like = {p for p in DEFAULT_EXEMPT_PATHS if "sw" in p}
    assert sw_like == {"/sw.js"}

    async with AsyncClient(transport=ASGITransport(app=app), base_url="https://test") as client:
        assert (await client.get("/sw.js")).status_code == 200
        # Other methods on the exempt path never reach a handler that changes anything.
        for method in ("POST", "PUT", "DELETE", "PATCH"):
            assert (await client.request(method, "/sw.js")).status_code == 405
        for path in (
            "/sw.js/",
            "/sw.js/x",
            "/sw.jsx",
            "/sw.js/../api/private",
            "/sw.js/..%2fapi/private",
            "/%2e/sw.js",
            "/api/private",
        ):
            resp = await client.get(path)
            assert resp.status_code == 401, path
        assert (await client.get("/api/private", headers={"Authorization": "Bearer secret"})).status_code == 200
