"""RFC 7233 single-range parsing and response building for byte-serving endpoints.

Supports only a single range per request (the first range of a comma-separated
list is used), matching Starlette's own FileResponse behavior.
"""

from urllib.parse import quote

from fastapi import Request
from fastapi.responses import Response

# Serving policy for stored bytes (issue #2536). Any file type can be uploaded, so
# what a browser may do with the bytes is decided here, not at upload time.
#  - passive types may be shown inline (they cannot run script as a document);
#  - active types the UI deliberately renders (HTML/SVG/XHTML/XML) stay inline but
#    in an opaque-origin sandbox (no allow-same-origin: no token/localStorage/API);
#  - everything else is forced to a download.
# Every response carries X-Content-Type-Options: nosniff.
_PASSIVE_INLINE_TYPES = frozenset({
    "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp",
    "image/x-icon", "image/vnd.microsoft.icon", "image/tiff",
    "video/mp4", "video/webm",
    "text/plain", "text/markdown", "text/csv", "text/yaml", "text/x-python",
    "text/typescript", "text/css", "application/json", "application/pdf",
})
_ACTIVE_INLINE_TYPES = frozenset({
    "text/html", "application/xhtml+xml", "image/svg+xml",
    "application/xml", "text/xml",
})
_SANDBOX_CSP = "sandbox allow-scripts"


def safe_serving_headers(media_type: str, disposition: str) -> tuple[str, dict[str, str]]:
    """Return (effective_disposition, extra_headers) for serving stored bytes."""
    headers = {"X-Content-Type-Options": "nosniff"}
    if disposition != "inline":
        return disposition, headers
    base = (media_type or "").split(";", 1)[0].strip().lower()
    if base in _PASSIVE_INLINE_TYPES:
        return "inline", headers
    if base in _ACTIVE_INLINE_TYPES:
        headers["Content-Security-Policy"] = _SANDBOX_CSP
        return "inline", headers
    return "attachment", headers


def content_disposition(disposition: str, filename: str) -> str:
    """Build a Content-Disposition value safe for any file name.

    Strips CR/LF and escapes quotes (header injection); non-ASCII names get an ASCII
    fallback plus an RFC 5987 `filename*=UTF-8''` parameter (Starlette encodes
    headers as latin-1 and would otherwise raise).
    """
    clean = filename.replace("\r", "").replace("\n", "").replace('"', "'")
    if clean.isascii():
        return f'{disposition}; filename="{clean}"'
    fallback = "".join(c if c.isascii() else "_" for c in clean)
    return f"{disposition}; filename=\"{fallback}\"; filename*=UTF-8''{quote(clean, safe='')}"


def parse_range_header(range_header: str, file_size: int) -> tuple[int, int]:
    """Parse a `Range` header value into an inclusive (start, end) byte tuple.

    Supports `bytes=start-end`, `bytes=start-` (open-ended), and `bytes=-suffix`
    (suffix length) forms. Only the first range of a comma-separated list is
    parsed. Raises ValueError for malformed or unsatisfiable ranges.
    """
    if not range_header.startswith("bytes="):
        raise ValueError(f"Unsupported range unit: {range_header!r}")

    spec = range_header[len("bytes="):].split(",", 1)[0].strip()
    if "-" not in spec:
        raise ValueError(f"Malformed range spec: {spec!r}")

    start_str, end_str = spec.split("-", 1)
    start_str = start_str.strip()
    end_str = end_str.strip()

    if start_str == "" and end_str == "":
        raise ValueError("Malformed range spec: both bounds empty")

    if file_size == 0:
        raise ValueError("Range not satisfiable for empty file")

    if start_str == "":
        # Suffix range: last N bytes.
        suffix_length = int(end_str)
        if suffix_length <= 0:
            raise ValueError(f"Invalid suffix length: {suffix_length}")
        start = max(0, file_size - suffix_length)
        end = file_size - 1
    else:
        start = int(start_str)
        end = int(end_str) if end_str != "" else file_size - 1

    if start < 0 or end < start or start >= file_size:
        raise ValueError(f"Range not satisfiable: {spec!r} for file size {file_size}")

    end = min(end, file_size - 1)
    return start, end


def build_resource_response(
    request: Request,
    content: bytes,
    media_type: str,
    filename: str,
    disposition: str = "inline",
) -> Response:
    """Build a 200/206/416 response for a fully-buffered resource, honoring Range.

    - No `Range` header: 200 with the full body (unchanged existing behavior).
    - Valid `Range` header: 206 with the sliced body and Content-Range/Content-Length/
      Accept-Ranges headers.
    - Invalid/unsatisfiable `Range` header: 416 with `Content-Range: bytes */{size}`.
    """
    file_size = len(content)
    range_header = request.headers.get("range")
    # Defense in depth: filename may originate from a client-supplied path segment
    # (e.g. archive attachment/history routes); see content_disposition().
    disposition, security_headers = safe_serving_headers(media_type, disposition)
    base_headers = {
        "Content-Disposition": content_disposition(disposition, filename),
        "Accept-Ranges": "bytes",
        **security_headers,
    }

    if range_header is None:
        return Response(content=content, media_type=media_type, headers=base_headers)

    try:
        start, end = parse_range_header(range_header, file_size)
    except ValueError:
        return Response(
            content=b"",
            media_type=media_type,
            status_code=416,
            headers={"Content-Range": f"bytes */{file_size}", **security_headers},
        )

    sliced = content[start : end + 1]
    headers = {
        **base_headers,
        "Content-Range": f"bytes {start}-{end}/{file_size}",
        "Content-Length": str(len(sliced)),
    }
    return Response(content=sliced, media_type=media_type, status_code=206, headers=headers)
