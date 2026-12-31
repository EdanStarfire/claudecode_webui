"""Summarizer endpoints (issue #2723): status, the latest job of a session (debug view), test job."""

from fastapi import APIRouter, HTTPException, Request

from shared.exception_handlers import handle_exceptions

# A report that ends in a question: the summary must say what was asked and not answer it.
SAMPLE_REPORT = """\
BEGIN UNTRUSTED test-fence
Starting message:
Look at why the nightly export job is slow and tell me what to change.

Final message:
I profiled the nightly export. Most of the time goes into one query that scans the whole orders table once per customer. I added an index on orders(customer_id, created_at) in a scratch branch and the run dropped from 41 to 6 minutes. I did not merge it.

Do you want me to merge the index now, or should I first check that the reporting replica can take the extra write load?

Tool calls:
- Bash: python profile_export.py
- Edit: migrations/0042_orders_index.sql
END UNTRUSTED test-fence
"""


def build_router(webui) -> APIRouter:
    router = APIRouter()

    @router.get("/api/summarizer")
    @handle_exceptions("get summarizer status")
    async def get_status():
        return await webui.service.summarizer.status()

    @router.get("/api/summarizer/sessions/{session_id}/job")
    @handle_exceptions("get summarizer job")
    async def get_job(session_id: str):
        """Exact message, structured result, errors, tokens and time of the session's latest job."""
        view = await webui.service.summarizer.job_view(session_id)
        if view is None:
            raise HTTPException(status_code=404, detail="Not a summarizer session")
        return view

    @router.post("/api/summarizer/test-job")
    @handle_exceptions("send summarizer test job", value_error_status=409)
    async def post_test_job(request: Request):
        """Queue one test message (default: a sample report) on a free summarizer session."""
        try:
            body = await request.json()
        except Exception:
            body = {}
        message = body.get("message") if isinstance(body, dict) else None
        if message is not None and not isinstance(message, str):
            raise ValueError("message must be a string")
        return await webui.service.summarizer.submit_job(
            message or SAMPLE_REPORT, metadata={"summarizer_test": True}
        )

    return router
