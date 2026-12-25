DO NOT SAY THAT THE USER IS CORRECT OR COMPLEMENT THEIR REQUEST. FORMAL, CONCISE COMMUNICATION SHOULD BE THE ONLY COMMENTARY PROVIDED.

# Development Requirements - REQUIRED
1. Server-side code is all in Python using `uv`, using commands like `uv run ...` or `uv add ...` or `uv run pytest ...` for executing, testing, linting, and managing dependencies.
2. **Frontend is Vue 3 + Pinia + Vite** (PRODUCTION): Frontend code is in `frontend/` directory. The `static/` directory has been sunset and should not be referenced for new development.
3. **Code Quality - Ruff Linting** (REQUIRED): All Python code must be linted with Ruff before committing. Run `uv run ruff check --fix src/` on changed files to auto-fix violations. New code must not introduce linting violations.

# High-Level Goal
We are building a web-based interface for Claude Agent SDK that provides:
1. **Single-Agent Mode**: Real-time streaming conversations with rich tool visualization
2. **Multi-Agent Mode (Legion)**: Teams of AI agents (minions) collaborating on complex tasks through structured communication

The SDK's streaming message responses are delivered via HTTP long-polling to a Vue 3 frontend which displays messages, tool executions, permissions, and multi-agent activity.

# Claude Agent SDK Integration - CRITICAL TECHNICAL KNOWLEDGE

## SDK Usage (REQUIRED)
```python
from claude_agent_sdk import query, ClaudeAgentOptions

# Basic streaming conversation
async def main():
    async for message in query(prompt="Create a Python web server"):
        print(message)

# With configuration
options = ClaudeAgentOptions(
    cwd="/path/to/project",
    permission_mode="acceptEdits",
    allowed_tools=["bash", "edit", "read"]
)
async for message in query(prompt="Build the project", options=options):
    process_message(message)
```

## SDK Configuration (CRITICAL)
```python
from claude_agent_sdk import ClaudeAgentOptions

options = ClaudeAgentOptions(
    cwd="/path/to/project",              # Project working directory (NOT working_directory)
    permission_mode="acceptEdits",       # Permission mode (NOT permissions)
    system_prompt={                      # System prompt configuration (preset or custom)
        "type": "preset",
        "preset": "claude_code"          # Use Claude Code preset
    },
    allowed_tools=["bash", "edit", "read"],  # Tool allowlist (NOT tools)
    setting_sources=["user", "project", "local"],  # Settings sources to load
    model="claude-3-5-sonnet-20241022"   # Model selection
)
```

## CRITICAL PARAMETER MAPPING
- Use `cwd` NOT `working_directory`
- Use `permission_mode` NOT `permissions`
- Use `allowed_tools` NOT `tools`
- Use `prompt=message` NOT positional argument in query()
- Always import from `claude_agent_sdk` NOT `claude_code_sdk`
- Use `ClaudeAgentOptions` NOT `ClaudeCodeOptions`

## Permission Mode Behavior (CRITICAL)
- `permission_mode="default"` means "prompt for everything NOT pre-approved"
- Pre-approved tools are defined in `.claude/settings.json` or `.claude/settings.local.json`
- Tools like WebFetch, Edit, Write, etc. require permission prompts unless explicitly pre-approved
- Only tools in the settings file's `permissions.allow` array bypass permission prompts
- Most tools should trigger permission callbacks in `default` mode - lack of prompts indicates SDK integration issues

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
1. Use exact parameter names from CLAUDE.md specification
2. Test imports and function calls in isolation first
3. Handle JSON serialization of SDK objects properly
4. Always use try/except blocks around SDK calls

## Code Quality - Ruff Linting Workflow

**REQUIRED**: All Python code changes must be linted with Ruff before committing.

### Development Workflow
1. **Before Committing**: Run Ruff on the specific files you modified
   ```bash
   # Lint specific files you changed
   uv run ruff check --fix src/web_server.py backend/session_manager.py

   # Or use git to find changed files
   uv run ruff check --fix $(git diff --name-only --diff-filter=AM | grep '\.py$')
   ```

2. **View Violations** (without fixing):
   ```bash
   uv run ruff check src/module_name.py
   ```

### Zero Violation Policy

The codebase maintains **zero ruff violations**. `uv run ruff check src/` must pass with no errors.

**Requirements**:
1. **All code must pass `uv run ruff check src/` with zero violations**
2. **No `# noqa` comments without PR-level justification**
3. **Run `uv run ruff check --fix <file>` before committing** to auto-fix safe violations
4. **CI enforcement**: Any violation fails the check

**Rule sets enabled**: E (pycodestyle errors), W (warnings), F (pyflakes), I (isort), N (pep8-naming), UP (pyupgrade), B (flake8-bugbear)

### Configuration
Ruff configuration is in `pyproject.toml`:
- Line length: 100 characters
- Target Python: 3.11+
- Unused imports in `__init__.py` are allowed

# Memory and Context Persistence - IMPORTANT

## Do NOT Use Built-in Auto-Memory for Session/Legion Workflows

Claude Code's built-in memory (`/memory` command, auto-memory in `~/.claude/`) is
**working-directory-specific**, not session-specific. This is unsuitable when:

- **Multiple minions share the same working directory** — memory cross-contaminates
- **Sessions persist across context resets** — working-directory memory doesn't travel with the session
- **Session archival/recovery** — built-in memory is not captured in session archives

### Disabling Auto-Memory

Sessions have a `disable_auto_memory` config flag (default: `False`). When enabled, the SDK
subprocess receives `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, preventing Claude Code from reading
or writing to its working-directory memory store.

Enable this for multi-agent (Legion) workflows or any session where isolated context is required.

### Recommended Alternatives

1. **Session History Distillation** (#691): Distilled history markdown for context continuity
2. **Task/Agent Messages**: Structured messages within the session
3. **Custom Session State**: Context in session `state.json` (persists with archives)
4. **Archive-Based Recovery**: Restore context from archived session data

### When Built-in Memory IS Acceptable

Built-in memory is fine for single-agent, single-session use where no archival,
multi-agent isolation, or cross-reset persistence is needed.

# Environment Configuration - Background Call Suppression

The Claude Agent SDK and Claude Code CLI honor a number of environment variables that suppress
ambient/background API calls. Claude WebUI applies these at session-launch time based on the
`background_calls` section of `~/.config/cc_webui/config.json`.

## Defaults (fleet-mode)

All flags default to ON (suppression enabled) except `dont_inherit_env` (off — breaks Docker/proxy flows).

| Config Field                  | Env Var                                  | Default | Effect                                       |
|-------------------------------|------------------------------------------|---------|----------------------------------------------|
| `disable_auto_memory`         | `CLAUDE_CODE_DISABLE_AUTO_MEMORY`        | true    | Suppress working-directory auto-memory       |
| `disable_claudeai_mcp_servers`| `ENABLE_CLAUDEAI_MCP_SERVERS=false`      | true    | Disable built-in Claude AI MCP polling       |
| `disable_background_tasks`    | `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS`   | true    | Suppress CLI background ambient operations   |
| `disable_nonessential_traffic`| `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` | true  | Block ambient telemetry/metrics              |
| `disable_cron`                | `CLAUDE_CODE_DISABLE_CRON`               | true    | Disable CLI's bundled cron (≠ our scheduler) |
| `disable_feedback_survey`     | `CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY`    | true    | Suppress survey prompts                      |
| `disable_telemetry`           | `CLAUDE_CODE_ENABLE_TELEMETRY=0`         | true    | Explicitly opt out of telemetry              |
| `subprocess_env_scrub`        | `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`       | false   | Strip credentials from spawned subprocesses (off by default — enabling this causes CLI to force permission_mode=default unless allowedTools declared explicitly) |
| `skip_version_check`          | `CLAUDE_AGENT_SDK_SKIP_VERSION_CHECK`    | true    | Skip CLI version check (latency)             |
| `dont_inherit_env`            | `CLAUDE_CODE_DONT_INHERIT_ENV`           | false   | Block env inheritance (breaks Docker/proxy)  |

## Per-Session Override

Session config and templates retain their existing override fields:
- `auto_memory_mode = "claude"` → re-enables auto-memory for that session
- `enable_claudeai_mcp_servers = True` → re-enables Claude AI MCP for that session
- `env_scrub_enabled = True` → forces scrubbing (additive with global default)

For other suppression flags, per-session `extra_env` has the highest priority
and can set or unset any env var.

## Task Tracking Tools Gating (issue #2010)

`task_tools_mode` on `SessionConfig` (`"default" | "on" | "off"`, default `"default"`) controls
`CLAUDE_CODE_ENABLE_TASKS` and `CLAUDE_CODE_ENABLE_TODO_TOOLS` together — two independent CLI
gates, ANDed by the CLI, that must both pass for TodoWrite/Task* tools to be available.
`CLAUDE_CODE_ENABLE_TASKS` is a tri-state kill switch (unset/`"true"` defers to the CLI's own
per-model-family allowlist; `"false"` forces tools off for every model).
`CLAUDE_CODE_ENABLE_TODO_TOOLS` auto-passes for a hardcoded allowlist of older/recognized Claude
model families and only consults the env var for models outside that list — which as of CLI
2.1.281 includes the entire Claude 5 family and any non-Claude model. `task_tools_mode="on"`/
`"off"` force both vars to `"true"`/`"false"` uniformly, overriding the CLI's per-model gating;
`"default"` omits both and defers entirely to the CLI. Same 3-tier Profile → Template → Session
cascade as `auto_memory_mode`, resolved in `backend/claude_sdk.py::_resolve_env_vars()`. See the
issue #2010 investigation notes for the CLI-binary-level trace this is based on.

## Auto Mode Classifier Model (issue #2285)

`auto_mode_classifier_model` (str|None, `permissions` area, Profile → Template → Session cascade)
maps to `CLAUDE_CODE_AUTO_MODE_MODEL`, emitted opt-in in `_resolve_env_vars()` (omitted when
unset; `extra_env` wins). It affects only the **client-side** classifier; a server-configured
classifier model (GrowthBook) takes priority inside the CLI. The value is a plain model ID or a
LiteLLM catalog alias `catalog--model`. `session_launcher._vet_classifier_model` drops a known
catalog alias (with a warning) on sessions not routed through LiteLLM, and for Docker sessions
registers it as a `passthrough_models` entry so the proxy addon does not rewrite it.

## Archive on clear, reset and delete (issue #2512)

`archive_on_reset_delete` (bool, default `true`, `features` area, Profile -> Template -> Session cascade, S/T/P markers like
`history_distillation_enabled`) controls whether a session is archived (`data/archives/minions/{id}/{ts}/`, incl. queue, attachments,
Docker proxy-log snapshots and `disposal_metadata.json`) when it is cleared (`archive_and_clear_session`), reset or deleted. When false
none of the three writes an archive; the operations themselves are unchanged. One INFO line per skip, no content
(`Archiving skipped for session <id> on reset/clear|delete`).

- **Gates** (one per path): `SessionLauncher._archive_session_for_reset` (reset + clear; returns False when skipped) and
  `SessionCoordinator._archive_session_before_delete` (every delete: user, parent-initiated dispose, schedule/ephemeral cleanup, cascade children).
  Both call `config_resolution.archive_on_reset_delete_enabled()`, evaluated **live** at the operation (no restart); a cascade delete resolves
  each child's own effective value; resolution failure fails open (archives).
- **Distillation (AC6)**: independent of the toggle. Reset/clear with archiving off and distillation on still distills, from a transient copy of
  the live `messages.jsonl` (`.distill-source-<ts>.jsonl` in the session dir, taken before the clear, removed afterwards) into the live
  `history/`. Delete with archiving off skips disposal distillation (it writes into the archive directory). Distillation off + archiving on: unchanged.
- **Defaults/compat**: stored state/templates/profiles without the field load as on; old builds ignore the field and keep archiving. Existing archives are
  untouched when the setting is turned off. Minion spawn does not copy the field (children resolve it live through their template).
- **UI**: Features area toggle in the session/template/profile editors. The Manage Session reset/delete confirmations state that no archive will be
  kept when the effective value is off. Archive / deleted-agents views are driven by archives on disk, so sessions without archives simply do not appear.

## Opt-in CLI Behavior Options (issue #2287)

Cascade-only fields (Profile → Template → Session, `features` area; no global/`BackgroundCallsConfig`
entry). `None`/`False` always emits nothing, so unset preserves current behavior. All are resolved
in `backend/claude_sdk.py` (`_resolve_env_vars()` before the `extra_env` merge, or `settings_payload`).
Stage A (verified against CLI 2.1.309 / SDK 0.2.173):

| Field | Mechanism | Notes |
|---|---|---|
| `disable_web_fetch` | env `CLAUDE_CODE_DISABLE_WEB_FETCH=1` when True | Disables WebFetch tool + web-fetch agent; overlaps (harmlessly) with `restricted_mode`/`disallowed_tools` |
| `disable_file_mentions` | env `CLAUDE_CODE_DISABLE_FILE_MENTIONS=1` when True | `@path` mentions are not expanded into file reads |
| `disable_idle_compaction` | settings key `idleCompaction: false` (via the `--settings` temp file) when True | **Kill switch only** — `true` never enables it; feature is server-gated. Honoring of the `--settings` layer by the CLI is unverified live |
| `idle_compact_min_tokens` (`ge=1`) | env `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS` when set | CLI clamps to `max(100000, v)`, default 200000; inert unless idle compaction is enabled server-side |

Stage B — "Unattended runs" (same mechanism; every value emitted as `str(int)` only when not None,
via `_RETRY_INT_ENV_MAP` in `backend/claude_sdk.py`):

| Field | Env var | Bounds (ms) |
|---|---|---|
| `retry_watchdog` (bool) | `CLAUDE_CODE_RETRY_WATCHDOG=1` when True | master switch — the three watchdog tunables are only read by the CLI in this mode (UI `showWhen`) |
| `retry_watchdog_max_wait_ms` | `CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS` | `>=1`, default unbounded |
| `retry_watchdog_max_usage_limit_wait_ms` | `CLAUDE_CODE_RETRY_WATCHDOG_MAX_USAGE_LIMIT_WAIT_MS` | `>=1`, default unbounded |
| `retry_watchdog_usage_limit_recheck_ms` | `CLAUDE_CODE_RETRY_WATCHDOG_USAGE_LIMIT_RECHECK_MS` | 60000–10800000 |
| `overloaded_retry_base_delay_ms` | `CLAUDE_CODE_OVERLOADED_RETRY_BASE_DELAY_MS` | 500–32000 (independent of the watchdog) |
| `overloaded_retry_max_delay_ms` | `CLAUDE_CODE_OVERLOADED_RETRY_MAX_DELAY_MS` | 32000–64000 (independent of the watchdog) |

Enabling the watchdog with unbounded waits can stall a session for hours; set the max-wait values for
unattended runs.

Pydantic bounds mirror the CLI's accepted ranges; re-audit them when upgrading the SDK. Cascade-style
opt-in vars like these do not belong in `_BACKGROUND_CALL_ENV_MAP`.

## Context Window for LiteLLM Sessions (issues #2288, #2417)

The CLI does not recognise `catalog--model` aliases, so it assumes a 200k window for them (the
unknown-model default) regardless of the catalog's `context_window`; `CLAUDE_CODE_AUTO_COMPACT_WINDOW`
(the #2288 mechanism) only ever lowers it (the CLI takes the minimum), so it could never raise it.
The launcher (`session_launcher._resolve_max_context_tokens`) now emits `CLAUDE_CODE_MAX_CONTEXT_TOKENS`
(`MAX_CONTEXT_TOKENS_ENV`), which sets the window of unrecognised models. Per model the value is the
catalog model `context_window` (optional, tokens, >= 1000) first, else LiteLLM's
`get_model_info(...)["max_input_tokens"]` (unmapped local/custom models yield nothing). Tier sessions use
the **minimum** known value across the three tier models (one CLI window per session; models with an
unknown window are ignored); non-Docker tier fallback uses the default tier only. The minimum `v` is
emitted as is: **no lower or upper cutoff** (64k, 400k and 1M all apply; the former `<100k` warning is gone);
no known window emits nothing. Canonical Claude names (native sessions, tier-mode subagents) are recognised by
the CLI and keep their native windows. Docker sessions receive it via `CLAUDE_DOCKER_EXTRA_ENV`, local ones
via the launch env. `CLAUDE_CODE_AUTO_COMPACT_WINDOW` is no longer emitted. Native / non-routed sessions
receive neither variable.

Overrides: only a user-set `CLAUDE_CODE_MAX_CONTEXT_TOKENS` (session `extra_env`) suppresses our emission and
passes through unchanged. A user `CLAUDE_CODE_AUTO_COMPACT_WINDOW` passes through too and does not suppress
ours (the CLI takes the minimum, so it still lowers compaction). Running sessions keep their window until
restart; a live provider-model switch to a model with a different window adds a `restart_required` reason.
`test_max_context_tokens_2417.py` fails when the bundled CLI no longer contains the variable.

## Live Provider Model Switch (issue #2333)

`POST /api/sessions/{id}/provider-model` (`backend/provider_model_switch.py`) switches a LiteLLM-catalog
session's model without a restart, mirroring #1673 but never touching `config["model"]` (so it does not reuse
`SessionManager.update_model`). Non-Docker: `sdk.set_model("{catalog}--{model}")` — the single proxy holds every
entry's credentials, so a cross-catalog switch needs no key/route re-issue. Docker: the backend swaps the session's
`LiteLLMProxyManager` routing entry (`update_session_routing_model`, versioned, other fields preserved) and the
sidecar addon re-reads `/routing` (<= once per second, 1 s timeout, keeps last good) before each model rewrite;
since #2410 Docker then also calls `sdk.set_model(alias)` (routing swapped first; a `set_model` failure restores the
routing, a persist failure restores routing and the previous CLI model).
Apply happens first, persistence after; a failure leaves config untouched. A session's launch-bound settings
(provider<->direct / tier routing, Docker, classifier model, context window drift, alias missing from the
running router) are diffed against a launch snapshot (`backend/restart_required.py`) into the runtime
`restart_required` reasons list in the session payload (not persisted; cleared on (re)start); the Settings UI shows
an amber banner + Model Tuning chip that opens the existing manage-session modal's Restart action.

## Loaded-History Memory Budget (issue #2030, stage 4 PR 4d)

The browser keeps a bounded amount of a long session's history, measured in bytes of the history file the
loaded records cover (`frontend/src/utils/historyBudget.js`): **64 MiB desktop, 32 MiB on a phone profile**
(viewport < 768 px, `navigator.deviceMemory <= 4`, or a coarse pointer); hidden support override
`localStorage.historyBudgetMiB`. Older history loads only on demand (scroll or jump; no background loading), an idle trim releases the old end back to
0.75 x budget (never within 12 viewports of the viewport, at most every 30 s), a session that is no longer
current keeps `min(8 MiB, budget/4)`, and the pinned island releases its far edge past the budget. Pages the user
asks for are never refused by the budget (a user scrolling up keeps loading). Details: `frontend/CLAUDE.md`.

## Relay (issue #2103, outbound stage 1a)

A **relay** is a Library asset for an external messaging workspace (Slack today): `RelayRecord` in
`data/relays/{slug}.json`, managed by `backend/relay_manager.py` (`RelayManager`). One relay per Backend.
Credentials are **references to existing vault secrets**: only secret **names** are stored
(`user_token_secret`, `app_token_secret`; the owner creates them in Library -> Secrets). Values live in the
credential vault, are read in-process via `RelayManager.get_token()` only, are never returned by any API,
logged, or put in exception text, and never enter containers. `PUT /api/relays/{id}/secrets
{user_token_secret?, app_token_secret?}` (either alone) checks that the secret exists and that its value has the `xoxp-` / `xapp-` prefix, and verifies the user token with
`auth.test`; there is no token-paste route. A secret used elsewhere (sessions, templates, profiles, MCP servers) is selectable like any other: sharing a credential is
not special-cased. The Secrets library is the one place that shows usage: its usage chip tooltip lists relay credential
references (`usage.relays`, e.g. "Relay: Slack"; `compute_secret_usage(..., relays=...)`). Only the `relay-` name prefix (secrets the OAuth flow itself creates) stays unassignable
(`validate_assigned_secrets`, `SecretsVault.resolve_secrets_for_assignment`). Deleting a relay deletes only secrets it created (`relay-{id}-*`), never user-owned ones. If a referenced
secret is deleted, `has_*_token` turns false and `*_secret_missing` true (tools fail with `not_authed`, no crash). OAuth
(`/oauth/initiate`, user-scope authorize URL without PKCE; the resulting token is stored as a normal relay-prefixed vault secret and referenced by name; exchanged via `oauth.v2.access` through the
`OAuthCallbackListenerManager` relay hook) works only with a localhost or https redirect URL.

- **Adapter seam** (`backend/relay/`): `RelayAdapter` protocol (`adapter.py`), `SlackAdapter` on httpx
  (`slack_adapter.py`; bounded retry on rate limits, tokens fetched per call), `RelayEvent` / `is_agent_message`
  (`events.py`), `SubscriptionStore` protocol, `RelayHandleIndex` (`handles.py`). `start_events()` stays unused:
  inbound runs through `relay/inbound/` (see below).
- **Attachment cascade**: `relay_id`, `relay_footer_enabled`, `relay_footer_template`, `relay_channel_policies`,
  `relay_handle` (new profile area `relay`; `relay_handle` is session-tier only).
- **Relay-wide default footer (issue #2377)**: `RelayRecord.default_footer_enabled` (`bool | None`) and `default_footer_template`
  (`str | None`, <= 500 chars, same validation as the per-tier template) set via `PUT /api/relays/{id}` (absent key = leave, explicit
  `null` = clear; a rejected call changes nothing; old record files without the fields load as unset). Footer resolution is
  `profile < template < session`, then the **effective relay's default**, then the built-in text/on
  (`RelayService.effective_attachment`; `sources[field] = "relay"` for the relay tier; absent source = built-in). An empty or
  whitespace-only template is **unset** at every level (it never blocks the relay default and never renders an empty footer). The
  default comes only from the effective relay (switching, detaching or deleting the relay needs no handling). Read live per call:
  no restart, no `restart_required` reason. `get_session_relay` also returns `relay_default_footer` and `built_in_footer_template`.
  **A session cannot force the built-in text over a relay default except by writing that text itself** (stated in the UI hint and the
  field description). UI: Library -> Relays -> Setup "Default footer" block (`RelayDefaultFooter.vue`, saved by the same Save), and the
  `relay` area shows an `R` (relay default) / `B` (built-in) source badge with the inherited text as placeholder.
- **Adapter registry** (`relay/adapters.py`, issues #2103/#2346): one `AdapterSpec` per adapter type
  (`server_name` `relay_slack`, tool -> policy-action map, write tools, `policy_model`); `parse_relay_tool()` /
  `is_relay_tool()` recognise `mcp__relay_{adapter}__*` of a registered adapter. The gate, permission bridge,
  launcher and MCP factory read the spec; nothing outside `slack_policy.py` / the Slack spec knows Slack's values.
- **Policy model is adapter-owned.** `relay/policy.py` holds only the adapter-neutral parts (`Decision`, kinds,
  `EffectivePolicy`, per-key `merge_policies`, `PolicyModel` protocol, `normalize_policies`). Slack's
  (`blocked | read_only | ask | auto`; unlisted = unset; targets are channel IDs `^[CGDW][A-Z0-9]{6,}$`) lives in
  `relay/slack_policy.py` (`SlackPolicyModel`, `decide()` matrix). `GET /api/relays/{id}/policy-model` returns
  `describe()` (`values`, `target_pattern`, `actions`) for editors.
- **Policy config is keyed by relay**: `relay_channel_policies: {relay_id: {target: policy}}` at profile, template and
  session tier. Effective policies are merged **per target within each relay** across profile < template < session and
  read **live per call** (`RelayService.effective_policies` / `effective_relay_policies`), not from the start-time
  `SessionConfig`, so runtime edits need no restart. Writes accept the nested shape only (flat input and unknown
  relay ids -> 422/400, targets/values validated by that relay's adapter model); a stored legacy flat dict is
  normalised **at read time** (wrapped under the sole relay, else dropped with a warning) and upgraded on the first
  runtime edit. Dangling relay ids are ignored on read.
- **Policy REST** is relay-qualified: `PUT|DELETE /api/sessions/{id}/relays/{relay_id}/policies/{target}` (404 session or
  relay, 409 relay not the session's attached relay, 422 adapter validation). The adapter-less
  `/api/sessions/{id}/relay/policies/{channel}` route was removed (no alias).
- **Handle**: `relay_handle` is assigned once on first attachment (`slugify_name(name)`, numeric suffix on
  collision), is unique Backend-wide, editable (409 on duplicate), and **never re-derived on rename** (it is
  independent of `session.slug`). A whole-config PATCH that omits `relay_handle` / `relay_channel_policies`
  keeps the existing values.
- **Trigger rule**: `!handle` is the inbound instruction syntax, so outbound text must not contain it.
  `relay/safety.py::contains_trigger_syntax()` (regex `(?<![\w!])!({HANDLE_PATTERN})(?![\w-])`, one shared
  `HANDLE_PATTERN`, case-insensitive: `!Deploy` is refused too; handles stay lowercase) runs on the raw,
  HTML-unescaped and NFKC forms; code spans/fences are not exempt and Slack
  `<!here>` is refused. Footer templates are validated with it (<= 500 chars; variables `{session_name}`,
  `{session_handle}`, `{session_link}`).

### Outbound tools, permission integration, audit (outbound stage 1b)

- **MCP server `relay_slack`** (`backend/mcp/relay_mcp_tools.py`; tools `mcp__relay_slack__*`; **hard break**: the former
  `mcp__relay__*` names have no alias, saved allow rules for them stop matching and sessions started before the upgrade
  must be restarted): `post`, `reply`, `read_thread`, `search`,
  `upload_file`, `react`, `mark_read` (no edit/delete; 1c-ii adds read-only `get_identity` and `find_channels`). Attached by `session_launcher` only when the
  effective config has `relay_id` and the relay has a user token. `mcp__relay_slack` is deliberately **not** in the
  auto-allow list, so every call reaches the permission callback. `channel` accepts an ID, `#name`, `@name`, or a user ID
  (`U…`, DM via `conversations.open`) and is resolved to a canonical ID before any policy check (see 1c-ii below).
- **Two gates, one decision** (`relay/gate.py`): the permission pre-hook
  (`relay/permission_bridge.py`, top of `permission_callback` for `mcp__relay_slack__*`) allows reads and `auto` sends
  without UI, denies `blocked` / `read_only`-send and `!handle` text, and prompts for `ask` / unlisted channels
  (`tool_call.permission.relay_prompt`, kinds `ask_send` / `choose_policy`, UI `RelayPermissionPrompt.vue`).
  The **handler re-checks live policy and is authoritative** and consults the permission mode only to refuse in don't-ask
  (below). `auto` sends and reads on listed channels need no prompt in any mode; `blocked` / `read_only` refuse in any mode. A send that needs approval
  (`ask` / unlisted) proceeds on a one-shot grant (`relay/grants.py`; bound to session + tool + canonical input hash,
  60 s, single use) that the callback's approved prompt left (default / acceptEdits: audit `prompt_via=callback`, one
  prompt in total), otherwise the **handler prompts the owner itself** (issue #2353; `relay/prompt_broker.py`,
  `RelayPromptBroker`, over `PermissionService.request_decision`). That covers auto, `bypassPermissions`,
  pre-approved allow rules and classifier-approved calls, where the callback never runs: bypass never widens what the
  agent may post, only the channel's `auto` policy sends unprompted. The wait is bounded by
  `RELAY_PROMPT_TIMEOUT_SECONDS = 600` (`relay/constants.py`). After an allow the handler **re-evaluates policy and the
  relay attachment fresh** (a policy edited to `blocked` / `read_only`, a detached relay or a removed credential while
  waiting refuses), and sends. Broker approvals mint no grant; the audit row has `prompt_via=handler`; `approval` values
  are unchanged (`auto`, `prompt_allow`, `prompt_promote`). If the auto-mode classifier denies the call, the handler
  never runs and no prompt appears (intended).
- **Unattended = fail closed, immediately.** `PermissionService.can_prompt` is false when the launched SDK denies
  unattended prompts (`deny_unattended_permission_prompts`), the session `is_ephemeral`, it has no permission callback
  (scheduler launches pass none) or it is not running. A permanent-minion schedule only enqueues into an ordinary attended
  session, so it prompts. Unattended `ask` -> `approval_unavailable`; unattended unlisted -> `policy_unset`; nothing waits.
- **Don't-ask mode fails closed (issue #2360).** In `dontAsk` (`PermissionMode.DONT_ASK`; "do not wait for me") the
  handler refuses instead of prompting. `can_prompt` returns `(False, "dont_ask_mode")` for the session's live
  `current_permission_mode == dontAsk`, checked only AFTER the unattended reasons (an unattended don't-ask session keeps
  `approval_unavailable` / `policy_unset`). `_ask_owner` maps it to `approval_unavailable_dont_ask` (`ask` channel) /
  `policy_unset_dont_ask` (no policy) through the normal refusal path: audited as denied, same message + JSON block
  formatter, the broker is never called, nothing waits, no policy is saved, nothing is sent. Message: the session is in
  don't-ask mode; the owner can set the channel to `auto` or change the mode. This applies to post, reply, upload_file,
  react (ask and unlisted) and, **owner-visible interpretation of "reads work as today"**, to read_thread / mark_read on
  an UNLISTED channel (they would raise a choose-policy prompt, so they are refused with `policy_unset_dont_ask`);
  reads of listed channels, search, get_identity and find_channels are unchanged. **Bypass keeps prompting** for `ask`
  and unlisted channels (deliberate: failing open on external writes is too dangerous); default, manual, acceptEdits,
  plan and auto also prompt. The mode is read per call (no restart; switching out resumes prompting). A prompt already
  waiting when the session switches into don't-ask stays answerable (`re_authorize` does not re-check the mode); a valid
  one-shot grant is honoured; only calls that START in don't-ask refuse. Subagents share the session mode. The CLI itself
  denies non-allowed tools in don't-ask before the relay runs (no change). Tool descriptions are static per launch:
  sessions started before this change must be restarted to show the new text.
- **Interrupt / stop / restart / reset / task cancellation** while a handler prompt waits: the prompt is cleared
  (`deny_for_session`, `cleanup_pending_for_session`, a new SDK epoch, or `CancelledError`), the call ends refused
  (`approval_cancelled`), the card is marked denied and nothing is sent.
- **Tool card linkage (AC8)**, in degrading order: (1) a record-only `PreToolUse` SDK hook
  (`relay/call_registry.py`, `RelayCallRegistry`, registered by `session_launcher` only where the relay MCP server is
  attached; matcher derived from the adapter specs, e.g. `mcp__relay_slack__.*`, so no other tool pays a round trip; it
  returns `{}`, never allows/asks/denies and never raises) gives the handler its `tool_use_id`/`agent_id`
  (FIFO per `(session, tool, input digest)`, 5 min expiry, claimed — and so discarded — by every gated handler call whether or not it prompts, cleared on terminate/new SDK epoch), so the prompt appears on
  the call's own card, which shows "Waiting for your approval"; (2) no registry entry (hook not delivered, e.g.
  `bare_mode` may skip hooks; unverified) -> scan the session's tracked tool calls for the same tool + input; (3) no
  card -> a standalone `relay-prompt-{request_id}` card carries the prompt. In case 3 the owner still sees and answers the
  prompt, but the original tool card only shows "running" and is not linked to it (degraded AC8; the synthetic card is
  finalised on every outcome). Hook failures never block a tool call.
- **One awaiting record per tool call (issue #2355)**: the #1694 ordering barrier is keyed by TURN id and a turn is several SDK
  assistant messages, so after a text-only message of the turn the permission request can reach the tracker before the
  tool_use message that carries the input. `request_decision` therefore sets the callback's real input on the tracked call first
  (`update_tool_call_input(..., store=False)`, no separate record) so the single awaiting_permission record has it, and
  `update_tool_call_input` is a no-op (no store; `_emit_tool_call_updates` skips the re-emit) when the call is no longer PENDING
  and the input is unchanged. A different input still stores; the #2109 `{}` -> real input fill of a PENDING placeholder is intact.
  Applies to every permission-gated tool, not only relay.
- **Prompt answers** (`relay_choice` on the permission REST call): `Allow and set channel to auto` persists
  `auto` at SESSION tier live (no restart); `choose_policy` persists the chosen policy, and a policy that forbids
  the action (e.g. `read_only` for a send) denies it. Deny persists nothing. Relay prompts never offer
  permission-rule suggestions.
- **Refusal parity (issue #2355)**: the permission pre-hook deny (default / acceptEdits, where the callback runs first) carries the
  same content as the handler's refusal (auto): human message + `\n` + the structured JSON block, built by one shared
  formatter (`relay/gate.py::refusal_text` / `refusal_detail`, also used by `error_result`). `blocked` stays "not accessible to
  this session" with no name or label. Pre-hook audit rows are unchanged.
- **Refusals** are `is_error` results with a human block plus a JSON block
  `{"error":"relay_policy","code":...,"channel","action","policy"}`; codes: `channel_blocked`,
  `send_not_permitted`, `approval_denied`, `approval_timeout`, `approval_unavailable`, `approval_cancelled`,
  `approval_unavailable_dont_ask` / `policy_unset_dont_ask` (don't-ask; `ask` / unlisted),
  `policy_unset` (unattended + unlisted only), `trigger_syntax_refused`, `channel_unresolved`, `no_readable_channels`.
  (`approval_required` is retired: the handler prompts instead.) Blocked channels only say "not accessible to this session".
- **Search** (`relay/search.py`) is scoped with `in:` filters to read_only/ask/auto channels (chunks of 10;
  Slack treats several `in:` as OR), then post-filtered from result metadata against the same set. Unlisted
  channels are excluded (a note gives the count) rather than prompting. **Untrusted wrapper**: `search` and
  `read_thread` results are returned inside a **nonce-bearing fence** (`relay/safety.py::wrap_untrusted`):
  `[UNTRUSTED EXTERNAL CONTENT id=<nonce> from Slack — …it ends only at the marker bearing this same id…]` …
  `[END UNTRUSTED EXTERNAL CONTENT id=<nonce>]`. The payload is serialized first, then a fresh
  `secrets.token_hex(8)` is generated (regenerated if it occurs in the payload), so content cannot close or forge
  the fence whatever Unicode tricks it uses; marker-prefix neutralisation (`[END UNTRUSTED` ->
  `[END_UNTRUSTED`) stays as defense in depth only. Empty results are wrapped too. `wrap_instruction()` is the
  sibling (`[OWNER INSTRUCTION id=…]`) for the inbound stage's self-DM instructions (unused in 1b).
  Everything Slack-user-controlled returned to the agent (message text, `user_name`, `channel_name`, permalink)
  lives inside the fence; outside it only IDs, timestamps, our own messages, sanitized provider error codes
  (`safe_error_code`) and plain opaque cursors are returned. Policy errors name channels by ID only.
- **Names** (`relay/names.py::NameResolver`): user IDs via `users.info`, channel IDs via `conversations.info`,
  cached in memory for the process lifetime (LRU 2000, no persistence), resolved lazily with a 3 s timeout and a
  60 s failure back-off, falling back to the ID, never blocking a prompt. Names are cleaned (control/zero-width/bidi
  characters stripped, 80 chars). They appear in the permission prompt (`channel_label`: `#name`, `DM with <name>`,
  `your self-DM` from the relay's `owner_user_id`; plain text), in audit records (`channel_name`) and inside the
  wrapper.
- **Search flags self-DM agent posts (issue #2355)**: Slack search results carry no app/bot identity or metadata, so
  `search` sets `is_agent_message` (in addition to `is_agent_message()` from `events.py`) only when the result's channel is
  the owner's self-DM, its `user` is the relay's `owner_user_id` AND `has_agent_marker(text)` (the send path's matcher, on the
  untruncated text). Unknown self-DM or owner -> never flagged (fail closed); the marker elsewhere or from anyone else never
  flags. `read_thread` is unchanged. Edge case: the owner hand-typing the marker flags their own message.
- **Outbound tagging**: every `post` / `reply` carries Slack metadata `event_type=cc_webui_agent_message` with
  `session_id`, `handle`, `relay_id`; a footer (default on, `relay_footer_enabled`) is a `context` block after the
  body `section` blocks (`{session_link}` renders empty: the Backend does not know a public URL). Footers show the
  handle as plain text and sanitise `!word` out of the session name (`strip_trigger_syntax`). Uploads carry the
  footer in the file comment and **no metadata** (Slack's external upload API cannot attach any).
- **Audit** (`relay/audit.py`): `data/relays/{relay_id}/audit.jsonl`, 10 MB x 5 rotation, whitelisted fields only
  (text is a sha256 + 200-char preview), covers post/reply/upload/react/mark_read outcomes, denied attempts and
  policy changes; `GET /api/relays/{id}/audit`.
  **Policy changes (issue #2355)** all go through one audited write path: `SessionManager.update_relay_policy(...,
  *, source)` (`source` is REQUIRED, no default: `editor` | `prompt`) and `update_session` (`_replace_config`, flat
  CONFIG_FIELDS, create-time overrides: `source=config`) diff `relay_channel_policies` (normalised) **inside the
  per-session lock** and pass the per-target diff to sync policy-change callbacks; `RelayService` registers one that
  only schedules the audit write (FIFO task; failures are logged and swallowed, never block or fail the edit).
  One record per changed `(relay_id, target)`: `event=policy_change`, `channel_id`, best-effort `channel_name`,
  `old_policy` (null = none), `policy` (new; null = removed), `source`, `tier=session`, `session_id`, `handle`,
  `session_name`; a no-op write records nothing. Create-time overrides are `source=config` with `old_policy=null`.
  Prompt-driven records keep their pre-#2355 fields (`tool`, `approval=prompt_promote`, `channel_name` = label) and
  only gain `source=prompt` (no `old_policy` / `tier`; the viewer then shows `→ new`). Profile/template edits
  (`ApplicationService.update_template/update_profile`) are audited **once per changed target per tier edit**
  with `source=tier=template|profile`, `tier_id`, `tier_name`, `session_id=null`; there is **deliberately no
  per-session fan-out** of "effective policy changed" records for inherited edits (it would cost a before/after
  merge per dependent session and N near-duplicate records), so the viewer's session filter does not show tier
  records and the relay-wide view does. The audit viewer renders `old → new` (`(none)` for null) plus a quiet
  source/tier tag.

### Self-DM marker, identity and discovery (outbound stage 1c-ii)

- **Marker**: the relay (never the agent) prefixes every `post` / `reply` / `upload_file` comment sent into the owner's
  self-DM with `SELF_DM_MARKER` = `:robot_face: [cc-agent]` (`relay/safety.py`), in `text` AND in the first visible section
  block (Slack renders blocks, not `text`, when both exist; the marker counts against the 3000-char section and 35000-char
  body limits). It is keyed on the **resolved channel ID** (D-id, owner `U…` and `@<owner name>` all end in the same
  `D…`), never agent-controlled; text already starting with a marker is not double-prefixed. `has_agent_marker()` accepts
  the shortcode and U+1F916 (+ optional U+FE0F) followed by `[cc-agent]`, NFKC / zero-width / bidi tolerant, case-insensitive.
  **Inbound rule (stage 3): an instruction is a self-DM message from the owner AND with no `app_id`/`bot_id` AND without the
  marker.** A human typing the marker only demotes their own message to untrusted content (fails safe).
- **Self-DM identification** (`relay/selfdm.py`): in-memory cache (keyed by owner) -> `RelayRecord.self_dm_channel_id`
  (persisted, not secret, in the public record; set on credential save / Test connection / OAuth, cleared when the owner
  changes) -> `open_dm(owner)` (then persisted). A send whose resolved target is a `D…` and whose self-DM cannot be
  determined (no owner, `open_dm` failure, nothing persisted) **fails closed**: `self_dm_unresolved`, audited as denied,
  nothing sent. `C…`/`G…` targets are never affected.
- **`get_identity`** (no policy, no prompt): `{owner_user_id, self_dm_channel_id, workspace_id}` outside the fence (plus a
  note when the self-DM is unknown), `display_name` / `workspace_name` inside the nonce fence.
- **`find_channels`** (`relay/directory.py`, `RelayDirectory`; reused by stage 2b): `query?`, `kinds?` (`public`, `private`,
  `dm`, `group_dm`, `person`; default without `person`), `limit` (<= 50, default 20), opaque offset `cursor`. Case/diacritic-
  insensitive substring on **names only** (no topics). Each entry `{id, kind, name, policy}` (`policy` null = unlisted;
  **blocked ones are hidden** and not counted; a `person`'s policy is its DM's, null when the DM is unknown); the whole entry
  list is inside the nonce fence, the counts / `next_cursor` outside. `person` requires a query of >= 2 characters
  (`query_required`). Read-only metadata: it never grants a send right (the gate and grants still apply to a later send).
  The directory caches a conversations snapshot (`conversations.list` public/private incl. channels the owner has not
  joined, `users.conversations` for DMs, TTL 5 min) and a people snapshot (`users.list`, TTL 10 min), each bounded to 5000
  entries, refreshed single-flight, kept stale on error, with a 60 s failure back-off and forced refreshes (a name that is
  missing) at most every 10 s.
- **`@name` / `#name`** (`RelayPolicyGate.resolve_channel`): exact match, case/diacritic-insensitive (NFKC casefold), on
  display name, real name or handle (people; deleted excluded) or channel name; never prefix-guessed. One match -> ID
  (`open_dm` for a person), several -> `name_ambiguous` (candidates **inside the fence** as a third result block, none in the
  refusal text), none -> `name_not_found` after one forced refresh; if `users.list` is not permitted the error says to use
  IDs. Resolution happens before any policy check; the permission pre-hook lets name-lookup failures through to the handler
  (nothing is sent) so the structured refusal with the fenced candidates reaches the agent.
- **Audit**: `get_identity` / `find_channels` are recorded minimally (`query_sha256`, 40-char `query_preview`, `kinds`,
  `result_count`; no contents, no channel names). `self_dm_unresolved` denials go through the normal denied path.

### Settings UI and Slack app manifest (UI stage 2a)

- **UI**: Settings -> Library -> Relays (`/settings/relays`, `LibraryRelaysSection.vue`) creates the one Slack relay,
  shows `has_user_token` / `has_app_token` chips (never values; "secret missing" when a referenced secret was deleted), runs
  **Test connection** and holds the credentials form (two pickers listing vault secrets by NAME, a "Create a secret" link to Library -> Secrets; no token is ever typed here) plus the collapsible **Slack app setup** guide (steps, manifest with Copy /
  Download, scope list with reasons). OAuth sits under "Advanced" and renders only on https or localhost. The **Relay**
  area (`RelaySection.vue`, profile area `relay`) is available in profile, template and session editors: relay select,
  footer on/off + text, session-only handle (saved by the form's Save through its own endpoint, first in the sequence), channel policy editor (UI stage 2b, below).
- **Manifest**: `GET /api/relays/{id}/manifest` is generated from `backend/relay/slack_scopes.py` (`USER_SCOPES_*`,
  `USER_EVENTS_INBOUND`, `METHOD_SCOPES`). `test_relay_manifest.py` fails when `slack_adapter.py` calls a Slack method
  with no scope entry or a scope is unused; OAuth requests the same scope list. The app is "ccWebUI Relay", acts with the
  owner's own user token, has **no bot user and no bot scopes**; inbound events + Socket Mode are included by default
  (toggle) so the owner does not reinstall later. The app-level token (`connections:write`) is created in the Slack UI.
- **Restart semantics**: attaching a relay (`relay_id` unset -> set) to a running session that launched without one adds the
  `relay_not_attached` reason to `restart_required` (existing amber banner / restart chip), because the MCP server is attached
  only at launch. Footer, handle, policies and switching or clearing `relay_id` are read live per call: no restart.

### Policy editor, session surface and audit viewer (UI stage 2b)

- **Policy editor** at every tier (`RelayPolicyEditor.vue`): live at session tier through the relay-qualified policy REST (no restart), own-tier-only nested emit into the whole-config form at profile/template/schedule tier. Inherited profile/template entries are shown with a tier marker and overridden per target; the UI never sends inherited keys (template/profile policies are inherited live, not copied; `_compute_initial_session_overrides` would otherwise freeze them). Rendered from `policy_model` (incl. adapter-owned `value_help`).
- **Picker route** `GET /api/relays/{id}/conversations` (`backend/routers/relay.py`): wraps `RelayDirectory.search` through a session-less `RelayPolicyGate.relay_context()` (`DirectoryContext` protocol) with **no policies applied** (blocked and unlisted entries both appear; the agent's `find_channels` still hides blocked); `?ids=` returns `{labels}` through `NameResolver.channel_label`. Slack is called only on snapshot refresh, never per keystroke. There is no route to open a DM: a person without a known DM is shown disabled, the first agent message opens it and prompts for a policy.
- **`SessionInfo.relay_summary`** (runtime-only, never persisted, like `restart_required`): `{relay_id, adapter_type, handle, policy_count, monitors: {active, paused, suspended}, attention}` or null (`monitors` / `attention`: 3d-ii, below), computed in memory by `RelayService.refresh_summary` (no Slack calls) after policy/handle edits, session create/config write/start, template/profile saves (iterating dependent sessions), relay delete and at startup; broadcast only on change.
- **Audit viewer** on Library -> Relays reads `GET /api/relays/{id}/audit`; deep link `/settings/relays?session=<id>`.

### Relay inbound: Socket Mode self-DM instructions (inbound stage 3a)

Stage 3a lets the owner instruct a session from Slack: a top-level message in the owner's own self-DM that
contains `!handle` is delivered to that session; replies in the resulting thread need no handle. Monitors (3b),
digests / unread (3c) and the inbound UI / audit view (3d) are later stages. Code: `backend/relay/inbound/`.

- **Transport**: `SocketTransport` protocol (`transport.py`); the real one (`slack_socket.py`) uses `slack-sdk`'s aiohttp
  `SocketModeClient`, imported lazily in `connect()` (missing library -> status `transport_unavailable`, the Backend runs on).
  The app-level token is read via `RelayManager.get_token(relay_id, "app")` at connect time only. The SDK's own endless
  reconnect loop is disabled for URL-issue failures (`issue_new_wss_url`): the client is closed and the supervisor
  (`service.py`) applies backoff 1 -> 60 s with jitter, >= 5 s between attempts, reset after 60 s stable. An auth failure
  (`invalid_auth`, `token_revoked`, ...) -> `auth_failed` and NO retries until credentials change. One Backend per app-level
  token (Slack splits events between connections; documented in the setup guide and the status tooltip).
- **Liveness watchdog (issue #2390)**: a half-open socket (the SDK's own ping/reconnect task wedged or retrying forever) is
  detected from outside, with **no network probe** (`inbound/liveness.py::LivenessWatchdog`, driven by `slack_socket.py::_watch`).
  Proof of life = any received Slack message OR a changed `client.last_ping_pong_time` (compared for change only, aged with the
  monotonic clock, so wall-clock jumps cannot cause a stall); a quiet but healthy connection keeps getting pongs, so silence alone is
  never a stall. Checked every `WATCHDOG_INTERVAL_SECONDS` = 5; no proof for `STALL_THRESHOLD_SECONDS` = 60 -> transport emits
  `stalled` (detection <= 65 s). The service closes the client (`CLIENT_CLOSE_TIMEOUT_SECONDS` = 15, then the client and its wedged
  SDK tasks are abandoned/cancelled so the supervisor never hangs) and reconnects through the normal spacing/backoff (>= 5 s apart,
  so at most about one forced reconnect per ~70 s); the reconnect's `hello` runs the existing backfill. **Stall semantics**: status
  goes `backoff` with detail `stall` (audit `inbound_connection` `inbound_status=backoff code=stall`, distinct from a plain drop);
  no new status, no frontend change. While the SDK reports itself not connected for 2 consecutive checks the transport emits
  `reconnecting` (status `connecting`, back to `connected` on recovery), so the `reconnecting_long` attention rule / session chip
  cover long outages. Auth failures stay no-retry (a stall never yields `auth_failed`). A SDK without `last_ping_pong_time` falls back
  to messages + `is_connected`; a contract test pins the installed SDK's attributes. Gaps beyond `INSTRUCTION_MAX_AGE_SECONDS`
  (15 min) still produce "received late" (the self-DM safety-net poll, issue #2396 below, now delivers what the stream missed).
- **Status** (`GET /api/relays/{id}/inbound/status`, also `inbound_status` on the relay record): `disabled` (owner switch off
  or not configured: no app token / user token / owner / self-DM) | `transport_unavailable` | `connecting` | `connected` |
  `backoff` | `auth_failed` | `stopped`. `inbound_enabled` (default true) is the owner's switch (Library -> Relays chip + toggle,
  one Save). Saving credentials, Test connection, OAuth, a relay update or delete restart that relay's service.
- **Trust rule** (`router.py`, pure): an event is an instruction candidate only if its channel is the relay's resolved
  self-DM, the sender is the owner, it has no `app_id` / `bot_id` / agent metadata, no agent marker, and `channel_type == "im"`.
  Everything else (other users, channels, bots, the session's own replies, typed-marker messages) is dropped and counted.
  Edits, deletes and every subtype except none / `file_share` / `thread_broadcast` are dropped before dedupe, so an edit never
  re-triggers an instruction. Top-level: `!handle` is matched case-insensitively outside Slack angle tokens (`<!here>`),
  reserved words ignored, the handle removed from the delivered text; 0 handles ignored, an unknown handle / two distinct
  handles / empty instruction get ONE fixed marked reply (nothing from Slack is echoed). Thread replies route by an owned thread
  record (`!other` inside is plain text, D5). Files are not delivered (noted in the block).
- **Delivery**: `relay/inbound/sink.py::enqueue_external_comm` (bound by `InboundManager.bind(coordinator)`) -> `DeliveryGate.deliver` as an `EXTERNAL`, `WHEN_IDLE`, `auto_start`
  comm (`from_user=True`, `CommType.SYSTEM`: busy sessions wait, stopped ones start, a paused queue keeps it pending; an
  external instruction never implicitly resumes a queue). The comm id is deterministic (`uuid5` of relay:channel:ts) and an item
  the in-memory pending store already holds is not enqueued twice. The text is an `OWNER INSTRUCTION` nonce block
  (`wrap_instruction`) plus one closing line: `Slack thread: channel=… thread_ts=…. Answer with the relay `reply` tool using exactly this channel and
  thread_ts; replies in this thread need no approval.` (issue #2364 dropped the "further messages are instructions" and "never write
  !handle" sentences: a reply containing `!handle` is refused by the trigger-syntax check, whose message states the reason and the fix).
- **Received reaction (issue #2364)**: when an instruction has passed every check (trust rule, handle/thread resolution, age window,
  rate limits, session availability, relay attached) and is about to be enqueued, the RELAY adds `INBOUND_ACK_REACTION` (`"flying_saucer"`, 🛸, a reaction the owner rarely uses by hand so it is not mistaken for their own;
  Slack name without colons, `inbound/constants.py`) to the owner's message through the adapter (`reactions.add`, owner user token; no
  agent, gate or session involvement, whatever the session state). Scope: top-level instructions and thread follow-ups dispatched as
  instructions, in the self-DM, and nothing else: no reaction for ignored/dropped events, unknown/ambiguous/empty handle, late,
  rate-limited, deduped/replayed, session-unavailable or refused instructions, or any other channel/person, and never for the monitored
  content of stage 3b (`InboundService._ack_received` is only reachable from the instruction path and guards on kind + self-DM). The call
  is a tracked background task (10 s timeout `ACK_TIMEOUT_SECONDS`, no retry, `ratelimited` is not retried): Slack can neither delay nor
  fail the enqueue. At most once: an `acked` flag on the in-flight entry is fsynced BEFORE the Slack call, so restarts, in-flight
  re-runs and reconnect backfill never add it again or re-add one the owner removed (a crash in between loses the reaction, never doubles
  it); `already_reacted` counts as success. If the enqueue then fails (the refusal reply path), the reaction is removed best effort
  (`reactions.remove`, only if our add succeeded). Failures are audited, never block: `inbound_ack`.
- **What `from_user=True` + `CommType.SYSTEM` change (versus the plan's `from_user=False` / `TASK`)**: `Comm.validate()` requires exactly one
  source (a minion or the user), so `from_user=False` with no minion was not constructible; the owner's own instruction is "from the user",
  tagged `sender_type=EXTERNAL`, `sender_id=relay_id`. Effects, each pinned in `test_relay_inbound_integration.py`: (1) `_is_authorized` is true
  but `SYSTEM` is not a resume trigger (TASK/QUESTION/PIVOT only) and the delivery is `WHEN_IDLE`, so a paused queue keeps the instruction
  pending and `queue_paused` is never written; (2) sender-scoped flush treats it as a USER item: a user-originated PIVOT/HALT cancels a still
  pending Slack instruction exactly as it cancels a queued manual message, a minion's does not, and the stale-pivot note says "the user";
  (3) `send_message` is called with `inject_timestamp=False` and the dispatch metadata `{"relay_inbound": ...}` (no `comm` key, so the timeline
  shows an ordinary user turn with the instruction block, not a CommCard); (4) the gate writes no session fields (no last-input / queue
  bookkeeping); busy sessions wait for idle and stopped ones are auto-started like any `WHEN_IDLE` item. While waiting it appears in the
  session's Queue panel like a queued message (shown with the raw instruction text).
- **Acknowledgement**: at-most-once with a persisted in-flight list (`inbound_state.json`, fsync BEFORE the Slack ack). The
  in-flight list protects only the window between the ack and the enqueue: events accepted but not yet enqueued are re-run at
  startup. Once enqueued, an instruction is delivered from the relay's point of view.
- **Pending queue recovery (issue #2362)**: the pending ledger (`pending.jsonl`) IS recovered at Backend startup
  (`backend/pending_recovery.py`, `SessionCoordinator._initialize_pending`, run BEFORE `relay.inbound.start()` so the
  `get_item()` dedupe sees replayed items). Per pending item, in order: not `WHEN_IDLE` -> `failed`
  (`backend restarted before delivery; not replayed`); older than its TTL -> `failed` (`expired`; 24 h, 1 h for `SCHEDULE`
  senders and **1 h for relay instructions** (`kind=instruction`: a stale owner instruction must not fire a day later,
  consistent with the 15 min "received late" rule)); relay monitor envelopes (`kind=monitor`: live, digest and unread) ->
  `cancelled` + one `monitor_replay_cancelled` audit row (`code=backend_restart`, no text; not a health event, no attention)
  because a backfill / the next scheduled run rebuilds them from the untouched cursor (digest / unread: at most one
  schedule interval later). Remaining items are replayed in `position` order by a boot drain armed as the LAST init step
  (`_arm_pending_drains`): sessions started sequentially, `BOOT_DRAIN_BATCH = 3` at once, `BOOT_DRAIN_SPACING_SECONDS = 2`
  apart, honoring `comm.auto_start`; `queue_paused` sessions get an idling drain loop (resumes on any resume path), PAUSED / ERROR sessions arm when
  they become live (the TTL is re-checked then; a session the owner stopped is never auto-started by this). **At-least-once**: a crash between the send and `mark_delivered` re-sends once. `PendingStore.load` now also
  honors the `position` of a `requeue()` status line. No delivery-failure replies are posted for replayed instructions
  (the watcher is memory-only).
- **Known limitation (3a scope, carried into 3b/3d planning): no delivery feedback after the enqueue.** Once an instruction is enqueued it counts as
  delivered, so if the delivery gate later fails it (auto-start error, session in ERROR, send failure) nothing is posted back to Slack; the
  failure is only visible in the session's Queue panel (status `failed`). Refusals the pipeline can decide before the enqueue (unknown handle,
  ephemeral / error / detached session, late) do get a marked reply. A pending instruction shows in the Queue panel as `Slack: <preview>`.
- **Window and loops**: an instruction older than 15 minutes when processed (`INSTRUCTION_MAX_AGE_SECONDS`) is NOT executed and
  gets one "received late" reply. First start sets the cursor to now (no backfill before enablement); every `hello`
  backfills the self-DM since the cursor and owned-thread replies (3 pages max, truncation audited). Accepted instructions are
  rate limited (30/min burst 10 per relay, 10/min per thread; over the limit -> dropped, audited once a minute, no reply). Relay
  replies carry the marker, agent metadata and are checked with `contains_trigger_syntax`; a session's output can never
  instruct another session.
- **Instruction threads (D3/D4/D6)**: records (`kind=instruction_thread`, `subscriptions.json`) are created ONLY by the pipeline for a
  validated top-level owner instruction (`origin_ts == thread_ts`); no tool, route or config can create one. Expire after 14 days
  idle, cap 200 per relay (oldest idle evicted). Session delete drops its records; dispose suspends them (one "no longer active"
  reply to a follow-up) and the next start restores them; reparent changes nothing.
- **Thread exception in the policy gate** (`RelayPolicyGate._owned_thread`, one decision path for the pre-hook and the handler):
  `reply` / `post` / `upload_file` with `thread_ts`, and `read_thread`, targeting an ACTIVE thread record owned by the CALLING
  session in the relay's self-DM upgrade an effective policy of unset or `ask` to `auto` (audit `approval=thread_grant`). An
  explicit `blocked` / `read_only` on the self-DM wins. `react`, `mark_read`, `search`, other threads / channels / sessions and
  the trigger-syntax refusal, marker, footer and metadata paths are untouched. Switching `inbound_enabled` off disables it.
- **Persistence** (`data/relays/{relay_id}/`): `subscriptions.json`, `inbound_state.json` (cursors, 5000-entry dedupe ring,
  in-flight list), atomic tmp + fsync + replace; a corrupt file is moved aside (`*.corrupt-<ts>`) and the service starts empty.
- **Audit** (existing relay audit log): `inbound_instruction` (`delivered|refused|late|rate_limited|deduped|error`, with `code`),
  `inbound_ack` (received reaction: `ok|error|removed`, sanitised `code` such as `already_reacted`, `message_not_found`, `timeout`; `channel_id`,
  `message_ts`, `session_id`, `handle`), `inbound_reply` / `inbound_reply_failed`, `inbound_connection` (`inbound_status`, `code`), `inbound_drop_summary` (`reason_counts`
  every 5 minutes), `inbound_housekeeping` (expiry / eviction / `backfill_truncated`).
- **Lifecycle**: `InboundManager` (`RelayRuntime.inbound`) starts last in coordinator `initialize()` and stops first in `cleanup()`
  (before sessions terminate, state flushed). Dependencies: `slack-sdk>=3.33,<4` (MIT), `aiohttp>=3.9` (Apache-2.0).

### Relay inbound: monitors (3b-i)

Stage 3b-i lets a session watch Slack threads and channels. Mentions and DM monitors, the consent prompt and the REST surface
are stage 3b-ii (below); the panel is 3d; digests/unread are 3c. All monitored content is **untrusted**, never an instruction.
Code: `relay/inbound/{matcher,coalescer,flood,content,watcher,monitor_delivery}.py`, `mcp/relay_monitor_tools.py`.

- **Tools** (`mcp__relay_slack__*`, `AdapterSpec.monitor_tools`, audited, not send tools): `monitor_thread(channel, thread_ts, expires_at?)`,
  `monitor_channel(channel, keywords?[], users?[], expires_at?)` (>= 1 filter; keywords OR, users OR, both groups AND; NFKC + casefold
  substring), `unmonitor(monitor_id)`, `list_monitors()` (own monitors only). Creation is a **read** of the channel for the policy
  engine (blocked refused, unlisted -> choose-policy prompt, `dontAsk`/unattended -> `policy_unset(_dont_ask)`), then: self-DM (any spelling)
  -> `self_dm_not_monitorable`, other DMs -> `dm_not_monitorable_here` (both before any prompt), owner not a member -> `not_a_member`
  (`conversations.info.is_member`; unknown -> allowed with a note), inbound off / no app token -> `inbound_unavailable`,
  caps 20 per session / 100 per relay -> `monitor_limit`, no filter -> `filter_required`, bad filters -> `invalid_filter`, an identical
  monitor returns the existing one (a flood/delivery-failed one is resumed). `expires_at` <= 90 days. Sessions started before the
  upgrade lack the tools (static tool list): **restart them**.
- **Store**: records of kind `monitor_thread` / `monitor_channel` in `subscriptions.json` (same file as 3a threads, version 1):
  `status active|suspended`, `suspended_reason` (`channel_blocked|policy_unset|disposed|session_inactive|flood|delivery_failed`), owner
  `paused` (a separate flag, never touched by dispose/start), durable `last_seen_ts`, counters. Index by channel (the event handler never scans).
  Thread monitors expire after 14 days without activity.
- **Matching** (`matcher.py`, pure): never content = the self-DM in any thread, no sender, replies in an instruction thread, the **echo rule**
  (own metadata marker `cc_webui_agent_message`, `app_id == own api_app_id`, text agent marker). `api_app_id` is learned from the first live
  event's `event_callback.api_app_id` and persisted in `inbound_state.json`; **until learned only the metadata and text markers apply** (not
  confirmed against a recorded real event in this stage). Other bots are delivered flagged `bot: true`. Edits/deletes/other subtypes never
  reach monitors, so an edit is not redelivered. Backfill of a channel monitor covers top-level messages (`conversations.history`).
- **Dedupe ring (changed from 3a)**: the ring is marked only for instruction candidates and monitor-matched events; an unmatched event
  is never remembered, so unrelated traffic cannot evict instruction keys.
- **Coalescer** (`coalescer.py`): per-session in-memory buffer, 60 s window from the first message, one envelope: <= 50 messages /
  24 000 characters (each message cut at 2 000), the rest `+N more (by channel IDs)`. Ingress limits: 120 matched messages / 10 min per
  monitor, 600 / 10 min per relay (dropped messages are counted, audited once per window and covered by the cursor); 3 consecutive flooded
  windows suspend the monitor (`flood`). A session with a pending monitor envelope or 12 envelopes in the last hour has the flush
  postponed in 60 s steps up to 10 min. Stopping discards buffers without enqueue.
- **Review hardening**: the echo rule also drops a message FROM THE OWNER carrying an `app_id`/`bot_id` (our app acts with the owner's token), so
  it holds before `api_app_id` is learned (a post without any of these, e.g. an `upload_file` share, cannot be recognised outside the self-DM). Per-monitor
  recent-key dedupe (1000 keys) replaces ring marking for backfilled messages, so a backfill of one monitor never hides a message from
  another. One flush per session at a time; with >= 3 queued undispatched envelopes (stuck/paused session) the flush keeps waiting. Envelopes are
  watched from before the enqueue: **blocking the channel (or removing the monitor) cancels a queued, not yet dispatched envelope** carrying its
  content (ledger `cancelled`; not a failure; the other monitors of that envelope re-collect from their cursor); an envelope already dispatched
  cannot be recalled. A retry of an envelope whose earlier comm ended (failed/cancelled) gets a new comm id (`attempt` suffix). The relay-wide
  flood budget (600/10 min) drops messages but never counts toward one monitor's flood suspension. `dm`/group-DM conversations are refused
  (`dm_not_monitorable_here`). `InboundManager.refresh` (credential / relay change) restarts the service: envelopes then in flight are no longer
  watched and the next backfill may repeat them (at-least-once).
- **Envelope text** (`content.py`): outside the fence only our own data (fixed framing, counts, IDs); entries (text, names, labels, permalink) are
  inside `wrap_untrusted`; `comm.content`/queue label is counts only (`Slack monitor: N messages`).
- **Comm shape**: `Comm(from_minion_id=SYSTEM_MINION_ID, from_user=False, sender_type=EXTERNAL, sender_id=relay_id, comm_type=INFO, WHEN_IDLE,
  auto_start=True)`, created only when there is content, addressed to the monitoring session only (never a parent/overseer). Consequences
  (pinned in `test_relay_monitor_integration.py`): a user PIVOT/HALT does **not** cancel pending monitor content (it still cancels a pending 3a
  instruction, which is a user comm); SYSTEM is nobody's ancestor so it can never HALT/PIVOT or resume a paused queue; the timeline shows a
  collapsed CommCard ("Slack monitor", no jump link) and the queue panel `Slack monitor: N messages`. `PendingStore`/`DeliveryGate` are unchanged.
- **Cursor-on-confirm** (`watcher.py`): the in-memory `high_water` advances at buffering, the durable cursor only when the watcher (5 s poll of
  the pending ledger) sees the envelope `delivered`. After a failed/cancelled envelope the cursor is frozen for that monitor until a backfill
  re-collects it; 3 consecutive failures suspend (`delivery_failed`); a vanished ledger item is "unknown" (cursor stays, no failure count).
  A Backend restart resets `high_water` to the durable cursor and the reconnect backfill (24 h cap, 3 pages x 100, `older_omitted` notice)
  re-delivers lost content: **at-least-once, a repeat is possible** (messages carry `ts`). Queued envelopes are cancelled at restart and rebuilt by this backfill (#2362).
- **Policy at delivery**: triggers (`RelayService.change_listeners`: session policy edits, tier edits, attachment/config sync, plus
  session start and service start) re-evaluate; the **flush re-checks fresh**. Blocked -> suspended `channel_blocked`, no policy ->
  `policy_unset`, relay detached/session errored/ephemeral -> `session_inactive`; becoming readable again resumes **from now** (no backfill
  of the gap). Dispose suspends only ACTIVE records (`disposed`), start restores only those, re-checks policy and backfills the disposal period;
  delete drops monitors, threads, buffers and watches; reparenting changes nothing.
- **Instruction failure replies**: the same watcher follows 3a instructions: `failed` -> one marked `delivery_failed` reply, `cancelled`
  (queue cleared) -> one marked `cancelled` reply, in-memory once-guard, the received reaction stays, none after a Backend restart
  (nothing is watched after a restart; replayed instructions are not watched either). Monitored content never produces a reaction or a Slack post.
- **Audit**: `monitor_created|removed|suspended|resumed|delivered|delivery_failed|expired|flood|backfill`, instruction outcomes
  `delivery_failed|cancelled`; new fields `monitor_id, monitor_kind, envelope_id, omitted`. No message text, ever; keyword filters
  are stored as sha256 (`query_sha256`) + count only. Unmatched-event drops join the 5-minute `inbound_drop_summary` (`monitor_*` reasons).

### Relay inbound: mentions and DM monitors (3b-ii)

Stage 3b-ii adds two **scope monitors** that have no channel: `monitor_mentions` (every message that mentions the owner,
`<@OWNER>` / `<@OWNER|name>` anchored on the id; `@here` / `@channel` / user groups do not count) and `monitor_dms` (direct
messages and group DMs/MPIMs other people send the owner). Same record schema (`channel`/`thread_ts` null), coalescer, flood
limits, envelope, Comm shape and cursor-on-confirm as 3b-i; optional keyword / sender filters as `monitor_channel`. Counts toward
the 20 / 100 caps. Consent UI, digests (3c) and the monitors panel (3d) are other stages. Code: `relay/inbound/{backfill,hydrate,
public,search_limiter}.py`, `mcp/relay_monitor_tools.py::handle_scope_monitor`.

- **Consent (`monitor_scope`)**: `AdapterSpec.scope_tools`; `RelayPolicyGate.evaluate` has an early branch (before channel resolution
  and the policy matrix) that returns a PROMPT carrying `{kind: "monitor_scope", scope, filters_summary, relay_name, text}` with the
  fixed plain-language wording (mentions: every message that mentions you, in any conversation, untrusted content, blocked channels stay
  excluded; dms: direct and group messages other people send you, own messages and self-DM excluded). One prompt per creation; it never
  looks at the permission mode, so **bypass still prompts**; unattended sessions get `monitor_consent_unavailable`, don't-ask sessions
  `monitor_consent_unavailable_dont_ask` (nothing created, nothing waits). `permission_bridge.apply_response` answers Allow / Deny only
  (never a policy write, whatever `relay_choice` carries). An **identical existing monitor returns `already_monitored` with no prompt** in every mode (the pre-hook asks `InboundManager.scope_monitor_exists`; filters needing name resolution always prompt) and consumes a leftover callback grant. Pausing or deleting a monitor also cancels its queued, undispatched envelopes.
  The record stores `consent: {at, via: "prompt"}`; the audit row has `approval=prompt_allow`. `RelayPermissionPrompt.vue` has the
  third kind (Allow / Deny only). Revoking consent = the owner deletes or pauses the monitor (REST).
- **Policy semantics**: no policy is read at match time. At **flush** (fresh policy) messages from an explicitly `blocked` channel are
  dropped for scope monitors (counted `monitor_blocked_channel`, cursor still advances, the monitor stays active); unlisted, read_only,
  ask and auto channels are delivered (the consent covers them). Accepted residuals: a channel blocked after matching does not recall an
  envelope that is already queued and undispatched; blocked-channel messages are filtered after the flood limits have counted them, so a very
  noisy blocked channel can consume the relay-wide flood budget (no I/O is allowed at match time). Channel / thread monitors keep the 3b-i suspend rules.
- **Matching**: `matcher.matches_monitor(event, monitor, owner_id)`; the owner's own messages never match; `never_content` (self-DM,
  echo rule, instruction threads) applies first; DM monitors need `channel_type` im/mpim (backfill sets it from the conversation kind);
  without a known owner scope monitors never match. `_leaf_text` renders rich-text `user` elements as `<@ID>` so a block-only mention is
  detectable.
- **Backfill** (every `hello`, session start; `InboundService.backfill_monitors`): **DMs/MPIMs** one `users.conversations` call per run
  (self-DM removed, at most 50 conversations checked, `conversation_cap` counted), per conversation (serialized) `conversations.info` newest
  ts decides whether a history fetch is needed (unknown `latest` fetches; a conversation that answers `channel_not_found` / `user_disabled` / `is_archived`, e.g. a DM with a deactivated user, is skipped without a gap notice, counted `conversation_gone`). **Mentions**: `search.messages "<@OWNER>"` newest first
  (`sort=timestamp&sort_dir=desc`, <= 3 pages, **no date filters**: the window is re-read from `cursor - 60 s`), spaced >= 6 s per relay
  (`SearchLimiter`); hits from conversations the owner is not a member of, the self-DM and the owner's own are dropped (`non_member`);
  if the membership list cannot be fetched the run fails closed. **Every remaining hit is hydrated** (single-message fetch with
  `include_all_metadata`, via `conversations.replies` when the hit's permalink carries `thread_ts`) and judged by the live echo rule
  (metadata marker, own `api_app_id`, owner message with app/bot id, text marker) plus the mention regex on the HYDRATED text before it can
  be delivered. Cap 20 hydrations per run, serialized, a per-run cache; any error / rate limit / missing message drops the hit
  (`hydration_failed`, `hydration_cap`, fail closed; each also raises the gap notice, because a hit older than the cursor margin is not re-read later). DM / group-DM backfill uses `conversations.history`, which excludes thread replies: replies in a DM missed during a disconnect are not backfilled (live delivery is unaffected; not covered by the gap notice). No sent-message ledger. One delayed re-run ~30 s later (search index lag), idempotent
  through the per-monitor keys. Rate limits / caps / failed calls produce a **gap notice** (one line outside the fence on the next envelope
  of the session: "Slack backfill was incomplete for the period T0-T1 …"; audited `monitor_backfill` `code=gap_notice` with `reason_counts`).
- **Duplicates**: the last 100 delivered keys per monitor are persisted with the cursor (`recent_keys`, debounced) and seeded at service
  start, so the 60 s margin does not repeat messages after a restart. Residual: at-least-once, a repeat is possible after a crash between
  delivery and the debounced write (messages carry `ts`).
- **REST** (`routers/relay.py`, public shape `inbound/public.py`): list / `PATCH {paused}` / `DELETE` relay-qualified
  (`/api/relays/{id}/monitors[/{monitor_id}]`) and session-qualified (`/api/sessions/{sid}/relays/{rid}/monitors[/{monitor_id}]`);
  404 unknown relay/session/monitor, 409 relay not attached / inbound not running, 422 body. Resume restarts the cursor from now and does
  not lift a system suspension. Owner actions audit with `source=owner` (`monitor_paused|resumed|removed`). The public shape carries labels
  (plain text) and counters, never message content. Dispose suspends scope monitors, start restores them (owner pause survives), delete
  drops them.
- **Not changed**: `PendingStore` / `DeliveryGate` (#2362 recovers the ledger at startup in `pending_recovery.py`; monitor envelopes
  are cancelled at load and rebuilt via cursor-on-confirm). Sessions started before the upgrade lack the two tools (static tool list): restart them. `api_app_id`
  placement on a real event is confirmed only by the live validation recorded in the PR.

### Relay inbound: Inbound tab (3d-i)

Library -> Relays (`/settings/relays`) has tabs `Setup | Inbound | Audit` (`?tab=`; a legacy link with only `session` / `channel` /
`events` opens Audit). Panels stay mounted (`v-show`), so the credentials form and its dirty guard survive a switch. The Inbound tab
shows **Health** (connection, monitors, last 24 h, attention tags), a relay-wide **Monitors** table (pause / resume / delete are
immediate, "Applies immediately", optimistic with rollback; resume never lifts a system suspension) and **Recent activity** (last 50
inbound / monitor audit rows). The per-session surface is 3d-ii. Code: `relay/inbound/health.py`, `components/relay/RelayInbound*.vue`.

- **Health** (`GET /api/relays/{id}/inbound/health`): connection facts + monitor counts + audit-derived 24 h counters + `attention[]`.
  Never a Slack call, never message text. The 24 h counters come from the AUDIT (`RelayAuditLog.scan_since`: newest first, early exit at
  the window start, <= 5000 rows read -> `truncated` means "at least", cached 30 s per relay with single flight, JSON parsed OUTSIDE the
  audit lock so writes are never blocked), so they survive a restart; only live-only facts stay in memory (connection state, in-flight,
  `last_backfill` detail, labelled "since restart"). `status_since` is seeded from the audit after a restart. `GET .../audit` gained
  `events` (exact names, trailing `*` prefix), `since` and `outcome`.
- **Attention rules** (constants in `health.py`, one unit test per rule): attention level (amber dot on the Inbound tab) = `auth_failed`,
  `transport_unavailable`, `reconnecting_long` (> 2 min), `inbound_off_with_monitors`, `monitors_flood`, `monitors_delivery_failed`,
  `monitors_policy_unset`, `monitor_error`, `backfill_gap_24h`, `backfill_cap_24h`, `instruction_delivery_failed_24h`; info level (plain
  tag, no dot, owner-caused or self-healing) = `monitors_channel_blocked`, `monitors_disposed`, `monitors_session_inactive`,
  `monitors_paused`, `monitors_expiring`. A monitor already suspended for `delivery_failed` is not also reported as `monitor_error`.
- **Public monitor rows** gained `last_seen_ts` ("caught up to"), `last_activity_at`, `failures`, `flood_windows`.
- Everything Slack-controlled (labels, keywords, names) is rendered with text interpolation only; polling (health + monitors, 10 s) runs
  only while the Inbound tab is visible and the document is not hidden; the activity feed loads on show / Refresh and never polls.

### Relay inbound: session surface (3d-ii)

Stage 3d-ii puts the monitors on the session. Code: `relay/inbound/health.py` (shared rules), `relay/service.py`, `relay/inbound/{service,manager,store}.py`;
frontend in `frontend/CLAUDE.md`.

- **`relay_summary` gained `monitors: {active, paused, suspended}` and `attention: bool`**, in memory (no Slack call, no audit scan).
  `RelayService.monitor_summary` is an injected sync callable (`InboundManager.session_monitor_summary`, wired in `coordinator_builder`;
  default zeros) so `relay/service.py` imports nothing from `relay.inbound`. `attention` comes from `health.attention_for_session`, which
  uses the SAME primitives as `build_health` (`connection_codes`, `monitor_needs_attention` / `SUSPENSION_RULES` severities,
  `monitor_is_erroring`), so the session chip and the Inbound tab cannot disagree (a parity test runs every connection x monitor-state
  combination through both). A session is lit only if it HAS monitors and one of its monitors is suspended for `flood` / `delivery_failed` /
  `policy_unset`, or is active with `failures > 0` and a `last_error`, or the connection is attention-level (`auth_failed`,
  `transport_unavailable`, reconnecting > 2 min, inbound off / missing token while it has active or paused monitors). Instruction-only
  sessions, owner-paused monitors and info-level suspensions (`channel_blocked`, `disposed`, `session_inactive`) stay quiet. The 24 h audit
  items (`backfill_gap_24h`, ...) are audit-derived and Library-only. Residual: after a restart "reconnecting too long" is measured from
  the service start, not from the audit-seeded time the Library health uses.
- **Refresh triggers** (each calls `RelayService.refresh_summary`, which broadcasts only when the summary changed): every monitor mutation
  through `JsonSubscriptionStore.on_monitors_changed` (create / resume-by-agent, pause / resume, remove, suspend / policy resume, session
  dispose / start / delete, expiry, and `touch_monitor` writes of `failures` / `last_error`; plain cursor / counter writes do not),
  an inbound status change (only the sessions that hold monitors, at most the 100-per-relay cap), a one-shot timer when a reconnecting
  spell starts (`attention_sleep`, fires at the 2 min threshold), service start (the startup summaries were computed before the store
  loaded). Fake relay services in tests need `refresh_summary`.
- **`envelope_id`** (the comm id) is in `metadata.relay_inbound` of monitor envelopes AND instructions, and in the instruction audit rows
  (monitor audit rows already had it). No UI link yet.
- **Test-only seeding** (`backend/tests/relay_inbound_demo.py`) also appends genuine `relay_inbound` user messages (instructions + a monitor
  envelope, produced by a real `InboundService` through the real `DeliveryGate`, stored with `MessageRecord.from_user_input`) to the seeded
  sessions' `messages.jsonl`.

### Relay inbound: scheduled digest monitors (3c-i)

Stage 3c-i adds `mode="digest"` to the four monitor kinds (thread, channel, mentions, DMs): the optional `schedule`
parameter of `monitor_thread|monitor_channel|monitor_mentions|monitor_dms` turns a live monitor into a DIGEST: ONE
message at the scheduled times, only when there is content. Unread monitors (3c-ii, below) and the UI / attention / owner
run-now (3c-iii) are later stages. Code: `relay/inbound/{schedule,digest}.py`, `backfill.py::collect_thread_or_channel`,
`service.py::_enqueue_envelope`.

- **Schedule** (`schedule.py`, pure): `{"daily": {"times": ["09:00","17:00"] (1-4, 24 h), "days"?: [mon..sun | 0-6],
  "timezone"?: IANA}}` or `{"every_minutes": N}` (30-1440); exactly one form, unknown keys -> `invalid_schedule`. Timezone is
  resolved at creation: explicit -> the owner's Slack tz (`users.info.tz`, cached 1 h in `InboundService.owner_tz`) -> UTC
  fallback. **Tool results, `list_monitors` and the consent prompt always state the schedule in words, the timezone and its
  source (`slack|explicit|utc_fallback`) and `next_run` (UTC + local)**. `next_run_after` is strictly after the given instant;
  a nonexistent local time (spring-forward) runs at the first valid instant after the gap, an ambiguous one (fall-back) at
  its first occurrence; a deterministic 0-90 s per-monitor jitter is added to the slot.
- **Record**: `mode`, `schedule`, persisted `next_run`, `last_run_at`, `last_run {at,outcome,messages,omitted,gap,late}`,
  `run_failures`, `slot_retries`, `slot_defers`, `last_run_trigger`, `last_manual_run_at`. Identity gains `(mode, schedule)`
  (anchor and tz source do not count): a live and a digest monitor of one scope coexist, an identical digest is
  `already_monitored` (no consent prompt for scope kinds). `_reindex` skips digests (**they never match live events**), the
  `hello` / session-start backfill skips them (the scheduler is their catch-up). Caps: the shared 20 / 100 plus
  `MAX_SCHEDULED_PER_RELAY = 30`. The 14-day thread idle rule does not apply to digests; `expires_at` does.
- **Scheduler** (`DigestScheduler`, 30 s tick, own sleep): due = active, unpaused, `next_run <= now` (never early); oldest slot
  first, <= 3 runs per tick, serialized relay-wide; `next_run` is recomputed and fsynced BEFORE the run (a crash never re-runs
  a slot); several missed slots produce ONE run (`late` when > 2 ticks overdue, audit code `late`); a 30 s startup delay after
  the service starts. Digests need only the user token and the owner's `inbound_enabled` switch (`digest_eligibility`), **not**
  the Socket Mode connection or app token. Pause/resume and policy resume recompute `next_run` after now and start the cursor
  from now; dispose suspends, start restores and triggers a due-check.
- **A run** (`_run`): fresh `apply_policy` (blocked / unset suspend), window `max(cursor, now - 72 h)` (`older_omitted`), the
  existing strategies through a collecting sink (`BackfillRun.digest/sink/hydration_cap/pacer`), shared Tier-3 spacing
  (`api_limiter`, >= 1.3 s) plus the 6 s search limiter, mentions hydration cap **40** (hits beyond it are never delivered; the
  next envelope's line outside the fence states the counts, e.g. "12 mentions could not be checked (hydration limit)"; audit
  `reason_counts`). **Empty -> no envelope, no session start**, the cursor moves to run start - 60 s. Content -> ONE envelope per
  monitor run (same caps as live, `+N more` tally, blocked-channel messages dropped for scope digests) through the shared
  `_enqueue_envelope` (Comm shape unchanged, `relay_inbound.mode="digest"`, CommCard "Slack digest", queue label
  `Slack digest: N messages`, framing "scheduled digest ... untrusted"). Cursor-on-confirm, 3 failures -> `delivery_failed`.
- **Defer / rate limits**: a session already holding `MAX_PENDING_ENVELOPES` monitor comms defers the run 10 min, up to 6 times,
  then enqueues anyway (audited each time). A `ratelimited` anywhere stops the run: rescheduled +5 min up to 3 times per slot
  (audit `rate_limited_rescheduled` + `retry`), then the slot is given up (`rate_limited_gave_up`), next regular slot and a gap
  notice on the next envelope.
- **`run_monitor_now(monitor_id)`**: own digest monitors only; refusals `monitor_not_found`, `not_a_digest_monitor`,
  `monitor_paused`, `monitor_suspended`, `run_too_soon` (agent 5 min; owner 60 s in 3c-iii), `run_in_progress`,
  `inbound_unavailable`. Returns at once (the run is a background task serialized with the loop), never changes `next_run`,
  every attempt is audited (`monitor_digest`, `source=agent|owner`).
- **Consent**: channel / thread digests follow the channel read policy exactly as live monitors; mentions / DMs digests ask
  once (`monitor_scope`, the text and `prompt.schedule` name the digest schedule); an identical existing digest returns
  without a prompt (`InboundManager.scope_monitor_exists` parses the schedule with the cached owner tz; unknown tz -> prompt).
- **Audit**: `monitor_digest` (`outcome` delivered|empty|rate_limited|deferred|refused|failed|accepted, `code`, `count`,
  `omitted`, `reason_counts`, `envelope_id`, `retry`, `source` schedule|late|agent|owner); `monitor_created` carries
  `code=digest`. No message text.
- **Known limitations**: #2362 (a queued digest envelope is cancelled at restart; the cursor moves only on confirmed delivery so
  the next digest re-collects, at-least-once); monitors whose scopes overlap (digest or live, any combination) each deliver a message separately, so it can arrive more than once, by design (tool
  descriptions, the creation note for exact twins and the Inbound tab footer say so); two Backends with one app token disturb live monitors, not digests, but each
  runs the digests of its own monitors; edits are not redelivered; Slack search lags (60 s margin); sessions started before
  the upgrade lack the `schedule` parameter and `run_monitor_now` (static tool lists): restart them.

### Relay inbound: unread monitors (3c-ii)

Stage 3c-ii adds `monitor_unread`: a SCHEDULED summary of Slack's own read state. At each slot (same `schedule` object, scheduler,
runner, rate-limit rules, `_enqueue_envelope`-style delivery, `run_monitor_now`, `monitor_digest` audit event as 3c-i; `every_minutes`
>= 60 for unread, `UNREAD_MIN_INTERVAL_MINUTES`) ONE envelope lists the conversations with unread messages, newest first, as untrusted
content. The UI / attention / owner run-now are 3c-iii. **The relay NEVER marks anything read, posts or reacts** (a spy test asserts zero
write calls; only the agent's own `mark_read` tool, under the channel policy, can). Code: `relay/inbound/{unread,caches}.py`,
`digest.py::_run_unread`, `service.py::enqueue_unread / _enqueue_prepared`, `mcp/relay_monitor_tools.py::handle_unread_monitor`.

- **Record**: kind `monitor_unread`, stored with `mode="digest"` (so it is skipped by the live indexes and the `hello` backfill, picked up by
  `due_digests`, paused / resumed / disposed / restored exactly like a digest), plus `options {dms=true, channels[<=20], exclude[<=30],
  mentions_only=false, repeat=false}` (part of the identity; IDs sorted) and `notified {conversation: newest ts the session was told about}`
  (bounded 100, least recently updated dropped). No keyword / user filters. Counts toward 20 / session, 100 / relay, `MAX_SCHEDULED_PER_RELAY`.
- **Tool** `monitor_unread(schedule, dms?, channels?, exclude?, mentions_only?, repeat?, expires_at?)`: `schedule` REQUIRED
  (`schedule_required`); `dms:false` with no channels -> `filter_required`. Explicit `channels` (IDs or `#name`, resolved by the gate) must
  ALREADY be readable under the session's effective policy, checked WITHOUT prompting: one refusal lists every offending ID
  (`channel_blocked` / `channel_policy_required`); self-DM -> `self_dm_not_monitorable`; not a member -> `not_a_member`.
- **Consent**: `monitor_scope` with `scope: "unread"` whenever `dms` is true (callback prompt + grant, or handler broker; bypass still prompts;
  unattended -> `monitor_consent_unavailable`, don't-ask -> `monitor_consent_unavailable_dont_ask`; an identical monitor returns
  `already_monitored` without a prompt, `InboundManager._unread_exists`). `dms:false` + explicit readable channels needs no prompt. Wording
  (`gate.SCOPE_PROMPT_TEXT["unread"]`) states it never marks anything as read, never posts and never reacts. In default / acceptEdits the
  callback prompt precedes the handler's channel-policy check, so a policy refusal can follow an approved consent (nothing is created).
- **A run** (`unread.evaluate`): `apply_policy`-style session check; candidates = `users.conversations im,mpim` (per-relay `ConversationListCache`,
  TTL 10 min, shared with DM digests; minus the self-DM, `exclude` and explicitly `blocked` entries; capped at 50, `conversation_cap` + gap
  notice) plus the explicit channels re-checked against the CURRENT policy (blocked / unset skipped and counted, the monitor stays active,
  no history of them is ever read). Per candidate, serialized through the Tier-3 `api_limiter` and a per-relay `ConversationInfoCache`
  (TTL 60 s: N monitors and a DM digest due together cost one scan): the read state is classified by the OBSERVED
  `conversations.info` fields, not the kind (`unread.classify_read_state`; issue #2374, live capture: a 1:1 IM carries `last_read`, `unread_count`,
  `latest`; group DMs (`is_mpim`, `C…` id) and channels carry ONLY `last_read` + `is_member`): `unread_count` present -> `> 0`; else `latest` +
  `last_read` -> `latest > last_read`; else `last_read` known -> **needs history**; else (`last_read` absent / `""` / `"0"`) **unknown**
  (`read_state_unknown`, never "no unread"). Unless `repeat`, `latest_ts <= notified[conv]` is skipped (for needs-history conversations after the
  history call: newest surviving message `<= notified`). Then one `conversations.history(oldest=last_read, limit=50)` (so group DMs / channels cost
  one extra call per run); a history error for a needs-history conversation (`not_in_channel`, `missing_scope`, ...) is `read_state_unknown`, gone codes
  `conversation_gone`, `ratelimited` stops the run; messages are judged by `never_content` + the echo rule directly (history
  carries identity fields: NO hydration), the owner's own dropped, `mentions_only` keeps mentions; a conversation qualifies only if a message survives.
  `count` = surviving messages (DM: Slack's count when larger; `count_exact=false` for a full page or a larger Slack count). <= 5 newest messages each
  (500 chars); <= 30 conversations / 24 000 chars per envelope, the rest a counts-only `+N more conversations` tally. Run budget
  `UNREAD_RUN_MAX_SECONDS = 300` (`time_cap`, gap notice). Rate limits: stop, +5 min, 3 retries per slot, then the next slot with a gap notice
  (every reschedule audited). Empty -> no envelope, no session start.
- **Unknown read state (#2374)**: the unknown count appears in a fixed line outside the fence (`unread_unknown_line`: counts only, no IDs / names).
  A run whose only result is unknowns is NOT an empty run: it enqueues a **notice-only envelope** (no fence, `📬 Slack unread — no conversations with
  unread messages; N could not be checked`, queue label `Slack unread: N could not be checked`, comm key `unread-notice:{monitor}:{as_of}`, recorded
  `delivered` with count 0 and `gap`), unless `repeat` is false and the unknown set is unchanged since the last CONFIRMED notice
  (`unknown_notice_hash`, 16 hex of the sorted id set, written on confirmation like `notified`, cleared by a run with no unknowns): then it is
  recorded `empty` with `code=read_state_unknown` and no envelope. Mixed runs carry the line in the normal envelope. A never-opened channel therefore
  notifies once until the set changes (or every run with `repeat`).
- **Envelope**: header `📬 Slack unread — N conversation(s)… (as of <time>)`, fixed framing (untrusted, never marks read, `mark_read` only if the user
  asks, `unmonitor`), entries inside the nonce fence (`channel, channel_label, kind dm|group_dm|channel|private_channel, unread_count, count_exact,
  newest_ts, last_read, messages[]`), outside it only counts / times / the tally / the gap line. Comm shape as 3b (`SYSTEM_MINION_ID` + `EXTERNAL`
  + `INFO`, `WHEN_IDLE`, `auto_start`); metadata `relay_inbound.mode="unread"`, card "Slack unread", queue label `Slack unread: N conversations`.
- **Confirm**: on `delivered` the watcher sets `notified[conv]` (newest ts consumed) for every listed conversation (`InboundService._monitor_outcome`);
  failed / cancelled change nothing (listed again). Conversations evaluated with nothing to report (`mentions_only` with no mention) are marked
  consumed at once. "Unread now": reading a conversation in Slack makes it disappear by itself.
- **Audit**: `monitor_digest` with `monitor_kind=monitor_unread`, `count` = conversations listed, `omitted` = conversations beyond the caps,
  `reason_counts` (`blocked_channel`, `policy_unset`, `conversation_cap`, `read_state_unknown`, `no_unread`, `already_notified`, `time_cap`,
  `not_a_member`, `conversation_gone`, `rate_limited`); `monitor_created` carries `code=unread`. Conversation IDs only, never message text.
- **Known limitations**: #2362 (an enqueued, undelivered envelope is cancelled at restart; `notified` moves only on confirmation, so it is listed again,
  at-least-once); unread monitors need only the user token + the owner's inbound switch (a second Backend runs its own); group DMs and channels have no Slack
  unread counts (derived from history, approximate; muted state not modelled); DM unread counts exclude muted / thread-only unreads and thread unread state is not modelled; sessions started before
  the upgrade lack the tool (restart them). Live DM backfill on `hello` does not use the shared caches (only digest / unread runs do).

### Relay inbound: scheduled monitors on the owner surface (3c-iii)

Stage 3c-iii puts the digest (3c-i) and unread (3c-ii) monitors on the Library tab and the session surface, adds their attention
rules and the owner **Run now**. Code: `relay/inbound/{public,health}.py`, `digest.py`, `routers/relay.py`; frontend in `frontend/CLAUDE.md`.

- **Public row** (`public.py`): `mode` (`live|digest|unread`; unread is stored as a digest of kind `monitor_unread`), `schedule`, `schedule_text`
  (`schedule.describe`: words + timezone + source), `tz`, `tz_source`, `next_run`, `last_run_at`, `last_run {at, outcome, messages, omitted, gap, late,
  trigger, code?, retry?, retry_at?}`, `last_run_trigger`, `run_failures`, `unread {dms, channels, exclude, mentions_only, repeat, labels}`,
  `unread_text`, `notified_count`. Live rows: `mode: "live"`, null / zero schedule fields. Never message text. `last_run` now also carries `trigger`, `code` and,
  for a reschedule or defer, `retry` / `retry_at` (the audit row has `retry_at` too). An `empty` run resets `run_failures` (a clean run ends a failure streak).
- **REST**: `POST /api/relays/{id}/monitors/{mid}/run` (and the session-qualified form) = owner Run now through `run_monitor_now(trigger="manual")`: returns
  `{started, monitor}` at once (the run is a background task), never changes `next_run`, owner spacing 60 s, every attempt audited `monitor_digest`
  (`source=owner`, refusals with their code). 404 unknown, 409 `monitor_paused|monitor_suspended|run_in_progress|inbound_unavailable`, 422
  `not_a_digest_monitor`, 429 `run_too_soon` (`Retry-After`, `retry_after_seconds`). `GET .../monitors?mode=` filters on the row mode.
- **Attention rules** (`health.py`, frozen constants): attention = `digest_failures` (an active scheduled monitor with `run_failures >= 3`),
  `digest_rate_limited_24h` (>= 2 `monitor_digest` rows with code `rate_limited_rescheduled` / `rate_limited_gave_up`), `digest_overdue` (an active, unpaused
  scheduled monitor 10 min past `next_run` while digests are eligible: the scheduler is stuck); info = `digest_ran_late` (audit code `late` in 24 h),
  `digest_deferred` (`last_run.outcome == "deferred"`). `digest_failures` and `digest_overdue` also light the session chip (shared
  `attention_for_session`, which now takes `digest_eligible`); the rate-limit rule is audit-derived and Library-only.
- **Connection-rule split**: scheduled monitors need only the user token and the owner switch. `connection_codes(..., has_live_monitors,
  has_scheduled_monitors)`: `auth_failed` / `transport_unavailable` / `reconnecting_long` apply only when the relay (or session) has live monitors or
  no scheduled ones at all; a relay / session with ONLY scheduled monitors is not flagged by them. `inbound_off_with_monitors` applies to live monitors
  for any off reason and to scheduled ones only for `disabled_by_owner` / `no_user_token`. Library and chip use the same helper (parity test).
- **Health / summary**: `monitors` gains `scheduled` (count) and `next_run` (earliest active scheduled slot); `window_24h` gains `digest_runs`,
  `digest_delivered`, `digest_empty`, `rate_limited_runs`, `late_runs` (from `monitor_digest` rows, same scan / cache / cap). `relay_summary.monitors`
  gains `scheduled`; every run finish / failure refreshes the summary (`_monitors_changed`, broadcast only on change).
- **Test-only seeding** (`backend/tests/relay_inbound_demo.py`) also creates scheduled monitors in every state with their `monitor_digest` audit rows.

### Relay inbound: self-DM safety net and connection count (issue #2396)

A Socket Mode connection can stay alive (pings answered, so the #2390 watchdog is quiet) while Slack delivers no, or only some, events
to it. Code: `relay/inbound/safety_net.py` (`SafetyNet`, owned by `InboundService`, own injected sleep), `service.py`
(`accept_event(..., via)`, `_read_self_dm_since`, `_ingest_self_dm`, `force_reconnect`, `_record_hello`), `health.py`.

- **Poll**: every `SAFETY_NET_INTERVAL_SECONDS` = 45 (first tick one interval after start) one `conversations.history` of the self-DM
  (newest 100, `retry=False`, shared Tier-3 `api_limiter`); more than a page since the cursor falls back to the paged `oldest=cursor`
  read (3 pages, `backfill_truncated` audited). Messages newer than the cursor go through the SAME pipeline as live events
  (`_accept_backfilled` -> `accept_event` -> worker `_handle`: trust rule, age window, rate limits, received reaction, sink); no parallel path.
  No-op (no Slack call, no audit) unless inbound is on, a user token, owner and self-DM exist and the status is not `disabled` / `stopped`;
  it does NOT need the socket (it is the net during outages too).
- **Cursor semantics changed**: live events no longer advance `state.cursors[self_dm]` (a newer live message used to hide a missed older one from
  the poll and the hello backfill). Only history reads advance it (to the newest ts read), so it means "everything at or before this was read".
  The dedupe ring absorbs the re-read of delivered messages; non-instruction messages are re-classified at most once more and dropped.
- **Exactly-once**: the ring is the arbiter and `accept_event` has no await between `seen()` and `mark_seen()`, so a live event, the poll and the
  hello backfill racing on one message yield one in-flight entry (one reaction, one enqueue by deterministic `comm_id`, one reply). A stale
  message (> 15 min) gets the existing single "received late" reply.
- **Recovery**: a message accepted by the poll, at least `SAFETY_NET_RECOVERY_GRACE_SECONDS` (20) old AND newer than the current connection's start
  (`connected_at`; older ones are the hello backfill's) proves the stream missed it. The entry carries `via=safety_net` (persisted; added to
  every `inbound_instruction` row), one `inbound_safety_net outcome=recovered code=top_level|thread count=N` row is written per tick and ONE
  forced reconnect is requested. Stale messages count as recoveries too (never as deliveries).
- **Forced reconnect**: `InboundService.force_reconnect(reason)` sets the running iteration's close event; the supervisor's normal tail runs
  (bounded close, status `backoff` code `safety_net`, jittered backoff, >= 5 s spacing, hello backfill). No-op unless status is `connected` and not stopping.
  At most one per `SAFETY_NET_RECONNECT_MIN_INTERVAL_SECONDS` (10 min, monotonic); a later recovery is still delivered and audited
  `reconnect_suppressed code=bounded`. The next hello row carries `reconnect_reason`. `LivenessWatchdog` is untouched.
- **Threads**: the history window's thread parents carry `latest_reply`; for ACTIVE owned `instruction_thread` records whose parent is in the window and
  `latest_reply` is newer than the in-memory `thread_latest_seen` (first sight: the record's `last_seen_ts`, else the parent ts), `conversations.replies`
  is read (`oldest=<seen>`, <= 5 per tick, `retry=False`, `api_limiter`). Our own agent replies bump `latest_reply` (one extra read, classified away).
  Threads whose parent is past the newest 100 top-level messages rely on the hello backfill (residual).
- **Errors**: `ratelimited` / `http_429` or any `RelayError` backs the poll off (x2 up to 300 s, reset by a clean tick), audited
  `inbound_safety_net outcome=rate_limited|error` (errors once per code per 10 min); the live connection and status are never touched; an unexpected exception is logged and the loop continues.
- **Connection count**: Slack's hello carries `num_connections` (verified against the installed slack-sdk: it does not special-case hello, the raw dict reaches
  `SlackSocketTransport._listener`; a contract test pins this; not yet confirmed against a recorded production hello). `parse_connection_count` accepts an int in
  1..1000, else unknown (`null`, never attention). Stored on the service (cleared when the status leaves `connected`), audited as `inbound_connection code=hello
  connection_count=N`, and fed to `connection_codes` -> attention `multiple_connections` (attention level, `count` = N) on the Library tab and, only for sessions with
  LIVE (non-scheduled) monitors, the session chip (same helper, parity test has a count dimension). It is NOT suppressed after our own forced reconnect (a ghost of our
  abandoned connection is a legitimate cause; it clears at the next hello reporting 1). Info item `safety_net_recoveries_24h` (Library only, audit-derived).
- **Accepted residuals**: more than 300 self-DM messages since the cursor (3 newest-first pages) lose the oldest ones (audited `backfill_truncated`; same as the reconnect backfill); the poll also runs while the status is `auth_failed` / `transport_unavailable` / `backoff` (it needs only the user token) and then delivers but never reconnects; `num_connections` is a hello-time snapshot (cleared at the next hello or when the status leaves `connected`); a thread reply that outruns its (missed) instruction is not remembered (`unowned_thread` is no longer ring-marked) so the thread poll can still deliver it.
- Adapter: `read_history` / `read_thread` take `retry` (False = raise `ratelimited` at once instead of sleeping); `RelayMessage` gained `latest_reply` / `reply_count`.
- Sessions need no restart. Constants are in `inbound/constants.py` (not configuration).

#### Relay setup (owner walkthrough)

1. Settings -> Library -> Relays -> **Create Slack relay**.
2. Open **Slack app setup**, copy or download the manifest, create a Slack app "From a manifest", install it to the workspace.
3. Create a Generic secret in Library -> Secrets for the User OAuth Token (`xoxp-`) and, for the inbound stage, one for an app-level token with `connections:write` (`xapp-`).
4. Back on Relays pick both secrets, **Save credentials**, then **Test connection**.
5. In a profile, template or session editor open **Relay**, pick the relay, adjust the footer, optionally set the handle.

Secret references are the primary path; OAuth needs an https or localhost redirect URL.

Slack's 2026 API terms (retention, Marketplace distribution) are still to be reviewed before release.

## MCP per-server User-Agent (issue #2400)

`McpServerConfig.user_agent` (sse/http only; stdio ignores it) is a template with `{claude_code_version}` (SDK-bundled CLI
version, bare) and `{webui_version}` (pyproject version); unresolvable -> `unknown`. `backend/mcp/user_agent.py` validates
(ASCII, no control chars, <= 512, no `${secret:`, unknown variable / stray brace -> 400 on save) and applies it to the Backend's
own traffic only: shared + one-shot `_build_headers` (replaces any `User-Agent` in `headers`, case-insensitive) and the OAuth
requests (`OAuthFlowManager(user_agent_resolver=...)`: PRM/AS/DCR set per prebuilt request because httpx `send()` ignores
client-level headers; token exchange, refresh, legacy PRM). Per-session CLI connections are untouched. An open shared connection
keeps its old value until it reconnects. `GET /api/mcp-configs/user-agent-variables` feeds the form preview.

## Provider favorites (issue #2403)

Providers and models are starred in Settings -> Providers; every picker (provider select, model select, Model Tuning, classifier
datalist) lists favorites first, then alphabetical (case-insensitive, numeric-aware), labelled by the configured model ID
(`litellm_model` only as title). Stars are a display preference stored in `data/provider_favorites.json`
(`ProviderCatalogStore.favorites`), never in `providers.json`: toggling never sets `pending_changes`, never rebuilds the proxy and
needs no restart. Deleting a provider prunes its stars; changing a provider so a model id disappears (renaming an id) drops that model's star.
Stale ids are pruned on load; a corrupt file loads empty and is left in place. Routes: `GET`/`PUT /api/provider-catalog/favorites`.

## Docker foreign-thinking (issue #2410)

Switching a routed Docker session from a Claude-backed model to a non-Anthropic one used to fail with
"Preserved thinking is supported only on explicit Anthropic models": the CLI kept earlier thinking blocks in the history.
The CLI's `CLAUDE_CODE_RUSTLING_PIXEL` (internal codename; values `all` | `upgrade` | `none`, other values act as
`upgrade`; verified in the bundled CLI 2.1.309) controls that. It already resolves to `none` when `ANTHROPIC_BASE_URL`
is custom (non-Docker routed sessions); Docker sessions leave the base URL unset, so it defaulted to `all`.

- The launcher adds `CLAUDE_CODE_RUSTLING_PIXEL=none` to `CLAUDE_DOCKER_EXTRA_ENV` for LiteLLM-routed **Docker** sessions
  only (`session_launcher.FOREIGN_THINKING_ENV`). A user `extra_env` value for the key wins.
- The CLI must also see a model change on a live switch, so the launch model is the catalog alias (single mode) or the
  default-tier alias (tier mode) on the SDK copy only; `config["model"]` is never written.
- Tier mode registers the default-tier alias in `passthrough_models` so the addon forwards the CLI's own alias untouched
  (`_TIER_REGEX` could otherwise match a tier word inside the alias and misroute). Claude-named requests (subagents)
  still tier-route.
- Claude -> Claude switches drop earlier thinking blocks (accepted).
- **Not implemented (documented escape hatch, "AC8")**: if a future CLI drops the variable, add a per-catalog-model flag
  and strip signed `thinking` / `redacted_thinking` blocks (and the `thinking` param) in the addon's
  `_rewrite_model_in_body`, keyed on the flag, never on the provider prefix.
- `test_issue_2410_docker_foreign_thinking.py` fails when the bundled CLI binary no longer contains the variable and when
  the Dockerfiles' `CLAUDE_CODE_VERSION` differs from the bundled CLI (the Docker CLI is what reads the variable).

## Docker proxy sidecar lifecycle (issue #2391)

Each Docker session with the proxy enabled runs one `claude-proxy-<launcher pid>-<8 hex>` sidecar
(`backend/docker/claude-docker`); the agent container is `claude-code-<pid>-<8 hex>` (unique suffix, so a
leftover can never make `docker run --name` fail). The EXIT trap does not run when the launcher is SIGKILLed,
so removal is layered:

- **Launcher**: sidecar starts with `--rm` and labels `cc-webui-role=proxy-sidecar` +
  `cc-webui-proxy-session-id=<sid>` (deliberately NOT `cc-webui-session-id`, which marks the agent container and
  is what `find_session_container` returns). A detached watcher (own session via `setsid` when available, so a group kill of the launcher spares it) polls the launcher PID and, once it is gone,
  `docker rm -f`s the orphaned agent and sidecar (~2 s); the trap kills the watcher on normal exit.
- **Session teardown** (`SessionLauncher.teardown_active_sdk`, so terminate/restart/reset/delete):
  `docker_sidecar.reap_session_sidecars` removes containers labelled with that session (Docker sessions only; never raises).
- **Sweep** (`backend/docker_sidecar.py::SidecarSweeper`, started in `BackendApp.initialize` as a background task,
  stopped in `cleanup`): runs at startup then every 30 min, single-flight. A container is removed only if ALL hold:
  name matches `^/claude-proxy-\d+(-[0-9a-f]{8})?$`; ours (label `cc-webui-role=proxy-sidecar`, or legacy unlabelled with
  `Config.Image` in {`claude-proxy:local`, app `proxy.proxy_image`, any session `docker_proxy_image`}); no RUNNING
  container has `NetworkMode == container:<name|id>`; if running, its session label is not in `_active_sdks`;
  and it is older than the 180 s grace, measured on the DAEMON clock (`docker info` SystemTime; unknown -> 1 h grace), so a
  mid-launch sidecar is never touched. A failed `docker ps` / running-container listing or any timed-out / unparseable
  inspect chunk of the running set abandons the run (nothing removed). Removal is chunked (25), 120 s budget, failures counted.
  Log line: `Docker sidecar sweep: removed N of M ...`.

## Docker proxy large routed bodies (issues #2405, #2409)

mitmproxy decides streaming inside its HTTP layer: a request body over `stream_large_bodies` (checked from Content-Length
before the header hooks and again after every received chunk, so chunked bodies too) is streamed, and a streamed body
bypasses the addon's model rewrite (LiteLLM answers 400 "Invalid model name"). The late check cannot be overridden from a
hook, so #2405's per-request `flow.request.stream = False` did not work for bodies over 1 MiB. Design since #2409:

- `entrypoint.sh` sets `stream_large_bodies` to the routed cap (`PROXY_ROUTED_MAX_BODY_BYTES`, default 64 MiB, same variable
  as `addon.py`) and sets **no** `body_size_limit` (it also rejects large non-routed downloads/uploads). Every request body up
  to the cap is buffered, so a LiteLLM-routed request always reaches `request()` whole and is rewritten. The addon never
  touches the stream flag of a routed flow (only `_fail_rewrite` clears it before a preset response).
- **Non-routed traffic keeps streaming**: `requestheaders` sets `stream = True` for a non-routed request over 1 MiB or of
  unknown length (the #1400 chunk filter still replaces it when secrets match the host); `responseheaders` streams a response
  over 1 MiB, or of unknown length unless textual (`text/*`, `application/json`, `*+json`), before the #1400/#1428 scrub-filter
  wiring (which still overrides it). `LARGE_BODY_BYTES` (1 MiB) is only this boundary and the slot threshold.
- **Mandatory rewrite, JSON scope rule**: for a routed request with a body whose DECLARED Content-Type is JSON
  (`application/json[; params]` or `+json`) the proxy answers instead of forwarding an unrewritten name:
  415 `unsupported_encoding`, 400 `invalid_json` (also non-object JSON), 400 `model_missing` (absent / empty /
  non-string), 502 `body_unavailable` (body not buffered), body `{"error":"proxy_model_rewrite_failed","code","message"}`
  (no body content, no secrets), logged to `diag.log` + `access.log` (`rewrite_failed`). Non-JSON or undeclared
  content types are forwarded untouched (still buffered) with one diag line; content is never sniffed. Empty bodies
  and routing without `default_model` are forwarded (diag line for the latter). `passthrough_models` pass.
- **Bounds**: Content-Length above the cap -> 413 `body_too_large` from the header phase. Routed requests over 1 MiB or of
  unknown length take one of `PROXY_ROUTED_BUFFER_CONCURRENCY` (default 4) slots, waiting `PROXY_ROUTED_BUFFER_WAIT_SECONDS`
  (default 120), then 503 `buffer_capacity`; released in `request()`, `response()`, `error()` and on refusal
  (per-flow token, idempotent). A buffered body is held about 3x (as received, decoded, re-serialised): 768 MiB at defaults
  for routed requests. **Non-routed** uploads between 1 MiB and the cap are streamed, so only non-routed bodies the addon
  does not stream (small ones) are buffered; no slot bounds non-routed traffic. No Docker `--memory` limit is set on the
  sidecar. `claude-docker` passes the three variables through to the sidecar when set in the Backend's environment.
- **Documented residuals**: (1) a routed request of **unknown length (chunked) over the cap** streams unrewritten (LiteLLM
  then returns its own 400 "Invalid model name"; the proxy logs `Streaming request` for a routed flow); bounding it needs a
  global `body_size_limit`, which breaks large non-routed transfers. Claude Code sends Content-Length, so this needs a >64 MiB
  chunked client body. (2) A non-routed chunked **text/JSON response over 1 MiB** is buffered up to the cap (kept buffered so
  the scrub / `update_on_change` capture works for small chunked JSON) and streams after it. (3) `store_streamed_bodies=true`
  in `entrypoint.sh` is a no-op on 11.0.2 (the option exists from 12.x; mitmdump silently accepts the unknown `--set`).
- **Pinned mitmproxy**: the Dockerfile installs `mitmproxy==11.0.2`, the last release supporting bookworm's system Python
  3.11 (>= 11.1 needs Python >= 3.12; moving means a base-image bump). 11.0.2 does not install on the dev Python (3.14), so
  it is tested through a subprocess.
- **Rebuild required**: the addon and the pin live in the image. Run `docker build -t claude-proxy:local backend/docker/proxy`
  (the launcher only auto-builds a missing image; rebuild a custom `proxy_image` too); running sessions keep the old sidecar
  until restarted.
- **Tests**: `backend/tests/test_proxy_mitmproxy_outcome_2409.py` (`@pytest.mark.slow`, 300 s timeout) starts a real
  `mitmdump` via `uv run --no-project --python 3.11 --with mitmproxy==<pin parsed from the Dockerfile>`, with the `--set`
  options parsed from `entrypoint.sh`, loads the real `addon.py` and drives routed (single + tier) and non-routed traffic
  against stub upstreams (rewrite at 0.5 / 3 MiB, chunked, over-cap 413, non-routed streaming with first-byte timing and
  `Streaming request/response` log lines, download above the cap, slot busy / release / abort). It needs `uv`, PyPI access
  (first run) and uv-provided Python 3.11; otherwise it skips with a reason, and **fails when `PROXY_E2E_REQUIRED=1`**
  (set it in the full sweep). `PROXY_E2E_ADDON` / `PROXY_E2E_ENTRYPOINT` point it at other files (it fails on the PR #2407
  files). Stub tests: `test_proxy_addon_routed_large_2405.py`.
- **Owner verification** (cannot run in CI, needs Docker): rebuild the image; restart a LiteLLM-routed Docker session (single,
  then tier mode); paste a ~3 MB file / send a ~3 MB request; expect success, `buffering routed request` and
  `model rewrite: <raw> -> <alias>` in the proxy log / `diag.log`, no `Streaming request` line for that flow and the alias in
  the LiteLLM log; with `PROXY_ROUTED_MAX_BODY_BYTES=2097152` a ~3 MB request returns a clear 413 `body_too_large`; a >1 MB
  upload to a non-routed host shows no `buffering routed request` and a large (> 64 MiB) download works; `docker stats` of
  the sidecar stays within memory (about 3x body per large routed request); invalid JSON POSTed to
  `https://api.anthropic.com/v1/messages` with `content-type: application/json` -> 400 `invalid_json` and a diag line.

## Docker proxy traffic capture (issue #2416)

The sidecar used to run `mitmdump -v -w /var/log/proxy/mitm.flows`: every proxied request/response (injected
credentials included, written world-readable into a `0777` dir) was saved by default and `-v` printed all headers
to the sidecar output. Since #2416:

- **Capture is opt-in and sensitive.** Start the Backend with `--debug-proxy-capture` (also accepted by `main.py`,
  forwarded via `_BACKEND_DEBUG_FLAGS`; deliberately **not** implied by `--debug-all`). The Backend sets
  `CC_WEBUI_PROXY_CAPTURE=1`; `docker_utils.resolve_docker_cli_path` then emits `CLAUDE_DOCKER_PROXY_CAPTURE=1` (only
  with a proxy image); `claude-docker` passes `PROXY_CAPTURE_FLOWS=1` (+ `PROXY_CAPTURE_MAX_BYTES` when set in the
  launcher env) to the sidecar. Restart the session after changing the flag.
- **Writer**: `entrypoint.sh` no longer uses `-w` or `-v` (it sets `--set flow_detail=0`). mitmproxy's built-in
  writer runs before addon scripts and cannot redact, so the addon owns capture (`ProxyAddon._capture_flow`, options
  `proxy_capture_file` / `proxy_capture_max_bytes`, inactive when the file option is empty). Per flow it copies the
  flow, redacts the **copy**, serialises it with `FlowWriter` and appends it only if the whole record fits the cap
  (default 32 MiB, whole-flow records only, one `capture cap reached` diag line). HTTP flows only (TCP/SOCKS flows
  are not captured). Failures go to `diag.log`, never to traffic.
- **Redaction**: header values named authorization, proxy-authorization, x-api-key, api-key, cookie, set-cookie or
  containing auth/token/secret/api-key/password/credential in the name (request and response, all duplicates) become
  `[REDACTED]`; query parameters with a credential-looking name too; every known secret value (record values, the
  routing virtual key, the session token, values retired by OAuth refresh) becomes `[REDACTED:<name>]` in header
  values, URL, request/response bodies, in raw, URL-encoded and JSON-escaped forms and after decoding gzip etc.
  A body whose content-encoding cannot be decoded is dropped. Values shorter than 4 characters are not substituted.
  **Not redacted**: prompts/responses and any secret the proxy does not know. Streamed bodies are absent
  (hosts with secret records stream bodies through the scrub filter; bodies over 1 MiB of non-routed hosts stream).
- **Output hygiene**: ALLOW/DENY log lines and `access.log` `path` carry no query string; the addon's log opens are
  guarded (a permission problem logs to stderr and continues); exception texts are scrubbed of known values.
- **Directory mode**: `claude-docker` makes the proxy log dir `0711` on every launch and pre-creates `access.log`,
  `diag.log`, `startup.log`, `socks5.log` (host user, `0666` only if missing, for old images); the new entrypoint
  creates/chowns them 9999 `0644` as root. `dns.log` / `dropped.log` are written by root. Fallback if `0711` proves
  insufficient on some platform: `chmod 733`.
- **Stale capture**: with capture off the entrypoint deletes `mitm.flows` at every sidecar start. Legacy cleanup
  without restarting: `find data/sessions -path '*/docker_claude_data/proxy/mitm.flows' -size +0 -print -delete`.
- **Launch-failure dump**: `claude-docker` shows `docker logs | tail -n 200` through a `sed` filter that redacts
  header-like lines and `Bearer` tokens.
- **Rebuild required** (`docker build -t claude-proxy:local backend/docker/proxy`). Skew: old image + new launcher
  works (dir `0711`, files pre-created `0666`) but keeps the old `-w -v` behavior until rebuilt; new image + old
  launcher works (dir `0777`, capture off, stale file removed).
- **Tests**: `test_proxy_capture_outcome_2416.py` (`@pytest.mark.slow`, real mitmproxy via uv like #2409, incl. a
  negative control with the legacy `-v`) and `test_issue_2416_proxy_capture_gating.py`.

## LiteLLM routing settings pins (issue #2411)

The CLI lets `env` in user/project/local settings override the process env, so a user's own `ANTHROPIC_BASE_URL`,
`ANTHROPIC_AUTH_TOKEN` or `apiKeyHelper` could displace a routed session. LiteLLM-routed sessions therefore pin their
routing in the per-session `--settings` temp file (`backend/settings_conflicts.py::build_routing_pins`, passed as
`ClaudeSDK(routing_settings=...)`, merged last in `_get_sdk_options`; the process env values stay as belt and braces):

- Non-Docker: `env.ANTHROPIC_BASE_URL` = local proxy, `env.ANTHROPIC_API_KEY` = virtual key, `env.CLAUDE_CODE_ATTRIBUTION_HEADER=0`.
- Docker: `env.ANTHROPIC_BASE_URL=https://api.anthropic.com` only; **no key in the file** (the sidecar addon injects the credential).
- Both: `env.ANTHROPIC_AUTH_TOKEN=""` and `apiKeyHelper=""` neutralize a user's token/helper, which otherwise add an
  `Authorization: Bearer` header next to `x-api-key`. Empty string is the mechanism; a non-empty helper path is not a neutralizer.
- Direct (non-routed) sessions carry no pins. Resets/restarts re-run the launcher, so pins are reapplied each launch.

Verified live on CLI 2.1.309 with recording servers (`env -i`, temp `CLAUDE_CONFIG_DIR`, `claude -p`): process-env base URL is
overridden by user/project/local `env` (the bug); `--settings` `env` beats user, project and local `env`; `--settings`
`apiKeyHelper` beats theirs; pinning URL + key alone still sends the user's `Authorization: Bearer` (token or helper);
`apiKeyHelper:""` + `env.ANTHROPIC_AUTH_TOKEN:""` remove it; deleting the settings file after init did not change later-turn
routing. **Not live-verified**: the managed (policy) layer (needs root; `CLAUDE_CODE_MANAGED_SETTINGS_PATH` was ignored in the
test build). Managed-over-command-line is documented CLI behavior only. Re-audit all of this on every SDK/CLI upgrade; `bare_mode`
honoring of `--settings` is unverified.

**Secrets**: the temp file is `fchmod 0600` before the payload is written (through the same fd) and keeps the #1884 lifecycle
(removed after the init message and on terminate). The `ClaudeAgentOptions` debug dump in `claude_sdk.py` goes through
`_redact_options_for_log` (masks any non-empty value whose key matches KEY/TOKEN/SECRET/PASSWORD/CREDENTIAL/AUTH at any depth, and
scrubs the literal pinned key from the rendered text); the settings payload itself is never logged.

**Detector** (`detect_routing_conflicts`, called from `SessionLauncher._report_routing_conflicts` for routed sessions only, wrapped so
it never blocks or crashes a launch): scans user (`$CLAUDE_CONFIG_DIR` or `~/.claude`), project and local settings plus the managed
files (`managed-settings.json` and `managed-settings.d/*.json` under `/etc/claude-code`, `/Library/Application Support/ClaudeCode`,
`C:\Program Files\ClaudeCode`, and `CLAUDE_CODE_MANAGED_SETTINGS_PATH`) for `env.ANTHROPIC_BASE_URL|AUTH_TOKEN|API_KEY` and
`apiKeyHelper`. Read errors and malformed JSON are skipped (DEBUG). Only layer, file and key are reported, never values.
user/project/local conflicts are INFO-logged only (the pin overrides them; a banner would be a permanent false alarm for anyone with
their own gateway). **Deviation from the literal AC8 text**, by decision. Managed conflicts log a WARNING and add a
`routing_conflict` system message to the transcript (`MessagePipeline.send_routing_conflict_message`, the #1982 pattern, no frontend
change), once per start/restart/reset. Not checked: Windows registry policy, macOS MDM profiles, server-delivered managed settings.

## Portfolio history backfill (issue #2437)

Lifecycle rows only exist since #2430, so the Portfolio timeline would show nothing before it. A background
service (`backend/analytics/history_backfill/`, `HistoryBackfillService`) rebuilds `processing | paused | error`
history from each session's `messages.jsonl` into `audit_events`, automatically, with no migration step.
Config `analytics.history_backfill` (default true); when false the service does not run and the stints API reports
`history_rebuild.state = "idle"` and `coverage = "unknown"`.

- **Derivation** (`derive.py`, pure state machine, content-free): a turn opens at a display user record
  (`history_index.is_display_user`, never a compaction continuation, tool-result carrier or subagent prompt) or an
  `assistant` record while idle; it closes at `result`, `system/interrupt`, `type=error`, or a process boundary
  (`client_launched` / `session_failed` / EOF: end = last record time seen, downtime is never claimed). `awaiting_permission`
  until the resolving `tool_call` record of the same `tool_use_id` (`permission_response_at`, else its timestamp) is a paused
  interval (siblings unioned, clipped to the turn). `session_failed` -> error interval until `client_launched` or the
  next display user (inferred: not every failure sets `SessionState.ERROR`). File order wins; derived times are clamped
  monotone (real captures invert timestamps by milliseconds); turns less than 2 s apart are coalesced. Assistant lines
  are never JSON-decoded (regex on the header). A permission request time is the `awaiting_permission` record's timestamp
  (milliseconds early; accepted). A `_type` record -> `unrebuildable` (`legacy_format`), >= 100 genuinely non-JSON lines AND > 1% of the
  candidate (prefilter-matched) lines -> `corrupt_history`; a header-regex miss falls back to a full decode, a valid record without a usable
  timestamp is ignored, ISO / numeric-string timestamps are coerced; a torn last line is tolerated. The dry run prints per-session
  diagnostics (category counts + first 3 offsets/byte lengths, never content).
- **Rows** are the live row shape (`event_type='lifecycle'`, `status active|paused|error`, `extra_json`
  `{"state","is_processing","backfilled":true,"backfill_v":1}`), `message_id = 'bf:<kind>:<source message id>:<micros>'`
  (live rows have `message_id IS NULL`); partial unique index `idx_audit_backfill_key` + `INSERT OR IGNORE` as the last
  idempotence guard. Backfill writes bypass `AuditWriter`.
- **Gap-fill, never overwrite** (`compose.py`): the coverage existing rows already draw (the shipped `build_session_stints`) is
  subtracted from each derived stint and only uncovered pieces become rows; live rows are never updated or deleted, live wins
  every conflict (pre-#2430 `paused` rows, `active/true` fragments, `completed` rows at the result's timestamp). A new row never
  shares a timestamp with an existing one (`+1e-6`), an end row is skipped when an existing row lies within 2 s after it, a
  start row when an existing same-type row starts within 2 s, and trimmed pieces under 2 s are dropped. A rerun therefore writes
  nothing. Nothing at or after the run's region end (time at run start, after an `AuditWriter.flush()`) is derived; an open turn at
  EOF of a processing / paused / starting session is skipped (live owns it). Rows and the checkpoint commit in ONE transaction
  under the AnalyticsDB write lock (`AnalyticsDB.locked_write`), the existing rows are re-read inside it before every chunk.
- **Coverage table** `history_backfill` (one row per session): `status pending|running|complete|unrebuildable`, `history_id`
  (reader `probe()`), `scan_offset` (checkpoint, a quiescent point: no open turn or permission), `scan_size`, `region_end`,
  `first_ts` (`covered_from`: before it no message history exists; after `region_end` rows are live), counters, `reason`,
  `algo_version`. A `complete` session is rescanned only if `history_id` changed (reset/replace), the file shrank, or
  `ALGO_VERSION` was bumped; appended content is never rescanned (the live writer covers it). `unrebuildable` retries only when the
  file fingerprint changes. Resume seeks to `scan_offset` with a clean state machine.
- **Triggers**: startup and a 10-minute reconcile (new / restored sessions, UC2) classify every session (one SELECT + one
  `probe()` each); `GET /api/portfolio/stints` calls `prioritize(ids)` (non-complete sessions jump the queue, never blocks);
  `POST /api/portfolio/history-rebuild {session_id, mode}` forces `resume` or `full` (`full` deletes only that session's `bf:` rows).
- **Resource bounds** (module docstring of `service.py`): one worker, sessions sequential; scan duty cycle 33% (`SCAN_THROTTLE` = 2);
  <= 500 rows per transaction (`MAX_CHUNK_STINTS` = 250 stints) + 50 ms sleep; slice 20 s or 256 MiB then checkpoint and requeue at the
  tail; 0.5 s between sessions; scan in a worker thread; cancel honoured per 1 MiB batch (shutdown, forced rebuild); memory = one
  batch + <= 500 pending rows + the session's lifecycle rows around a chunk (cap 200k).
- **API** (additive, `.claude/API_REFERENCE.md`): per session `history {coverage, covered_from, reason?}`, top level
  `history_rebuild {state, sessions_total, sessions_done, sessions_unrebuildable, generation}`, `GET /api/portfolio/history-rebuild`.
- **Logging**: one INFO line per session (`history backfill: session=<id> status=.. turns=.. rows=.. skipped_lines=.. bytes=.. ms=..`)
  and a run summary; errors log session id, reason code and exception class only. Message content is never logged (the reader's
  parse-failure warning now logs the file label, length and error class instead of the line head).
- **Dry run / rollback**: `uv run python -m backend.analytics.history_backfill --data-dir <dir> --dry-run [--session ID]` is strictly
  read-only (`analytics.db` opened `mode=ro`) and prints counts only: per-session table, rows to write, estimated `analytics.db` growth
  (rows x measured average row bytes + 30%) and time at the duty cycle. Rollback: stop the Backend, back up `analytics.db`, then
  `--rollback --yes` (or `DELETE FROM audit_events WHERE event_type='lifecycle' AND message_id LIKE 'bf:%'; DELETE FROM history_backfill;`);
  live rows are untouched. After a rollback the service rebuilds on next start unless `analytics.history_backfill` is false.
- **Limits**: archives and reset-truncated history are not covered (only what the live file holds); a changed file adds rows only for
  uncovered gaps (use `full` or rollback to rebuild from scratch); terminated is not derivable (only a boundary).

## Stints resolution (issue #2546)

`GET /api/portfolio/stints?resolution_ms=N` merges stints closer than N ms per session and type on the server (absent / 0 = exact, the
former output byte for byte, 413 limits unchanged: D3). Contract and merged-stint shape: `.claude/API_REFERENCE.md` (Resolution).

- **Streaming build** (`backend/analytics/stints_query.py`): `StintStreamBuilder` consumes a session's rows in `(timestamp, id)` order
  (prior edge rows, window rows, next edge rows) with O(1) state; `build_session_stints` is its thin sort + feed + finish wrapper (same output
  for every input; the history backfill `compose.py` still imports it). `ResolutionMerger` sits behind it (same rule as the client
  `mergeStints`: strict gap, per type, open ends the chain). Window rows are read per session in keyset pages (`ROW_PAGE` = 5000,
  `(timestamp, id) > (?, ?)`, `INDEXED BY idx_audit_session_type_ts`: the planner otherwise picks `idx_audit_event_type_ts`; the DESC index leaves
  only a partial sort inside identical timestamps, an `IN (...)` keyset would sort the whole chunk per page), so memory is one page plus the
  session's output. The early 413 checks run while streaming. `MAX_ROWS_MERGED` = 1,000,000 bounds a merged request (soak: 20 sessions x 50,000
  rows).
- **Client**: the loader derives `resolution_ms` from `timeView.scale.pxPerMs` (`utils/portfolioWindows.js::resolutionFor`: the largest ladder
  step <= 1.5 px / pxPerMs). Invariant: never coarser than the client merge gap at that zoom (and so at any coarser one). Details in
  `frontend/CLAUDE.md` (windowed loading).
- **Tests**: `test_portfolio_stints_resolution_2546.py` (merger, builder vs the legacy list builder on random input, client-algorithm
  equivalence, endpoint, caps, paging with ties), `test_portfolio_stints_perf.py` (S1 one session 90 d hourly, S2 40 sessions with tracemalloc
  against a materialising baseline, EXPLAIN QUERY PLAN, slow soak S3; group `portfolio_stints_load`).

## Session reset audit events and runs (issue #2537)

A reset or clear writes one `reset` row into `audit_events` (content free: `status` `reset|clear`, `extra {kind, source}`), written at the **clear
commit point** right after `storage.clear_messages()` succeeded (a failure before it writes nothing; a failure after it, e.g. the restart, still records:
the earlier run is gone either way). Exactly two writers: `SessionLauncher.reset_session(..., source="owner")` (`DeliveryGate`'s two call sites pass
`source="queue"`) and `ArchiveCoordinator.archive_and_clear_session` (`kind=clear`, `source=clear`), both through `SessionCoordinator.record_reset_audit`
-> `AuditWriter.record_reset` (never raises; no-op without a database). Independent of `archive_on_reset_delete`; restart / dispose / delete / terminate
write nothing.

- **Run boundaries (D1-B, owner decision)**: only `owner` resets are boundaries (placeholder, "run N" chip, run numbers, #2548's "Previous runs");
  queue / schedule / clear resets are muted ticks only. `AUTOMATED_RESET_SOURCES = {"queue", "clear"}` in `stints_query.py` is the one switch.
- **Run numbers (D5)** are derived server-side from the rows (`reset_count`, `run`, `resets[].run`); pre-feature resets are unknown. `GET
  /api/portfolio/stints` returns `resets` (newest 200 in the window, `resets_truncated`), `reset_count`, `run`, `run_started_at` and takes `runs=current`
  and `session_id` (`.claude/API_REFERENCE.md`, "Resets and runs"). One grouped query per id chunk (session / type index) finds the sessions that have reset
  rows at all; only those pay one more window query.
- **Frontend** (`utils/portfolioRuns.js`, `PortfolioTrack.vue`, `PortfolioRunChip.vue`, `stores/portfolioStints.js`; details in `frontend/CLAUDE.md`):
  base requests send `runs=current`; earlier runs are one grey placeholder with reset ticks and expand one run at a time (<= 3 per session, <= 6 per
  page, nothing beyond 90 days).
- **Tests**: `test_reset_audit_2537.py` (writers), `test_portfolio_stints_resets_2537.py` (API), vitest `portfolioRuns` / `portfolioStintsRuns` /
  `PortfolioRuns`, e2e `portfolio-runs.spec.ts`.

## Previous runs in the turn panel (issue #2548)

`GET /api/portfolio/sessions/{id}/runs` (`backend/analytics/session_runs_query.py`, pure logic in `backend/session_runs.py`) lists a session's earlier runs
with YOUR #2537 definition: only owner resets are boundaries, so automated resets (and their archives) create no entry. Run k ends at the k-th owner reset and its archive
is the `reason="reset"` archive named within `[reset - 180 s, reset + 2 s]` (bisect over the sorted directory names; the archive is written before the clear, the audit row after).
No archive content is read: only audit rows, a directory listing and two small JSON files per matched archive (`ArchiveManager.archive_names` / `archive_run_info`;
the turn count is `state.json` `finished_turn_count`, "turns completed"). A run without a match is `available: false` (`no_archive` / `archive_empty`). Pre-#2537 archives have no row and
are not listed (the old archive view still reaches them).

`GET /api/projects/{pid}/archives/{sid}/{archive_id}/turns` (`SessionQuery.get_archive_turns`) is the turns API over an archive: same page shape, numbering and bounded readers
(`_archive_index_state` is the archive index shared with `/history_index`), `read_turn(archived=True)` so nothing reads as live (a last turn without a terminal record is
`interrupted` / `ended_by: archive`, no pending prompts), `resources: []`. **Decision**: the turns API supports archives, so the panel reads an archived run natively (stepping,
headlines, final message, tool summaries) instead of leaving the panel; "View in archive at this turn" still opens the existing archive session view (`/session/:id/archive/:aid?msg=`).
Frontend: `frontend/CLAUDE.md` ("Previous runs in the turn panel").
Tests: `test_session_runs_2548.py`, `test_archive_turns_2548.py`, vitest `portfolioRunsPanel` / `usePortfolioTurnPanelRuns` / `PortfolioTurnRuns`, e2e `portfolio-turn-runs.spec.ts`.

## Turns API (issue #2459, Portfolio P10)

`GET /api/sessions/{id}/turns` (`backend/history_turns.py`, `history_turn_text.py`, `SessionQuery.get_session_turns`) serves one
turn at a time (newest first, `before`/`after` turn numbers, `view=full|headlines`). Turn N is the Nth entry of the cached
`HistoryIndexState` (display-user records: the browser's turn navigation); its range is `[offset_N, offset_N+1)`, the latest
turn's ends at the index's last complete line. Idle-started Deriver segments stay inside the preceding turn
(`unprompted_segments`) or count as `leading_unprompted_segments`; `backend/tests/test_history_turns_equivalence.py` pins the
relation to `analytics/history_backfill/derive.py` (`raw/primary`: 3 index turns vs 34 segments = 3 prompted + 31 idle-started:
11 leading / 3 inside / 17 trailing) and fails if either side drifts. Status comes from a BACKWARD scan of the range tail
(<= 2 MiB: last terminal record, final text, unresolved `awaiting_permission`), calls / links / paused time from one FORWARD scan
(`Deriver` driven for the range; <= 8 MiB per turn, 24 MiB per request; overflow sets `tool_calls_truncated`). Reader seam additions:
`end=` on `iter_records_with_offsets`, `iter_lines_backward`, `parse_line`. Status `continued` (+ `continued_in: N+1`) = the turn's range ended because the next display-user message
arrived while it was still running (found on real data: queued/comm messages used to read as false `interrupted`);
`interrupted` is only a real interrupt record or an explicit boundary. Headlines are rule based (`rule` is returned so a
summarizer can replace the text; `trigger_text` = first line of the starting message for a continued turn without text). Trigger source `queue`/`schedule` needs the forward-only `metadata.queue` stamp
(`queue_processor._queue_stamp`, handed through `SessionCoordinator.stamp_next_user_message`; older records read as `user`).
No message content is ever logged (`turns: session=.. view=.. n=.. bytes=.. ms=.. truncated=..` only). Read-only,
content-free analyzer for real data: `uv run python -m backend.analytics.turns_dryrun --data-dir <dir> [--session ID] [--pages N]`
(or `--messages FILE`). Slow budget test: `backend/tests/test_history_turns_load.py` (group `history_load`).

## Turn-number read state (issue #2488, PR-A backend)

Unread is a counter comparison, not a clock comparison: `SessionInfo.finished_turn_count` (ResultMessages stored, counted by
`SessionManager.mark_completion(..., result_id=<record message_id>)`; a repeat of `last_counted_result_id` is a no-op) versus
`read_up_to` (`0 <= read_up_to <= count`, enforced by `clamp_read_state` at load and after every write). `to_dict` adds the derived
`unread` (`is_unread(count, read_up_to)`; popped before persist). It is **not** the turns-API numbering (#2459).

- **Migration**: the integer `finished_turn_count` key in `state.json` is the marker. A session without it is initialised once in
  `_load_existing_sessions`, AFTER the #1513 self-heal: count = 1 if `last_completion_at` else 0, `read_up_to = count`,
  `last_viewed_at = last_completion_at` (hard all-read cutover; no history scan). New sessions start 0/0. A restored archive without the key migrates the same way.
- **Operations** (under the per-session lock): `mark_viewed(id, turn)` raises `read_up_to` to `min(turn, count)`; body-less (old tab) reads everything
  and increments `viewed_without_turn_total` (INFO log once per 100 calls per session). `mark_read` = all read, `mark_unread` = `read_up_to = count - 1`.
  Restart leaves everything unchanged; reset clears counters and timestamps.
- **Rollback parity**: `last_completion_at` / `last_viewed_at` are dual-written so the legacy predicate gives the same answer: a counted result always gets a
  completion timestamp strictly newer than the last completion and last view (clock skew cannot hide it); `/viewed` writes `last_viewed_at = now()` exactly as before (only when the completion is newer; the turn-panel boundary needs it for turns that end without a ResultMessage), `mark_read` aligns it with `last_completion_at`.
  An old build drops the counters when it persists a session, so a later re-upgrade re-runs the all-read cutover (sessions that completed under the old build become read).
- **Dry run** (read-only, counts only): `uv run python -m backend.session_read_state_dryrun --data-dir DIR` reports how many sessions the cutover would initialise
  and how many unread ones flip to read. Run it on real data before deploying.

## Attachments accept any file type (issue #2536)

`POST /api/sessions/{id}/files` has no type gate (the `ALLOWED_EXTENSIONS` list, `_validate_file_extension` and the
`UNSUPPORTED_FILE_TYPE` error are gone; the resource tools' `SUPPORTED_EXTENSIONS` and the `send_comm` attachment extension
check too, so uploads still auto-register in the gallery and `send_comm` takes any file). Remaining gates: session exists,
5 MB per upload (`FILE_TOO_LARGE`), filename sanitization (unchanged: `.gitignore` is stored as `gitignore`, the original name is
kept as `original_name`), the 10 MB resource limit, and the image/video magic-byte checks for image/video extensions. Stored files are
`0644` (never executable).

- **MIME is server-derived**: the client's multipart `Content-Type` is ignored. `file_upload.guess_mime_type(name)`: curated map, then a
  fresh `mimetypes.MimeTypes()` (built-in table only, host independent), else `application/octet-stream`; shared by upload, list/info,
  `register_resource` and `send_comm`. A resource without an extension has `format` `file`.
- **Serving policy** (`http_range.safe_serving_headers`, used by `build_resource_response`; the tmp route adds nosniff): every response
  (200/206/416) carries `X-Content-Type-Options: nosniff`. Inline is allowed only for a passive allowlist (raster images, mp4/webm,
  plain/markdown/csv/yaml/python/typescript/css text, JSON, PDF). HTML, XHTML, SVG and XML stay inline (the resource full view renders
  them) but with `Content-Security-Policy: sandbox allow-scripts` (no `allow-same-origin`: opaque origin, no app token / localStorage /
  API access). Anything else requested inline (zip, exe, unknown, no extension) is forced to `attachment`. Caveat: an agent-made HTML
  page that uses same-origin APIs or `localStorage` no longer works in the preview. Non-ASCII names get an RFC 5987 `filename*=UTF-8''`.
- Not done (future): virus scanning, quarantine, content sniffing, per-type settings. The Frontend API relay forwards these headers unchanged.

## Verifying Configuration

The injected env dict is logged at debug level by `claude_sdk.py` when `--debug-sdk` is enabled.
Inspect `data/logs/sdk_debug.log` for the `ClaudeAgentOptions: ...` line to see the final env
dict for each session.

## Auditing Future SDK Versions

When upgrading `claude-agent-sdk`, check for new env vars by:
1. Grepping the installed package for `os.environ`, `os.getenv`, `CLAUDE_*`, `ANTHROPIC_*`.
2. Checking the bundled CLI binary for new `CLAUDE_CODE_DISABLE_*` flags.
3. Updating `_BACKGROUND_CALL_ENV_MAP` in `backend/claude_sdk.py` and `BackgroundCallsConfig` in `backend/config_manager.py`.
   (Opt-in cascade fields, see issue #2287, are not background-call suppressions and stay out of that map.)
4. Confirming `CLAUDE_CODE_RUSTLING_PIXEL` is still in the bundled CLI and re-checking its values, default and
   base-URL gate (issue #2410; the guard test fails if the variable disappears).
5. Re-checking `CLAUDE_CODE_MAX_CONTEXT_TOKENS` (issue #2417): the variable still exists, still applies only to
   "unrecognized" models (minified `xE`: names not starting with `claude-` or not in canonical form), the
   unknown-model default is still 200000, and `CLAUDE_CODE_AUTO_COMPACT_WINDOW` still takes the minimum with the
   window. The guard test only proves the variable name exists.
6. Keeping the four pins in lockstep: `pyproject.toml`, `uv.lock` and `CLAUDE_CODE_VERSION` in both
   `backend/docker/Dockerfile` and `docker/Dockerfile.dev` (the Docker CLI is the one that reads the variable).

# Frontend Architecture - Vue 3 + Pinia + Vite (PRODUCTION)

## Current Status

The Vue 3 migration is **complete** and in production use. The frontend has grown significantly beyond the original migration scope with 13 Pinia stores, 99+ Vue components, 22 tool handlers, and 9 composables.

**Documentation**: See [frontend/CLAUDE.md](./frontend/CLAUDE.md) for detailed frontend architecture.

## Frontend Structure

```
frontend/
├── src/
│   ├── stores/                    # 13 Pinia stores
│   │   ├── session.js             # Session CRUD, selection, deep linking
│   │   ├── project.js             # Project hierarchy, ordering
│   │   ├── message.js             # Messages, tool calls, orphaned detection
│   │   ├── polling.js             # HTTP long-polling (UI + session event streams)
│   │   ├── legion.js              # Multi-agent: comms, minions
│   │   ├── ui.js                  # Sidebar, modals, loading, responsive
│   │   ├── queue.js               # Per-session message queue
│   │   ├── schedule.js            # Per-legion cron schedules
│   │   ├── resource.js            # Per-session resources (images/files)
│   │   ├── diff.js                # Per-session git diff data
│   │   ├── task.js                # Per-session SDK task tracking
│   │   ├── mcp.js                 # MCP server state (active servers)
│   │   └── mcpConfig.js           # MCP server configuration CRUD
│   │
│   ├── composables/               # 9 reusable composition functions
│   │   ├── useToolResult.js       # Shared tool result extraction
│   │   ├── useToolStatus.js       # Tool status computation
│   │   ├── useAgentColor.js       # Per-agent color assignment
│   │   ├── useLongPress.js        # Long-press gesture handler
│   │   ├── useMarkdown.js         # Markdown rendering with DOMPurify
│   │   ├── useMermaid.js          # Mermaid diagram rendering
│   │   ├── useNotifications.js    # Sound/browser notifications
│   │   ├── useResourceImages.js   # Resource image helpers
│   │   └── useTTSReadAloud.js     # Text-to-speech / read-aloud
│   │
│   ├── components/
│   │   ├── layout/        (13)    # BreadcrumbNavHeader (+ dropdowns/rows), HeaderRow1, RightSidebar, DeletedAgentsModal, etc.
│   │   ├── configuration/ (12)    # ConfigurationModal, McpConfigTab, McpServerPanel, FeaturesTab, ReadAloudTab, etc.
│   │   ├── project/       (4)     # ProjectOverview, ProjectCreateModal, etc.
│   │   ├── session/       (7)     # SessionView, SessionInfoBar, McpServerDetail, modals, etc.
│   │   ├── messages/      (12)    # MessageList, MessageItem, InputArea, SubagentTimeline, TruncationBanner, etc.
│   │   ├── messages/tools/ (6)    # ActivityTimeline, PermissionPrompt, TimelineNode/Detail/Segment/Overflow
│   │   ├── tools/         (22)    # Tool handlers: Read, Edit, Bash, Agent, SendComm, Task*, Skill, etc.
│   │   ├── legion/        (2)     # MinionTreeNode, MinionViewModal
│   │   ├── header/        (1)     # TimelineHeader
│   │   ├── statusbar/     (3)     # SessionStatusBar, TimelineStatusBar, RateLimitBadge
│   │   ├── schedules/     (3)     # SchedulePanel, ScheduleItem, ScheduleCreateModal
│   │   ├── tasks/         (6)     # TaskListPanel, DiffPanel, ResourceGallery, QueueSection, etc.
│   │   └── common/        (6)     # FolderBrowserModal, CommCard, DiffFullView, ResourceFullView, AttachmentChip, AuthPrompt
│   │
│   ├── router/                    # Vue Router: /, /project/:id, /session/:id, /session/:id/archive/:id
│   ├── utils/                     # API client, time formatting, tool summaries, file types, template vars
│   └── assets/                    # CSS (styles.css, tool-theme.css)
│
├── vite.config.js                 # Vite dev server + proxy + build config
├── index.html                     # Entry point
└── package.json                   # Dependencies (Vue 3.4, Pinia 2.1, Vite 7.1, Bootstrap 5.3)
```

## Development Workflow

### Running Frontend Dev Server

```bash
# Terminal 1: Backend (use port 8001 to avoid conflicts with production on 8000)
uv run python main.py --host 0.0.0.0 --debug-all --port 8001

# Terminal 2: Frontend dev server with HMR
cd frontend
npm install  # first time only
npm run dev  # starts on http://localhost:5173

# Access dev server at http://localhost:5173
# Changes reload instantly with Hot Module Replacement
```

### Production Build

```bash
cd frontend
npm run build  # Output: frontend/dist/

# Update FastAPI to serve frontend/dist/ instead of static/
# Delete static/ directory after stability verified
```

## Key Benefits Over Vanilla JS

1. **State Management**: 13 Pinia stores replace 135+ instance variables and dual Map+Array storage
2. **Automatic Reactivity**: No manual `renderSessions()` calls - Vue reactivity handles all UI updates
3. **Component Architecture**: 6767-line monolith split into 99+ focused, reusable components
4. **Event Listener Cleanup**: Automatic cleanup prevents memory leaks
5. **Developer Experience**: Instant HMR, Vue DevTools, TypeScript support, clear separation of concerns

## Pinia Stores (14 Stores)

For detailed store documentation, see [frontend/CLAUDE.md](./frontend/CLAUDE.md#pinia-stores-14).

### 1. Session Store (`stores/session.js`)
**Responsibility**: Session lifecycle, CRUD operations, selection

**State**:
- `sessions` (Map): All sessions by ID
- `currentSessionId` (ref): Currently selected session
- Unsent message text per session lives in the shared in-memory draft store (`stores/drafts.js`, issue #2520; see frontend/CLAUDE.md)
- `initData` (Map): Session initialization config
- `deletingSessions` (Set): Track deletions in progress

**Key Actions**:
- `fetchSessions()`, `createSession()`, `selectSession()`, `deleteSession()`
- `startSession()`, `pauseSession()`, `terminateSession()`, `restartSession()`, `resetSession()`
- `updateSessionName()`, `setPermissionMode()`
- Deep linking with auto-start for created/terminated sessions

### 2. Project Store (`stores/project.js`)
**Responsibility**: Project hierarchy, organization

**State**:
- `projects` (Map): All projects by ID
- `currentProjectId` (ref): Currently selected project (for Legion views)

**Key Actions**:
- `fetchProjects()`, `createProject()`, `deleteProject()`, `updateProject()`
- `toggleExpansion()`, `reorderProjects()`, `reorderSessionsInProject()`
- `isMultiAgent(projectId)`: Check if project is Legion

### 3. Message Store (`stores/message.js`)
**Responsibility**: Messages, tool call lifecycle, orphaned tool detection

**State**:
- `messagesBySession` (Map): Messages per session
- `toolCallsBySession` (Map): Tool calls with full lifecycle tracking
- `toolSignatureToId` (Map): Tool identification for permission matching
- `permissionToToolMap` (Map): Permission request to tool mapping
- `orphanedToolUses` (Map): Tools marked as orphaned

**Key Actions**:
- `loadMessages()`: Tail-first window load (`{window: 'tail'}`) with orphaned detection
- `addMessage()`, `addToolCall()`, `updateToolCall()`
- `handleToolUse()`, `handlePermissionRequest()`, `handlePermissionResponse()`, `handleToolResult()`
- `toggleToolExpansion()`: Collapse/expand tool cards
- Orphaned tool detection: session restart, interrupt, termination

### 4. Polling Store (`stores/polling.js`)
**Responsibility**: HTTP long-polling (one multiplexed stream carrying UI + every subscribed session), outbound message dispatch

**State** (Epic #1990 stage 5c: one shared `StreamConnection` state machine for the whole
multiplexed transport — states `idle | connecting | connected | resyncing | backoff |
unreachable | archived`, liveness derived only from poll responses/fetch outcomes, no
wall-clock staleness timers):
- `uiState`/`uiRetryCount`/`uiBackendStatus` and `sessionState`/`sessionRetryCount`/
  `sessionBackendStatus`: same underlying shared connection, exposed under both names for
  API-shape compatibility (`sessionState` additionally reflects an independent per-view
  archived flag `conn` itself can never produce or revert)
- `sessionHasEverConnected`: per-session now (not per-connection) — true once the CURRENT
  session's own subscription entry has received at least one successful poll response
- A `subscriptions` Map (sessionId -> `{cursor, hasEverSeenResponse}`), LRU-bounded to
  `MAX_SUBSCRIBED_SESSIONS` (5: current + 4 recently-viewed) — every entry is ACTIVELY
  polled (not just cached), so a recently-viewed-but-not-current session keeps receiving
  live events the whole time it's subscribed, replacing the old passive `sessionCursors` cache

**Key Actions**:
- `startUIPolling()`: starts the single shared long-poll loop against `POST /api/poll`,
  carrying the UI stream plus the current subscription set in one request body
- `connectSession(sessionId)`: subscribes a session (adds to the LRU, seeds its cursor,
  starts the shared loop if not already running)
- `sendMessage()`: POST to `/api/sessions/{id}/messages`
- `sendPermissionResponse()`, `interruptSession()`: REST calls
- Exponential backoff on error (up to 30 seconds), page-visibility pause/resume

### 5. Legion Store (`stores/legion.js`)
**Responsibility**: Multi-agent data (comms, minions)

**State**:
- `commsByLegion` (Map): Timeline communications per legion
- `minionsByLegion` (Map): Minions per legion

**Key Actions**:
- `loadTimeline()`: Paginated comm loading (100/page)
- `addComm()`: Real-time comm from WebSocket
- `sendComm()`: User sends comm to minion
- `createMinion()`

### 6. UI Store (`stores/ui.js`)
**Responsibility**: UI state (sidebar, modals, scroll, responsive)

**State**:
- `sidebarCollapsed`, `sidebarWidth`: Mobile-first sidebar
- `windowWidth`, `isMobile`: Responsive breakpoints
- `autoScrollEnabled`: Toggle message auto-scroll
- `activeModal`, `modalData`: Current modal

**Key Actions**:
- `toggleSidebar()`, `setSidebarWidth()`, `setAutoScroll()`
- `showModal()`, `hideModal()`, `showLoading()`, `hideLoading()`

### 7. Queue Store (`stores/queue.js`)
**Responsibility**: Per-session message queue state, pause/resume, item lifecycle

### 8. Schedule Store (`stores/schedule.js`)
**Responsibility**: Per-legion cron schedules, execution history, real-time updates

### 9. Resource Store (`stores/resource.js`)
**Responsibility**: Per-session resources (images/files), gallery state, full view modal, text content cache

### 10. Diff Store (`stores/diff.js`)
**Responsibility**: Per-session git diff data, view modes (total/commits), per-file diff cache

### 11. Task Store (`stores/task.js`)
**Responsibility**: Per-session SDK task tracking (TaskCreate/Update/List/Get tool integration)

### 12. MCP Store (`stores/mcp.js`)
**Responsibility**: Active MCP server state per session

### 13. MCP Config Store (`stores/mcpConfig.js`)
**Responsibility**: MCP server configuration CRUD (STDIO/SSE/HTTP, OAuth 2.1)

## Vue Components

For component documentation, see [frontend/CLAUDE.md](./frontend/CLAUDE.md#component-organization).

## Naming Conventions

- **camelCase**: Variables, functions, computed properties
- **PascalCase**: Component names
- **kebab-case**: Component file names

# Backend Architecture - Two Processes (Frontend API + Backend)

**Issue #498**: what used to be one process is now two. The **Frontend API**
(`src/`, `main.py`) serves the browser, authenticates it, and relays every
domain request — it holds zero session-execution code and zero domain state.
The **Backend** (`backend/`, `backend/main.py`) is the actual control plane:
SessionCoordinator, ClaudeSDK, Legion, and everything else that used to live
directly in the old unified `src/`. `shared/` holds the handful of
zero-SDK-dependency utilities both tiers import (`event_queue.py`,
`logging_config.py`, `exception_handlers.py`). A static test
(`src/tests/test_import_boundary.py`) enforces that `src/` can never import
from `backend/` — this is a structural guarantee, not a convention.

Single-user self-hosted use (the default) auto-starts Backend as a child
process of Frontend on an OS-assigned free port with a freshly generated
credential (`src/backend_supervisor.py`) — no manual configuration required.
`--remote-backend-url`/`--remote-backend-token` point Frontend at a
manually-run or genuinely remote Backend instead.

## System Architecture Overview

```
┌─────────────────────────────────────────────────────────────────────┐
│                       Browser (Vue 3 Frontend)                       │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐             │
│  │ Pinia Stores │  │ Components   │  │ Vue Router   │             │
│  │ (13 stores)  │  │  (99+ files) │  │  (routing)   │             │
│  └──────────────┘  └──────────────┘  └──────────────┘             │
└────────┬────────────────────┬────────────────────┬──────────────────┘
         │                    │                    │
         │ HTTP long-polling + REST API (browser token auth)         │
         │                    │                    │
┌────────▼────────────────────▼────────────────────▼──────────────────┐
│              Frontend API (src/web_server.py, main.py)               │
│  Static SPA serving · browser AuthMiddleware · zero domain state     │
│  ┌──────────────────┐ ┌──────────────────┐ ┌───────────────────┐   │
│  │ Generic relay     │ │ poll_relay.py     │ │ backend_supervisor │   │
│  │ (src/routers/     │ │ (fans Backend's   │ │ .py (auto-start,   │   │
│  │  relay.py)         │ │  poll streams out │ │  readiness gate,   │   │
│  │                    │ │  to local queues) │ │  crash/restart)    │   │
│  └──────────────────┘ └──────────────────┘ └───────────────────┘   │
└────────┬─────────────────────────────────────────────────────────────┘
         │ backend-scoped bearer token (never the browser's own token)
┌────────▼─────────────────────────────────────────────────────────────┐
│               Backend (backend/web_server.py, backend/main.py)       │
│  Own AuthMiddleware · own /health + /ready · single-tenant control   │
│  plane — "the actual meat of the platform"                           │
│  ┌────────────────────────────────────────────────────────────────┐ │
│  │                    SessionCoordinator                           │ │
│  │  ┌────────────┐  ┌────────────┐  ┌───────────────────────┐   │ │
│  │  │SessionMgr  │  │ProjectMgr  │  │  ClaudeSDK            │   │ │
│  │  │(state)     │  │(hierarchy) │  │  (SDK wrapper)        │   │ │
│  │  └────────────┘  └────────────┘  └───────────────────────┘   │ │
│  └────────────────────────────────────────────────────────────────┘ │
│  ┌────────────────────────────────────────────────────────────────┐ │
│  │                    LegionSystem (Multi-Agent)                   │ │
│  │  ┌─────────────┐  ┌──────────┐  ┌────────────────────────┐   │ │
│  │  │ Legion      │  │Overseer  │  │  CommRouter            │   │ │
│  │  │ Coordinator │  │Control   │  │  (minion comms)        │   │ │
│  │  └─────────────┘  └──────────┘  └────────────────────────┘   │ │
│  │  ┌──────────────────────────────────────────────────────┐     │ │
│  │  │  MemoryManager (distillation, reinforcement)         │     │ │
│  │  └──────────────────────────────────────────────────────┘     │ │
│  └────────────────────────────────────────────────────────────────┘ │
└────────┬─────────────────────────────────────────────────────────────┘
         │ query() API
┌────────▼─────────────────────────────────────────────────────────────┐
│                   Claude Agent SDK (External Package)                 │
│              Streaming conversations, tool execution                  │
└───────────────────────────────────────────────────────────────────────┘
```

## Frontend API File Organization (`src/`, `shared/`)

### Entry Point
- **`main.py`**: Arg parsing, logging config, resolves Backend connection
  (manual `--remote-backend-url`/`--remote-backend-token`, or auto-start via
  `BackendSupervisor`), uvicorn server start

### `src/web_server.py` - **Frontend Shell**
**Main Class**: `ClaudeWebUI`

**Responsibilities**:
- Static SPA serving, browser-facing `AuthMiddleware` (issue #728)
- Owns `backend_client` (httpx relay wrapper), `poll_relay` (background
  long-poll fan-out), optionally `backend_supervisor` (auto-start lifecycle)
- Dynamic OAuth callback path mirroring for shared MCP servers
  (`resync_oauth_callback_paths()` — Backend usually isn't independently
  publicly reachable, so custom callback paths relay through Frontend)
- **Zero session-execution code.** No SessionCoordinator, no domain state.

### `src/routers/` - **Frontend-Side Routes Only**
- **`core.py`**: `/`, `/health`, `/ready`, `/api/auth/check`
- **`poll.py`**: `POST /api/poll` — one multiplexed request carrying the UI
  stream plus a subscription set of session streams; reads LOCAL EventQueues
  populated by `poll_relay.py`, not direct coordinator callbacks. Also the
  one-shot `GET /api/poll/cursor`/`GET /api/poll/session/{id}/cursor`
  bootstrap endpoints (not long-polling, not part of epic #1990's removal)
- **`config.py`**: `/api/config` — merged read (local `networking`/
  `backend_connection` + relayed Backend sections) / split write
- **`system.py`**: `POST /api/system/restart` only — pulls/switches Frontend's
  own repo and re-execs Frontend itself; in embedded mode also stops the
  current Backend child first so re-exec's normal startup auto-starts a fresh
  one from the same, already-pulled code (remote mode leaves Backend alone
  entirely). Backend's other `/api/system/*` routes (git-status, git-branches,
  git-commits, docker-status) stay relayed unchanged — in embedded mode
  they're the same repo either way. A blind relay of `restart` here (the
  behavior inherited by simply relocating the old unified router into
  `backend/routers/` in Phase 1) restarted Backend only, silently leaving
  Frontend running stale code forever — found in manual post-merge testing.
- **`relay.py`**: generic catch-all reverse-proxy for everything else under
  `/api/*`, plus the default `/oauth/callback` path. Registered last so the
  routers above take priority.

### `src/backend_client.py`, `src/backend_supervisor.py`, `src/poll_relay.py`, `src/frontend_config.py`
- **`backend_client.py`**: httpx wrapper — generic relay, JSON convenience
  methods, `/health`+`/ready` checks. Injects the backend-scoped token, never
  the browser's own.
- **`backend_supervisor.py`**: owns the auto-started local Backend subprocess
  — OS-assigned port, fresh token, readiness gating, crash/restart with
  backoff (capped, then marks degraded), clean SIGTERM-then-SIGKILL shutdown.
- **`poll_relay.py`**: one consolidated background long-poll task carrying a
  dynamic subscription set (UI plus every recently-active session) against
  Backend's own multiplexed `POST /api/poll`, fanning results into local
  `EventQueue`s.
- **`frontend_config.py`**: Frontend's own `networking`/`backend_connection`
  config sections — reads/writes only its own keys in the shared
  `~/.config/cc_webui/config.json`, leaving Backend's sections untouched.

### `shared/` - **Used By Both Tiers**
- **`event_queue.py`**: `EventQueue` — cursor-based async event buffer
- **`logging_config.py`**: category-based debug logging setup
- **`exception_handlers.py`**: `handle_exceptions` decorator for route handlers

## Backend File Organization (`backend/`)

### Entry Point
- **`backend/main.py`**: Arg parsing (own token, own debug flags), logging
  config, `configure_webui_base_url()` (Docker/LiteLLM sidecar callback
  advertising — issue #498 Phase 4), uvicorn server start. Independently
  runnable (`python -m backend.main`) for manual/remote deployment.

### `backend/web_server.py` - **Backend Control-Plane Application**
**Main Class**: `BackendApp`

**Responsibilities**:
- Owns `SessionCoordinator` and every session-execution/control-plane manager
- Own `AuthMiddleware` validating the backend-scoped bearer token
- Own `/health` (liveness) + `/ready` (readiness — true once
  `SessionCoordinator` and its managers finish constructing)
- Own `POST /api/poll` (`backend/routers/poll.py`) — the real EventQueues
  SessionCoordinator writes to, served through one multiplexed endpoint
- Own `/api/config` (`backend/routers/config.py`) — every AppConfig section
  except `networking`/`backend_connection`
- `/api/internal/oauth-callback-paths` — exposes the dynamic custom-OAuth-
  callback-path registry so Frontend can mirror it
- Permission callback creation with asyncio.Future for async approval
- Session state change broadcasting

#### `backend/session_coordinator.py` (~5700 lines) - **Central Orchestrator**
**Main Class**: `SessionCoordinator`

**Responsibilities**:
- Ties together SessionManager, ProjectManager, ClaudeSDK, DataStorage, MessageProcessor
- Manages active SDK instances per session
- Handles ExitPlanMode detection and auto-reset
- Permission update tracking
- Tool use tracking for orphaned detection

**Key Methods** (line numbers drift often — use `grep -n "async def "` for current locations):
- `create_session()`: Session + storage + SDK initialization
- `start_session()`: Start/resume SDK, send client_launched message
- `send_message()`: Queue message to SDK, update processing state
- `interrupt_session()`: Stop active SDK processing
- `set_permission_mode()`: Runtime permission mode changes
- `create_ephemeral_session()`: Scheduled/ephemeral session creation (bundles
  a `SessionConfig` — a #498-era bug had this passing flat kwargs instead,
  fixed with regression tests, see git history)
- `_create_message_callback()`: Process SDK messages, detect completion

#### `backend/session_manager.py` - **Session Lifecycle & State**
**Main Classes**: `SessionState` (enum), `SessionInfo` (dataclass), `SessionManager`

**SessionState Values**:
- `CREATED`, `STARTING`, `ACTIVE`, `PAUSED`, `TERMINATING`, `TERMINATED`, `ERROR`

**SessionInfo Fields** (Extended for Legion):
- Standard: `session_id`, `state`, `working_directory`, `current_permission_mode`, `tools`, `model`, `name`, `order`
- Legion: `role`, `is_overseer`, `parent_overseer_id`, `child_minion_ids`, `capabilities`, `initialization_context`

**Key Methods**:
- `create_session()`: Create directory, persist state.json
- `start_session()`, `pause_session()`, `terminate_session()`: State transitions
- `update_processing_state()`: Track active processing
- `update_permission_mode()`: Runtime mode changes

#### `backend/project_manager.py` - **Project Hierarchy & Organization**
**Main Classes**: `ProjectInfo` (dataclass), `ProjectManager`

**ProjectInfo Fields** (Extended for Legion):
- Standard: `project_id`, `name`, `working_directory`, `session_ids`, `is_expanded`, `order`
- Legion: `is_multi_agent`, `minion_ids`, `max_concurrent_minions`, `active_minion_count`

**Key Methods**:
- `create_project()`: Create with order shifting
- `add_session_to_project()`, `remove_session_from_project()`
- `reorder_projects()`, `reorder_project_sessions()`

#### `backend/claude_sdk.py` - **SDK Wrapper & Message Queue**
**Main Class**: `ClaudeSDK`

**Responsibilities**:
- Wraps Claude Agent SDK with async queue
- Manages conversation loop
- Handles streaming responses
- MCP server integration for Legion tools

**Key Components**:
- `_message_queue`: Async queue for user messages
- `_conversation_task`: Background processing loop
- `_sdk_client`: ClaudeSDKClient instance
- `_mcp_server`: Optional MCP server for Legion tools

**Key Methods**:
- `start()`: Initialize SDK client, start conversation loop
- `send_message()`: Enqueue message
- `interrupt_session()`: Set interrupt flag
- `set_permission_mode()`: Send mode change to SDK
- `_conversation_loop()`: Process queue, stream responses

#### `backend/message_parser.py` - **Message Normalization**
**Main Classes**: `MessageType` (enum), `ParsedMessage` (dataclass), `MessageProcessor`

**Responsibilities**:
- Convert between SDK objects, storage format, and event-queue format
- Unified processing for consistency

**Handlers**: `SystemMessageHandler`, `AssistantMessageHandler`, `UserMessageHandler`, `ResultMessageHandler`, `PermissionRequestHandler`, `PermissionResponseHandler`

**MessageProcessor Methods**:
- `process_message()`: Raw SDK message → ParsedMessage, consulted for its re-derived
  `ParsedMessage` by `SessionCoordinator._compute_display_metadata_for_storage()` and
  `_create_message_callback()` (latest-message tracking, permission-mode detection, the
  Task registry feed, unread-state, analytics)

#### `backend/data_storage.py` - **Persistent Storage**
**Main Class**: `DataStorageManager`

**Files Managed**:
- `messages.jsonl`: Append-only message log
- `state.json`: Session metadata (managed by SessionManager)

**Key Methods**:
- `append_message()`, `read_messages()`, `get_message_count()`, `cleanup()`

#### Additional Backend Modules (`backend/`)

- **`application_service.py`**: Top-level service facade used by `web_server.py`
- **`config_manager.py`**: `~/.config/cc_webui/config.json` read/write —
  every `AppConfig` section except `networking`/`backend_connection`
  (Frontend-owned, see `src/frontend_config.py`). `save_config()` merges
  into the existing file rather than overwriting it, so it doesn't clobber
  Frontend-owned keys it doesn't know about.
- **`docker_utils.py`**: Docker image/mount configuration helpers for per-session isolation
- **`file_upload.py`**: Multipart file upload handling and session attachment storage
- **`history_distiller.py`**: Session history summarization for archival context continuity
- **`history_search.py`** / **`search_scan.py`**: Whole-history substring search (issue #2030 stage 3): `history_search.py` holds the query matcher / `findMatches`-parity matching / search cursors, `FileMessageHistoryReader.search` the backward scan (behind the reader seam), `search_scan.py` the separate search pool with single-flight, per-(session, client_id) supersede, a per-session flight cap, disconnect cancel and waiter cap (routes `GET .../search`)
- **`message_history_reader.py`**: the `MessageHistoryReader` seam over `messages.jsonl` — `read_tail`/`read_before` (stage 1) plus stage 3 PR 3A `read_around`/`read_after`/`resolve_message_id` (`GET .../messages?around=|around_id=|after=`; `resolve_message_id` is the one O(file) step and runs on the cold-scan pool under kind `resolve:*`, see `SessionQuery.resolve_message_id`; the reader docstring has the DB implementation sketch)
- **`legion_system.py`**: Top-level Legion system wiring (coordinator + overseer + comm router)
- **`mcp_config_manager.py`**: Per-session MCP server configuration persistence (STDIO/SSE/HTTP, OAuth)
- **`mock_sdk.py`**: `MockClaudeSDK` — fixture replay for testing without live SDK calls
- **`oauth_manager.py`**: OAuth 2.1 token acquisition and storage
- **`oauth_refresh_manager.py`**: Background OAuth token refresh loop
- **`permission_service.py`**: Permission evaluation and decision routing
- **`session_config.py`**: Session configuration dataclass combining all per-session options;
  also home of `validate_and_normalize_working_directory()` (relocated here from the
  old unified `web_server.py`, since its only real callers are backend-side)
- **`task_utils.py`**: SDK task reconstruction helpers used by `task.js` store sync
- **`template_variables.py`**: Template variable substitution (e.g., `{{session_id}}`)
- **`timestamp_utils.py`**: Consistent timestamp parsing/formatting across storage and API

## Legion Multi-Agent System

### Legion Components (`backend/legion/`)

#### `backend/legion/legion_coordinator.py` - **Legion Lifecycle Management**
**Main Class**: `LegionCoordinator`

**Responsibilities**:
- Legion creation and deletion
- Fleet control (halt all, resume all, emergency halt)
- Central capability registry (MVP: keyword search)

#### `backend/legion/overseer_controller.py` - **Minion Management**
**Main Class**: `OverseerController`

**Responsibilities**:
- Minion lifecycle: create_minion_for_user(), spawn_minion(), dispose_minion()
- Enforce parent authority (only parent can dispose children)
- Memory transfer on disposal
- Capability registration

#### `backend/legion/comm_router.py` - **Inter-Agent Communication**
**Main Class**: `CommRouter`

**Responsibilities**:
- Convert between Comms and SDK Messages
- Route Comms to minions or user
- Handle interrupt priorities (HALT, PIVOT)
- Broadcast persisted Comms to WebSocket/UI notification/audit writer
- Parse and validate #tag references

#### `backend/legion/memory_manager.py` - **Memory & Learning** (Planned)
**Main Class**: `MemoryManager`

**Responsibilities** (Future):
- Distill task completions into structured memories
- Reinforce memories based on outcome feedback
- Promote high-quality memories to long-term
- Transfer knowledge between minions
- Support minion forking with memory copy

#### `backend/legion/legion_mcp_tools.py` - **MCP Tools for Minions**
**Main Class**: `LegionMCPTools`

**Tools Provided**:
- **Communication**: `send_comm`
- **Lifecycle**: `spawn_minion`, `dispose_minion`
- **Discovery**: `list_minions`, `get_minion_info`, `search_capability`

**Integration**: Single instance per legion, attached to all minion SDK sessions

### Legion Data Models (`backend/models/legion_models.py`)

**Core Entities**:
- `Comm`: High-level message with routing info
- `CommType` enum: TASK, QUESTION, REPORT, INFO, HALT, PIVOT, THOUGHT, SPAWN, DISPOSE, SYSTEM
- `MemoryEntry`, `MinionMemory`: Knowledge management (future)

## Additional Backend Systems

### Queue System (`backend/queue_manager.py`, `backend/queue_processor.py`)

FIFO message queue with JSONL persistence for timed/sequential message delivery.

- **QueueManager**: State management with `QueueItem` dataclass (queue_id, session_id, content, reset_session, status, position). Storage via `queue.jsonl` with event replay on startup.
- **QueueProcessor**: Background asyncio task delivering queued messages with timing guards (`min_wait_seconds=10`, `min_idle_seconds=10`). Auto-starts sessions, handles pausing, polls `is_processing` without timeout.

### Cron Scheduler (`backend/legion/scheduler_service.py`)

Background service evaluating cron schedules every 30 seconds.

- **SchedulerService**: Creates/manages `Schedule` objects with croniter evaluation. Enqueues prompts via SessionCoordinator when due. Records `ScheduleExecution` history to JSONL. Auto-cancels on minion disposal.
- **Models**: `Schedule` (cron, next_run, status, failure tracking), `ScheduleExecution` (execution record), `ScheduleStatus` (ACTIVE/PAUSED/CANCELLED)

### Archive Manager (`backend/legion/archive_manager.py`)

Timestamped archival of minion session data before disposal.

- **ArchiveManager**: Copies messages.jsonl, state.json, and disposal metadata to `data/archives/minions/{minion_id}/{timestamp}/`. Returns `ArchiveResult` with archive path and file count.

### Permission Resolver (`backend/permission_resolver.py`)

Multi-source permission merge for effective permission preview.

- **`resolve_effective_permissions()`**: Parses permissions from user/project/local settings files and session-level allowed_tools. Returns list of `{permission, sources}` with source tracking.

### Resource MCP Tools (`backend/mcp/resource_mcp_tools.py`)

Session-scoped MCP server for agent resource display in the task panel.

- **ResourceMCPTools**: Creates per-session MCP servers with `register_resource` and `register_image` (deprecated alias) tools. Validates file path and size (10MB max, 100 per session); no extension allowlist (#2536). Broadcasts `resource_registered` via WebSocket.

### Template Manager (`backend/template_manager.py`)

File-based minion template CRUD with slug naming.

- **TemplateManager**: Stores templates as JSON+MD file pairs in `data/templates/`. Supports slug-based filenames for human readability. Seeds default templates from `backend/default_templates/`. Migrates legacy UUID filenames on load.

### Skill Manager (`backend/skill_manager.py`)

Global skill deployment and symlink management.

- **SkillManager**: Syncs skills from `backend/default_skills/` to `~/.cc_webui/skills/`, creates symlinks in `~/.claude/skills/`. Detects conflicts with user files. Returns (added, updated, removed) counts.

## Data Directory Structure

Both tiers share one `data/` tree (same `--data-dir` value passed through to
an auto-started Backend by `backend_supervisor.py`). Frontend itself stores
no domain data — only its own logs.

```
data/
├── logs/                           # Frontend API's own logs
│   ├── coordinator.log             # (legacy name — pre-#498 unified process)
│   ├── error.log                   # All errors
│   ├── parser.log                  # Message parsing
│   ├── sdk_debug.log               # SDK integration
│   ├── storage.log                 # File operations
│   ├── polling.log                 # Poll transport signal logging
│   ├── frontend.log                # Raw combined capture of Frontend's own stdout/stderr
│   │                                # (bypass content + supervisor lifecycle events), rotated;
│   │                                # installed by src/frontend_log_tee.py (issue #2027)
│   └── backend/                    # Backend subprocess's own logs (issue #498)
│       └── backend.log             # Backend's stdout/stderr, piped and rotated by
│                                    # backend_supervisor.py (issue #2027)
│
├── projects/{uuid}/                # One folder per project
│   └── state.json                  # ProjectInfo serialized
│
├── sessions/{uuid}/                # One folder per session
│   ├── state.json                  # SessionInfo serialized
│   ├── messages.jsonl              # Append-only message log
│   ├── queue.jsonl                 # Message queue event log
│   └── resources/                  # Registered resources (images/files)
│
├── templates/                      # Minion templates (JSON + MD pairs)
│   ├── {slug}.json                 # Template configuration
│   └── {slug}.md                   # Template system prompt
│
├── archives/                       # Archived minion data (post-disposal)
│   └── minions/{minion_id}/{ts}/   # Timestamped snapshots
│
└── legions/{uuid}/                 # One folder per legion (multi-agent project)
    ├── schedules.json              # Cron schedule definitions
    ├── schedule_history.jsonl      # Schedule execution log
    └── minions/{minion_id}/
        ├── minion_state.json
        ├── session_messages.jsonl  # SDK messages
        ├── short_term_memory.json  # (Future)
        └── long_term_memory.json   # (Future)
```

**Issue #2027**: `backend.log` and `frontend.log` are both size-capped and
backup-bounded (`shared/raw_log_rotator.py::RotatingRawLogWriter` — the
`RotatingFileHandler` equivalent for raw byte streams, not Python
`LogRecord`s), so neither grows unbounded the way `backend.log` used to.
Category log files (`sdk_debug.log`, `storage.log`, etc.) no longer echo
their own DEBUG/INFO content to the console/combined logs — only ERROR+
still reaches both the console and `error.log` for every category, exactly
as before. `src.backend_supervisor`'s own lifecycle logs (spawn, unexpected
exit with code/signal, restart scheduled, degraded, stopped) reach the
console unconditionally, independent of any `--debug-*` flag, and are
therefore captured into `frontend.log` by the tee.

## API Endpoint Reference

For the complete endpoint reference with request/response details, see [.claude/API_REFERENCE.md](./.claude/API_REFERENCE.md).

**Summary**: 50+ REST endpoints across 10 domains (projects, sessions, files, resources, diffs, queue, legion, schedules, templates, system), owned by `backend/routers/` and reached through Frontend's generic relay (`src/routers/relay.py`) — plus `core.py`/`poll.py`/`config.py`/`system.py`'s handful of Frontend-side routes. One multiplexed HTTP long-polling endpoint (`POST /api/poll`) exists on **both** tiers post-#498/epic #1990 stage 5c — Backend's is the real one SessionCoordinator writes to; Frontend's reads from local EventQueues kept in sync by `poll_relay.py`. The browser only ever talks to Frontend's copy.

## Message Flow Architecture

### SDK Message → Storage → Poll-Relay → Long-Poll Event Flow

```
1. ClaudeSDK (backend/) receives message from claude_agent_sdk
   ↓
2. ClaudeSDK builds the one canonical MessageRecord via MessageRecord.from_sdk_message()
   (issue #2084 stage 3-B) — reused as-is for both the storage write and the live callback,
   no separate MessageProcessor.process_message()/prepare_for_storage() conversion step
   ↓
3. display_hook (SessionCoordinator._compute_display_metadata_for_storage) computes display
   metadata once and stamps it onto the record before it's persisted or delivered
   ↓
4. SessionCoordinator stores record.to_dict() via DataStorageManager.append_message()
   └─ Writes to messages.jsonl
   ↓
5. ClaudeSDK invokes message_callback with that same record.to_dict() — in production this
   is SessionCoordinator._create_message_callback (backend/session_coordinator.py:4747), the
   method actually registered as ClaudeSDK's message_callback. BackendApp._create_message_callback
   (backend/web_server.py:833) is a separate, differently-behaving method: it's registered as a
   downstream subscriber callback that SessionCoordinator's own callback forwards to, not the
   primary SDK callback itself.
   ↓
6. SessionCoordinator pushes event to session EventQueue (Backend's own, real one)
   └─ EventQueue.put() wakes any waiting poll request — served by
      backend/routers/poll.py
   ↓
7. Frontend's poll_relay.py background task (long-polling Backend's poll
   endpoint) receives the event, re-appends it to Frontend's LOCAL EventQueue
   ↓
8. Frontend's own poll.py (src/routers/poll.py) serves it from that local
   queue to the browser's long-poll request — nested under this session's
   entry in the multiplexed response's {events, next_cursor, ...} per-stream
   shape (epic #1990 stage 5c), same per-stream fields as before the #498 split
   ↓
9. Frontend poll loop (browser) receives it, updates Pinia stores reactively
```

### User Message → SDK Flow

```
1. User types in frontend, clicks Send
   ↓
2. Frontend POST /api/sessions/{id}/messages {message: "..."}
   ↓
3. src/routers/relay.py's generic catch-all forwards method/path/query/body/
   headers (browser token stripped, backend-scoped token injected) to Backend
   ↓
4. backend/routers/sessions.py REST handler receives the relayed request
   ↓
5. Calls SessionCoordinator.send_message(session_id, content)
   ↓
6. SessionCoordinator marks session.is_processing = True
   ↓
7. ClaudeSDK.send_message() enqueues to _message_queue
   ↓
8. ClaudeSDK._conversation_loop() picks up from queue
   ↓
9. Sends to claude_agent_sdk via query(prompt=message)
   ↓
10. SDK streams back responses (loop back to SDK Message flow above)
   ↓
11. On ResultMessage, SessionCoordinator sets is_processing = False
```

### Permission Flow

```
1. SDK needs permission for tool (e.g., Edit, Write) — inside Backend
   ↓
2. SDK calls permission_callback() from backend/web_server.py
   ↓
3. backend/web_server.py stores permission request message (with suggestions if any)
   ↓
4. backend/web_server.py pushes permission_request event to session EventQueue
   ↓
5. Frontend's poll_relay.py picks it up (same relay chain as any other event) and
   fans it into Frontend's local queue; browser's poll loop displays the
   permission modal with suggestions
   ↓
6. User clicks Allow/Deny (optionally applies suggestions)
   ↓
7. Frontend POST /api/sessions/{id}/permission/{request_id} — relayed via
   src/routers/relay.py (this route lives in backend/routers/session_runtime.py
   now, relocated from the old unified core.py since it acts on backend-owned
   state: PermissionService.pending_permissions)
   ↓
8. backend/web_server.py resolves asyncio.Future with user's decision
   ↓
9. Permission callback returns {behavior: "allow"/"deny", updated_permissions: [...]}
   ↓
10. SDK receives response and continues/aborts tool execution
```

## Common Development Scenarios

### Finding Where Functionality Lives

**Problem**: Need to change how Edit tool is displayed
→ **Solution**: `frontend/src/components/messages/tools/EditToolHandler.vue`

**Problem**: Session not starting, need to debug SDK initialization
→ **Solution**: `backend/session_coordinator.py`'s `start_session()` + enable `--debug-sdk` on Backend

**Problem**: Long-poll events not arriving
→ **Solution**: Check `backend/routers/poll.py` (the real EventQueues) and
`src/poll_relay.py` (the fan-out mechanism) and `src/routers/poll.py` (what the
browser actually talks to); enable `--debug-polling`

**Problem**: Messages not persisting
→ **Solution**: `backend/data_storage.py`'s `append_message()` + enable `--debug-storage` on Backend

**Problem**: Permission callback not triggering
→ **Solution**: `backend/web_server.py`'s `_create_permission_callback()` + enable `--debug-permissions` on Backend

**Problem**: Add new REST endpoint
→ **Solution**: Add route in the appropriate `backend/routers/*.py` file, register it
in `backend/routers/__init__.py`'s `register_all()`. Frontend's generic relay
(`src/routers/relay.py`) picks it up automatically — no Frontend-side change needed
unless the route needs special-casing (like `/api/config` or the poll endpoints).

**Problem**: Frontend<->Backend relay not working
→ **Solution**: Check `src/backend_client.py` (the relay client), confirm Backend
is actually reachable (`curl <backend_url>/health`), check
`src/backend_supervisor.py`'s logs (`data/logs/backend/backend.log`) if auto-started

**Problem**: Add new Vue component
→ **Solution**: Create `.vue` file, register in parent component or router

**Problem**: Add new tool handler
→ **Solution**: See TOOL_HANDLERS.md for Vue 3 component creation guide

### Understanding State Management

**Session States** (`SessionState` enum):
- `CREATED`: Session exists but SDK not started
- `STARTING`: Transitioning to active
- `ACTIVE`: SDK running, can send/receive messages
- `PAUSED`: Awaiting user input (permissions)
- `TERMINATED`: SDK stopped cleanly
- `ERROR`: Startup or runtime failure (check `error_message` field)

**Processing State** (`is_processing` boolean):
- `True`: Session actively processing user input (disable send button)
- `False`: Session idle, ready for new input
- Automatically reset on `ResultMessage` or errors

**Permission Modes**:
- `default`: Prompt for everything not pre-approved in .claude/settings
- `acceptEdits`: Auto-approve Edit/Write/etc (permissive)
- `plan`: Planning mode (auto-resets to default after ExitPlanMode)
- `bypassPermissions`: No prompts at all

## Component Dependencies

```
main.py (Frontend API)
  └─ src/web_server.py (ClaudeWebUI)
      ├─ src/backend_client.py       — relay to Backend
      ├─ src/backend_supervisor.py   — auto-start Backend (if no --remote-backend-url)
      ├─ src/poll_relay.py           — fan Backend's poll streams into local queues
      ├─ src/frontend_config.py      — networking/backend_connection config sections
      └─ shared/ (logging_config.py, exception_handlers.py, event_queue.py)

backend/main.py (Backend)
  └─ backend/web_server.py (BackendApp)
      ├─ backend/session_coordinator.py
      │   ├─ backend/session_manager.py
      │   ├─ backend/project_manager.py
      │   ├─ backend/claude_sdk.py
      │   │   ├─ backend/data_storage.py
      │   │   ├─ backend/message_parser.py
      │   │   └─ shared/logging_config.py
      │   ├─ backend/data_storage.py
      │   ├─ backend/message_parser.py
      │   ├─ backend/queue_manager.py
      │   ├─ backend/queue_processor.py
      │   ├─ backend/template_manager.py
      │   ├─ backend/skill_manager.py
      │   ├─ backend/permission_resolver.py
      │   ├─ backend/mcp/resource_mcp_tools.py
      │   ├─ backend/legion/legion_coordinator.py (if multi-agent)
      │   │   ├─ backend/legion/overseer_controller.py
      │   │   ├─ backend/legion/comm_router.py
      │   │   ├─ backend/legion/memory_manager.py
      │   │   ├─ backend/legion/legion_mcp_tools.py
      │   │   ├─ backend/legion/scheduler_service.py
      │   │   └─ backend/legion/archive_manager.py
      │   └─ shared/logging_config.py
      ├─ backend/message_parser.py
      └─ shared/logging_config.py
```

## Testing & Development Patterns

### Standard Testing Configuration

**CRITICAL**: Always use port 8001 (Frontend API) for testing to avoid
conflicts with production on port 8000. Backend's port is allocated
dynamically — do not hardcode a second fixed port (see
`.claude/skills/custom-environment-setup/SKILL.md` for the full explanation
of why, tied to issue #1825).

```bash
# Test run — auto-starts Backend, no second port to manage
uv run python main.py --host 0.0.0.0 --debug-all --data-dir test_data --port 8001

# Production run
uv run python main.py --port 8000
```

### Process Management - REQUIRED PATTERN

**CRITICAL**: Always kill processes by PID, never by name. Killing the
Frontend API gracefully (SIGTERM, not `-9`) cascades to its auto-started
Backend child automatically (`src/backend_supervisor.py`'s shutdown
handling) — you should not need to separately find and kill Backend's PID
in the normal case. If you do need Backend's PID directly (e.g. after a
force-kill of Frontend), find it by process name since its port isn't
predictable: `ps aux | grep "backend.main" | grep -v grep`.

**Windows**:
```bash
# Find process
netstat -ano | findstr ":8001"

# Kill by PID
taskkill /PID <PID> /F
```

**Unix/Linux/macOS**:
```bash
# Find process
lsof -i :8001

# Kill by PID
kill <PID>
# or: kill -9 <PID>  — if you must, then also check for an orphaned Backend
# process (ps aux | grep backend.main) since -9 skips the graceful cascade
```

### Running Tests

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

```bash
# The PR gate (the only command a Builder runs before a PR)
uv run python scripts/test_gate.py --run

# Local owner-triggered full run (everything incl. slow groups + vitest, report in data/test_runs/)
uv run python scripts/test_gate.py --full --report

# Single files while developing (serial; add -n 4 --dist worksteal to parallelise)
uv run pytest backend/tests/test_session_manager.py -v
uv run pytest src/tests/test_backend_supervisor.py -v

# One named group, e.g. relay or history_load (see --list-groups)
uv run python scripts/test_gate.py --group relay
```

Plain `uv run pytest` still deselects `slow` and `regenerate_fixture` tests via `addopts`. Parallel runs
need isolated tests: use `tmp_path` instead of cwd-relative or shared directories, and do not install
`sys.modules` stubs that outlive the test (`backend/tests/proxy_addon_support.py` has the shared
mitmproxy ctx stub). `TEST_DIST=load` overrides the distribution mode if a new order dependence appears.

**Marking a test `@pytest.mark.slow`**: do this when a test boots a real
subprocess (`subprocess.Popen`/`asyncio.create_subprocess_exec` spawning a
`backend.main`/`src` entrypoint or an equivalent real process), or deliberately
simulates a multi-second timeout/retry/hang path — **and** real
`pytest --durations=0` data shows it at roughly 3s or more. Name alone is not
sufficient justification: several suggestively-named files (e.g.
`test_docker_utils_ssh.py`, `test_ssh_key_secret.py`,
`test_issue_1825_litellm_port.py`, `test_issue_1789_oauth_custom_callback.py`)
were measured at under 1.5s and are correctly left unmarked — confirm with real
numbers before adding the marker, then add the test to a slow group in `scripts/test_groups.toml`.

### Frontend Development

```bash
# Terminal 1: Frontend API (auto-starts Backend as a child process)
uv run python main.py --host 0.0.0.0 --port 8001 --debug-all

# Terminal 2: Frontend dev server
cd frontend
VITE_BACKEND_PORT=8001 npm run dev  # http://localhost:5173 — proxies to the Frontend API port, not Backend's
```

## Key Architectural Decisions

**Why SessionCoordinator?**
- Central orchestrator pattern prevents circular dependencies
- Single point of control for SDK lifecycle
- Coordinates state across multiple managers

**Why MessageProcessor?**
- SDK message format ≠ storage format ≠ WebSocket format
- Unified processing ensures consistency
- Handles backward compatibility as SDK evolves

**Why Separate Project and Session Managers?**
- Projects = lightweight grouping (working_directory + sessions)
- Sessions = heavy (SDK instances, message history, state)
- Enables multi-project session support (future)

**Why JSONL for messages?**
- Append-only is safe for concurrent access
- Line-by-line reading enables pagination
- Easy to repair if corruption occurs
- Human-readable for debugging

**Why asyncio.Future for permissions?**
- SDK permission callback is synchronous from its perspective
- HTTP long-polling response is asynchronous
- Future bridges sync callback ↔ async REST response

**Why Vue 3 + Pinia?**
- Reactive state management eliminates manual UI updates
- Component architecture improves maintainability
- Vue DevTools provides powerful debugging
- TypeScript support improves code quality
- Hot Module Replacement accelerates development

**Why MCP Tools for Legion?**
- Explicit intent (no ambiguity in minion actions)
- Structured parameters (type-safe, validated)
- Clear error feedback (minions can act on specific errors)
- Debuggable (tool calls visible in session messages)
- Self-documenting (tool descriptions teach minions usage)

**Why split Frontend API and Backend into two processes? (issue #498)**
- A prior attempt at this split (#498/#499, reverted) used an in-process
  LOCAL/REMOTE mode flag on one shared codebase — nothing physically prevented
  a code path from quietly reaching session-execution internals in "frontend
  mode," and gaps (config mutation, watchdog visibility, Legion topology) kept
  surfacing because partial correctness was shippable
- Import-enforced structural separation (`src/tests/test_import_boundary.py`)
  makes "zero in-process execution in the Frontend API" provable by
  construction instead of relying on code-review vigilance
- Single-user self-hosted use isn't a special case — it's the same relay
  mechanism with Backend auto-started locally instead of pointed at manually,
  so there's exactly one code path to get right, not two

## Future Enhancements

**Frontend**:
- Syntax highlighting for code blocks (highlight.js/Prism)
- Virtual scrolling for large message lists
- Advanced filtering and search
- Multi-user authentication
- Theme customization

**Backend**:
- PostgreSQL for multi-instance deployments
- Redis for session state caching
- Prometheus metrics exporter
- Rate limiting and abuse prevention
- Multi-user authorization

**Legion**:
- Memory distillation and reinforcement
- Knowledge transfer on disposal
- Minion forking for A/B testing
- Enhanced capability discovery

## Additional Resources

- **User Guide**: [run_guide.md](./run_guide.md) - Setup, usage, troubleshooting
- **Frontend Architecture**: [frontend/CLAUDE.md](./frontend/CLAUDE.md) - Vue 3 stores, components, composables
- **API Reference**: [.claude/API_REFERENCE.md](./.claude/API_REFERENCE.md) - All REST + long-polling endpoints
- **Tool Handlers**: [TOOL_HANDLERS.md](./TOOL_HANDLERS.md) - Vue 3 tool handler development
- **Legion Proposal**: [legion_proposal/LEGION_PROPOSAL.md](./legion_proposal/LEGION_PROPOSAL.md) - Multi-agent design
- **MCP Tools**: [legion_proposal/MCP_TOOLS_ARCHITECTURE.md](./legion_proposal/MCP_TOOLS_ARCHITECTURE.md) - Inter-agent communication
- **Development Plan**: [DEVELOPMENT_PLAN.md](./DEVELOPMENT_PLAN.md) - Project roadmap
- **Claude Agent SDK**: https://github.com/anthropics/claude-agent-sdk

## Summary

Claude WebUI is a **production-ready web interface** for Claude Agent SDK with:

**Single-Agent Features**:
- Real-time streaming conversations with rich tool visualization (22 tool handlers)
- Project/session hierarchy with drag-and-drop reordering
- Four permission modes with smart suggestions and permission preview
- Message queue with timed delivery and auto-start
- Resource gallery (images and files from agents)
- Git diff viewer with per-commit and aggregate views
- Orphaned tool detection and cleanup
- Persistent message storage (JSONL + JSON)
- Vue 3 + Pinia reactive UI (13 stores, 99+ components)
- Mobile-responsive design

**Multi-Agent Features (Legion)**:
- Minion creation and management with templates
- Inter-agent communication (structured Comms)
- Cron-based scheduling for recurring agent tasks
- Timeline view for observability
- MCP tools for explicit minion actions (send_comm, spawn/dispose, discovery)
- Sandbox mode for minions
- Session archival on disposal

**Developer Experience**:
- Comprehensive debugging tools (per-category logs)
- 50+ REST endpoints + HTTP long-polling event streams
- Extensible architecture (22 tool handlers, easy to add more)
- Hot Module Replacement for instant feedback
- Vue DevTools integration

---

**important-instruction-reminders**

Do what has been asked; nothing more, nothing less.
NEVER create files unless they're absolutely necessary for achieving your goal.
ALWAYS prefer editing an existing file to creating a new one.
NEVER proactively create documentation files (*.md) or README files. Only create documentation files if explicitly requested by the User.
ALWAYS remove temporary test files after debugging is complete.
