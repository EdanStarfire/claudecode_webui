"""
Proxy addon for Claude WebUI (issue #1134).

Replaces the static credentials.json model with a REST-fetch approach:
  - load(): reads session_token + session_id from mounted files, fetches secrets
            from the WebUI resolve endpoint via httpx.
  - requestheaders(): fires after client headers arrive, before upstream forwarding.
                      Enforces allowlist, refreshes expiring OAuth2 tokens, and
                      injects placeholder → real-value for all header/query locations.
  - request(): body-only injection (when flow.request.content is buffered). Under
               mitmproxy stream_large_bodies, content may be None for NON-routed flows —
               body injection no-ops in that case (companion issue tracks streamed-body scrub).
               LiteLLM-routed flows are buffered (issues #2405/#2409): mitmproxy streams only bodies
               over ``stream_large_bodies`` (= the routed cap), so the mandatory model rewrite
               always sees the whole body.
  - response(): scrubs raw values from inbound responses (defense-in-depth,
                all types); writes back captured tokens via session-scoped PATCH.

Large routed bodies (issues #2405, #2409). mitmproxy decides streaming inside its HTTP layer: it
sets ``request.stream`` when the body is over ``stream_large_bodies`` (checked from Content-Length
before the header hooks and again after every received chunk), and a hook cannot undo the late
check. entrypoint.sh therefore sets ``stream_large_bodies`` to the routed cap (same variable as
below) and no ``body_size_limit``: every request body up to the cap is buffered, so a routed one
always reaches request() whole. This module re-creates the 1 MiB streaming behavior for
NON-routed flows: requestheaders() streams a non-routed request over 1 MiB or of unknown length,
responseheaders() streams a response over 1 MiB, or of unknown length unless textual
(text/*, JSON). Residual: a non-routed chunked text/JSON response over 1 MiB is buffered up to the
cap. Residual: a routed request of unknown length (chunked) over the cap streams unrewritten and
LiteLLM answers its own 400 "Invalid model name" (log: ``Streaming request`` for a routed flow).
Bounds:
  - per request: ``PROXY_ROUTED_MAX_BODY_BYTES`` (default 64 MiB). A Content-Length above it is
    answered 413 at the header phase (before any buffering). A buffered body is held about 3x
    transiently (as received, decoded, re-serialised).
  - concurrency: ``PROXY_ROUTED_BUFFER_CONCURRENCY`` (default 4) slots for routed requests whose
    body is over 1 MiB or of unknown length, waited for at most
    ``PROXY_ROUTED_BUFFER_WAIT_SECONDS`` (default 120), then 503. Worst case with the defaults
    is about 3 x 64 MiB x 4 = 768 MiB transient. Small routed requests never wait.
JSON scope rule: for a routed request with a body whose DECLARED Content-Type is JSON
(``application/json`` with optional parameters, or a ``+json`` suffix) the model rewrite is
mandatory and strict: undecodable / unknown Content-Encoding -> 415, invalid JSON, non-object
JSON, missing / empty / non-string ``model`` -> 400, body unavailable -> 502; the synthetic
response replaces the upstream call, so a raw model name never reaches LiteLLM. A body of any
other (or absent) declared type is forwarded untouched with one diag line; content is never
sniffed. Models in ``passthrough_models`` pass.

Typed injection/scrub handlers are inlined (addon.py must be self-contained
inside the Docker image — it cannot import from the host src/ tree).
"""

from __future__ import (
    annotations,  # lazy annotation evaluation — tcp.TCPFlow removed in mitmproxy 11+
)

import asyncio
import base64
import ipaddress
import json
import logging
import os
import re
import sys
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path

import httpx
from mitmproxy import ctx, http, tcp


def _load_access_events():
    """Issue #1464: the unified event schema sits next to this file (the image copies both).

    The script directory goes on sys.path so it imports however the addon was loaded.
    """
    here = str(Path(__file__).resolve().parent)
    if here not in sys.path:
        sys.path.insert(0, here)
    import access_events as module

    return module


access_events = _load_access_events()

# ---------------------------------------------------------------------------
# Configuration constants
# ---------------------------------------------------------------------------

ALLOWLIST_PATH = "/etc/proxy/allowlist.json"
SESSION_TOKEN_PATH = "/etc/proxy/session_token"
SESSION_ID_PATH = "/etc/proxy/session_id"
LOG_DIR = "/var/log/proxy"
WEBUI_BASE_URL = os.environ.get("WEBUI_BASE_URL", "http://cc-webui.internal:8000")
SOCKS5_LOG_FILENAME = "socks5.log"

_BINARY_CONTENT_TYPES = frozenset({
    "image/", "audio/", "video/",
    "application/octet-stream", "application/zip",
    "application/gzip", "application/pdf",
})

# Matches haiku/sonnet/opus as whole words (case-insensitive). Word boundaries on hyphens
# ensure "opusplan" does NOT match "opus" and "claude-opus-4-7" does match.
_TIER_REGEX = re.compile(r"\b(haiku|sonnet|opus)\b", re.IGNORECASE)

# Issues #2405/#2409: "large" body boundary (1 MiB). Non-routed bodies above it stream; routed
# requests above it take a buffer slot. Not mitmproxy's threshold (that is the routed cap).
LARGE_BODY_BYTES = 1024 * 1024


def _should_stream_request(flow) -> bool:
    """Non-routed request body over 1 MiB or of unknown length (mitmproxy's former 1m rule)."""
    size = _content_length(flow.request.headers)
    if size is not None:
        return size > LARGE_BODY_BYTES
    return bool(flow.request.headers.get("transfer-encoding", ""))


def _should_stream_response(flow) -> bool:
    """Response over 1 MiB, or of unknown length unless textual (kept buffered for scrub/capture)."""
    size = _content_length(flow.response.headers)
    if size is not None:
        return size > LARGE_BODY_BYTES
    ct = flow.response.headers.get("content-type", "").split(";")[0].strip().lower()
    if ct == "text/event-stream":
        return True  # long-lived: never hold it back until the cap
    textual = ct.startswith("text/") or ct == "application/json" or ct.endswith("+json")
    return not textual


def _env_number(name: str, default, cast, minimum):
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        if cast is int and not raw.isdigit():
            raise ValueError(raw)
        value = cast(raw.strip())
    except ValueError:
        value = None
    if value is None or value < minimum:
        logging.getLogger("proxy.addon").warning(
            "ignoring invalid %s=%r, using default %s", name, raw[:32], default
        )
        return default
    return value


ROUTED_MAX_BODY_BYTES = _env_number("PROXY_ROUTED_MAX_BODY_BYTES", 64 * 1024 * 1024, int, 1)
ROUTED_BUFFER_CONCURRENCY = _env_number("PROXY_ROUTED_BUFFER_CONCURRENCY", 4, int, 1)
ROUTED_BUFFER_WAIT_SECONDS = _env_number("PROXY_ROUTED_BUFFER_WAIT_SECONDS", 120.0, float, 0.0)


# ---------------------------------------------------------------------------
# Injection helpers — one function per secret type
# ---------------------------------------------------------------------------

def _inject_generic_headers(flow: http.HTTPFlow, record: dict, placeholder: str) -> bool:
    """Replace placeholder in headers and query string (header phase only)."""
    value = record.get("value", "")
    if not value:
        return False
    modified = False
    for name, val in list(flow.request.headers.items()):
        if placeholder in val:
            flow.request.headers[name] = val.replace(placeholder, value)
            modified = True
    for k, v in list(flow.request.query.items()):
        if placeholder in v:
            flow.request.query[k] = v.replace(placeholder, value)
            modified = True
    return modified


def _inject_generic_body(flow: http.HTTPFlow, record: dict, placeholder: str) -> bool:
    """Replace placeholder in request body bytes (body phase only)."""
    value = record.get("value", "")
    if not value:
        return False
    if flow.request.content and placeholder.encode() in flow.request.content:
        flow.request.content = flow.request.content.replace(
            placeholder.encode(), value.encode()
        )
        return True
    return False


# Keep the original name as an alias so existing unit tests that import
# _inject_generic directly continue to work without modification.
def _inject_generic(flow: http.HTTPFlow, record: dict, placeholder: str) -> bool:
    """Replace placeholder anywhere in headers, query string, and body."""
    modified = _inject_generic_headers(flow, record, placeholder)
    modified |= _inject_generic_body(flow, record, placeholder)
    return modified


def _inject_bearer(flow: http.HTTPFlow, record: dict, placeholder: str) -> bool:
    """Replace entire header value with 'Bearer {value}' when placeholder found."""
    value = record.get("value", "")
    if not value:
        return False
    modified = False
    for name, val in list(flow.request.headers.items()):
        if placeholder in val:
            flow.request.headers[name] = f"Bearer {value}"
            modified = True
    return modified


def _inject_basic_auth(flow: http.HTTPFlow, record: dict, placeholder: str) -> bool:
    """Replace header containing placeholder with 'Basic base64(username:password)'."""
    username = record.get("username") or ""
    password = record.get("value", "")
    if not username and not password:
        return False
    encoded = base64.b64encode(f"{username}:{password}".encode()).decode()
    basic = f"Basic {encoded}"
    modified = False
    for name, val in list(flow.request.headers.items()):
        if placeholder in val:
            flow.request.headers[name] = basic
            modified = True
    return modified


def _inject_api_key_headers(flow: http.HTTPFlow, record: dict, placeholder: str) -> bool:
    """Inject at the configured location (header or query_param) per InjectionSpec."""
    value = record.get("value", "")
    if not value:
        return False
    injection = record.get("injection") or {}
    location = injection.get("location", "header")
    modified = False

    if location == "query_param":
        for k, v in list(flow.request.query.items()):
            if placeholder in v:
                flow.request.query[k] = v.replace(placeholder, value)
                modified = True
    else:
        prefix = injection.get("prefix", "Bearer")
        formatted = f"{prefix} {value}".strip() if prefix else value
        for name, val in list(flow.request.headers.items()):
            if placeholder in val:
                flow.request.headers[name] = formatted
                modified = True
    return modified


# Keep original name as alias for tests that import _inject_api_key directly.
_inject_api_key = _inject_api_key_headers

_INJECT_HEADERS_DISPATCH: dict = {
    "generic":    _inject_generic_headers,
    "api_key":    _inject_api_key_headers,
    "bearer":     _inject_bearer,
    "basic_auth": _inject_basic_auth,
    "oauth2":     _inject_bearer,   # OAuth2 access token injects same as bearer
    "ssh":        lambda _f, _r, _p: False,
}

_INJECT_BODY_DISPATCH: dict = {
    "generic": _inject_generic_body,
    # other types are header-only; absent here is intentional
}

# Legacy alias — keeps _inject_credentials shim and any external callers working.
_INJECT_DISPATCH: dict = {
    "generic":    _inject_generic,
    "api_key":    _inject_api_key_headers,
    "bearer":     _inject_bearer,
    "basic_auth": _inject_basic_auth,
    "oauth2":     _inject_bearer,
    "ssh":        lambda _f, _r, _p: False,
}


def _host_matches_targets(host: str, target_hosts: list) -> bool:
    """Return True if host matches any target. Empty list means unconstrained."""
    if not target_hosts:
        return True
    return any(host == th or host.endswith("." + th) for th in target_hosts)


# ---------------------------------------------------------------------------
# Scrub helpers — defense-in-depth for all types
# ---------------------------------------------------------------------------

def _is_binary_response(flow: http.HTTPFlow) -> bool:
    if not flow.response:
        return True
    ct = flow.response.headers.get("content-type", "")
    return any(ct.startswith(bt) for bt in _BINARY_CONTENT_TYPES)


def _is_sse_response(flow: http.HTTPFlow) -> bool:
    if not flow.response:
        return False
    ct = flow.response.headers.get("content-type", "")
    return ct.startswith("text/event-stream")


def _get_content_encoding(headers) -> str:
    return headers.get("content-encoding", "").strip().lower()


def _is_encoded_response(flow: http.HTTPFlow) -> bool:
    if not flow.response:
        return False
    return _get_content_encoding(flow.response.headers) not in ("", "identity")


def _is_encoded_request(flow: http.HTTPFlow) -> bool:
    return _get_content_encoding(flow.request.headers) not in ("", "identity")


def _content_length(headers) -> int | None:
    """Declared Content-Length, or None when absent/unparseable (unknown, e.g. chunked)."""
    raw = headers.get("content-length", "")
    try:
        value = int(str(raw).strip())
    except ValueError:
        return None
    return value if value >= 0 else None


def _is_json_content_type(headers) -> bool:
    media = headers.get("content-type", "").split(";", 1)[0].strip().lower()
    return media == "application/json" or media.endswith("+json")


def _scrub_response_headers(flow: http.HTTPFlow, value: str, placeholder: str) -> bool:
    if not flow.response:
        return False
    modified = False
    for name, val in list(flow.response.headers.items()):
        if value in val:
            flow.response.headers[name] = val.replace(value, placeholder)
            modified = True
    return modified


def _scrub_response_body(flow: http.HTTPFlow, value: str, placeholder: str) -> bool:
    if not flow.response or not flow.response.content:
        return False
    if _is_binary_response(flow):
        return False
    enc_val = value.encode()
    if enc_val not in flow.response.content:
        return False
    flow.response.content = flow.response.content.replace(enc_val, placeholder.encode())
    return True


def _capture_from_response(flow: http.HTTPFlow, record: dict) -> str | None:
    """Try to extract a new token value from the response using configured matchers."""
    scrub_cfg = record.get("scrub") or {}
    if not scrub_cfg:
        return None

    url_path_pattern = scrub_cfg.get("url_path")
    if url_path_pattern and url_path_pattern not in flow.request.path:
        return None

    if not flow.response or not flow.response.content:
        return None

    # JSON-path matcher (simple dotted-path only, e.g. "$.access_token")
    jsonpath_expr = scrub_cfg.get("matcher_jsonpath")
    if jsonpath_expr:
        try:
            body = json.loads(flow.response.content)
            parts = jsonpath_expr.lstrip("$.").split(".")
            node = body
            for part in parts:
                node = node[part]
            if isinstance(node, str):
                return node
        except Exception:
            pass

    # Regex matcher
    regex_expr = scrub_cfg.get("matcher_regex")
    if regex_expr:
        try:
            text = flow.response.content.decode("utf-8", errors="replace")
            m = re.search(regex_expr, text)
            if m:
                return m.group(1) if m.lastindex else m.group(0)
        except Exception:
            pass

    return None


def _scrub_everywhere(
    flow: http.HTTPFlow, record: dict, placeholder: str
) -> tuple[bool, str | None]:
    """Scrub raw value from response headers and body. Return (modified, captured)."""
    value = record.get("value", "")
    if not value:
        return False, None

    modified = False
    modified |= _scrub_response_headers(flow, value, placeholder)
    modified |= _scrub_response_body(flow, value, placeholder)

    captured = None
    scrub_cfg = record.get("scrub") or {}
    if scrub_cfg.get("update_on_change"):
        captured = _capture_from_response(flow, record)

    return modified, captured


# ---------------------------------------------------------------------------
# Streaming chunk-filter helpers (issue #1400)
# ---------------------------------------------------------------------------

def _make_chunk_filter(pairs: list[tuple[bytes, bytes]]):
    """Return a stateful per-chunk replacement callable for mitmproxy stream hooks.

    The callable accepts bytes chunks from mitmproxy's stream interface.
    The end-of-stream sentinel is b"" (per mitmproxy proxy/layers/http/__init__.py).
    Pairs are sorted longest-needle-first so greedy bytes.replace doesn't leave
    prefix remnants when two needles overlap (e.g. b"AB" shadowed by b"ABC").

    Performance note: uses N bytes.replace() calls per emit (one per pair).
    For typical 1-10 secrets this is dominated by network I/O. Aho-Corasick
    is the deferred optimisation if profiling reveals a hot path.
    """
    if not pairs:
        raise ValueError("pairs must be non-empty")
    # Longest needle first — prevents prefix-needle from eating bytes that
    # should match a longer needle.
    pairs = sorted(pairs, key=lambda p: len(p[0]), reverse=True)
    max_needle_len = max(len(needle) for needle, _ in pairs)
    overlap = max(0, max_needle_len - 1)
    carry = bytearray()

    def _filter_chunk(chunk: bytes):
        if chunk == b"":
            # End-of-stream: flush whatever remains in the carry buffer.
            result = bytes(carry)
            carry.clear()
            for needle, replacement in pairs:
                result = result.replace(needle, replacement)
            return result
        # Apply replacements to the full buf (carry + chunk) before splitting.
        # This ensures needles that span the carry/chunk boundary are caught.
        buf = bytes(carry) + chunk
        for needle, replacement in pairs:
            buf = buf.replace(needle, replacement)
        split_at = len(buf) - overlap
        if split_at > 0:
            carry[:] = buf[split_at:]
            return buf[:split_at]
        carry[:] = buf
        return []

    return _filter_chunk


def _make_unbuffered_chunk_filter(pairs: list[tuple[bytes, bytes]]):
    """Per-chunk replacement with NO carry buffer — for SSE/streamed responses.

    Cross-chunk-boundary needle detection is sacrificed for liveness;
    per-chunk single-shot scrubbing still applies as a defense-in-depth.
    Accepted residual risk: a secret that straddles two SSE chunk boundaries
    will not be redacted. SSE chunks are typically full text lines, so this
    boundary is bounded by the mitmproxy emit size, not arbitrary splits.
    """
    if not pairs:
        raise ValueError("pairs must be non-empty")
    pairs = sorted(pairs, key=lambda p: len(p[0]), reverse=True)

    def _filter_chunk(chunk: bytes) -> bytes:
        if chunk == b"":
            return b""
        buf = chunk
        for needle, replacement in pairs:
            buf = buf.replace(needle, replacement)
        return buf

    return _filter_chunk


def _build_request_pairs(records: dict, host: str) -> list[tuple[bytes, bytes]]:
    """Build (placeholder_bytes, value_bytes) pairs for outbound body injection.

    Only record types present in _INJECT_BODY_DISPATCH are eligible — the same
    gate that governs the buffered body path in request(). Currently "generic" only;
    adding a new body-injectable type to _INJECT_BODY_DISPATCH automatically
    includes it here.
    """
    result = []
    for ph, record in records.items():
        if not _host_matches_targets(host, record.get("target_hosts") or []):
            continue
        if record.get("type", "generic") not in _INJECT_BODY_DISPATCH:
            continue
        value = record.get("value", "")
        if not value:
            continue
        result.append((ph.encode(), value.encode()))
    return result


def _build_response_pairs(records: dict, host: str) -> list[tuple[bytes, bytes]]:
    """Build (value_bytes, placeholder_bytes) pairs for inbound body scrub.

    All record types are eligible — defense-in-depth: any secret value that
    reaches a response body (regardless of type) is replaced with its placeholder.
    """
    result = []
    for ph, record in records.items():
        if not _host_matches_targets(host, record.get("target_hosts") or []):
            continue
        value = record.get("value", "")
        if not value:
            continue
        result.append((value.encode(), ph.encode()))
    return result


# ---------------------------------------------------------------------------
# OAuth2 refresh helpers
# ---------------------------------------------------------------------------

def _should_refresh(record: dict) -> bool:
    if record.get("type") != "oauth2":
        return False
    refresh_cfg = record.get("refresh") or {}
    expires_at_str = refresh_cfg.get("expires_at")
    if not expires_at_str:
        return False
    try:
        exp = datetime.fromisoformat(
            expires_at_str.replace("Z", "+00:00") if expires_at_str.endswith("Z") else expires_at_str
        )
        if exp.tzinfo is None:
            exp = exp.replace(tzinfo=UTC)
        buffer = int(refresh_cfg.get("buffer_seconds", 60))
        return datetime.now(UTC) >= exp - timedelta(seconds=buffer)
    except Exception:
        return False


async def _do_refresh(record: dict, get_partner_value) -> dict:
    """POST to token_url, return dict of updated fields."""
    r = record.get("refresh") or {}
    token_url = r.get("token_url", "")
    client_id = r.get("client_id", "")
    refresh_token_name = r.get("refresh_token_secret_name", "")
    client_secret_name = r.get("client_secret_secret_name")

    if not token_url or not refresh_token_name:
        raise ValueError("oauth2 refresh requires token_url and refresh_token_secret_name")

    refresh_token = await get_partner_value(refresh_token_name)
    if not refresh_token:
        raise ValueError(f"refresh token '{refresh_token_name}' is empty or missing")

    data: dict = {
        "grant_type": "refresh_token",
        "refresh_token": refresh_token,
        "client_id": client_id,
    }
    if client_secret_name:
        cs = await get_partner_value(client_secret_name)
        if cs:
            data["client_secret"] = cs

    async with httpx.AsyncClient() as client:
        resp = await client.post(token_url, data=data, timeout=30.0)
        resp.raise_for_status()
        body = resp.json()

    new_access = body.get("access_token")
    if not new_access:
        raise ValueError(f"token_url response missing access_token: {list(body.keys())}")

    updates: dict = {"value": new_access}
    updated_refresh = dict(r)

    new_refresh_token = body.get("refresh_token")
    if new_refresh_token:
        updates["_new_refresh_token"] = new_refresh_token
        updates["_new_refresh_token_name"] = refresh_token_name

    expires_in = body.get("expires_in")
    if expires_in:
        new_exp = datetime.now(UTC) + timedelta(seconds=int(expires_in))
        updated_refresh["expires_at"] = new_exp.isoformat()
        updates["refresh"] = updated_refresh

    return updates


# ---------------------------------------------------------------------------
# Redacted traffic capture (issue #2416)
# ---------------------------------------------------------------------------

CAPTURE_DEFAULT_MAX_BYTES = 32 * 1024 * 1024
_REDACTED = b"[REDACTED]"
_CAPTURE_HEADER_NAMES = frozenset({
    b"authorization", b"proxy-authorization", b"x-api-key", b"api-key", b"cookie", b"set-cookie",
})
# Any other header whose NAME suggests a credential is redacted too.
_CAPTURE_HEADER_HINTS = (b"auth", b"token", b"secret", b"api-key", b"apikey", b"cookie",
                         b"password", b"credential")
_CAPTURE_QUERY_RE = re.compile(
    rb"([?&;][^=&#;]*(?:key|token|secret|auth|password|passwd|sig|credential)[^=&#;]*=)[^&#;]*",
    re.IGNORECASE,
)
_CAPTURE_MIN_SECRET_LEN = 4


def _secret_variants(value: str) -> set[bytes]:
    """Byte forms a secret can take on the wire: raw, URL-encoded, JSON-escaped."""
    from urllib.parse import quote, quote_plus

    forms = {
        value,
        quote(value, safe=""),
        quote_plus(value),
        json.dumps(value)[1:-1],
        json.dumps(value, ensure_ascii=False)[1:-1],
    }
    return {f.encode("utf-8", "replace") for f in forms if len(f) >= _CAPTURE_MIN_SECRET_LEN}


def _redact_bytes(data: bytes, pairs: list[tuple[bytes, bytes]]) -> bytes:
    for needle, label in pairs:
        if needle in data:
            data = data.replace(needle, label)
    return data


def _redact_header_fields(fields, pairs):
    out = []
    for name, value in fields:
        low = name.lower()
        if not low.startswith(b":") and (
            low in _CAPTURE_HEADER_NAMES or any(h in low for h in _CAPTURE_HEADER_HINTS)
        ):
            out.append((name, _REDACTED))
        else:
            out.append((name, _redact_bytes(value, pairs)))
    return tuple(out)


def _redact_message(msg, pairs) -> None:
    """Redact headers and body of a request/response COPY in place (never the live flow)."""
    msg.headers.fields = _redact_header_fields(msg.headers.fields, pairs)
    if msg.trailers:
        msg.trailers.fields = _redact_header_fields(msg.trailers.fields, pairs)
    if msg.raw_content is None:
        return
    try:
        decoded = msg.content  # strict: raises ValueError on an undecodable encoding
    except ValueError:
        # Cannot see inside the body, so it cannot be proven free of secrets: drop it.
        if "content-encoding" in msg.headers:
            del msg.headers["content-encoding"]
        msg.raw_content = b"[body omitted: undecodable content-encoding]"
        return
    if decoded is None:
        return
    new = _redact_bytes(decoded, pairs)
    if new != decoded:
        msg.content = new
    # Defense in depth: raw (possibly still encoded) bytes.
    raw = msg.raw_content
    if raw is not None:
        raw_new = _redact_bytes(raw, pairs)
        if raw_new != raw:
            msg.raw_content = raw_new
    if "content-length" in msg.headers and msg.raw_content is not None:
        msg.headers["content-length"] = str(len(msg.raw_content))


def _redact_flow_copy(f, pairs) -> None:
    """Redact the request, response and error text of a flow copy in place."""
    req = f.request
    path = _CAPTURE_QUERY_RE.sub(rb"\1[REDACTED]", req.path.encode("utf-8", "surrogateescape"))
    req.path = _redact_bytes(path, pairs).decode("utf-8", "surrogateescape")
    _redact_message(req, pairs)
    if f.response is not None:
        _redact_message(f.response, pairs)
    if f.error is not None and getattr(f.error, "msg", None):
        f.error.msg = _redact_bytes(f.error.msg.encode("utf-8", "replace"), pairs).decode(
            "utf-8", "replace"
        )
    keep = ("credential_used", "routed_via_litellm", "original_host", "denied", "rewrite_failed")
    f.metadata = {
        k: v for k, v in f.metadata.items()
        if k in keep and isinstance(v, (str, bool, int, type(None)))
    }
    f.comment = ""


def _path_no_query(flow) -> str:
    """Request path without its query string / fragment (log lines must not carry secrets)."""
    return flow.request.path.split("?", 1)[0].split("#", 1)[0]


def _file_size(fh) -> int:
    try:
        return os.fstat(fh.fileno()).st_size
    except (OSError, ValueError, AttributeError):
        return 0


def _response_bytes(response) -> int | None:
    """Response size in bytes, or None when unknown (a streamed body has no buffered content)."""
    if response is None:
        return None
    try:
        content = response.content
    except ValueError:
        content = None
    if content is not None:
        return len(content)
    return _content_length(response.headers)


def _latency_ms(flow) -> int | None:
    """Request start to response end in ms (now, for a synthetic response), else None."""
    start = getattr(flow.request, "timestamp_start", None)
    response = flow.response
    end = getattr(response, "timestamp_end", None) if response else None
    if not isinstance(end, (int, float)):
        end = time.time() if response else None
    if not isinstance(start, (int, float)) or end is None:
        return None
    return max(0, round((end - start) * 1000))


def _open_log(path: Path, **kwargs):
    """Open a sidecar log for append; a permission problem degrades to no log, never a crash."""
    try:
        return open(path, "a", **kwargs)  # noqa: SIM115
    except OSError as exc:
        print(f"[proxy] cannot open {path}: {exc.__class__.__name__}; continuing without it",
              file=sys.stderr)
        return None


# ---------------------------------------------------------------------------
# Main addon class
# ---------------------------------------------------------------------------

# Issue #2333: a live Provider Model switch changes the backend's routing entry mid-session, so
# the addon re-reads it (instead of only once in running()) before rewriting a request's model.
# At most one fetch per TTL, with a tight timeout: this is on the request path.
ROUTING_REFRESH_TTL_SECONDS = 1.0
ROUTING_FETCH_TIMEOUT_SECONDS = 1.0


class ProxyAddon:
    """Typed-secret proxy addon. Fetches secrets via REST at load; injects/scrubs per-type."""

    # Issue #2333 routing-refresh state (class-level defaults: the lock is created lazily).
    _routing_checked_at: float = 0.0
    _routing_refresh_warned: bool = False
    _routing_refresh_lock: asyncio.Lock | None = None
    _diag_log_file = None
    _log_cap: access_events.LogCap | None = None  # issue #1464 size cap of access.log
    _log_errors = 0
    _buffer_slots: asyncio.Semaphore | None = None  # issue #2405 (created lazily on the loop)

    def __init__(self):
        self._session_token: str = ""
        self._session_id: str = ""
        self._known_secrets: dict[bytes, bytes] = {}
        self._pairs_key: tuple | None = None
        self._pairs_cache: list[tuple[bytes, bytes]] = []
        self._capture_fh = None
        self._capture_size = 0
        self._capture_off = False
        self._capture_cap_logged = False
        self._capture_errors = 0
        self._records: dict[str, dict] = {}        # placeholder → full record dict
        self._refresh_locks: dict[str, asyncio.Lock] = {}
        self._routing: dict = {
            "hostname_rewrites": {},
            "virtual_key": None,
            "model_map": {},
            "default_model": None,
        }
        self.allowed_domains: set[str] = set()
        self.logger = logging.getLogger("proxy.addon")
        self._log_file = None
        self._socks5_log_file = None
        self._diag_log_file = None
        if Path(LOG_DIR).is_dir():
            self._log_file = _open_log(Path(LOG_DIR) / "access.log", buffering=1)  # line-buffered
            self._socks5_log_file = _open_log(Path(LOG_DIR) / SOCKS5_LOG_FILENAME, buffering=1)
            self._diag_log_file = _open_log(Path(LOG_DIR) / "diag.log", buffering=1)

    def load(self, loader) -> None:
        """Read session config files. Secret fetch happens in running()."""
        # Issue #2416: redacting capture writer (inactive while proxy_capture_file is empty).
        loader.add_option("proxy_capture_file", str, "",
                          "Write a redacted flow capture to this file (empty = off)")
        loader.add_option("proxy_capture_max_bytes", int, CAPTURE_DEFAULT_MAX_BYTES,
                          "Upper bound for the capture file in bytes (whole flows only)")
        try:
            self._session_token = Path(SESSION_TOKEN_PATH).read_text().strip()
            self._session_id = Path(SESSION_ID_PATH).read_text().strip()
        except FileNotFoundError as exc:
            ctx.log.error(f"[proxy] Session files not found: {exc}. No credentials loaded.")
            return

        data = json.loads(Path(ALLOWLIST_PATH).read_text())
        self.allowed_domains = set(data.get("domains", []))
        ctx.log.info(f"[proxy] Loaded {len(self.allowed_domains)} allowed domains")

    async def running(self) -> None:
        """Fetch secrets and routing config after proxy is fully started (async-capable hook)."""
        if not self._session_id:
            return  # load() didn't complete successfully
        try:
            self._records = await self._fetch_resolve()
            self._refresh_locks = {ph: asyncio.Lock() for ph in self._records}
            ctx.log.info(
                f"[proxy] Loaded {len(self._records)} secret(s) for session {self._session_id}"
            )
        except Exception as exc:
            ctx.log.error(f"[proxy] Failed to fetch secrets for session {self._session_id}: {self._scrub_text(exc)}")

        fetch_error_class = None
        try:
            self._routing = await self._fetch_routing()
            self._routing_checked_at = time.monotonic()
            if self._routing["hostname_rewrites"]:
                ctx.log.info(
                    f"[proxy] Routing enabled: {self._routing['hostname_rewrites']}"
                )
        except Exception as exc:
            fetch_error_class = exc.__class__.__name__
            ctx.log.warn(
                f"[proxy] Failed to fetch routing for session {self._session_id}: {self._scrub_text(exc)}"
            )
            self._routing = {"hostname_rewrites": {}, "virtual_key": None, "model_map": {}, "default_model": None}

        self._write_startup_log(fetch_error_class)
        self._emit_routing_startup(fetch_error_class)

    async def requestheaders(self, flow: http.HTTPFlow) -> None:
        """Fires after client headers arrive, before upstream forwarding.

        Performs LiteLLM hostname rewrite (Phase 3), allowlist enforcement,
        OAuth2 refresh, and all header/query injection. Body injection is
        deferred to request() where content is available (or no-ops when streaming).
        """
        # Capture original destination before any rewrite so the access log can
        # show the intended upstream host (e.g. api.anthropic.com) rather than
        # the LiteLLM-rewritten host (e.g. cc-webui.internal:4000).
        flow.metadata["original_host"] = flow.request.pretty_host

        # ── LiteLLM hostname rewrite (Phase 3) ────────────────────────────────
        # Applied before the allowlist check so the rewritten host
        # (cc-webui.internal) is what gets allowlisted — it is already present
        # in allowlist.json.
        rewrites = self._routing["hostname_rewrites"]
        vkey = self._routing.get("virtual_key")
        src_host = flow.request.pretty_host
        if src_host in rewrites and vkey:
            target = rewrites[src_host]              # e.g. "cc-webui.internal:4000"
            host_part, _, port_str = target.partition(":")
            port = int(port_str) if port_str else 80
            flow.request.host = host_part
            flow.request.port = port
            flow.request.scheme = "http"             # LiteLLM is plain HTTP on the host
            flow.request.headers["x-api-key"] = vkey
            flow.request.headers["Authorization"] = f"Bearer {vkey}"
            flow.metadata["routed_via_litellm"] = True
            ctx.log.info(f"[proxy] Routed {src_host} -> {target}")

        host = flow.request.pretty_host
        client_ip = (
            flow.client_conn.peername[0] if flow.client_conn.peername else "unknown"
        )

        if not self._is_allowed(host):
            shown = self._scrub_text(_path_no_query(flow))
            ctx.log.warn(f"[proxy] DENY {client_ip} -> {host}{shown}")
            flow.response = http.Response.make(
                403,
                json.dumps({"error": "domain_blocked", "domain": host}),
                {"Content-Type": "application/json"},
            )
            flow.metadata["denied"] = True
            self._write_access_log(
                flow, allowed=False, event="deny", deny_reason="not_allowlisted"
            )
            return

        credential_used = None
        for ph, record in self._records.items():
            target_hosts = record.get("target_hosts") or []
            if not _host_matches_targets(host, target_hosts):
                continue
            # Sentinel guard: when the request was rewritten to LiteLLM, skip
            # secret injection so Anthropic-targeted secrets don't overwrite the
            # virtual key that was just installed by the rewrite block above.
            if flow.metadata.get("routed_via_litellm"):
                continue
            secret_type = record.get("type", "generic")

            # Per-placeholder lock prevents parallel refresh on the same token.
            if secret_type == "oauth2" and _should_refresh(record):
                lock = self._refresh_locks.get(ph)
                if lock:
                    async with lock:
                        if _should_refresh(record):   # double-check after acquiring lock
                            try:
                                updates = await _do_refresh(record, self._get_partner_value)
                                record.update(updates)
                                await self._patch_secret(record["name"], updates)
                                # Update rotated refresh token record if present
                                new_rt_name = updates.get("_new_refresh_token_name")
                                new_rt_val = updates.get("_new_refresh_token")
                                if new_rt_name and new_rt_val:
                                    for rec2 in self._records.values():
                                        if rec2.get("name") == new_rt_name:
                                            rec2["value"] = new_rt_val
                                            await self._patch_secret(new_rt_name, {"value": new_rt_val})
                                            break
                            except Exception as exc:
                                ctx.log.warn(
                                    f"[proxy] Refresh failed for {record['name']}: {self._scrub_text(exc)}"
                                )
                                await self._emit_ui_event("secret_refresh_failed", {
                                    "secret_name": record["name"],
                                    "error": str(exc),
                                })

            inject_fn = _INJECT_HEADERS_DISPATCH.get(secret_type, _inject_generic_headers)
            if inject_fn(flow, record, ph):
                credential_used = record.get("name")

        flow.metadata["credential_used"] = credential_used
        if credential_used:
            ctx.log.info(
                f"[proxy] ALLOW {client_ip} -> {host}{self._scrub_text(_path_no_query(flow))} [cred:{credential_used}]"
            )
        else:
            ctx.log.info(f"[proxy] ALLOW {client_ip} -> {host}{self._scrub_text(_path_no_query(flow))}")

        # Install per-chunk body-injection filter for streamed requests (#1400).
        # Header-side substitution above already covers headers/query; this covers
        # bodies that mitmproxy streams (flow.request.content will be None in
        # request() under stream_large_bodies).
        # Routed flows are never touched: mitmproxy buffers them up to the cap (#2409), and
        # request() injects into the buffered body.
        request_pairs = _build_request_pairs(self._records, host)
        # A routed flow is only "buffered" when there is something to rewrite or inject; any
        # other flow keeps the pre-#2409 streaming rule.
        buffered_routed = bool(flow.metadata.get("routed_via_litellm")) and bool(
            self._routing.get("default_model") or request_pairs
        )
        if request_pairs and not buffered_routed and not _is_encoded_request(flow):
            flow.request.stream = _make_chunk_filter(request_pairs)
        elif not buffered_routed and not request_pairs and _should_stream_request(flow):
            # stream_large_bodies equals the routed cap, so non-routed bodies between 1 MiB and
            # the cap would be buffered; stream them here as before (#2409). With secret records
            # an encoded body stays buffered so request() can still inject into it.
            flow.request.stream = True

        # Issue #2405: size cap and buffer slot for routed requests.
        if buffered_routed:
            await self._buffer_routed_request(flow)

    async def request(self, flow: http.HTTPFlow) -> None:
        """Body-only injection phase. Allowlist and OAuth refresh already handled in requestheaders()."""
        # The body is complete (or the flow is being answered): free the buffer slot first.
        self._release_buffer_slot(flow)
        if flow.metadata.get("denied") or flow.metadata.get("rewrite_failed"):
            return
        host = flow.request.pretty_host
        for ph, record in self._records.items():
            if not _host_matches_targets(host, record.get("target_hosts") or []):
                continue
            inject_fn = _INJECT_BODY_DISPATCH.get(record.get("type", "generic"))
            if inject_fn is None:
                continue
            inject_fn(flow, record, ph)

        if flow.metadata.get("routed_via_litellm"):
            await self._refresh_routing()
            failure = self._rewrite_routed_request(flow)
            if failure:
                self._fail_rewrite(flow, *failure)
                return
            self._maybe_drop_temperature(flow)

    async def _buffer_routed_request(self, flow: http.HTTPFlow) -> None:
        """Issues #2405/#2409: size cap and buffer slot (routed only; mitmproxy buffers the body)."""
        size = _content_length(flow.request.headers)
        if size is not None and size > ROUTED_MAX_BODY_BYTES:
            self._fail_rewrite(
                flow, 413, "body_too_large",
                f"request body of {size} bytes exceeds the proxy limit of "
                f"{ROUTED_MAX_BODY_BYTES} bytes for LiteLLM-routed requests; "
                "raise PROXY_ROUTED_MAX_BODY_BYTES",
            )
            return
        # A request that cannot carry a body (no length, no Transfer-Encoding, bodiless method)
        # never takes a slot: bounded concurrency is for real uploads only.
        bodiless = (
            size is None
            and not flow.request.headers.get("transfer-encoding", "")
            and flow.request.method.upper() in ("GET", "HEAD", "DELETE", "OPTIONS")
        )
        if not bodiless and (size is None or size > LARGE_BODY_BYTES):
            if self._buffer_slots is None:
                self._buffer_slots = asyncio.Semaphore(ROUTED_BUFFER_CONCURRENCY)
            try:
                await asyncio.wait_for(
                    self._buffer_slots.acquire(), timeout=ROUTED_BUFFER_WAIT_SECONDS
                )
            except TimeoutError:
                self._fail_rewrite(
                    flow, 503, "buffer_capacity",
                    "too many concurrent large LiteLLM-routed requests "
                    f"(limit {ROUTED_BUFFER_CONCURRENCY}); retry shortly or raise "
                    "PROXY_ROUTED_BUFFER_CONCURRENCY",
                )
                return
            flow.metadata["buffer_slot"] = True
        ctx.log.info(
            f"[proxy] buffering routed request (size={'unknown' if size is None else size})"
        )

    def _release_buffer_slot(self, flow: http.HTTPFlow) -> None:
        """Idempotent: the per-flow token guarantees one release per acquire."""
        if flow.metadata.pop("buffer_slot", False) and self._buffer_slots is not None:
            self._buffer_slots.release()

    def error(self, flow: http.HTTPFlow) -> None:
        """Flow error (e.g. client disconnected mid-upload): never leak a buffer slot."""
        self._release_buffer_slot(flow)
        if not flow.metadata.get("access_logged"):
            # Upstream error / timeout / client disconnect: the error text is never logged.
            self._write_access_log(flow, allowed=True, event="error", error_code="flow_error")
        self._capture_flow(flow)

    def _fail_rewrite(self, flow: http.HTTPFlow, status: int, code: str, message: str) -> None:
        """Answer a routed request the proxy cannot forward correctly (never reaches LiteLLM).

        The message names the cause only: no body content, no credentials.
        """
        self._release_buffer_slot(flow)
        # mitmproxy refuses a preset response together with streaming (it set stream for a
        # Content-Length over the cap, #2409).
        flow.request.stream = False
        flow.metadata["rewrite_failed"] = code
        flow.response = http.Response.make(
            status,
            json.dumps({
                "error": "proxy_model_rewrite_failed",
                "code": code,
                "message": message,
                "detail": f"{status} {code}",
            }),
            {"Content-Type": "application/json"},
        )
        self._write_diag(f"routed request refused: {status} {code}: {message}")
        ctx.log.warn(f"[proxy] routed request refused: {status} {code}")
        self._write_access_log(flow, allowed=True, event="error", error_code=code)

    def _rewrite_routed_request(self, flow: http.HTTPFlow) -> tuple[int, str, str] | None:
        """Mandatory model rewrite for routed flows. Returns (status, code, message) on failure."""
        if not self._routing.get("default_model"):
            self._write_diag("routed request forwarded without rewrite: routing has no default_model")
            return None
        headers = flow.request.headers
        hinted = (_content_length(headers) or 0) > 0 or bool(headers.get("transfer-encoding", ""))
        try:
            content = flow.request.content
        except ValueError:
            content, hinted = b"?", True  # undecodable: judged below
        if content is None:
            hinted = True  # not buffered although routing now rewrites (refresh race): fail closed
        if not (hinted or content):
            return None  # empty body: no model to leak
        if not _is_json_content_type(headers):
            self._write_diag(
                "routed non-JSON body forwarded without rewrite: "
                f"content-type={headers.get('content-type', '')[:80]!r}"
            )
            return None
        return self._rewrite_model_in_body(flow)

    def responseheaders(self, flow: http.HTTPFlow) -> None:
        """Install per-chunk scrub filter for streamed responses (#1400).

        Fires when response headers arrive, before body streaming begins.
        Skips installation for:
          - denied flows (set in requestheaders())
          - binary responses (Content-Type in _BINARY_CONTENT_TYPES)
          - flows with no records targeting this host
        """
        if flow.metadata.get("denied"):
            return
        response_pairs = _build_response_pairs(
            self._records, flow.request.pretty_host
        )
        # stream_large_bodies equals the routed cap (#2409): keep streaming large responses
        # here. The scrub-filter wiring below still overrides this with the filter. An encoded
        # unknown-length response on a host with secret records stays buffered (as before below
        # 1 MiB) so response() can scrub its decoded body.
        if _should_stream_response(flow) and not (
            response_pairs
            and _is_encoded_response(flow)
            and _content_length(flow.response.headers) is None
        ):
            flow.response.stream = True
        if _is_binary_response(flow):
            return
        if _is_encoded_response(flow):
            return
        if not response_pairs:
            return
        # Issue #1425: SSE responses must not buffer carry bytes — use unbuffered filter.
        if _is_sse_response(flow):
            flow.response.stream = _make_unbuffered_chunk_filter(response_pairs)
        else:
            flow.response.stream = _make_chunk_filter(response_pairs)

    async def _refresh_routing(self) -> None:
        """Issue #2333: re-fetch routing (at most once per TTL, single-flight) so a live model
        switch reaches the next request. Keeps the last good routing on any failure.

        ``self._routing`` is only ever replaced wholesale, never mutated, so a request that
        already took its snapshot sees the old or the new routing, never a mix. A payload with no
        virtual key (backend lost the session's entry) or an older version is ignored.
        """
        if not self._session_id or not self._routing.get("virtual_key"):
            return
        if time.monotonic() - self._routing_checked_at < ROUTING_REFRESH_TTL_SECONDS:
            return
        if self._routing_refresh_lock is None:
            self._routing_refresh_lock = asyncio.Lock()
        async with self._routing_refresh_lock:
            if time.monotonic() - self._routing_checked_at < ROUTING_REFRESH_TTL_SECONDS:
                return
            try:
                fresh = await self._fetch_routing(timeout=ROUTING_FETCH_TIMEOUT_SECONDS)
            except Exception as exc:
                if not self._routing_refresh_warned:
                    self._routing_refresh_warned = True
                    self._emit(source="routing", event="error", error_code="routing_fetch_failed",
                               detail={"fetch_error_class": exc.__class__.__name__})
                    self._write_diag(f"routing refresh failed, keeping cached routing: {self._scrub_text(exc)}")
                return
            finally:
                self._routing_checked_at = time.monotonic()
            self._routing_refresh_warned = False
            if not fresh.get("virtual_key"):
                return
            if int(fresh.get("version") or 0) < int(self._routing.get("version") or 0):
                return
            if (fresh.get("default_model"), fresh.get("model_map")) != (
                self._routing.get("default_model"), self._routing.get("model_map"),
            ):
                self._write_diag(
                    f"routing refreshed: default_model {self._routing.get('default_model')} "
                    f"-> {fresh.get('default_model')} (version {fresh.get('version')})"
                )
            changed = int(fresh.get("version") or 0) != int(self._routing.get("version") or 0)
            self._routing = fresh
            if changed:
                self._emit(source="routing", event="route",
                           detail={"routing_enabled": True, "has_virtual_key": True,
                                   "default_model": fresh.get("default_model"),
                                   "rewrite_hosts": list(fresh.get("hostname_rewrites") or {})},
                           litellm_model=fresh.get("default_model"),
                           catalog_entry=access_events.catalog_entry_of(fresh.get("default_model")))

    def _rewrite_model_in_body(self, flow: http.HTTPFlow) -> tuple[int, str, str] | None:
        """Rewrite top-level `model` field in the JSON body to the LiteLLM alias.

        Routes by tier when model_map is populated; rewrites to default_model otherwise.
        Works on mitmproxy's decoded content (Content-Encoding handled by the request object,
        which re-encodes and fixes Content-Length on assignment). Returns None on success
        (including pass-through models) or ``(status, code, message)`` when the body cannot be
        rewritten (issue #2405: the caller answers instead of forwarding the raw name).
        """
        routing = self._routing  # one snapshot per request (issue #2333): never a mix of old/new
        default_model = routing.get("default_model")
        if not default_model:
            return None
        try:
            content = flow.request.content
        except ValueError:
            enc = _get_content_encoding(flow.request.headers)[:64]
            return (415, "unsupported_encoding",
                    f"request body could not be decoded (content-encoding: {enc!r})")
        if content is None:
            return (502, "body_unavailable",
                    "request body was not buffered by the proxy, so the model cannot be rewritten")
        try:
            body = json.loads(content)
        except (json.JSONDecodeError, UnicodeDecodeError, RecursionError):
            return (400, "invalid_json", "request body is not valid JSON")
        if not isinstance(body, dict):
            return (400, "invalid_json", "request body is not a JSON object")
        original = body.get("model")
        if not isinstance(original, str) or not original:
            return (400, "model_missing",
                    "request body has no string 'model' field to route")
        # Issue #2285: aliases the session explicitly routes itself (Auto Mode classifier).
        if original in (routing.get("passthrough_models") or []):
            return None
        model_map = routing.get("model_map") or {}
        if model_map:
            match = _TIER_REGEX.search(original)
            tier = match.group(1).lower() if match else None
            rewritten = (model_map.get(tier) if tier else None) or model_map.get("default", default_model)
        else:
            rewritten = default_model
        if not rewritten or rewritten == original:
            return None
        body["model"] = rewritten
        try:
            flow.request.content = json.dumps(body).encode()
        except ValueError:
            return (415, "unsupported_encoding", "request body could not be re-encoded")
        flow.metadata["model_rewrite"] = (original, rewritten)
        ctx.log.info(f"[proxy] model rewrite: {original} -> {rewritten}")
        return None

    def _maybe_drop_temperature(self, flow: http.HTTPFlow) -> None:
        """Drop temperature from requests routed to OpenAI models.

        gpt-5 family models reject temperature=0 (the default LiteLLM injects
        during Anthropic→OpenAI translation). Dropping it lets the model use its
        own default, which avoids the UnsupportedParamsError.
        """
        rewrite = flow.metadata.get("model_rewrite")
        if not rewrite:
            return
        _original, rewritten = rewrite
        catalog_id = rewritten.split("--", 1)[0] if "--" in rewritten else ""
        if not catalog_id.startswith("openai"):
            return
        try:
            content = flow.request.content
            if content is None:
                return
            body = json.loads(content)
            if not isinstance(body, dict) or "temperature" not in body:
                return
            del body["temperature"]
            flow.request.content = json.dumps(body).encode()
        except (ValueError, RecursionError):
            return  # cosmetic: never fails the request
        self._write_diag(f"temperature dropped for {rewritten}")

    # -- Issue #2416: redacting capture ------------------------------------------------------


    def _secret_pairs(self) -> list[tuple[bytes, bytes]]:
        """(needle, label) for every secret value seen so far, longest first.

        Values are only ever added (never dropped), so a token retired by an OAuth refresh keeps
        being redacted for the life of the process.
        """
        known = self._known_secrets  # needle -> label
        candidates: list[tuple[str, str]] = []
        for record in self._records.values():
            name = record.get("name") or "secret"
            for key in ("value", "_new_refresh_token"):
                if isinstance(record.get(key), str):
                    candidates.append((record[key], name))
            if record.get("type") == "basic_auth" and record.get("username") and record.get("value"):
                basic = base64.b64encode(f"{record['username']}:{record['value']}".encode()).decode()
                candidates.append((basic, name))
        vkey = (self._routing or {}).get("virtual_key")
        if isinstance(vkey, str):
            candidates.append((vkey, "key"))
        if self._session_token:
            candidates.append((self._session_token, "session_token"))
        key = tuple(candidates)
        if key == self._pairs_key:
            return self._pairs_cache
        for value, label in candidates:
            if len(value) < _CAPTURE_MIN_SECRET_LEN:
                continue
            for needle in _secret_variants(value):
                known.setdefault(needle, f"[REDACTED:{label}]".encode("utf-8", "replace"))
        self._pairs_key = key
        self._pairs_cache = sorted(known.items(), key=lambda kv: len(kv[0]), reverse=True)
        return self._pairs_cache

    def _scrub_text(self, text: str) -> str:
        """Known secret values removed from an exception text before it is logged."""
        try:
            data = _redact_bytes(str(text).encode("utf-8", "replace"), self._secret_pairs())
            return data.decode("utf-8", "replace")
        except Exception:
            return "<unprintable>"

    def _capture_flow(self, flow: http.HTTPFlow) -> None:
        """Append a redacted copy of the flow to proxy_capture_file (never fails traffic)."""
        try:
            path = getattr(ctx.options, "proxy_capture_file", "") or ""
        except Exception:
            return
        if not path or self._capture_off or flow.metadata.get("captured"):
            return
        flow.metadata["captured"] = True
        try:
            from io import BytesIO

            from mitmproxy.io import FlowWriter

            cap = int(getattr(ctx.options, "proxy_capture_max_bytes", CAPTURE_DEFAULT_MAX_BYTES))
            if self._capture_fh is None:
                self._capture_fh = open(path, "ab")  # noqa: SIM115
                self._capture_size = os.path.getsize(path)
            if self._capture_size >= cap:
                self._note_capture_cap(cap)
                return
            copy = flow.copy()
            _redact_flow_copy(copy, self._secret_pairs())
            buf = BytesIO()
            FlowWriter(buf).add(copy)
            data = buf.getvalue()
            if self._capture_size + len(data) > cap:
                self._note_capture_cap(cap)
                return
            self._capture_fh.write(data)
            self._capture_fh.flush()
            self._capture_size += len(data)
        except Exception as exc:
            if isinstance(exc, OSError) and self._capture_fh is None:
                self._capture_off = True
            self._capture_errors += 1
            if self._capture_errors <= 5:
                self._write_diag(f"capture failed: {exc.__class__.__name__}")

    def _note_capture_cap(self, cap: int) -> None:
        if not self._capture_cap_logged:
            self._capture_cap_logged = True
            self._write_diag(f"capture cap reached ({cap} bytes): further flows are not captured")

    def _write_diag(self, message: str) -> None:
        if not self._diag_log_file:
            return
        entry = {"ts": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "msg": message}
        self._diag_log_file.write(json.dumps(entry) + "\n")

    async def response(self, flow: http.HTTPFlow) -> None:
        self._release_buffer_slot(flow)
        if flow.metadata.get("denied") or flow.metadata.get("rewrite_failed"):
            self._capture_flow(flow)
            return  # synthetic proxy response: nothing to scrub, already logged

        for ph, record in self._records.items():
            _modified, captured = _scrub_everywhere(flow, record, ph)
            if captured is not None:
                record["value"] = captured
                await self._patch_secret(record["name"], {"value": captured})

        self._write_access_log(
            flow,
            allowed=True,
            credential_used=flow.metadata.get("credential_used"),
        )
        self._capture_flow(flow)

    def _tcp_decision(self, addr, missing: bool = False) -> tuple[bool, str, int, str]:
        """The one allowlist decision for non-HTTP TCP: (allowed, host, port, reason).

        IP-literal destinations are always rejected (fail-closed); hostnames must match the
        in-memory allowed_domains set.
        """
        if missing:
            return False, "unknown", 0, "no_address"
        if not addr:
            return False, "unknown", 0, "empty_address"
        host = addr[0] if isinstance(addr, (tuple, list)) else str(addr)
        port = addr[1] if isinstance(addr, (tuple, list)) and len(addr) > 1 else 0
        try:
            ipaddress.ip_address(host)
            return False, host, port, "ip_literal"
        except ValueError:
            pass
        if not self._is_allowed(host):
            return False, host, port, "not_allowlisted"
        return True, host, port, "ok"

    def server_connect(self, data) -> None:
        """SOCKS5 allowlist enforcement (issue #2764).

        ``flow.kill()`` in ``tcp_start`` does not stop a SOCKS5 connection; setting
        ``data.server.error`` before mitmproxy connects does. Only SOCKS5 connections are decided
        here (the destination is the name the client asked for); HTTP(S) is enforced in
        ``requestheaders``. One socks5.log line and one unified event per attempt.
        """
        if getattr(data.client.proxy_mode, "type_name", None) != "socks5":
            return
        allowed, host, port, reason = self._tcp_decision(data.server.address)
        self._write_socks5_log(host=host, port=port, allowed=allowed, reason=reason)
        if allowed:
            ctx.log.info(f"[proxy:socks5] ALLOW {host}:{port}")
            return
        ctx.log.warn(f"[proxy:socks5] DENY {host}:{port} ({reason})")
        data.server.error = f"blocked by the proxy allowlist ({reason})"

    def tcp_start(self, flow: tcp.TCPFlow) -> None:
        """Allowlist decision for non-HTTP TCP flows outside SOCKS5 (transparent mode).

        SOCKS5 flows were already decided (and blocked) in ``server_connect``. Here the decision
        is logged and ``flow.kill()`` requested; the flow's data is also dropped in
        ``tcp_message`` (``kill()`` alone is not reliable, issue #2764).
        """
        if getattr(flow.client_conn.proxy_mode, "type_name", None) == "socks5":
            return
        try:
            addr, missing = flow.server_conn.address, False
        except AttributeError:
            addr, missing = None, True
        allowed, host, port, reason = self._tcp_decision(addr, missing)
        self._write_socks5_log(host=host, port=port, allowed=allowed, reason=reason)
        if not allowed:
            ctx.log.warn(f"[proxy:socks5] DENY {host}:{port} ({reason})")
            flow.metadata["tcp_denied"] = True
            flow.kill()
            return
        ctx.log.info(f"[proxy:socks5] ALLOW {host}:{port}")

    def tcp_message(self, flow: tcp.TCPFlow) -> None:
        """Drop the payload of a denied non-SOCKS5 TCP flow (see ``tcp_start``)."""
        if flow.metadata.get("tcp_denied") and flow.messages:
            flow.messages[-1].content = b""

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    async def _fetch_json(self, path: str, timeout: float = 10.0) -> dict:
        """GET {WEBUI_BASE_URL}{path} with session Bearer auth. Returns parsed JSON."""
        url = f"{WEBUI_BASE_URL}{path}"
        async with httpx.AsyncClient() as client:
            resp = await client.get(
                url,
                headers={"Authorization": f"Bearer {self._session_token}"},
                timeout=timeout,
            )
            resp.raise_for_status()
            return resp.json()

    async def _fetch_resolve(self) -> dict[str, dict]:
        """GET /api/sessions/{id}/secrets/resolve → {placeholder: record_dict}."""
        data = await self._fetch_json(f"/api/sessions/{self._session_id}/secrets/resolve")
        return {
            secret["placeholder"]: secret
            for secret in data.get("secrets", [])
            if secret.get("placeholder")
        }

    async def _fetch_routing(self, timeout: float = 10.0) -> dict:
        """GET /api/sessions/{id}/routing → {hostname_rewrites, virtual_key, ..., version}."""
        return await self._fetch_json(f"/api/sessions/{self._session_id}/routing", timeout=timeout)

    async def _get_partner_value(self, name: str) -> str:
        """Return the value of a sibling record (e.g. refresh_token) by name."""
        for record in self._records.values():
            if record.get("name") == name:
                return record.get("value", "")
        raise KeyError(f"Partner secret '{name}' not found in loaded records")

    async def _patch_secret(self, name: str, updates: dict) -> None:
        """PATCH /api/sessions/{id}/secrets/{name} with updated fields."""
        body: dict = {}
        if "value" in updates:
            body["value"] = updates["value"]
        if "refresh" in updates:
            body["refresh"] = updates["refresh"]
        if not body:
            return
        url = f"{WEBUI_BASE_URL}/api/sessions/{self._session_id}/secrets/{name}"
        try:
            async with httpx.AsyncClient() as client:
                resp = await client.patch(
                    url,
                    json=body,
                    headers={"Authorization": f"Bearer {self._session_token}"},
                    timeout=10.0,
                )
                if resp.status_code not in (200, 202, 204):
                    ctx.log.warn(f"[proxy] PATCH {name} returned {resp.status_code}")
        except Exception as exc:
            ctx.log.warn(f"[proxy] PATCH {name} failed: {self._scrub_text(exc)}")

    async def _emit_ui_event(self, event_type: str, data: dict) -> None:
        """POST /api/sessions/{id}/events with a proxy-originated event."""
        url = f"{WEBUI_BASE_URL}/api/sessions/{self._session_id}/events"
        try:
            async with httpx.AsyncClient() as client:
                await client.post(
                    url,
                    json={"type": event_type, "data": data},
                    headers={"Authorization": f"Bearer {self._session_token}"},
                    timeout=5.0,
                )
        except Exception as exc:
            ctx.log.warn(f"[proxy] Failed to emit UI event {event_type}: {self._scrub_text(exc)}")

    def _is_allowed(self, host: str) -> bool:
        if "*" in self.allowed_domains:
            return True
        return any(
            host == domain or host.endswith("." + domain)
            for domain in self.allowed_domains
        )

    def _inject_credentials(self, flow: http.HTTPFlow) -> str | None:
        """Compatibility shim for tests — dispatches through both header and body maps."""
        for ph, record in self._records.items():
            secret_type = record.get("type", "generic")
            header_fn = _INJECT_HEADERS_DISPATCH.get(secret_type, _inject_generic_headers)
            body_fn = _INJECT_BODY_DISPATCH.get(secret_type)
            modified = header_fn(flow, record, ph)
            if body_fn:
                modified |= body_fn(flow, record, ph)
            if modified:
                return record.get("name")
        return None

    def _write_access_log(
        self,
        flow: http.HTTPFlow,
        allowed: bool,
        credential_used: str | None = None,
        event: str | None = None,
        deny_reason: str | None = None,
        error_code: str | None = None,
    ) -> None:
        """One unified v2 ``http`` event (issue #1464) carrying the legacy v1 fields as well."""
        if not self._log_file:
            return
        try:
            flow.metadata["access_logged"] = True
            routed = bool(flow.metadata.get("routed_via_litellm", False))
            rewrite = flow.metadata.get("model_rewrite")
            alias = rewrite[1] if routed and rewrite else None
            response = flow.response
            self._emit(
                source="http",
                event=event or ("allow" if allowed else "deny"),
                original_host=flow.metadata.get("original_host", flow.request.pretty_host),
                rewritten_host=f"{flow.request.host}:{flow.request.port}" if routed else None,
                routed_via_litellm=routed,
                scheme=flow.request.scheme,
                port=flow.request.port,
                method=flow.request.method,
                path=self._scrub_text(_path_no_query(flow)),
                status=response.status_code if response else None,
                bytes=_response_bytes(response),
                latency_ms=_latency_ms(flow),
                credential_used=credential_used,
                litellm_model=alias,
                catalog_entry=access_events.catalog_entry_of(alias),
                deny_reason=deny_reason,
                error_code=error_code,
                host=flow.request.pretty_host,
                allowed=allowed,
                rewrite_failed=flow.metadata.get("rewrite_failed"),
            )
        except Exception as exc:  # logging never breaks a proxied request
            self._note_log_failure(exc)

    def _emit(self, **fields) -> None:
        """Append one event to access.log: capped, single write, failures never propagate."""
        fh = self._log_file
        if not fh:
            return
        try:
            fields.setdefault("session_id", self._session_id)
            line = access_events.serialize_event(access_events.build_event(**fields))
            cap = self._log_cap
            if cap is None:
                cap = self._log_cap = access_events.LogCap(initial_size=_file_size(fh))
            verdict = cap.admit(len(line.encode("utf-8")))
            if verdict == "drop":
                return
            if verdict == "cap":
                line = access_events.serialize_event(access_events.build_event(
                    source=fields["source"], event="log_capped", session_id=self._session_id,
                    allowed=True,  # legacy readers must not show the marker as a block
                ))
                cap.account(len(line.encode("utf-8")))
            fh.write(line)
        except Exception as exc:  # OSError (disk full, permissions) and anything unexpected
            self._note_log_failure(exc)

    def _note_log_failure(self, exc: Exception) -> None:
        """Count the failure; warn once on stderr with the exception class only."""
        self._log_errors += 1
        if self._log_errors == 1:
            print(f"[proxy] access.log write failed: {exc.__class__.__name__}; "
                  "further failures are not reported", file=sys.stderr)

    def _write_socks5_log(
        self,
        host: str,
        port: int,
        allowed: bool,
        reason: str,
    ) -> None:
        """Legacy socks5.log line (truncated per sidecar start) plus the unified v2 event."""
        entry = {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "session_id": self._session_id,
            "host": host,
            "port": port,
            "allowed": allowed,
            "reason": reason,
        }
        if self._socks5_log_file:
            try:
                self._socks5_log_file.write(json.dumps(entry) + "\n")
            except Exception as exc:  # logging never breaks the flow
                self._note_log_failure(exc)
        else:
            # Log to access log if socks5 log not available
            ctx.log.info(f"[proxy:socks5] {json.dumps(entry)}")
        self._emit(
            source="socks5",
            event="allow" if allowed else "deny",
            original_host=host,
            port=port,
            deny_reason=None if allowed else reason,
            host=host,
            allowed=allowed,
            reason=reason,
        )

    def _emit_routing_startup(self, fetch_error_class: str | None) -> None:
        """One unified ``routing/startup`` event after the routing fetch (ok, failed, disabled)."""
        routing = self._routing or {}
        rewrites = routing.get("hostname_rewrites") or {}
        self._emit(
            source="routing",
            event="startup",
            error_code="routing_fetch_failed" if fetch_error_class else None,
            detail={
                "routing_enabled": bool(rewrites and routing.get("virtual_key")),
                "rewrite_hosts": list(rewrites),
                "has_virtual_key": bool(routing.get("virtual_key")),
                "secret_count": len(self._records),
                "default_model": routing.get("default_model"),
                "fetch_error_class": fetch_error_class,
            },
        )

    def _write_startup_log(self, fetch_error_class: str | None = None) -> None:
        """Append one startup diagnostic line to startup.log (sibling of access.log)."""
        if not Path(LOG_DIR).is_dir():
            return
        startup_path = Path(LOG_DIR) / "startup.log"
        routing = self._routing or {}
        entry = {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "session_id": self._session_id,
            "webui_base_url": WEBUI_BASE_URL,
            "hostname_rewrites": routing.get("hostname_rewrites", {}),
            "has_virtual_key": bool(routing.get("virtual_key")),
            "secret_count": len(self._records),
            "routing_fetch_error": fetch_error_class,
        }
        try:
            with open(startup_path, "a", buffering=1) as f:
                f.write(json.dumps(entry) + "\n")
        except Exception as exc:
            ctx.log.warn(f"[proxy] Failed to write startup.log: {exc}")


# Backward-compat alias kept for legacy test imports
DomainFilter = ProxyAddon

addons = [ProxyAddon()]
