"""Summarizer endpoints: status, the latest job of a session (debug view), test job (issue #2723);
summary jobs, totals, marks and kept debug data of the comparison page (issue #2724)."""

from fastapi import APIRouter, HTTPException, Request

from shared.exception_handlers import handle_exceptions

from ..summary_store import STATUSES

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


async def _annotate(svc, jobs: list[dict]) -> None:
    """``session_name`` and ``link`` per row: the turn can be opened only while its session still exists
    and the row belongs to the session's current run (turn numbers restart after a reset)."""
    current: dict[str, int | None] = {}
    for job in jobs:
        sid = job["session_id"]
        info = svc.session_manager.peek_session(sid)
        # a deleted session keeps the name stored with its records
        job["session_name"] = info.name if info is not None else job.get("session_name")
        link = False
        if info is not None and job.get("run") is not None and svc.dispatcher.run_resolver is not None:
            if sid not in current:
                try:
                    current[sid] = await svc.dispatcher.run_resolver(sid)
                except Exception:
                    current[sid] = None
            link = current[sid] == job["run"]
        job["link"] = link


def _followup_turns(webui) -> set[tuple[str, int, int]]:
    svc = getattr(webui.service, "followups", None)
    return svc.agent_action_turns() if svc is not None else set()


def _agent_followup(turns: set, job: dict) -> bool:
    return job.get("run") is not None and (job["session_id"], job["run"], job["turn"]) in turns


def _ask_totals(rows: list[dict], turns: set) -> dict:
    """Asks of the period: how many, how many marked Right / Wrong, and how many Right asks had no
    follow-up from the agent in their turn (what missed-ask handling would add)."""
    right = wrong = right_no_followup = 0
    for row in rows:
        has_followup = _agent_followup(turns, row)
        for mark in row["ask_marks"] or []:
            if mark == "right":
                right += 1
                right_no_followup += 0 if has_followup else 1
            elif mark == "wrong":
                wrong += 1
    total = sum(len(r["asks"]) for r in rows)
    marked = right + wrong
    return {
        "total": total, "marked": marked, "right": right, "wrong": wrong,
        "right_share": (right / marked) if marked else None,
        "right_without_followup": right_no_followup,
    }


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

    @router.get("/api/summarizer/jobs")
    @handle_exceptions("list summarizer jobs", value_error_status=400)
    async def list_jobs(
        limit: int = 50, before: float | None = None, status: str | None = None,
        kind: str | None = None, unmarked: bool = False,
    ):
        """Recent summary jobs, newest first (issue #2724): rule headline, summary fields, status,
        duration, cost, marks, kind (turn summaries unless ``kind`` names another). Turns that were
        only recorded (#2733) are not listed. ``before`` is the ``ts`` of the last row of the previous
        page. ``unmarked`` (issue #2731) lists done rows without a Good / Bad mark, applied in SQL."""
        if status is not None and status not in STATUSES:
            raise ValueError("status must be done, failed or skipped")
        svc = webui.service.summarizer
        jobs = await svc.store.list_jobs(
            limit=limit, before=before, status=status, kind=kind, unmarked=unmarked
        )
        await _annotate(svc, jobs)
        turns = _followup_turns(webui) if any(j.get("asks") for j in jobs) else set()
        for job in jobs:
            job["agent_followup"] = _agent_followup(turns, job)
            job["debug"] = False
        if svc.show_project:
            kept = set(await svc.store.debug_ids())
            for job in jobs:
                job["debug"] = job["job_id"] in kept
        return {"jobs": jobs}

    @router.get("/api/summarizer/records")
    @handle_exceptions("list summarizer turn records", value_error_status=400)
    async def list_records(limit: int = 50, before: float | None = None, session_id: str | None = None):
        """Every recorded finished turn (issue #2733), summarized or not, newest first; the rows of
        deleted sessions stay readable with the session and project names stored at the time."""
        svc = webui.service.summarizer
        return {"records": await svc.store.list_records(limit=limit, before=before, session_id=session_id)}

    @router.get("/api/summarizer/stats")
    @handle_exceptions("summarizer stats")
    async def get_stats(days: int = 14):
        """Totals of the comparison page: jobs per day, failures by reason, median time, cost per
        day, share marked Good."""
        store = webui.service.summarizer.store
        stats = await store.stats(days)
        stats["asks"] = _ask_totals(await store.ask_rows(stats["since"]), _followup_turns(webui))
        return stats

    @router.put("/api/summarizer/jobs/{job_id}/mark")
    @handle_exceptions("mark summarizer job", value_error_status=400)
    async def put_mark(job_id: str, request: Request):
        """Good / Bad mark of one row (``{"mark": "good" | "bad" | null}``)."""
        body = await request.json()
        mark = body.get("mark") if isinstance(body, dict) else None
        if not await webui.service.summarizer.store.set_mark(job_id, mark):
            raise HTTPException(status_code=404, detail="Unknown summary job")
        return {"success": True, "job_id": job_id, "mark": mark}

    @router.put("/api/summarizer/jobs/{job_id}/asks/{index}/mark")
    @handle_exceptions("mark summarizer ask", value_error_status=400)
    async def put_ask_mark(job_id: str, index: int, request: Request):
        """Right / Wrong mark of one ask (``{"mark": "right" | "wrong" | null}``); the row's own mark stays."""
        body = await request.json()
        mark = body.get("mark") if isinstance(body, dict) else None
        if not await webui.service.summarizer.store.set_ask_mark(job_id, index, mark):
            raise HTTPException(status_code=404, detail="Unknown summary job or ask")
        return {"success": True, "job_id": job_id, "index": index, "mark": mark}

    @router.get("/api/summarizer/jobs/{job_id}/debug")
    @handle_exceptions("get summarizer job debug data")
    async def get_job_debug(job_id: str):
        """Exact input and raw output of a job; kept only for the last 100 jobs while the debug view is on."""
        svc = webui.service.summarizer
        kept = await svc.store.get_debug(job_id) if svc.show_project else None
        if kept is None:
            raise HTTPException(status_code=404, detail="No kept input and output for this job")
        return kept

    return router
