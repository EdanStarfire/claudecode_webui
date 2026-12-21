"""Shared mitmproxy ``ctx`` stub for the proxy addon tests (issue #2445).

Several test files install fake ``mitmproxy`` modules into ``sys.modules`` and whichever imports
``backend/docker/proxy/addon.py`` first decides what ``ctx`` is for every later file. A
``MagicMock`` ctx makes ``ctx.options.proxy_capture_file`` truthy and breaks the capture-off
default, so the stub must be a plain object with deterministic option values.
"""

from types import SimpleNamespace
from unittest.mock import MagicMock


def make_ctx_stub():
    """Return a mitmproxy ``ctx`` stand-in with the addon's option defaults (capture off)."""
    return SimpleNamespace(
        options=SimpleNamespace(proxy_capture_file="", proxy_capture_max_bytes=32 * 1024 * 1024),
        log=MagicMock(),
    )
