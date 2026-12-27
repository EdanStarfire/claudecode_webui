DO NOT SAY THAT THE USER IS CORRECT OR COMPLEMENT THEIR REQUEST. FORMAL, CONCISE COMMUNICATION SHOULD BE THE ONLY COMMENTARY PROVIDED.

> **Keeping this file small (it is loaded into every agent's context):** add rules, not history. Describe the current system and the constraints that are easy to break; do not write "issue #N changed X", test-file inventories, verification walkthroughs or known-limitation lists (history lives in git, issues and PRs). Delete the text when a feature is removed. Frontend-only rules go in [frontend/CLAUDE.md](./frontend/CLAUDE.md); never duplicate between the two files. Hard limit: under 40 KB.

# Development Requirements - REQUIRED
1. Server-side code is all in Python using `uv`, using commands like `uv run ...` or `uv add ...` or `uv run pytest ...` for executing, testing, linting, and managing dependencies.
2. **Frontend is Vue 3 + Pinia + Vite** (PRODUCTION): Frontend code is in `frontend/` directory. The `static/` directory has been sunset and should not be referenced for new development.
3. **Code Quality - Ruff Linting** (REQUIRED): All Python code must be linted with Ruff before committing. Run `uv run ruff check --fix src/` on changed files to auto-fix violations. New code must not introduce linting violations.

# High-Level Goal
A web interface for the Claude Agent SDK:
1. **Single-Agent Mode**: real-time streaming conversations with rich tool visualization.
2. **Multi-Agent Mode (Legion)**: teams of AI agents (minions) collaborating through structured communication (Comms).

SDK messages reach the Vue 3 frontend over HTTP long-polling.

# Claude Agent SDK Integration - CRITICAL TECHNICAL KNOWLEDGE

## SDK Usage and Configuration (REQUIRED)
```python
from claude_agent_sdk import query, ClaudeAgentOptions

options = ClaudeAgentOptions(
    cwd="/path/to/project",              # Project working directory (NOT working_directory)
    permission_mode="acceptEdits",       # Permission mode (NOT permissions)
    system_prompt={"type": "preset", "preset": "claude_code"},
    allowed_tools=["bash", "edit", "read"],  # Tool allowlist (NOT tools)
    setting_sources=["user", "project", "local"],
    model="claude-3-5-sonnet-20241022",
)
async for message in query(prompt="Build the project", options=options):
    process_message(message)
```

## CRITICAL PARAMETER MAPPING
- Use `cwd` NOT `working_directory`
- Use `permission_mode` NOT `permissions`
- Use `allowed_tools` NOT `tools`
- Use `prompt=message` NOT positional argument in query()
- Always import from `claude_agent_sdk` NOT `claude_code_sdk`
- Use `ClaudeAgentOptions` NOT `ClaudeCodeOptions`

## Permission Mode Behavior (CRITICAL)
- Modes (`backend/models/permission_mode.py::PermissionMode`): `default`, `manual`, `acceptEdits`, `plan`, `bypassPermissions`, `dontAsk`, `auto`. `plan` auto-resets to `default` after ExitPlanMode.
- `permission_mode="default"` means "prompt for everything NOT pre-approved".
- Pre-approved tools are defined in `.claude/settings.json` or `.claude/settings.local.json`; only tools in `permissions.allow` bypass prompts. Most tools should trigger permission callbacks in `default` mode: lack of prompts indicates an SDK integration issue.
- `dontAsk` means "do not wait for me": prompting features that would block (e.g. relay sends needing approval) refuse instead.

# Development Process Requirements

## Testing and Verification Protocol
1. ALWAYS test actual SDK integration before claiming functionality works
2. NEVER assume parameter names or function signatures - verify with actual imports
3. Create minimal test files to verify integration, then DELETE them when done
4. Test each component in isolation before building complex architectures

## File Management Protocol
1. DELETE temporary test files (test_*.py, demo_*.py) after use
2. Do not leave debugging files in the project directory
3. Only keep files that are part of the core application

## SDK Integration Requirements
1. Use exact parameter names from this file
2. Test imports and function calls in isolation first
3. Handle JSON serialization of SDK objects properly
4. Always use try/except blocks around SDK calls

## Code Quality - Ruff Linting Workflow

**REQUIRED**: All Python code changes must be linted with Ruff before committing.

```bash
uv run ruff check --fix src/web_server.py backend/session_manager.py      # files you changed
uv run ruff check --fix $(git diff --name-only --diff-filter=AM | grep '\.py$')
uv run ruff check src/module_name.py                                       # view without fixing
```

### Zero Violation Policy
The codebase maintains **zero ruff violations**. `uv run ruff check src/` must pass with no errors.
1. **All code must pass `uv run ruff check src/` with zero violations**
2. **No `# noqa` comments without PR-level justification**
3. **Run `uv run ruff check --fix <file>` before committing** to auto-fix safe violations
4. **CI enforcement**: Any violation fails the check

Rule sets (`pyproject.toml`): E, W, F, I, N, UP, B. Line length 100, `target-version = "py311"`, `requires-python >=3.13`. Unused imports in `__init__.py` are allowed.

# Memory and Context Persistence - IMPORTANT
Claude Code's built-in auto-memory is working-directory-specific, so it cross-contaminates minions sharing a directory and is not archived. Sessions suppress it by default (`disable_auto_memory`); per-session `auto_memory_mode = "claude"` re-enables it, acceptable only for single-agent, single-session use. Use session history distillation (`backend/history_distiller.py`), task/agent messages, `state.json` and archives instead.

# Architecture - Two Processes (Frontend API + Backend)

The **Frontend API** (`src/`, `main.py`) serves the browser, authenticates it and relays every domain request: zero session-execution code, zero domain state. The **Backend** (`backend/`, `backend/main.py`) is the control plane (SessionCoordinator, ClaudeSDK, Legion, relay). `shared/` holds zero-SDK utilities used by both. `src/tests/test_import_boundary.py` enforces that `src/` never imports from `backend/`: keep it structural.

Frontend auto-starts Backend as a child (`src/backend_supervisor.py`: OS-assigned port, fresh token, readiness gate, restart with backoff); `--remote-backend-url` / `--remote-backend-token` target a manually run Backend (`python -m backend.main`). Backend validates its own backend-scoped bearer token; the browser token is never forwarded.

```
Browser (Vue 3 + Pinia) --long-poll + REST (browser token)--> Frontend API (src/)
  --backend-scoped token--> Backend (backend/): SessionCoordinator -> ClaudeSDK -> claude_agent_sdk
                                               \-> Legion (overseer, comm router, scheduler)
```

## Frontend API (`src/`)
- `web_server.py` (`ClaudeWebUI`): SPA, browser `AuthMiddleware`, owns `backend_client` (httpx relay, injects the backend token), `poll_relay` (one background long-poll with the subscription set, fans events into local EventQueues), `backend_supervisor`, `frontend_config` (writes only `networking` / `backend_connection` in `~/.config/cc_webui/config.json`).
- `routers/`: `core.py` (`/health`, `/ready`, `/api/auth/check`), `poll.py` (`POST /api/poll` from LOCAL EventQueues), `sessions.py` (`GET /api/sessions/{id}/messages` with the local cursor), `config.py` (merged read / split write), `system.py` (`POST /api/system/restart` re-execs Frontend), `relay.py` (generic catch-all proxy for the rest of `/api/*` and `/oauth/callback`; registered last).
- `shared/`: `event_queue.py`, `poll_multiplex.py`, `logging_config.py`, `exception_handlers.py`, `raw_log_rotator.py`.

## Backend (`backend/`)
- `web_server.py` (`BackendApp`): own `AuthMiddleware`, `/health` + `/ready`, `POST /api/poll` (the real EventQueues), `/api/config`, permission callback factory. **New REST endpoint**: add a route in `routers/*.py` and register it in `routers/__init__.py::register_all()`; Frontend's relay needs no change. Reference: [.claude/API_REFERENCE.md](./.claude/API_REFERENCE.md).
- `session_coordinator.py` (`SessionCoordinator`) wires the managers and delegates to `session_launcher.py` (start/restart/reset, SDK options), `session_lifecycle.py` (the one `SessionState` enum + `transition()`), `session_query.py`, `message_pipeline.py`, `delivery_gate.py` + `pending_store.py` (pending comm delivery), `archive_coordinator.py`, `tool_call_tracker.py`, `permission_service.py` (callbacks, `asyncio.Future` bridge to the REST answer).
- Also: `session_manager.py` (`SessionInfo`, `state.json`), `project_manager.py`, `session_config.py`, `config_resolution.py`, `claude_sdk.py` (`ClaudeSDK`: SDK client, queue, `_resolve_env_vars`), `mock_sdk.py` (fixture replay), `data_storage.py` (`messages.jsonl`, append-only), `message_history_reader.py` (bounded reader seam), `queue_manager.py` + `queue_processor.py`, `config_manager.py` (`save_config()` merges), `credential_vault.py` / `secrets_service.py`, `provider_catalog.py`, `skill_manager.py`, `analytics/`, `relay/`, `mcp/`.

## Message and permission flow
SDK message -> `ClaudeSDK` builds one canonical `MessageRecord` -> display metadata stamped -> `SessionCoordinator` appends it to `messages.jsonl` and its message callback pushes an event into the session EventQueue (wakes `routers/poll.py`) -> Frontend `poll_relay` -> local queue -> browser poll -> Pinia. User messages: `POST /api/sessions/{id}/messages` -> `SessionCoordinator.send_message` (sets `is_processing`) -> `ClaudeSDK` queue -> SDK; `ResultMessage` clears it. Permissions: the SDK calls `PermissionService.create_permission_callback`'s callback, which pushes `permission_request` and awaits a Future; `POST /api/sessions/{id}/permission/{request_id}` (`routers/session_runtime.py`) resolves it with `{behavior: allow|deny, updated_permissions}`.

`SessionState`: `CREATED`, `STARTING`, `ACTIVE`, `PAUSED`, `TERMINATING`, `TERMINATED`, `ERROR`.

`TERMINATING` is transient and must never persist: `terminate_session` always ends in `TERMINATED`/`ERROR` (SDK teardown bounded), boot normalizes it to `TERMINATED`, and start/restart/reset/scheduler recover a stale one (`SessionManager.recover_stale_terminating`; refused with 409 "still stopping" only while a termination is in flight, `begin_terminate`).

## Data directory (`--data-dir`)
`global_groups.json`, `logs/`, `projects/{id}/`, `sessions/{id}/` (`state.json`, `messages.jsonl`, `queue.jsonl`, `resources/`), `templates/`, `profiles/`, `archives/minions/{id}/{ts}/`, `relays/` (`{slug}.json`, `{id}/audit.jsonl`, `subscriptions.json`, `inbound_state.json`), `legions/{id}/`.

# Legion Multi-Agent System (`backend/legion/`)
`legion_coordinator.py` (create/delete, fleet halt/resume), `overseer_controller.py` (minion lifecycle; only the parent may dispose its children), `comm_router.py` (Comm <-> SDK message, HALT/PIVOT priority), `scheduler_service.py` (cron every 30 s), `archive_manager.py`, `mcp/legion_mcp_tools.py` (`LegionMCPTools`: `send_comm`, `spawn_minion`, `dispose_minion`, `list_minions`, `get_minion_info`, `search_capability`, schedule tools; one per legion, attached to every minion). `backend/models/legion_models.py`: `Comm` (exactly one source: a minion or the user), `CommType` (TASK, QUESTION, REPORT, INFO, HALT, PIVOT, THOUGHT, SPAWN, DISPOSE, REPARENT, SYSTEM). Session-scoped MCP servers live in `backend/mcp/` (`resource_mcp_tools.py`: file must exist, 10 MB max; `links_mcp_tools.py`; `relay_mcp_tools.py`).

# Commands and Testing

## Standard Testing Configuration
**CRITICAL**: use port 8001 for testing to avoid conflicts with production on 8000. Backend's port is allocated dynamically: never hardcode a second fixed port.
```bash
uv run python main.py --host 0.0.0.0 --debug-all --data-dir test_data --port 8001   # test run (auto-starts Backend)
uv run python main.py --port 8000                                                   # production
cd frontend && VITE_BACKEND_PORT=8001 npm run dev   # Vite HMR on :5173, proxies to the Frontend API port
cd frontend && npm run build                        # frontend/dist/
```
`--debug-all` excludes `--debug-all-polling` and `--debug-proxy-capture`.

## Process Management - REQUIRED PATTERN
**CRITICAL**: always kill processes by PID, never by name. Stopping Frontend gracefully (SIGTERM, not `-9`) cascades to its auto-started Backend. After a force-kill look for an orphaned Backend (`ps aux | grep "backend.main" | grep -v grep`).
```bash
lsof -i :8001      # find (Windows: netstat -ano | findstr ":8001")
kill <PID>         # (Windows: taskkill /PID <PID> /F)
```

### Running Tests

**Gate lock (repo-wide builder practice)**: run heavy commands (the gate, pytest suites, vitest, each Playwright spec file separately) as `flock -x <repo>/worktrees/.gate.lock <cmd>`, started with `run_in_background` and an explicit timeout, so concurrent worktrees do not overload the host.


**PR test gate (same text in CLAUDE.md and `.claude/skills/custom-test-process/SKILL.md`)**: the gate is ONE command, `uv run python scripts/test_gate.py --run`. It diffs against the merge-base with `main`, selects the tests the diff can affect (import graph + path map and safety rules in `scripts/test_groups.toml`), runs them in parallel (`TEST_WORKERS` or `min(4, cores)`), runs vitest when `frontend/` changed, prints a summary block and exits non-zero on failure. Never pick tests by hand for the PR gate; paste the summary block into the PR. Unmapped files under `backend/`/`src/`/`shared/`, wide diffs and safety files (`conftest.py`, `pyproject.toml`, `uv.lock`, SDK/CLI pins, `backend/tests/fixtures/**`, the gate script) run the full default suite or `--full`. Slow tests run only via group triggers, a changed slow test file or `--full` (local, owner-triggered; required before releases and after SDK/CLI/dependency bumps; there is no CI). Selection cannot see dynamic imports or subprocess-started code; group triggers cover those. Every `@pytest.mark.slow` test must belong to a slow group (`shared/tests/test_groups_guard.py`).

**`--full` prerequisites**: a checked-out branch (not detached HEAD) and installed `frontend/node_modules`; otherwise it exits 2. Source-scanning tests must prune `worktrees/`, `.venv`, `node_modules`, `data*`, `dist`.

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

Plain `uv run pytest` deselects `slow` and `regenerate_fixture` tests; single files: `uv run pytest backend/tests/test_x.py -v`. Parallel runs need isolated tests (use `tmp_path`; no `sys.modules` stubs that outlive the test). Mark a test `@pytest.mark.slow` only when it boots a real entrypoint subprocess or simulates a multi-second timeout/hang and `--durations=0` shows ~3 s or more; then add it to a slow group in `scripts/test_groups.toml`.

# Session Configuration and Environment

## Background-call suppression
`background_calls` in `~/.config/cc_webui/config.json` (`BackgroundCallsConfig`, `backend/config_manager.py`) maps to env vars applied at session launch (`_BACKGROUND_CALL_ENV_MAP`, `backend/claude_sdk.py`). Defaults are ON: `disable_auto_memory` (`CLAUDE_CODE_DISABLE_AUTO_MEMORY`), `disable_claudeai_mcp_servers` (`ENABLE_CLAUDEAI_MCP_SERVERS=false`), `disable_background_tasks`, `disable_nonessential_traffic`, `disable_cron` (the CLI's own cron, not our scheduler), `disable_feedback_survey`, `disable_telemetry` (`CLAUDE_CODE_ENABLE_TELEMETRY=0`), `skip_version_check` (`CLAUDE_AGENT_SDK_SKIP_VERSION_CHECK`). Default **off**: `subprocess_env_scrub` (when on, the CLI forces permission_mode=default unless allowedTools are explicit) and `dont_inherit_env` (breaks Docker/proxy flows). Per-session `extra_env` has the highest priority and can set or unset any variable.

## Config cascade
Most session options resolve **Profile -> Template -> Session** (`config_resolution.py`; env in `claude_sdk.py::_resolve_env_vars()`; launch decisions in `session_launcher.py`). Cascade-only opt-in fields emit nothing when `None`/`False` and do **not** belong in `_BACKGROUND_CALL_ENV_MAP`:
- `task_tools_mode` (`default|on|off`): `CLAUDE_CODE_ENABLE_TASKS` + `CLAUDE_CODE_ENABLE_TODO_TOOLS` together (two ANDed CLI gates; the second only consults the env var for models outside the CLI's allowlist, which includes the Claude 5 family and non-Claude models). `default` omits both.
- `auto_mode_classifier_model` -> `CLAUDE_CODE_AUTO_MODE_MODEL`; a LiteLLM alias `catalog--model` is dropped on non-routed sessions (`session_launcher._vet_classifier_model`) and registered as `passthrough_models` for Docker.
- `disable_web_fetch`, `disable_file_mentions`, `disable_idle_compaction`, `idle_compact_min_tokens`, `retry_watchdog` (+ `retry_watchdog_*_ms`, `overloaded_retry_*_delay_ms`; emitted via `_RETRY_INT_ENV_MAP`; unbounded waits can stall a session for hours; Pydantic bounds mirror the CLI: re-audit on SDK upgrades).
- `archive_on_reset_delete` (default true): when false, clear/reset/delete write no archive. Gates `SessionLauncher._archive_session_for_reset` and `SessionCoordinator._archive_session_before_delete` call `config_resolution.archive_on_reset_delete_enabled()` live (cascade delete resolves each child's own value; failure fails open). History distillation is independent: reset/clear still distills from a transient copy of `messages.jsonl`; delete with archiving off skips disposal distillation.

- `features.block_cross_session_messaging` (global `FeaturesConfig`, default true): `claude_sdk.py` forces settings `crossSessionInbound="refuse"` and `hooks/pretooluse_handler.py` denies outbound `SendMessage` / `ListAgents` to non-local targets. Keep it on unless the owner opts out.

## LiteLLM routing
- **Context window**: the CLI does not recognise `catalog--model` aliases and assumes 200k. `session_launcher._resolve_max_context_tokens` emits `CLAUDE_CODE_MAX_CONTEXT_TOKENS` (catalog `context_window`, else LiteLLM `max_input_tokens`; minimum across tier models; unknown emits nothing; user `extra_env` wins). `CLAUDE_CODE_AUTO_COMPACT_WINDOW` can only lower it. Running sessions keep their window until restart.
- **Routing pins** (`settings_conflicts.build_routing_pins` -> `ClaudeSDK(routing_settings=...)`, merged last into the `--settings` temp file): `env.ANTHROPIC_BASE_URL`, `env.ANTHROPIC_API_KEY` (non-Docker only; the Docker sidecar injects the credential), `CLAUDE_CODE_ATTRIBUTION_HEADER=0`, and empty `env.ANTHROPIC_AUTH_TOKEN` / `apiKeyHelper` to neutralise a user's token (settings `env` beats process env). The temp file is `0600` and removed after init/terminate; never log the settings payload (`_redact_options_for_log`). `detect_routing_conflicts` only reports (managed-settings conflicts warn). Re-audit on every SDK/CLI upgrade.
- **Live provider-model switch** (`POST /api/sessions/{id}/provider-model`): never writes `config["model"]`; Docker swaps the proxy routing entry (`update_session_routing_model`) before `sdk.set_model`; apply first, persist after, restore on failure; launch-bound drift becomes runtime-only `restart_required` reasons (`restart_required.py`).
- **Docker foreign thinking**: routed Docker sessions get `CLAUDE_CODE_RUSTLING_PIXEL=none` (`FOREIGN_THINKING_ENV`) so thinking blocks are dropped on a switch to a non-Anthropic model; `test_issue_2410_docker_foreign_thinking.py` guards the variable and the Dockerfile CLI version.

## MCP user agent and attachments
- `McpServerConfig.user_agent` is a validated template (`backend/mcp/user_agent.py`) applied to the Backend's own MCP/OAuth traffic only.
- `POST /api/sessions/{id}/files` has no type gate; limits 5 MB per upload, 10 MB per resource; filenames sanitised; image/video magic-byte checks; stored `0644`. MIME is server-derived (`file_upload.guess_mime_type`), the client Content-Type is ignored. **Serving policy** (`http_range.safe_serving_headers`, all responses): `X-Content-Type-Options: nosniff`; inline only for a passive allowlist (raster images, mp4/webm, text-like, JSON, PDF); HTML/XHTML/SVG/XML only with `Content-Security-Policy: sandbox allow-scripts` (never `allow-same-origin`); everything else forced to `attachment`. Never weaken these.

# Relay (Slack) - security and trust rules

A **relay** is a Library asset for an external messaging workspace (Slack): `RelayRecord` in `data/relays/{slug}.json` (`backend/relay_manager.py`), one per Backend. Code: `backend/relay/` (adapter seam, `gate.py`, `policy.py`, `slack_policy.py`, `safety.py`, `audit.py`, `inbound/`), MCP tools `backend/mcp/relay_mcp_tools.py` + `relay_monitor_tools.py` (names `mcp__relay_slack__*`, registry `relay/adapters.py`), router `backend/routers/relay.py`.

## Credentials
Credentials are **references to vault secrets by name** (`user_token_secret` `xoxp-`, `app_token_secret` `xapp-`); values are read in-process via `RelayManager.get_token()` only and are never returned by an API, logged, put in exception text or sent into containers. No token-paste route. Deleting a relay deletes only secrets it created (`relay-{id}-*`); the `relay-` prefix is unassignable elsewhere. OAuth needs a localhost/https redirect. The app acts with the owner's user token (no bot); the manifest comes from `relay/slack_scopes.py` (`test_relay_manifest.py` keeps scopes and adapter calls in sync).

## Outbound (agent -> Slack)
- Cascade fields: `relay_id`, `relay_footer_enabled`, `relay_footer_template`, `relay_channel_policies` (`{relay_id: {target: policy}}`, merged per target, read **live per call**), `relay_handle` (session-only, unique, never re-derived on rename). Policy values (Slack): `blocked | read_only | ask | auto`; unlisted = unset. All policy writes go through the audited `SessionManager.update_relay_policy(..., source=)`.
- **Two gates, one decision**: the permission pre-hook (`relay/permission_bridge.py`) and the tool handler (`relay/gate.py`). **The handler re-checks live policy and is authoritative.** `mcp__relay_slack` is deliberately not in the auto-allow list. `blocked` / `read_only`-send refuse in every mode; `auto` needs no prompt; `ask` / unlisted sends need owner approval (a one-shot grant from an approved callback prompt, else the handler prompts via `relay/prompt_broker.py`, `RELAY_PROMPT_TIMEOUT_SECONDS = 600`) and re-evaluate policy fresh before sending. **Bypass mode never widens what the agent may post.**
- **Unattended or don't-ask fails closed**: `PermissionService.can_prompt` is false for unattended sessions (`deny_unattended_permission_prompts`, ephemeral, no callback, not running) and in `dontAsk`; the handler then refuses and sends/saves nothing. Cancellation while a prompt waits refuses (`approval_cancelled`).
- Refusals are `is_error` results with a human text plus JSON `{"error":"relay_policy","code",...}` from one formatter (`gate.refusal_text`); blocked channels read only "not accessible to this session" and are named by ID.
- **Untrusted content**: everything Slack-user-controlled returned to the agent sits inside a nonce fence (`safety.wrap_untrusted`, fresh `secrets.token_hex(8)`); outside it only IDs, timestamps, our own data and sanitised error codes.
- **Trigger rule**: `!handle` is the inbound syntax, so outbound text must not contain it (`safety.contains_trigger_syntax`; footers use `strip_trigger_syntax`).
- **Self-DM marker**: the relay prefixes every post/reply/upload into the owner's self-DM with `SELF_DM_MARKER`, keyed on the resolved channel ID; if the self-DM cannot be determined, sends to `D…` targets fail closed (`self_dm_unresolved`). Posts carry metadata `event_type=cc_webui_agent_message`.
- `channel` (ID, `#name`, `@name`, user ID) is resolved to a canonical ID before any policy check; ambiguity -> `name_ambiguous`. `search` covers only read_only/ask/auto channels; `find_channels` hides blocked ones.
- **Audit** (`data/relays/{id}/audit.jsonl`, rotated): whitelisted fields only (text as sha256 + short preview, filters hashed); no inbound or monitor message text.
- MCP tool lists are static per launch: restart sessions after tool changes; attaching a relay to a running session adds the `relay_not_attached` restart reason, everything else is live.

## Inbound (Slack -> agent), `backend/relay/inbound/`
- Socket Mode via `slack-sdk` (lazy import), app token read at connect time only, auth failures are never retried, `LivenessWatchdog` for half-open sockets, self-DM safety-net poll through the same pipeline. One Backend per app-level token.
- **Trust rule** (`router.py`): an instruction candidate must be in the relay's resolved self-DM, sent by the owner, with no `app_id`/`bot_id`/agent metadata, no agent marker, `channel_type == "im"`. Everything else is dropped; edits are dropped before dedupe; instructions older than `INSTRUCTION_MAX_AGE_SECONDS` (15 min) are not executed. A session's output can never instruct another session.
- **Delivery**: `sink.enqueue_external_comm` -> `DeliveryGate` as an `EXTERNAL`, `WHEN_IDLE`, `auto_start` comm (`from_user=True`, `CommType.SYSTEM`; never resumes a paused queue), wrapped by `wrap_instruction`; deterministic comm id. Instruction thread records are created only by the pipeline; the thread exception upgrades unset/`ask` to `auto` only for the owning session in the self-DM, never over explicit `blocked`/`read_only`. The received reaction (`INBOUND_ACK_REACTION`) is added by the relay at most once and never blocks the enqueue. State files are atomic (tmp + fsync + replace).
- **Pending ledger** (`pending_recovery.py`) is recovered at startup before inbound starts: stale or non-`WHEN_IDLE` items fail, monitor envelopes are cancelled and rebuilt by backfill, the rest replay (at-least-once).
- **Monitors** (`monitor_thread|channel|mentions|dms|unread`, a `schedule` makes a digest): monitored content is **untrusted, never an instruction**, delivered inside the nonce fence to the monitoring session only (`SYSTEM_MINION_ID` sender, `EXTERNAL`, `INFO`, `WHEN_IDLE`). Creation is a read for the policy engine; the self-DM and DMs are not monitorable by channel; scope monitors (mentions, DMs, unread with `dms`) need an explicit consent prompt even in bypass (unattended/don't-ask refuse). Our own messages are never content (echo rule). The relay never marks read, posts or reacts on its own. Cursors advance only on confirmed delivery (`watcher.py`). Caps: 20 per session, 100 per relay, `MAX_SCHEDULED_PER_RELAY`.

# History, Portfolio and Read State

- **History backfill** (`backend/analytics/history_backfill/`; config `analytics.history_backfill`): rebuilds lifecycle rows from `messages.jsonl` into `audit_events`; content-free, never logs message text. **Gap-fill, never overwrite**: live rows win; backfilled rows have `message_id` `bf:...` and are idempotent; bumping `ALGO_VERSION` forces a rescan. Dry run / rollback: `uv run python -m backend.analytics.history_backfill --data-dir DIR --dry-run | --rollback --yes`.
- **Analytics retention** (`analytics/retention.py`, config `analytics.retention_days`, default 365, minimum 30, rejected below by `PUT /api/config`): bounded-batch pruning of `audit_events` and `turn_usage` at startup and every 6 h, cutoff anchored to the newest stored row (a clock jump cannot wipe data). `session_usage` totals and `history_backfill` coverage rows are never pruned; the backfill drops stints older than the window; `get_turn_count` is `MAX(turn_seq)` so pruning never re-issues a sequence number.
- **Stints** (`analytics/stints_query.py`): `resolution_ms` merges server-side (absent/0 = exact) via keyset pages (`ROW_PAGE`); `MAX_ROWS_MERGED` and 413 limits bound requests; the client must never request coarser than its own merge gap.
- **Reset audit and runs**: a reset/clear writes one content-free `reset` row at the clear commit point (`SessionCoordinator.record_reset_audit`). Only `owner` resets are run boundaries (`AUTOMATED_RESET_SOURCES` in `stints_query.py`). `GET /api/portfolio/sessions/{id}/runs` (`session_runs_query.py`) pairs owner resets with the `reason="reset"` archive written just before; `GET /api/projects/{pid}/archives/{sid}/{archive_id}/turns` serves archived runs through the turns API.
- **Turns API** (`GET /api/sessions/{id}/turns`, `history_turns.py`): turn N is the Nth display-user record of the cached `HistoryIndexState`; status from a backward scan of the range tail, calls/links from one forward scan (`Deriver`); size bounds set `tool_calls_truncated`. A request still open in the live `PermissionService` stays on the turn that raised it after a comm starts a later turn (non-latest turns keep unresolved `awaiting_permission` records as candidates, `session_query` keeps those whose request id is live; the later latest turn reads `waiting_on_you` with `waiting_on_turn`, never `running`; the file records alone never prove a request is open). `continued` = the next display-user message arrived while running; `interrupted` only for a real interrupt record. `test_history_turns_equivalence.py` pins the relation to the backfill `Deriver`: change both together. Analyzer: `uv run python -m backend.analytics.turns_dryrun --data-dir DIR`.
- **Answered questions** (`answered_questions` on a turn, `history_tool_calls.py`): the owner's answers and notes live only in `_triggering_message.updated_input` of the record written when the answer arrives (the later `completed` record overwrites `_triggering_message` with the tool_result), so `fold_call` folds ALL records of a call and never reads "latest record only"; the CLI result text is the legacy fallback. Same field for live and archived turns (shared `read_turn`), no extra scan, content never logged.
- **Tool call detail** (`GET /api/sessions/{id}/turns/{n}/tool-calls/{tool_use_id}` + archive twin, `history_tool_calls.read_call`): one turn range, regex prefilter on the id, `fold_call` over every record of the call, text/input/image caps with flags, a call continuing past its turn is followed up to 8 MiB; never cached (`no-store`), content never logged, shares the turns concurrency.
- **Read state** (counter, not clock): `SessionInfo.finished_turn_count` (idempotent `mark_completion(..., result_id=)`) vs `read_up_to` (`0 <= read_up_to <= count`, `clamp_read_state`); `unread` is derived (`is_unread`), never persisted; `mark_viewed` raises `read_up_to` to `min(turn, count)`; `last_completion_at` / `last_viewed_at` are dual-written for the legacy predicate. Dry run: `uv run python -m backend.session_read_state_dryrun --data-dir DIR`.
- Browser-side loaded-history budget and window loading: [frontend/CLAUDE.md](./frontend/CLAUDE.md).

# Global groups (issue #2539)

Named groups that span projects, next to the per-project kanban groups (which are unchanged). Code: `backend/global_group_manager.py` (`GlobalGroupManager`: `data/global_groups.json`, list order = display order, atomic write, corrupt file moved aside), `backend/routers/global_groups.py`, `ApplicationService` wrappers, REST/events in [.claude/API_REFERENCE.md](./.claude/API_REFERENCE.md).
- **Membership lives on the session**: `SessionInfo.global_group_id` (`state.json`, delivered in the session payload; old builds ignore the key). A session is in at most one group; a dangling id (deleted group, restored archive) always reads as ungrouped and readers check it against the definitions.
- **Names**: trimmed, 1-100 chars, unique case-insensitively (409). No colors, no MCP tools: owner-only (REST + UI).
- **Eligibility**: any non-ephemeral session, including sessions without a project; ephemeral sessions are `rejected` by the batch assign (removing a membership is always allowed). Assigning never touches `project_id`, `ProjectInfo.session_ids`, config, queue, schedules or the Legion hierarchy.
- **Batch assign** `PUT /api/global-groups/members` (<= 200 ids) reports `updated / unchanged / missing / rejected` (partial success is a result, not an error) and emits ONE `global_group_assignment` event. Never reuse `project_updated` for groups (its handler refetches every session).
- **Deletion**: deleting a group removes the definition first, then clears every member (`global_group_assignment` with `group_id: null` + `global_groups_updated`); sessions are never deleted. Deleting a session needs no hook (the field goes with it); deleting a project leaves the groups.
- **Dev data**: `uv run python backend/tests/global_groups_demo.py --data-dir DIR` (app stopped, empty dir) seeds three projects, a project-less session and three groups through the real managers. Frontend: [frontend/CLAUDE.md](./frontend/CLAUDE.md).

# Docker Proxy (`backend/docker/`)

- **Sidecar lifecycle**: each proxy-enabled Docker session runs `claude-proxy-<launcher pid>-<8 hex>` beside agent container `claude-code-<pid>-<8 hex>` (`claude-docker`). Sidecars are labelled `cc-webui-role=proxy-sidecar` and `cc-webui-proxy-session-id` (deliberately not `cc-webui-session-id`, which marks the agent container). Removal is layered: launcher watcher, `docker_sidecar.reap_session_sidecars` on teardown, `SidecarSweeper` (startup + every 30 min; removes only orphaned, unused sidecars older than the grace period; any failed listing abandons the run).
- **Routed bodies** (mitmproxy pinned `==11.0.2` in the proxy Dockerfile; 11.1+ needs Python >= 3.12): `entrypoint.sh` sets `stream_large_bodies` to the routed cap (`PROXY_ROUTED_MAX_BODY_BYTES`, default 64 MiB) and no `body_size_limit`, so every LiteLLM-routed body is buffered whole and its model rewritten by `addon.py`, which never touches the stream flag of a routed flow. Non-routed bodies over 1 MiB stream. An unrewritable declared-JSON routed body gets a structured `proxy_model_rewrite_failed` error, never an unrewritten forward. Buffering is bounded by `PROXY_ROUTED_BUFFER_CONCURRENCY` / `PROXY_ROUTED_BUFFER_WAIT_SECONDS`; `passthrough_models` are not rewritten.
- **Traffic capture is opt-in and sensitive**: only with `--debug-proxy-capture` (not implied by `--debug-all`; `CC_WEBUI_PROXY_CAPTURE=1` -> `CLAUDE_DOCKER_PROXY_CAPTURE=1` -> `PROXY_CAPTURE_FLOWS=1`). The addon (`ProxyAddon._capture_flow`) redacts a **copy** (credential-named headers/params, every known secret value in raw/encoded/decoded forms, undecodable bodies dropped); never use mitmproxy's `-w`/`-v` (they cannot redact). The log dir is `0711`; logs carry no query strings.
- **Rebuild required** after addon/entrypoint/Dockerfile changes: `docker build -t claude-proxy:local backend/docker/proxy` (only a missing image is auto-built; running sessions keep the old sidecar). Slow proxy e2e tests use real mitmproxy via `uv` and fail under `PROXY_E2E_REQUIRED=1` when it is unavailable.

# Auditing Future SDK Versions

When upgrading `claude-agent-sdk`, check for new env vars by:
1. Grepping the installed package for `os.environ`, `os.getenv`, `CLAUDE_*`, `ANTHROPIC_*`.
2. Checking the bundled CLI binary for new `CLAUDE_CODE_DISABLE_*` flags.
3. Updating `_BACKGROUND_CALL_ENV_MAP` in `backend/claude_sdk.py` and `BackgroundCallsConfig` in `backend/config_manager.py`. (Opt-in cascade fields are not background-call suppressions and stay out of that map.)
4. Confirming `CLAUDE_CODE_RUSTLING_PIXEL` is still in the bundled CLI and re-checking its values, default and base-URL gate (the guard test fails if the variable disappears).
5. Re-checking `CLAUDE_CODE_MAX_CONTEXT_TOKENS`: the variable still exists, still applies only to "unrecognized" models (names not starting with `claude-` or not in canonical form), the unknown-model default is still 200000, and `CLAUDE_CODE_AUTO_COMPACT_WINDOW` still takes the minimum. The guard test only proves the variable name exists.
6. Keeping the four pins in lockstep: `pyproject.toml`, `uv.lock` and `CLAUDE_CODE_VERSION` in both `backend/docker/Dockerfile` and `docker/Dockerfile.dev` (the Docker CLI is the one that reads the variable).
7. Re-auditing the `--settings` routing pins and the Pydantic bounds of the opt-in CLI fields (see Session Configuration).

Verifying config at runtime: with `--debug-sdk`, `data/logs/sdk_debug.log` has a `ClaudeAgentOptions: ...` line with the final env dict (secret-looking values are masked).

# Frontend and Further Reading
Vue 3 + Pinia + Vite in `frontend/`: stores, components, composables, windowing and UI rules are in [frontend/CLAUDE.md](./frontend/CLAUDE.md); tool handlers in [TOOL_HANDLERS.md](./TOOL_HANDLERS.md); REST/long-poll endpoints in [.claude/API_REFERENCE.md](./.claude/API_REFERENCE.md); setup in [README.md](./README.md). `legion_proposal/` holds historical Legion design documents (partly outdated). Naming: camelCase variables/functions, PascalCase components, kebab-case component files.

**Decisions to preserve**: one canonical `MessageRecord` for storage and delivery; append-only JSONL for messages; `asyncio.Future` bridges the synchronous SDK permission callback and the REST answer; the two-process boundary is import-enforced, not a mode flag.

---

**important-instruction-reminders**

Do what has been asked; nothing more, nothing less.
NEVER create files unless they're absolutely necessary for achieving your goal.
ALWAYS prefer editing an existing file to creating a new one.
NEVER proactively create documentation files (*.md) or README files. Only create documentation files if explicitly requested by the User.
ALWAYS remove temporary test files after debugging is complete.
