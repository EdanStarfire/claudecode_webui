"""Issue #2445: the shared mitmproxy ctx stub keeps capture off whichever test file loads first."""

from unittest.mock import MagicMock

from backend.tests.proxy_addon_support import make_ctx_stub


def test_ctx_stub_capture_off_and_not_a_mock():
    ctx = make_ctx_stub()
    assert ctx.options.proxy_capture_file == ""
    assert not isinstance(ctx, MagicMock)
    assert not isinstance(ctx.options, MagicMock)


def test_socks5_loader_does_not_leak_stubs(monkeypatch):
    import sys

    from backend.tests import test_socks5_addon

    monkeypatch.delitem(sys.modules, "mitmproxy", raising=False)
    monkeypatch.delitem(sys.modules, "mitmproxy.ctx", raising=False)
    monkeypatch.delitem(sys.modules, "mitmproxy.http", raising=False)
    monkeypatch.delitem(sys.modules, "mitmproxy.tcp", raising=False)
    test_socks5_addon._load_addon()
    assert "mitmproxy" not in sys.modules
