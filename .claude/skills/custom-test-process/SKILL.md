---
name: custom-test-process
description: Project-specific test process. Starts the Frontend API (which auto-starts Backend), vite server, runs pytest and vitest, and verifies health/ready endpoints for claudecode_webui.
allowed-tools: [Bash, Skill]
---

# Custom Test Process

## Purpose

This is a **project-specific custom skill** called by the Builder workflow to run the full test cycle.
It handles starting servers, running tests, and verifying health endpoints specific to this project (claudecode_webui).

Generic workflow skills invoke this skill if it exists; if absent, the test step is skipped.

## Architecture note (issue #498)

The old single process split into two: a **Frontend API** (serves the browser,
relays everything to Backend) and a **Backend** (owns session execution).
Starting the Frontend API auto-starts Backend as a child process — there is no
separate "start Backend" step. Backend's port is allocated dynamically and
isn't predictable across runs; almost everything below should talk to the
Frontend API port, never Backend's, since that's the whole point of the relay.

## When Called

The Builder invokes this skill from its working directory (the worktree). Environment variables (ports) come from `custom-environment-setup`.

## Input

Environment from `custom-environment-setup`:
- `FRONTEND_API_PORT`: Frontend API server port (8000 + issue_number % 1000).
  Named `BACKEND_PORT` in older versions of this skill — that name was always
  this port, not a genuine backend port; see custom-environment-setup for why.
- `VITE_PORT`: Vite dev server port (5000 + issue_number % 1000)
- `TEST_AUTH_TOKEN`: Fixed auth token for test servers (default: `test`)
  - Pinned so the token survives restarts during testing
  - Included in all URLs reported to the user
  - This is the Frontend API's browser-facing token only — Backend's own
    bearer token is generated fresh internally and never needs to be known here

## Test Lifecycle

This skill owns the full test lifecycle in a single invocation:

### 1. Start the Frontend API (auto-starts Backend)

**CRITICAL:** Unset the `CLAUDECODE` environment variable before starting. The Claude Agent SDK includes an undocumented safety check that prevents it from running inside another Claude Code instance. Since the builder agent runs inside Claude Code, this env var is inherited by child processes — both the Frontend API and the Backend it spawns. Our application launches its own Claude Code SDK instances (inside Backend), so if `CLAUDECODE` is set, those SDK sessions will halt prematurely.

```bash
env -u CLAUDECODE uv run python main.py --host 0.0.0.0 --debug-all --port ${FRONTEND_API_PORT} --token ${TEST_AUTH_TOKEN:-test} &
```

No `--remote-backend-url`/`--remote-backend-token` flags — omitting them is what
triggers auto-start (`src/backend_supervisor.py`), matching the "no manual
configuration required" production default this issue delivers.

Wait for the Frontend API to be ready — **use `/ready`, not just `/health`**:
`/health` only proves the Frontend process is up; `/ready` is gated on the
auto-started Backend itself reporting ready (`src/backend_supervisor.py`'s
readiness-polling), which is what actually proves the two-process setup works,
not just that one process started.

```bash
# Wait up to 30 seconds for the Frontend API (and its auto-started Backend) to be ready
for i in $(seq 1 30); do
    ready=$(curl -s http://localhost:${FRONTEND_API_PORT}/ready 2>/dev/null | grep -o '"ready":true')
    [ -n "$ready" ] && break
    sleep 1
done
```

### 2. Start Frontend Dev Server (if frontend changed)

**CRITICAL:** Set `VITE_BACKEND_PORT` to the Frontend API port (not Backend's —
the browser always talks to the Frontend API, which relays internally; Vite's
env var is named `VITE_BACKEND_PORT` for historical reasons but its value must
be the Frontend API port):

```bash
cd frontend && VITE_BACKEND_PORT=${FRONTEND_API_PORT} npm run dev -- --port ${VITE_PORT} &
```

Without this, the frontend would proxy requests to port 8001 (the default) instead of the issue-specific Frontend API port.

### 3. Install Frontend Dependencies (if needed)

Only needed once per worktree — skip if `frontend/node_modules` already exists.
Plain `npm install` fails in builder containers (`npm error Cannot read
properties of null (reading 'edgesOut')`); `--legacy-peer-deps` resolves it —
verified 2026-09-29. This install runs **only inside the builder's own
worktree** — never in the production checkout, since it's scoped to
`frontend/node_modules` under `cwd`, a gitignored, worktree-local directory.

```bash
if [ ! -d frontend/node_modules ]; then
    (cd frontend && npm install --legacy-peer-deps)
fi
```

### 4. Run Unit Tests

**PR test gate (single rule, same text in CLAUDE.md and `.claude/skills/custom-test-process/SKILL.md`)**:
the gate is ONE command, `uv run python scripts/test_gate.py --run`. It diffs against the merge-base
with `main`, selects the tests the diff can affect (import graph + the path map and safety rules in
`scripts/test_groups.toml`), runs them in parallel (`pytest -n <workers> --dist worksteal`, workers =
`TEST_WORKERS` or `min(4, cores)`, halved only when the host load exceeds 1.5x the cores), runs vitest when `frontend/` changed (the equivalence
producer runs first), prints a summary block and exits non-zero on any failure. Never pick tests by hand
for the PR gate and paste the script's summary block into the PR. Unmapped files under
`backend/`/`src/`/`shared/` and wide diffs (> 60% of default test time) run the full parallel default
suite; safety files (`conftest.py`, `pyproject.toml`, `uv.lock`, SDK/CLI pins, `backend/tests/fixtures/**`,
the gate script itself) run `--full`. Slow tests run only through the script's group triggers, a changed slow test file, a slow test file that directly imports a changed module, or `--full`.
`uv run python scripts/test_gate.py --full --report` (all groups incl. slow, then vitest; writes
`data/test_runs/<ts>/summary.txt`) is local and owner-triggered: required before releases and after
SDK/CLI/dependency bumps, and run periodically; there is no CI. `--explain <path>` shows what a change
would select and why; `--list-groups` / `--group NAME` run one named group. Selection cannot see dynamic
imports with computed names or code started in a subprocess; those are covered by group triggers and
the fail-safe. Every `@pytest.mark.slow` test must belong to a slow group in `scripts/test_groups.toml`
(`shared/tests/test_groups_guard.py` enforces it).

**`--full` prerequisites (issue #2455)**: run it from a checkout with a checked-out **branch** (not a
detached HEAD; the git branch/commit API tests need one) and an installed `frontend/node_modules`
(`npm ci` in `frontend/`; otherwise `npx` tries to install vitest). `--full` (and the `--run` safety-rule
fallback to it) exits 2 before running anything with a clear message when either is missing. The first run
in a fresh checkout is slower (no cached bytecode, about 15-17 s for a backend cold start); the
embedded-boot and pytest-repro slow tests carry explicit timeouts for that. Source-scanning tests must prune
`worktrees/`, `.venv`, `node_modules`, `data*` and `dist`, so extra worktrees never change a result.

Commands (identical in `CLAUDE.md` and the skill; `shared/tests/test_docs_match_groups.py` checks the block below against `scripts/test_groups.toml`):

```bash
uv run python scripts/test_gate.py --run               # the PR gate
uv run python scripts/test_gate.py --full --report     # all groups incl. slow + vitest, writes data/test_runs/<ts>/summary.txt
uv run python scripts/test_gate.py --group NAME        # one named group
uv run python scripts/test_gate.py --explain PATH      # what a change to PATH selects, with the import chain
uv run python scripts/test_gate.py --list-groups       # group names and sizes
TEST_WORKERS=2 TEST_DIST=load uv run python scripts/test_gate.py --run   # worker count / pytest-xdist distribution overrides
```

<!-- groups:start -->
| group | kind | triggers (changed paths that select it) |
|---|---|---|
| `archive` | default | `backend/archive_*.py`, `backend/legion/archive_manager.py` |
| `archive_serialize` | slow | `backend/archive_coordinator.py`, `backend/archive_io.py` |
| `docker_proxy` | default | `backend/docker/proxy/**`, `backend/docker/claude-docker`, `backend/docker_sidecar.py` |
| `docker_proxy_e2e` | slow | `backend/docker/proxy/**`, `backend/docker/claude-docker` |
| `entrypoints` | slow | `main.py`, `backend/main.py` |
| `fixtures_equivalence` | default | `backend/fixture_export.py`, `backend/tests/fixtures/**` |
| `frontend_api` | default | `src/**`, `main.py` |
| `history` | default | `backend/message_history_reader.py`, `backend/history_*.py` |
| `history_load` | slow | `backend/message_history_reader.py`, `backend/history_index.py`, `backend/history_turns.py`, `backend/history_turn_text.py`, `backend/analytics/turns_dryrun.py`, `backend/history_search.py`, `backend/search_scan.py`, `backend/analytics/history_backfill/**`, `backend/tests/load/**` |
| `legion` | default | `backend/legion/**` |
| `litellm_provider` | default | `backend/litellm_*.py`, `backend/provider_*.py` |
| `litellm_slow` | slow | `backend/litellm_*.py`, `backend/provider_catalog*.py` |
| `mcp_tools_integration` | slow | `backend/legion/**`, `backend/mcp/**`, `backend/claude_sdk.py` |
| `oauth_mcp` | default | `backend/mcp/**`, `backend/oauth_*.py` |
| `permission` | default | `backend/permission_*.py` |
| `permission_order` | slow | `backend/permission_service.py`, `backend/permission_resolver.py` |
| `portfolio` | default | `backend/analytics/**` |
| `portfolio_stints_load` | slow | `backend/analytics/stints_query.py`, `backend/routers/portfolio.py` |
| `relay` | default | `backend/relay/**`, `backend/mcp/relay_*.py` |
| `scenario_driver` | slow | `backend/mock_sdk.py` |
| `two_process_e2e` | slow, serial | `main.py`, `src/*.py`, `src/routers/**`, `backend/main.py`, `backend/routers/poll.py`, `shared/event_queue.py` |
<!-- groups:end -->


The gate runs vitest itself (`npx vitest run --pool=forks --no-file-parallelism`, the flags hedge a
previously observed sandbox bus-error crash under vitest's default worker-thread pool) when
`frontend/` changed, and the equivalence producer
(`backend/tests/test_equivalence_replay_generation.py`, writing the gitignored
`backend/tests/fixtures/generated/`) always runs before vitest. Run `npm install --legacy-peer-deps`
first (step 3) when `frontend/node_modules` is missing.

### 5. Verify Health/Ready Endpoints

```bash
# Check Frontend API liveness (always true once the process is up)
curl -s http://localhost:${FRONTEND_API_PORT}/health

# Check Frontend API readiness (true only once auto-started Backend is ready too)
curl -s http://localhost:${FRONTEND_API_PORT}/ready

# Confirm two distinct real processes are actually running, not just one
ps aux | grep -E "main.py|backend.main" | grep -v grep

# Check frontend (if started)
curl -s http://localhost:${VITE_PORT}
```

### 6. Leave Servers Running

**CRITICAL:** Do NOT stop servers after testing. Leave them running for user review.
The `custom-cleanup-process` skill handles stopping servers later — it must stop
the Frontend API process, which will then cleanly shut down its auto-started
Backend child (SIGTERM, wait, then SIGKILL — `src/backend_supervisor.py`). Do
not try to separately find and kill the Backend process; Frontend owns its
lifecycle.

### 7. Report Server URLs to User

When reporting that servers are running, include the auth token in the URLs:

```
Frontend API: http://localhost:${FRONTEND_API_PORT}/?token=${TEST_AUTH_TOKEN:-test}
Frontend Dev: http://localhost:${VITE_PORT}/?token=${TEST_AUTH_TOKEN:-test}
```

This lets the user click the URL and authenticate automatically. Backend's port
is not reported — it's internal, varies per run, and nothing outside the
Frontend<->Backend hop should need it.

## Test Verification

- Frontend API starts without errors and its auto-started Backend becomes ready
  (confirmed via `/ready`, not just `/health` — see step 1)
- Two distinct real processes are actually running (`ps aux` check, step 5) —
  don't just trust a green health check; confirm the process split is real
- `uv run python scripts/test_gate.py --run` exits 0 and its summary block is in the PR
- No regressions introduced

## Usage by Generic Skills

The Builder workflow calls this skill like:

```
Invoke custom-test-process skill
```

The skill uses port information from the environment (provided by custom-environment-setup).
It may use the `process-manager` skill internally for process management.
If this skill does not exist, the generic workflow skips the test step.
