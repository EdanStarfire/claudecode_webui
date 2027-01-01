"""Route inventory test — asserts the API surface is stable across refactors (issue #851).

Issue #498: the single-app route count split across two processes. This file now
counts Backend's own route table only — core.py (/, /health, /api/auth/check) stayed
Frontend-side entirely; config.py exists on BOTH sides now (Frontend's 2 routes do a
merged-read/split-write relay, Backend's own 2 routes own everything but
networking/backend_connection); poll.py's routes are duplicated into
backend/routers/poll.py (Backend owns the EventQueues); interrupt/permission-response
moved from core.py into backend/routers/session_runtime.py (backend-owned state);
Phase 3 added /api/internal/oauth-callback-paths (Frontend polls this to mirror
Backend's dynamic custom-OAuth-callback routes as relay routes on its own app,
since Backend usually isn't independently publicly reachable). Issue #1629 added
5 hook-config CRUD routes (GET/POST /api/hook-configs, GET/PUT/DELETE
/api/hook-configs/{config_id}), mirroring the MCP config router's shape. Issue
#1931 added 1 route: POST /api/debug/client-buffer (frontend debug ring-buffer
submission, logged to client_debug.log). Issue #1998 added 1 route: POST
/api/sessions/{session_id}/export-fixture (session recording fixture export,
403s unless the Backend was started with --enable-session-recording). Epic #1990
stage 5c phase 5 (issue #2130) removed poll.py's 2 legacy long-poll routes
(GET /api/poll/ui, GET /api/poll/session/{session_id}) and added 1 multiplexed
route (POST /api/poll) replacing both, net -1. Epic #1990 stage 6c (issue #2159)
added 3 fleet-snapshot routes to fleet.py (GET /api/legions/{legion_id}/fleet-snapshot,
POST .../fleet-snapshot/record, POST .../fleet-snapshot/clear) — the persisted
halt/resume snapshot replacing frontend/src/utils/stoppedSet.js's sessionStorage-only
bookkeeping. Issue #1263 added 8 archive-viewer-tab routes to routers/archives.py:
GET .../proxy-logs, GET .../proxy-logs/{log_name}, GET .../queue, GET .../attachments,
GET .../attachments/{filename}, GET .../history, GET .../history/{filename}, GET
.../schedules (all under the existing /api/projects/{project_id}/archives/{session_id}/
{archive_id}/ prefix). Issue #2235 removed 1 route: GET /api/legions/{legion_id}/timeline
(the dead timeline.jsonl reader, retired along with its only writer). Issue #2103 stage 3a
added 1 route: GET /api/relays/{relay_id}/inbound/status (live Socket Mode status).
Issue #2472 added 1 route: POST /api/sessions/{session_id}/viewed (displayed-session viewed signal).
Issue #2593 added 1 route: DELETE /api/sessions/{session_id}/links (remove a registered link).
Issue #2550 added 6 routes: GET/POST /api/global-groups, PUT /api/global-groups/{reorder,members,{group_id}}, DELETE /api/global-groups/{group_id}.
Issue #2630 added 1 route: GET /api/attention (fleet attention data).
Issue #2638 added 1 route: GET /api/schedule-health (problem schedules of all projects).
Issue #2639 added 1 route: GET /api/digest (At a Glance digest).
Issue #2651 added 1 route: GET /api/analytics/usage-recovery (read-only usage recovery report).
Issue #2672 added 3 routes: GET /api/followups/{closed,actions,report} (fleet-wide follow-up history).
Issue #2554 added 2 routes (POST /api/global-groups/promote, .../{group_id}/promote); issue #2701
removed them with the 5 project group routes (net -7).
"""


def _count_api_routes(app):
    """Recursively count routes exposing `.methods`.

    FastAPI >=0.137 wraps each `include_router()`-registered router in an
    internal `_IncludedRouter` entry instead of flattening its routes into
    `app.routes` directly, so a flat `hasattr(r, "methods")` scan of
    `app.routes` alone undercounts. Recurse into `original_router.routes`
    to reach the same `APIRoute` objects the old flat list exposed.
    """
    count = 0
    stack = list(app.routes)
    while stack:
        route = stack.pop()
        if hasattr(route, "original_router"):
            stack.extend(route.original_router.routes)
        elif hasattr(route, "methods"):
            count += 1
    return count


def test_route_count_unchanged():
    from backend.web_server import create_app
    app = create_app()
    api_routes_count = _count_api_routes(app)
    assert api_routes_count == 256, (
        f"Expected 164 Backend routes post-#498 split (core.py's 3 browser routes "
        f"stayed Frontend-side only; config.py now has its own 2 backend-owned routes "
        f"here PLUS 2 more on the Frontend side doing merged-read/split-write; poll.py's "
        f"3 routes are duplicated into backend/routers/poll.py since Backend owns the "
        f"EventQueues; interrupt + permission-response relocated here from core.py; "
        f"+1 /api/internal/oauth-callback-paths from Phase 3; "
        f"+3 standalone OAuth2 vault-secret guided-authorization routes from issue #1871 — "
        f"POST /api/secrets/oauth/initiate, POST /api/secrets/{{name}}/oauth/reconnect-initiate, "
        f"POST /api/secrets/oauth/{{flow_id}}/cancel; "
        f"+5 hook-config CRUD routes from issue #1629; "
        f"+1 POST /api/debug/client-buffer from issue #1931; "
        f"+1 POST /api/sessions/{{session_id}}/export-fixture from issue #1998; "
        f"-1 net from issue #2130 (epic #1990 stage 5c phase 5: removed 2 legacy "
        f"long-poll routes, added 1 multiplexed POST /api/poll replacing both); "
        f"+3 fleet-snapshot routes from issue #2159 (epic #1990 stage 6c); "
        f"+8 archive-viewer-tab routes from issue #1263 (proxy-logs, proxy-logs/{{log_name}}, "
        f"queue, attachments, attachments/{{filename}}, history, history/{{filename}}, "
        f"schedules); -1 from issue #2235 (removed GET /api/legions/{{legion_id}}/timeline); +1 GET /api/sessions/{{session_id}}/background_tasks from issue #2145; +2 GET history_index routes (live + archive) from issue #2030 stage 2; +2 GET search routes (live + archive) from issue #2030 stage 3 PR 3B; +1 GET /api/relays/{{id}}/audit from issue #2103 outbound-1b; +1 GET /api/relays/{{id}}/policy-model from issue #2346; +6 monitor list/pause/delete routes (relay- and session-qualified) from issue #2103 inbound-3b-ii; +1 GET /api/relays/{{id}}/inbound/health from issue #2103 inbound-3d-i; +2 POST monitor run-now routes (relay- and session-qualified) from issue #2103 inbound-3c-iii; +1 GET /api/mcp-configs/user-agent-variables from issue #2400; +2 GET/PUT /api/provider-catalog/favorites from issue #2403; +1 GET /api/portfolio/stints from issue #2430; +2 GET/POST /api/portfolio/history-rebuild from issue #2437; +1 POST /api/sessions/{{session_id}}/viewed from issue #2472; +1 GET /api/sessions/{{session_id}}/turns from issue #2459; +1 GET /api/projects/{{project_id}}/archives/{{session_id}}/{{archive_id}}/turns and +1 GET /api/portfolio/sessions/{{session_id}}/runs from issue #2548; +1 GET /api/sessions/{{session_id}}/turns/{{number}}/tool-calls/{{tool_use_id}} and +1 archive twin from issue #2563; +6 global-group routes from issue #2550; +9 follow-up routes from issue #2631; +1 GET /api/attention from issue #2630; +1 GET /api/schedule-health from issue #2638; +1 GET /api/digest from issue #2639; +1 GET /api/analytics/usage-recovery from issue #2651; +1 GET /api/analytics/owner-actions/status from issue #2671; +3 GET /api/followups/{{closed,actions,report}} from issue #2672; +1 GET /api/sessions/{{session_id}}/followups/with-actions from issue #2674; +1 GET /api/fleet-status from issue #2681; +3 GET /api/summarizer, GET /api/summarizer/sessions/{id}/job and POST /api/summarizer/test-job from issue #2723; +4 summarizer job list/stats/mark/debug routes from issue #2724; +1 PUT /api/summarizer/jobs/{{job_id}}/asks/{{index}}/mark from issue #2731; +1 GET /api/summarizer/records from issue #2733; +1 POST /api/sessions/move from issue #2744; +2 GET /api/sessions/{{session_id}}/reach and DELETE /api/sessions/{{session_id}}/reach/limit from issue #2745; +1 POST /api/templates/examples from issue #2746), "
        f"got {api_routes_count}. A route was added or removed."
    )
