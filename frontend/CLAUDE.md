# Frontend Architecture — Vue 3 + Pinia + Vite

Agent-oriented guide to the Claude WebUI frontend. For backend architecture, see the root [CLAUDE.md](../CLAUDE.md). For tool handler development, see [TOOL_HANDLERS.md](../TOOL_HANDLERS.md).

## Quick Reference

| Metric | Value |
|--------|-------|
| Framework | Vue 3.4 + Composition API |
| State | Pinia 2.1 (23 stores) |
| Build | Vite 7.1 |
| Router | Vue Router 4 (hash history) |
| CSS | Bootstrap 5.3 + scoped component styles |
| Components | Organized by folder — see [Component Organization](#component-organization) |
| Composables | 17 |
| Utils | 17 |

## Directory Structure

```
frontend/
├── src/
│   ├── main.js                    # App entry: createApp, Pinia, Router
│   ├── App.vue                    # Root component
│   ├── router/index.js            # 20 routes (5 main + 15 settings/* routes)
│   ├── stores/                    # 23 Pinia stores
│   ├── composables/               # 17 reusable composition functions
│   ├── utils/                     # 17 utility modules
│   ├── components/
│   │   ├── analytics/              # Analytics dashboard: filters, time-series chart, summary cards
│   │   ├── audit/                  # Audit log view: stream/turns tabs, event rows
│   │   ├── common/                 # Shared building blocks: banners, buttons, full-screen viewers
│   │   ├── configuration/          # Session/app configuration tabs (MCP, features, providers, secrets)
│   │   ├── configuration/fields/   # Reusable field widgets consumed by FieldRenderer
│   │   ├── configuration/providers/ # LiteLLM provider config editor and status cards
│   │   ├── layout/                 # App chrome: project/agent navigation strip, header, right sidebar shell, modals
│   │   ├── legion/                 # Multi-agent minion tree and detail views
│   │   ├── messages/                # Message list and per-type message rendering
│   │   ├── messages/tools/          # Activity timeline: per-message tool-call nodes and detail
│   │   ├── project/                # Project overview and create/edit dialogs
│   │   ├── session/                 # Chat interface container and session dialogs
│   │   ├── settings/               # Settings editor shell (sidebar, toolbar, source markers)
│   │   ├── settings/sections/       # Per-area settings sections (General, Model, MCP, Isolation, etc.)
│   │   ├── statusbar/               # Session status and rate limit indicators
│   │   ├── tasks/                   # Right sidebar panels: tasks, diff, edit history, resources, queue
│   │   └── tools/                   # Per-tool-type rendering handlers — see TOOL_HANDLERS.md
│   └── assets/
│       ├── styles.css             # Global styles
│       ├── tool-theme.css         # Tool handler CSS variables
│       └── portfolio-theme.css    # Portfolio --pf-* tokens (the only literal-colour file for Portfolio)
├── vite.config.js                 # Dev server + proxy + build config
├── index.html                     # Entry point
└── package.json                   # Dependencies
```

## Routing

Hash-based routing (`createWebHashHistory`):

| Path | Component | Purpose |
|------|-----------|---------|
| `/` | `NoSessionSelected` | Landing page |
| `/project/:projectId` | `ProjectOverview` | Project management |
| `/portfolio` | `PortfolioView` | Portfolio page (issue #2428, P1 shell); scope via `?project=<id>`; full-width (right sidebar hidden through `isFullWidthRoute`) |
| `/session/:sessionId` | `SessionView` | Chat interface |
| `/session/:sessionId/archive/:archiveId` | `SessionView` | Archived session (read-only) |
| `/archive/agent/:agentId/:archiveId` | `SessionView` | Deleted agent archive (read-only) |

**Overview | Portfolio redirect (issue #2428, D-A).** `ui.viewMode` (`'overview' | 'portfolio'`, `localStorage['webui-view-mode']`, read synchronously at store creation because the router guard runs before App mounts) is switched by `layout/PortfolioViewSwitch.vue` in the header brand block (deliberately compact and quiet, beta-style: 22 px segments, 11 px font, 7 px padding, idle segment plain text, selected segment filled with `--pf-accent-btn`; the >= 32 px touch hit area comes from a transparent 32 px `::before` so it neither enlarges the visual nor shifts the header; `role=radiogroup`, arrow keys and the `!important` focus ring are kept). 360 px header: the title hides <= 575 px and padding/gaps tighten <= 480 px (3 px right-side gap, 6 px switch padding); there is no <= 400 px special case. `router.beforeEach` first checks `to.name === 'project' && viewMode === 'portfolio'` and re-navigates with `next({path: '/portfolio', query: {project}, replace: true})`; this covers EVERY `/project/<id>` navigation (pushes, router-links, bookmarks and typed hashes alike: while Portfolio is chosen a `#/project/X` bookmark lands on the Portfolio). The redirect precedes the settings dirty guard, which then evaluates the real `/portfolio` destination; the `from.name && to.path === from.path` query-only skip is untouched. `router.afterEach` sets the preference to `portfolio` whenever `/portfolio` is entered, so the switch never contradicts the page. `router/__tests__/portfolioRedirect.test.js` lists the five known `router.push` sites that target `/project/<id>` and fails when a new one appears. Switch navigation (D-B): Portfolio from `/project/X` -> `/portfolio?project=X`, from `/` -> `/portfolio`, other routes preference only; Overview from `/portfolio?project=X` -> `/project/X`, from bare `/portfolio` -> `/`, other routes preference only. `HeaderRow1` stores `route.fullPath` (not just the path) as `lastContentRoute` for `/portfolio` so the scope survives the Settings/Analytics/Audit toggles.

Any of the three session routes accepts `?msg=<message_id>` (issue #2030 stage 3 PR 3F): `MessageList.vue` lands on that message after the newest window loaded — scrolled to when loaded, otherwise ONE bounded `around_id` island through `historyBackfill.jumpAround` (slow link: one confirm naming the ~0.5 MB window) — aligns it to the top and pulses its row; the param stays in the URL (a refresh re-lands) until another navigation (`beginTurnJump`) drops it. An unknown / expired / hidden id shows the notice "Couldn't find that message in the history" (`historyBackfill.showNotice`, the overlay described under `useHistoryBackfill.js`) and drops the param. "Copy link to message" (`components/messages/CopyLinkButton.vue`, in the header line of user and assistant messages; `utils/messageLink.js` builds `<origin>/<path>#<route>?msg=<id>` for the live, archive and deleted-agent views and copies with an `execCommand` fallback for plain http). A cold load of an archive route waits for the session list (`SessionView.waitForProjectId`) instead of showing nothing.

## Pinia Stores (24)

### Core Stores (6)

#### `session.js` — Session lifecycle & CRUD
- **State**: `sessions` (Map), `currentSessionId`, `inputCache` (Map), `initData` (Map), `deletingSessions` (Set)
- **Key actions**: `fetchSessions()`, `createSession()`, `selectSession()` (with auto-start), `deleteSession()`, `startSession()`, `terminateSession()`, `restartSession()`, `resetSession()`, `patchSession()`, `setPermissionMode()`
- **Note**: Abort mechanism prevents race conditions on rapid selection changes

#### `project.js` — Project hierarchy
- **State**: `projects` (Map), `currentProjectId`
- **Key actions**: `fetchProjects()`, `createProject()`, `deleteProject()`, `toggleExpansion()`, `reorderProjects()`, `reorderSessionsInProject()`
- **Helpers**: `formatPath()`, `getStatusBarSegments()`

#### `message.js` — Messages & tool lifecycle
- **State**: `messagesBySession` (Map), `toolCallsBySession` (Map), `permissionToToolMap` (Map)
- **Key actions**: `loadMessages()` (production always `{window: 'tail'}`; the legacy paginated whole-file load was removed in issue #2330 — the only other form is the single-shot `loadMessages(id, limit)` REST reload, kept as the test oracle for the equivalence suites and rejected when neither a window nor a limit is given), `applyRecord(sessionId, record, source)` (issue #2110 stage 4b-B: the one entry point for every message/tool_call record, `source` ∈ `'live'`/`'load'`/`'archive'`), `handlePermissionResponse()`, `toggleToolExpansion()`, `setArchiveMessages()`
- **Loaded history is not deeply reactive (issue #2030 stage 4 PR 4b)**: `messagesBySession`, `toolCallsBySession` and `islandBySession` are `shallowRef(Map)`; every mutation replaces the Map (`x.value = new Map(x.value)`) to notify. Message records are `markRaw` and IMMUTABLE after insertion (a changed record is replaced whole, e.g. the `api_retry` slot); tool entries are `shallowReactive`, so a top-level field write (`status`, `result`, `isExpanded`, ...) re-renders exactly its readers, while nested values (`input`, `result`, `appliedUpdates`, `suggestions`, `_orphanedInfo`) are only ever REPLACED, never mutated in place. Rules for new code: writers of message/tool fields live in `stores/message.js` (and `utils/historyMerge.js`); never mutate a stored record or a nested value; do not watch `.length`/entries of a `computed` that merely returns `loadedMessages()`/`loadedToolCalls()` (same raw array identity, dependents are not notified) — read the store getter inside the watcher getter. Guarded by `message.reactivity.test.js` (writer-trigger matrix), `message.writers.source.test.js` (source-grep allowlist) and the `markRaw` deep-freeze in `vitest.setup.js` (a hidden in-place write to a stored message throws in every suite). `onToolCompleted(listener)` is the store's live tool-completion event (used by `editHistory.js`; history pages and islands never fire it).
- **Memory budget (issue #2030 stage 4 PR 4d)**: `utils/historyBudget.js` holds the constants — loaded history is budgeted in bytes of the history FILE it covers (`totalBytes - startOffset`; ~1.4x that in heap): 64 MiB on a desktop, 32 MiB on a phone profile (viewport < 768, `deviceMemory <= 4` or a coarse pointer), hidden `localStorage.historyBudgetMiB` override (support/tests). Nothing loads in the background (issue #2331), so there is no budget pause or banner; pages the user asks for (scroll prefetch, jumps) are never refused, and after a trim scrolling up refetches the released page (the spinner shows). `applyFetchedOlderPage` / an island merge record a per-page ledger segment `{startCursor, endCursor, count, page}`; `trimOldEnd(sessionId, {targetBytes, maxCutMessages, kind})` releases whole oldest pages by their exact cursor (new `history.startCursor` = the cut segment's `endCursor`, `hasMoreBefore` true, `budgetReached` sticky for `kind: 'budget'`, `trimmedBytes`). A tool entry is released only when ALL its records lay in the released pages (`_toolPageBySession`; a later live/tail record clears it) and it is not pinned (non-terminal status, a known subagent launch tool, or referenced by a retained message / the island); a `before=` fetch afterwards returns exactly the released page, so load -> trim -> refill equals the original state. Trimming is scheduled by `useHistoryBackfill` (`requestTrimCheck`, `setTrimGuard`): only when the current session holds more than the budget, idle, no scroll gesture, nothing in flight, at most once per 30 s, down to 0.75 x budget, and only rows the list reports as >= 12 viewport heights above the viewport (`MessageList.vue` `trimGuard`; the scroll prefetch fires within 8, so it can never ask for a page the trim just released). A session that stops being current (`polling.connectSession` -> `historyBackfill.onSessionSwitch`) keeps only `min(8 MiB, budget/4)` after 30 s when its list follows the live end. Accepted residual: a user who keeps scrolling UP is never trimmed at the old edge (the suffix must stay contiguous to the live end).
- **Features**: Orphaned-tool status (`_isOrphaned`/`_orphanedInfo`) sourced directly from the backend's own `interrupted` tool_call record — no browser-side restart/interrupt sweep, deduplication on reconnect
- **Tail-first history (issue #2030)**: sessions and archives open on the newest turn-snapped window (`loadMessages(id, null, 0, {window: 'tail'})` → `loadHistoryTail`); older pages (`fetchOlderPage` / `applyFetchedOlderPage` → `applyOlderPage`, merge in `utils/historyMerge.js`) are prepended under the loaded suffix by the backfill scheduler (`composables/useHistoryBackfill.js`). `isHistoryComplete(id)` gates the scroll-driven page requests (no longer search or the leg-signal filter, which is scoped per loaded interval: while the history is partial, `composables/useMessageSearch.js` searches the WHOLE history on the server — `searchServer` in `search/messageSearch.js`, `GET .../search`, newest-first pages, a per-tab `client_id` on every request, "N+"/"Load more results", a search hit that is not loaded opens through the same `loadAround(cursor)` window; 404/503/network failure/repeated 409 fall back to `findMatches` with the "loaded only" indicator; with the history complete the search stays local); the server history index (`ensureHistoryIndex` → `GET .../history_index`, `historyIndexBySession`, dropped whenever the loaded suffix is replaced) feeds turn navigation, so Prev works on a tail-only load (a target that is not loaded opens ONE bounded `around=` window through `historyBackfill.jumpAround` → `loadAround`, see the interval model below; only a slow link confirms, naming the ~0.5 MB window — `utils/turnNavigation.js`), and compaction groups are keyed by their first record's `message_id` (`groupKey`; PreCompact hooks via `hooksForCompaction(id, groupKey)`); `historyProgress(id)` reports the loaded fraction/bytes. **Interval model (issue #2030 stage 3 PR 3C-1)**: the loaded history is the live SUFFIX (the ordinary per-session message/tool state, byte-for-byte the hot path) plus at most ONE pinned ISLAND — a window fetched by `loadAround(sessionId, {cursor|messageId|toolUseId})` (`GET .../messages?around=|around_id=`; one bounded fetch, ~0.5 MB) for turn navigation / search hits, held in its own record target (`islandBySession`, `getIsland`). A new jump replaces the island (its exclusively-owned messages/tools go; tools the suffix already holds stay the suffix's, `_shareIslandTools`); the island grows by `before=` pages (scrolling near the top of the topmost interval) and `after=` pages ("Load newer" on the gap row, bounded by `until=<suffix start>`), and merges into the suffix as if it were an older backfill page (`mergeOlderPage`) when the two touch (`utils/historyIntervals.js`: offset compare, `has_more_after`, id overlap for opaque cursors). `loadedMessages/loadedToolCalls/findLoadedToolCall` are the union getters (they return the suffix arrays by identity when there is no island); `utils/loadedRows.js` builds the rows (the pipeline runs per interval with a `gap` row between, `HistoryGapRow.vue`; leg signals are scoped to each interval's own time span). A resync keeps the island while `history_id` is unchanged; a changed `history_id` drops it. A leg whose launch row is not loaded (while the history is partial) keeps a lane in `MessageList.vue`'s `laneOffsets`, clamped to the top of the first loaded interval whose time span overlaps the leg's `[started_at, ended_at|now]` (`launchedEarlier` on the lane offset; none when the leg lies wholly outside the loaded spans), and `SubagentGlobalGutter.vue` draws it as a dashed "launched earlier" chip; clicking it runs `historyBackfill.jumpAround(id, {toolUseId})` (`around_id=<tool_use_id>`, slow-link confirm naming the window size, failures and `parent_unresolved` in the notice overlay) and the lane becomes the ordinary one once the launch row is loaded (the launch card is scrolled into view; two or more stacked chips use a 46 px pitch so their 44x44 hit areas never overlap, at most five are drawn with a `+k` count, and clamped lanes / lanes spanning the gap row are drawn as a dashed line). The island has the same memory budget as the suffix (stage 4 PR 4d): when a `before`/`after` page pushes it past the budget, whole pages are released from the edge FARTHEST from the one that grew (`hasMoreBefore`/`hasMoreAfter` flip back to true, the gap row simply grows); there is no size cap that stops paging. The island's records never overwrite the suffix's latest-wins state (stop reason, launch time): they apply on merge only where nothing newer set one. History replay never touches the task store — the Tasks panel hydrates from `GET /api/sessions/{id}/tasks`

#### `polling.js` — HTTP long-polling
- **State** (Epic #1990 stage 5c: ONE shared `StreamConnection` for the whole multiplexed
  transport — states `idle | connecting | connected | resyncing | backoff | unreachable |
  archived`): `uiState`/`uiRetryCount`/`uiBackendStatus` and `sessionState`/`sessionRetryCount`/
  `sessionBackendStatus` (same underlying connection, exposed under both names for API-shape
  compatibility), `sessionHasEverConnected` (per-session now, not per-connection), a
  `subscriptions` Map (sessionId -> `{cursor, hasEverSeenResponse}`) LRU-bounded to
  `MAX_SUBSCRIBED_SESSIONS` (5) replacing the old passive `sessionCursors` cache — every
  subscribed session is now ACTIVELY polled, not just cached
- **Key actions**: `startUIPolling()`, `connectSession(sessionId)`, `markSessionArchived(sessionId)`, `sendMessage()`, `sendPermissionResponse()`, `sendPermissionResponseWithInput()`, `interruptSession()`
- **Features**: one multiplexed `POST /api/poll` request per cycle (UI stream plus the current
  subscription set), cursor-based incremental polling per stream, exponential backoff (up to
  30s), liveness derived only from poll responses/fetch outcomes (no wall-clock staleness
  timers). A background (recently-viewed, not current) subscribed session's events are applied
  live via `message.js`'s `applyRecord()` — switching back shows everything that happened while
  it was backgrounded, with no reload/resync.

#### `legion.js` — Multi-agent data
- **State**: `commsByLegion` (Map), `minionsByLegion` (Map), `currentLegionId`
- **Key actions**: `addComm()`, `sendComm()`, `loadMinions()`, `createMinion()`, `haltAll()`, `resumeAll()`

#### `ui.js` — UI state & persistence
- **State**: `rightSidebarCollapsed`, `rightSidebarWidth`, `rightSidebarActiveTab`, `browsingProjectId`, `expandedStacks` (Set), `autoScrollEnabled`, `isRedBackground`, `activeModal`, `restartInProgress`
- **Persistence**: localStorage with `webui-sidebar-` prefix
- **View mode (issue #2428)**: `viewMode` + `setViewMode(mode)`, persisted in `localStorage['webui-view-mode']`, invalid values fall back to `overview`
- **Key actions**: `toggleRightSidebar()`, `setBrowsingProject()`, `toggleStack()`, `showModal()`, `hideModal()`, `showRestartModal()`

### Queue, Schedule & Resource Stores (3)

#### `queue.js` — Message queue per session
- **State**: `queuesBySession` (Map), `pausedBySession` (Map)
- **Key actions**: `fetchQueue()`, `enqueueMessage()`, `cancelItem()`, `requeueItem()`, `clearQueue()`, `pauseQueue()`, `handleQueueUpdate()`

#### `schedule.js` — Cron schedules per legion
- **State**: `schedulesByLegion` (Map), `scheduleCountByMinion` (Map), `selectedScheduleId`, `executionHistory`
- **Key actions**: `loadSchedules()`, `createSchedule()`, `updateSchedule()`, `pauseSchedule()`, `resumeSchedule()`, `deleteSchedule()`, `loadHistory()`, `handleScheduleEvent()`

#### `resource.js` — Resource gallery per session
- **State**: `resourcesBySession` (Map), `fullViewOpen`, `currentResourceIndex`, `textContentCache` (Map)
- **Key actions**: `loadResources()`, `addResource()`, `removeResource()`, `openFullView()`, `fetchTextContent()`
- **Helpers**: `isImageResource()`, `isTextResource()`, `getResourceIcon()`, `getResourceUrl()`

### Diff, Task & MCP Stores (4)

#### `diff.js` — Git diff per session
- **State**: `diffBySession` (Map), `currentMode` ('total'|'commits'), `fullViewOpen`, `fileDiffCache` (Map)
- **Key actions**: `loadDiff()`, `refreshDiff()`, `loadFileDiff()`, `openFullView()`, `setMode()`

#### `task.js` — SDK task tracking per session
- **State**: `tasksBySession` (Map), `sessionsWithTasks` (Set)
- **Key actions**: `createTask()`, `updateTask()`, `clearTasks()`, `handleTaskToolResult()` (live records only; buffered while a snapshot is in flight), `hydrate()` (server snapshot), `beginHydration()`
- **Helpers**: `tasksForSession()`, `activeTask()`, `taskStats()`

#### `backgroundTasks.js` — Running background tasks per session (issue #2145)
- **State**: `tasksBySession` (Map of latest snapshot `[{task_id, task_type, description}]`)
- **Key actions**: `setTasks()` (replace), `clear()`, `hydrate()` (GET `/background_tasks`); fed by live `background_tasks_changed` only (never history), cleared on client_launched/session_failed/terminated/error. Rendered by `BackgroundTasksSection` in the Tasks panel; bubbles are hidden in `MessageList`.

#### `mcp.js` — Active MCP server state per session
- Runtime state of active MCP servers, synced from backend

#### `mcpConfig.js` — MCP server configuration CRUD
- Persistent MCP server definitions (STDIO/SSE/HTTP, OAuth 2.1, enable/disable)

### Settings & Configuration Stores (4)

#### `settings.js` — Per-area settings draft management
- Per-area in-memory drafts, dirty area tracking, pending navigation state, and sidebar UI state for the settings editor

#### `profile.js` — Configuration profile management
- Manages configuration profiles (the base layer in the 3-tier Profile → Template → Session inheritance chain)

#### `providerCatalog.js` — Provider model catalog
- Provider model catalog entries and provider status including pending changes and restart tracking
- Issue #2403: `favorites {providers, models}` (display-only stars, from `GET /api/provider-catalog`; absent key = none). Getters `sortedEntries`, `sortedModelsForEntry(id)` (`[{model, origIndex, favorite}]`), `classifierOptions`; every picker and the Providers tab consume order ONLY through these (pure helper `utils/providerOrder.js`: favorites first, then case-insensitive numeric-aware alphabetical). Model label = `model.id`, `litellm_model` is title/secondary only. `toggleFavoriteProvider/Model` are optimistic, serialised, whole-document `PUT /api/provider-catalog/favorites` with rollback; they never refetch or touch `pending_changes`. Star buttons exist only in `ProvidersTab.vue` (which keeps the ORIGINAL model index for edit/delete); pickers show a `★ ` text prefix.

#### `secrets.js` — Host-level secrets vault
- Secrets CRUD with backend status, OAuth2 token health tracking, and refresh event handlers

#### `relay.js` — Relay Library asset (issue #2103, UI stage 2a)
- `relays` / `relay` (one per Backend), `loadRelays`, `createRelay`, `deleteRelay`, `saveSecrets`, `testRelay`, `loadManifest`, `oauthInitiate`/`oauthStatus`, `setSessionHandle`. Holds only public records (`has_*` booleans and referenced secret NAMES); the browser never handles a token value (credentials are references to vault secrets). Errors are thrown as `Error(message)` for the caller to render as text.
- UI: `LibraryRelaysSection.vue` (`/settings/relays`: create, token chips, Test connection, delete, `RelaySecretPickers` (two selects listing vault secrets by name from `secrets.js`; "Create a secret" link, missing-secret warning), `RelaySetupGuide` manifest viewer with Copy/Download and scope list, OAuth under Advanced only on https/localhost) and `RelaySection.vue` (the `relay` edit area for profile/template/session: relay select, footer toggle/text, session-only handle (form state with the dirty guard; the form's Save calls `PUT /api/sessions/{id}/relay/handle` FIRST, so its 409/422 shows inline under the field and stops the save with the form still dirty; it is never in the whole-config PATCH), channel policy editor (stage 2b, below, live on a session and never sent by the form)). Inbound (stage 3a): a one-line status chip (`relay-inbound-chip`: connected / connecting / reconnecting / unavailable / auth failed / off; tooltip with the sanitised detail and the one-Backend-per-app-token note, refreshed every 10 s through `refreshInboundStatus` -> `GET /api/relays/{id}/inbound/status`) and a "Receive instructions from Slack" checkbox inside `RelaySecretPickers`, saved by the SAME Save button (`PUT /api/relays/{id}` `{inbound_enabled}`); the form reports `dirty` so the `relay:{id}:inbound` area drives the settings navigation guard, and the section exposes `save()` for the guard's Apply. Footer/handle/policy edits are live; only attaching a relay to a running session that launched without one needs a restart (backend `relay_not_attached` reason, shown as the existing restart chip). The profile-area lists are hard-coded in several components; `utils/__tests__/relayAreaConsistency.test.js` guards them.
- **UI stage 2b** (`components/relay/`): `RelayPolicyEditor.vue` renders everything from the adapter's `policy_model` (`values`, `target_pattern`, `target_label`, `value_help`; no hard-coded values or ID regex). `mode="live"` (session): fetches `GET /api/sessions/{id}/relay`, every change is its own `PUT|DELETE .../relays/{rid}/policies/{target}` with optimistic update + rollback and an inline error, state replaced by the returned payload ("Applies immediately"); each row is ONE line on desktop and phone: the app's `SourceMarker` tag (P / T / S, `∅` for an unset picker row, tooltips with the template/profile names), the label (ellipsis; full label + ID in the hover text), a `RelayPolicyStrip` toggle strip rendered from `policy_model.values` (+ `value_icons`/`value_help`; icon + word on desktop, icon only <= 600 px) and the existing `↩` reset affordance on own rows only (removes the own entry, revealing the inherited value or unsetting); picking a value on an inherited row writes an own-tier override. `mode="local"` (profile/template/schedule form): edits `modelValue` and emits **only the entity's own nested `{relay_id: {target: policy}}`** (never inherited keys, never the flat shape); `RelaySection.vue` passes the own value (draft, else the entity's own saved value, legacy flat read via `utils/relayPolicies.js::normalizePolicies`) and the inherited profile/template entries separately, so the merged config never leaks into a save (the `relay_channel_policies` schema field is therefore rendered by `RelaySection`, not `FieldRenderer`). `RelayChannelPicker.vue`: 250 ms debounce, aborts stale requests, grouped by kind, per-row status taken from the editor ("unlisted" muted, blocked shown), search prefixes instead of a toggle: `#` = public/private channels, `@` = people (query after the `@`, >= 2 chars), plain text = channels + DMs + group DMs, a pasted ID still works (hint `#channel, @person or paste an ID`); persons without a DM disabled ("no DM yet"), pasted IDs validated by `target_pattern`, cursor "Load more", arrow/Enter keys. `RelayAuditView.vue` (Library -> Relays): session / channel server filters, client-side outcome filter, "Load older" by `before`, deep link `/settings/relays?session=<id>[&channel=]`; one table whose cells carry `data-label` so phone CSS turns rows into cards. Session surface: `RelaySessionInfoRow.vue` in `SessionInfoModal` (relay name, `!handle` as text, policy count, Policies / Audit links, the 2a restart note + Restart action) and `RelaySessionChip.vue` on `AgentChip` / `BreadcrumbSessionRow`, both fed by the runtime `session.relay_summary` (`{relay_id, adapter_type, handle, policy_count, monitors: {active, paused, suspended}, attention}`, null when no relay; the last two are 3d-ii and optional for an older Backend; computed server-side in memory and broadcast with the session payload). Store additions: `getPolicyModel`, `searchConversations`, `resolveLabels` (bounded cache keyed relay+id, chunks of 50, never throws), `rememberLabel`, `setPolicy`/`removePolicy`, `loadAudit`, `errorMessage` (unwraps `{code,message}` details). All Slack-controlled strings are rendered with text interpolation only.
- **Inbound tab (issue #2103 stage 3d-i)**: `LibraryRelaysSection.vue` has a segmented tab strip `Setup | Inbound | Audit` (`?tab=`, horizontally scrollable on phones; legacy `?session=` / `?channel=` / `?events=` links open Audit; the Inbound tab carries an amber dot only for attention-level health). All three panels stay mounted (`v-show`) so the credentials form and its `relay:{id}:inbound` dirty guard survive tab switches; the Inbound tab never marks anything dirty (its actions are immediate). `components/relay/`: `RelayInboundTab.vue` (owns the health poll: one read on mount, then every 10 s only while the tab is visible and `!document.hidden`, sequence-guarded), `RelayInboundHealth.vue` (three one-line facts + tiny tags; amber only for attention-level items, each with an `audit →` link `?tab=audit&events=…[&session=]`), `RelayMonitorList.vue` + `RelayMonitorRow.vue` (reused with `session-id` by 3d-ii: state chips, session / kind selects, rows of one line with ellipsis + hover text, keyword/user filters as chips (max 2 + `+n`), row detail in plain words ("caught up to 5 min ago", consent, failures, what to do for each suspension), icon-only pause / resume / delete with titles; optimistic update with rollback + inline error, 404 -> row removed with a note, a poll never overwrites an in-flight action), `RelayActivityFeed.vue` (last 50 `inbound_*` / `monitor_*` rows, chips Instructions / Monitors / Connection / Problems, Load older, Open in Audit; no polling), `RelayTag.vue` (tiny quiet tag). Issue #2396 adds copy only: `multiple_connections` ("multiple connections ×N") and `safety_net_recoveries_24h` in `ATTENTION_COPY`. Pure helpers: `utils/relayInbound.js` (copy, tags, relative times, attention hints), `utils/relayAuditLabels.js` (event labels shared with `RelayAuditView`). Store: `loadInboundHealth`, `loadMonitors` (409 reads as an empty list), `setMonitorPaused`, `deleteMonitor`, `loadInboundActivity` (strips any text preview; no message text is held). All Slack-controlled strings use text interpolation only. **Test-only seeding**: `backend/tests/relay_inbound_demo.py --data-dir D --relay-id R` (app stopped; not collected by pytest, imports only production classes plus the test fakes, writes only inside D) drives a real `InboundService` against an in-process fake transport with an injected clock to produce genuine `audit.jsonl` / `inbound_state.json` / `subscriptions.json` rows over the last 24 h for the real-app screenshots.
- **Scheduled monitors (issue #2103 stage 3c-iii)**: `RelayMonitorRow` renders digest / unread rows (`monitor.mode`; absent on an older Backend = live): an inline monochrome SVG (clock / inbox) instead of the text glyph, unread option chips (`DMs`, `#a`, `@mentions only`, `repeat`), and a muted second line `<schedule> · next run in 3 h · last: delivered 12 messages · 2 h ago` (ellipsis + hover text; wraps on phones, where chips and counters move into the detail). A **Run now** icon (play-refresh SVG) shows only on scheduled rows, is disabled with the reason as its title on a paused or suspended row, and emits `run`; `RelayMonitorList` posts it (`store.runMonitor`, relay- or session-qualified), shows an optimistic `Running…` + the info line until the next load shows a new `last_run.at` (at most 8 s, a reload at 2.5 s), maps 409 / 429 / 404 / 422 to plain sentences (`utils/relayInbound.js::runNowError`; 422 shows nothing, 404 removes the row), and never double submits. The detail adds Schedule (timezone + source, "Slack did not report your timezone, so UTC is used"), Window, Last run (trigger word), failures, unread options in words and, for a digest whose session also has a live monitor of the same scope in the loaded list, the repeat notice. The list gets a Type select (`mode`), a "next run" sort (loaded page) and the footer sentence "Monitors with overlapping scopes, digest or live, each deliver a message separately, so it can arrive more than once." (shown whenever the list has any monitor) `RelayInboundHealth` shows `N scheduled (next run in …)`, a `Scheduled` line (`digests 5 delivered · 2 empty · rate limited ×1`) and the new tags (`digest failing`, `rate limited`, `run overdue`, `ran late`, `postponed`). Audit / feed rows: `monitor_digest` labelled "Monitor digest run" / "Monitor unread run" with counts, codes, retry time and `run now by you / by the agent`; `empty` / `accepted` are not problems. The session info row adds a quiet `N scheduled` tag; the chip title adds `scheduled monitors` only when every monitor is scheduled. Pure helpers (`scheduleSummary`, `nextRunText`, `lastRunText`, `runNowError`, `runNowDisabledReason`, `hasLiveTwin`, `digestWindowLine`) are in `utils/relayInbound.js`.
- **Default footer (issue #2377)**: Library -> Relays -> Setup holds a quiet "Default footer" block (`components/relay/RelayDefaultFooter.vue`, rendered in the `extra` slot of `RelaySecretPickers`): Built-in (on) / On / Off select (null / true / false), a 2-row text area (placeholder = built-in text, `n / 500` counter, inline error over 500) and the hint that a session can only use the built-in text instead of a relay default by writing it out itself. It is saved by the SAME Save (`PUT /api/relays/{id}` with only the changed `default_footer_*` fields, empty text = `null`) and drives the same dirty guard. In the `relay` edit area the footer fields get `R` (relay default) / `B` (built-in) `SourceMarker` kinds when nothing is set at any tier, the inherited text (variables rendered with the session name/handle where known) as placeholder, the inherited on/off as the toggle's shown state, and a relay default of Off hides the text field. `utils/relayFooter.js` mirrors the backend built-in template (pinned by a backend test).
- **Session surface (issue #2103 stage 3d-ii)**: `RelaySection.vue` (session mode, below the policy editor, above the handle) hosts a **Monitors** block (`#monitors`, `data-testid=relay-monitors-block`) = `RelayMonitorList` with `session-id`, i.e. the 3d-i list/rows on the SESSION-qualified routes (`stores/relay.js`: `loadMonitors(..., {qualified: true})`, `setMonitorPaused(rid, id, paused, sessionId)`, `deleteMonitor(rid, id, sessionId)`); session column hidden, "Applies immediately" footer, empty line "No monitors. The agent creates them with its monitor tools.", a 409 reads as one plain line. Outside the form: no dirty state, no Save, the form's dirty guard and drafts never see monitor actions; a `#monitors` hash scrolls to it. `RelaySessionInfoRow` shows `3 monitors` (link to `/settings/session/<id>/relay#monitors`) with tiny `paused` / `suspended` tags and a small amber dot (title "Needs attention: see Monitors") only when `relay_summary.attention`; its Audit link is `/settings/relays?tab=audit&session=<id>`. `RelaySessionChip` (props `summary`, `slug`) is a quiet theme-coloured decoration (`--bs-secondary-bg` / `--bs-border-color` / `--bs-secondary-color`, 15 px like the other agent-row badges); when the relay handle EQUALS the session slug (exact compare) it shows only the icon, otherwise icon + `!handle` (icon only <= 600 px); title and aria-label always carry the full `!handle`; a corner dot (`--bs-warning`) shows `attention`; title text via `utils/relayInbound.js::summaryTitle` ("... · 3 monitors · needs attention (monitors)"). **Relay UI colours use theme variables only** (no hex/rgb in `components/relay/`, the relay settings sections or `RelayPermissionPrompt`): warning text/border/bg = `--perm-amber-suggestion-strong/-border/-bg`, warning dots = `--bs-warning`, error = `--tool-error-text/-border/-bg`, success = `--tool-success-*`, approve/deny/primary buttons = `--hook-badge-success-bg` / `--hook-badge-failure-bg` / `--tool-badge-bg`, selected strip = `rgba(var(--bs-primary-rgb), .18)`. **Instruction fold**: `UserMessage.vue` renders a user message whose `metadata.relay_inbound.kind === "instruction"` and whose content passes `utils/relayInstruction.js::parseInstruction` (strict: header line, FIRST opener, closer with the SAME nonce, thread line; format pinned by a test against the backend's `format_instruction` output) as the owner's text in plain pre-wrapped DOM text (never markdown) with a tiny `Slack` tag and a collapsed `<details>` "What the agent received" holding the full delivered content; open state is kept in the message store (`isCommExpanded("relay-fold:<id>")`) so virtualized remounts keep it. Any deviation (no metadata, other kind, mismatched nonce, other shape) renders the unchanged bubble; `message.content`, copy, search and history are unaffected. Monochrome icons only, no warning boxes.
- **Relay approval prompt from inside the tool call** (issue #2353): in auto / bypass / pre-approved modes the backend raises the relay prompt from the tool handler, not the permission callback, but it reaches the browser as the same `tool_call` record with `status: awaiting_permission` and `permission.relay_prompt`, so `message.js`, `PermissionPrompt.vue` and `RelayPermissionPrompt.vue` are unchanged. Two card shapes: the call's own card (`tool_use_id` from a backend hook registry) and, when it cannot be linked, a standalone synthetic card (`tool_use_id` `relay-prompt-{request_id}`, same tool name; finalised completed/denied on every outcome, so it never lingers). `TimelineNode.vue` shows a "Waiting for your approval" label (`data-testid="relay-waiting-label"`) on a relay card whose `relayPrompt` is set while `permission_required`. Nothing keys on permission mode.

### Analytics, Audit & Usage Stores (3)

#### `analytics.js` — Analytics view state
- Filters, time range presets, time series data, and bucket-size calculations for the analytics dashboard

#### `audit.js` — Audit log events
- Audit event storage with filtering by time, session, project, and event type; loads stream and turns data

#### `usage.js` — API usage tracking
- API usage aggregates per session and current session usage statistics

### Miscellaneous Stores (3)

#### `editHistory.js` — Edit history per session
- Edit history tracking with per-field expanded states, terminal tool deduplication, and debounced loads

#### `proxy.js` — Credential vault and proxy state
- Credential vault, per-session proxy status, and proxy access logs (HTTP and DNS query tracking)

#### `template.js` — Session configuration templates
- Reusable session configuration templates with CRUD operations and template listing

## Composables (17)

### Tool Composables (2)

#### `useToolResult.js` — Tool result extraction
- **Input**: `toolCallRef` (reactive)
- **Returns**: `hasResult`, `isError`, `resultContent`, `formattedInput`
- **Used by**: Most tool handler components

#### `useToolStatus.js` — Tool status computation
- **Input**: `toolRef` (reactive)
- **Returns**: `effectiveStatus`, `isOrphaned`, `orphanedInfo`, `statusColor`, `hasError`
- **Helpers**: `getEffectiveStatusForTool()`, `getColorForStatus()` (non-reactive versions)
- **Used by**: TimelineNode, ToolCallCard, tool handlers

### UI Composables (5)

#### `useHistoryBackfill.js` — Older-history backfill scheduler (issue #2030)
- On-demand page loader behind the tail window (issue #2331: there is NO background backfill, no banner, no auto-load setting, no "Load full history"): `requestOlder` runs a loop that fetches pages while a request is pending and then ends; adaptive page budget (doubles when fast, halves when slow; prefetch uses it, an urgent page the base) and the measured page latency outlive each loop; a requested page waits while the connection is not `connected`, during a live catch-up burst, in a hidden tab or during a user REST call. Slow-link mode (saveData / 2g / measured < 100 KiB/s) only affects jump confirms, the search page size and the history index (fetched when Prev is pressed); scroll loading is unchanged. `MessageList.vue` shows a floating, semi-transparent, click-through `HistoryLoadingSpinner.vue` at the top of the list while `status.loading`, `status.jump` or `status.island.loading` (no layout space, `role=status`; reduced motion pulses instead of rotating) and a compact overlay notice (`data-testid=history-notice`, top-left, clears the search toggle): `role=alert` with a focusable Retry for load errors, text-only auto-expiring for not-found / busy / reset
- **Jumps (stage 3 PR 3C-1)**: `jumpAround(id, target, {label})` fetches ONE bounded `around=` window as the island (user-driven: no pacing pauses, works in slow-link mode, `{promise, cancel}`, rejects with `err.reason` `not-found|busy|reset|aborted|superseded|failed`); `requestIslandOlder/requestIslandNewer(id)` grow it one page on demand; `cancelJump`, `getMode`; `scheduleIndex` requests the history index after the window + snapshots (not on a slow link). The stage 2 `requestUntil` extend-suffix jump and its >2 MiB confirm are gone
- **Scroll-driven loading (stage 3 PR 3D)**: `MessageList.vue` requests the next page of an interval edge when the user is scrolling within ~3 viewport heights of it (`utils/scrollPrefetch.js`: distance widened by scroll speed x measured page latency, capped at 8 viewports; up for the topmost interval, down toward the gap row for the island) — `requestOlder` / `requestIslandOlder` / `requestIslandNewer`, user priority (still held back while the live stream catches up). An idle list asks for nothing. `getPageLatencyMs(id, {island})` feeds the prefetch distance
- **Older-page view hook (issue #2320 follow-up)**: `setPageApplyHook(id, fn)` / `clearPageApplyHook(id, fn)` — `MessageList.vue` registers a function the scheduler calls right before an OLDER page is applied (suffix backfill page or island `before` page); its return value is called right after. The list uses it to keep the viewport on the same message (`utils/prependAnchor.js`); a throwing hook never fails a page
- **Exports**: `historyBackfill` (`start`, `stop`, `requestOlder`, `jumpAround`, `requestIslandOlder`, `requestIslandNewer`, `cancelJump`, `scheduleIndex`, `getMode`, `getPageLatencyMs`, `retry`, `setScrollInteraction`, `setPageApplyHook`, `clearPageApplyHook`, `showNotice`, `scheduleIndexIfIncomplete` (module-level), reactive `statusBySession`), `createHistoryBackfill(deps)` for tests

#### `useAgentColor.js` — Per-agent color assignment
- Stable deterministic color per agent/session ID for visual differentiation

#### `useLongPress.js` — Long-press gesture handler
- Touch/mouse long-press detection for mobile context menus

#### `useMarkdown.js` — Markdown rendering
- Renders markdown via `marked` + sanitizes with `DOMPurify`

#### `useMermaid.js` — Mermaid diagram rendering
- Detects and renders Mermaid code blocks in agent messages

#### `useSessionState.js` — Session state colors
- Exports `STATE_COLOR_MAP` for session display states and shared colors for session status visualization

### Notification & Media Composables (2)

#### `useNotifications.js` — Sound/browser notifications
- Plays audio cues (permission, completion, error) and fires browser notifications

#### `useTTSReadAloud.js` — Text-to-speech / read-aloud
- Web Speech API integration with voice selection and queue management

### Resource Composable (1)

#### `useResourceImages.js` — Resource image helpers
- Resolves resource URLs, handles image load errors, provides thumbnail logic

### Settings / Config Composables (7)

#### `fieldResetSentinel.js` — Field reset sentinel
- Exports `FIELD_RESET` sentinel object for marking fields to be reset to inherited/default values in drafts

#### `useEditSectionFieldStates.js` — Per-field source states for edit sections
- Computes per-field source states (S|T|P|EMPTY) for template/profile/session edit sections to drive SourceMarker badges

#### `useEditSectionReset.js` — Reset field to inherited value
- Stages "reset field to inherited/default" operations in drafts for template/profile edit sections

#### `useFieldState.js` — Single-field resolution metadata
- Per-field resolution metadata for the 3-tier config chain (session > template > profile > defaults)

#### `useFieldStates.js` — Section-level source-marker computation
- Computes source-marker state for every field in a settings section across session/template/profile layers

#### `useProfileSelector.js` — Profile selector dropdown logic
- Shared logic for profile selector dropdowns with area-scoped profile listing and updating

#### `useScheduleSectionSave.js` — Schedule section save
- Async save function that performs dual-PATCH for ephemeral schedule sections and bound agent session

## Utils (17)

#### `api.js` — HTTP client
- **Functions**: `apiGet()`, `apiPost()`, `apiPut()`, `apiDelete()`, `apiPatch()`
- **System**: `getGitStatus()`, `restartServer()`
- **Error handling**: Custom `APIError` class with status and data
- **Usage**: `import { api } from '@/utils/api'` → `api.get('/api/sessions')`

#### `displayableItems.js` — MessageList row pipeline (issue #2030)
- **Functions**: `buildDisplayableItems(ctx)` (pure 7-pass pipeline extracted from `MessageList.vue`; the caller builds `ctx` inside its computed so store reads stay reactive), `getItemKey(item, index)` (stable virtualizer row key)

#### `compactionGroups.js` — Compaction group state machine (issue #2415)
- `findCompactionGroups(messages)` -> `[{start, end, state: 'complete'|'in_progress'|'interrupted', groupKey, messages, boundary, continuation}]`: the ONE rule for live and load, used by `buildDisplayableItems` (item `type: 'compaction'` with the whole span, any length) and `correlateHooks` (every hook in the span, PreCompact hooks directly before it and `SessionStart:compact` hooks directly after the continuation attach once to `groupKey`). A group starts at a `compacting` status (or, unstored, a boundary/continuation), absorbs every system record except client_launched/session_failed/interrupt, and ends at the continuation; any other record ends it early (one collapsed "interrupted" pill); a trailing open group is one "in progress" pill that upgrades to the banner in place. Mirrored by `backend/history_index.py`; both run the shared `backend/tests/fixtures/history_index_cases.json`.

#### `fleetEngine.js` / `sessionRules.js` — Fleet algorithms (issue #2441, PR-A)
- `fleetEngine.js` (no Vue/Pinia; stores injected as `deps = {legionStore, sessionStore, queueStore, sleep?, now?}`): `RESUME_MESSAGE`, the 130 s / 2 s reconcile constants, `captureStopTargets`, `runStopAll`, `reconcileStop` (progressive `onConfirmed`), `recordStopped`, `planResume`, `normalizeBatchPrefs`, `dispatchBatches` (no delay after the last batch), `runResumeBatches`, `releaseStarted`. `ProjectOverview.vue` keeps its refs, toasts and strings and calls the engine; `ProjectOverview.fleet.test.js` pins the behaviour. `sessionRules.js::isRestartable` mirrors `RESTARTABLE_STATES` (contract test parses `backend/session_lifecycle.py`). Also extracted: `sessionStore.restartSession`, `projectStore.moveKanbanGroup` / `canMoveKanbanGroup`.

#### `historyIntervals.js` / `loadedRows.js` — Interval model helpers (issue #2030 stage 3 PR 3C-1)
- `historyIntervals.js`: `intervalsTouch`, `gapBetween`, `windowBytes`, `formatHistorySize`; `loadedRows.js`: `buildLoadedRows(store, sessionId)` (plain pipeline without an island, per-interval pipeline + `gap` row with one); `turnNavigation.js`: `planTurnStep` (Prev/Next over the loaded intervals + the history index), `findTurnBefore/AtOrAfter`

#### `virtualScroll.js` / `prependAnchor.js` / `scrollPrefetch.js` — Message-list scroll corrections (issue #2320) and prefetch distance (stage 3 PR 3D)
- `virtualScroll.js`: `scrollWithSizerGuard` (the virtualizer's `scrollToFn`: a write past the reachable range waits for the spacer to grow), `shouldAdjustForItemSizeChange` (assigned to the virtualizer INSTANCE: re-measured rows wholly above the fold are compensated whatever the scroll direction); `prependAnchor.js`: `captureMessageAnchor` / `anchorCorrection` (keep the viewport on the same message across an older-page prepend); `scrollPrefetch.js`: `prefetchDistancePx`, `nextScrollSpeed` (how far from an interval edge the next page is requested)

#### `jumpMotion.js` + `useVirtualNavigation.js` + `JumpCue.vue` — Jump motion (issue #2342)
- A deliberate jump (prev/next turn, search hit, gutter chip, deep link, permission "view in context") moves instead of teleporting, then pulses the landed row (the 1.8 s outline; reduced motion = static outline). `useVirtualNavigation.scrollToItemIndex(index, {align, behavior, motion, pulse})`: `motion: 'animate'` (default) or `'none'` (an instant correction that never animates, pulses or opens the jump-open hold: the search keeper's 250 ms re-jumps, `MOUNT_ROUNDS` re-issues); It resolves `true` (landed and confirmed mounted), `false` (could not mount) or `null` (cancelled / superseded: the row may exist, callers must not report a miss; `scrollToLoadedMatch` does not call `markNotFound` for it). `pulse` defaults to `motion !== 'none'` (`jumpToLaunch` passes `false`: its launch-card pulse stays the only one). `behavior` still only means the virtualizer write mode (`'auto'`).
- Why not a native `'smooth'` scroll (the #1748 rule stands): it is compositor-driven, sweeps blank spacer across thousands of unmounted rows and mounts everything it passes. `utils/jumpMotion.js` (no Vue; injectable clock/rAF/matchMedia) runs a JS tween that writes absolute `scrollTo({top, behavior:'auto'})` and re-reads the target offset EVERY frame (rows near the target re-measure while they mount). Short (<= `SHORT_MAX_VIEWPORTS` = 3 screens): `min(350, 140 + 70*screens)` ms ease-in-out. Long: an instant move to `APPROACH_VIEWPORTS` (1.5) screens before the target on the side the user came from, wait for that window to mount, then a `SETTLE_MS` (300) ease-out; mounted rows stay ~constant whatever the distance. `align: 'auto'` is resolved ONCE at the start (resolved per frame it would stop as soon as the row is visible).
- Landing exactness is unchanged: every animated jump ends with the existing exact `scrollToIndex` + mount-confirm (the return value), so follow-ups (highlight, `scrollIntoView`, pulse) run after the landing. Island / far jumps animate only after the `around=` window landed (the spinner is separate).
- The animation holds the jump-open state (`onMotionStart/End` -> `beginTurnJump(true)` / `endTurnJump()`: sticky-to-bottom is dropped for the jump and re-derived from where it lands, the `?msg=` param is kept), renews `markProgrammaticScroll()` per frame (prefetch and sticky never read it as the user; `noteScrollSpeed` ignores the programmatic window) and disables the virtualizer's item-size scroll compensation while it runs. Cancel (user wins, no landing correction): wheel / touchstart / mousedown on the scroller or a scroll key (listeners live only while a jump runs), a newer jump (supersede), session switch, unmount, deactivate. A cancel also clears the virtualizer's private `scrollState` (its own multi-second reconcile loop would otherwise pull the view back); the pending pulse wait is voided too.
- Cue (long jumps only; `JumpCue.vue` in `.messages-area-wrapper`, `pointer-events:none`, `aria-hidden`): a right-edge rail (hollow dot = origin, solid = destination) plus a pill `up/down N turns · P%` for `CUE_MS` (1.1 s). Where the user was is captured when the OUTERMOST jump begins (`captureJumpOrigin`): a far jump swaps the loaded rows before it animates, so list offsets alone give the wrong direction. With the server history index the rail/pill are on the scale of the whole conversation (turn ordinals); with the whole history loaded the list is that scale; a jump that swapped rows without an index shows no cue. Reduced motion: no tween, no cue.
- `MessageList.pulseLandedRow(index)` replaced `pulseLinkedRow`: waits until the row stopped moving (5 stable frames), then pulses `.msg-wrapper`/the row; a user input, a newer jump, a session switch or unmount voids the wait; plain scrolling never pulses.

#### `messageLink.js` — Deep links (issue #2030 stage 3 PR 3F)
- `buildMessageLink(id)` (`<origin>/<path>#<route>?msg=<id>` for the open live / archive / deleted-agent view), `copyText(text)` (async clipboard with an `execCommand` fallback for plain http); used by `components/messages/CopyLinkButton.vue`

#### `historyMerge.js` — Prepend-merge for tail-first history (issue #2030)
- **Functions**: `mergeOlderPage(current, older)`, `mergeToolCallFields(current, older)` (newer entry wins field-by-field; an older record only fills what is absent)

#### `time.js` — Timestamp formatting
- **Functions**: `parseTimestamp()`, `formatTimestamp()`, `formatFullTimestamp()`, `getRelativeTime()`
- Handles Unix seconds, milliseconds, and ISO strings

#### `toolSummary.js` — Tool description generation
- **Functions**: `generateToolSummary(toolCall, status)`, `generateShortToolSummary(toolCall)`
- **Helpers**: `getBasename()`, `extractBashCommand()`, `truncateBashCommand()`, `getExitCode()`, `countDiffLines()`
- Custom formatting for 22+ tools

#### `fileTypes.js` — File type detection
- Extension-to-MIME mapping, icon selection, text/binary classification

#### `templateVariables.js` — Template variable substitution
- Resolves `{{variable}}` placeholders in session prompts and names

#### `agentSort.js` — Agent sorting helpers
- Agent comparison functions for alphabetical and creation-order sorting with numeric-aware locale comparison

#### `analytics.js` — Analytics utility helpers
- CSS variable reading, bucket-size selection, and time range preset handling for the analytics view

#### `auditColors.js` — Audit event type colors
- Audit event type definitions and helper functions for mapping event types to Bootstrap CSS classes

#### `configFields.js` — Configuration field definitions
- Mirrors backend `CONFIG_FIELDS` with field definitions and profile areas; single source of truth for frontend field resolution

#### `diffRender.js` — Diff rendering
- Builds parsed diff lines from old/new strings using the diff library; returns added/removed counts and structured line objects

#### `hierarchyUtils.js` — Tree traversal utilities
- Depth-first traversal utilities for walking and flattening hierarchical node structures

#### `inheritedProfileConfig.js` — Bound-profile merge (issue #2404)
- `mergeBoundProfiles(profileIds, getProfile)` mirrors the launcher's profile step (all areas, `profile_ids` order). Model Tuning uses it so the cross-area `docker_enabled` gate (tier routing) honors Docker inherited from an isolation profile, plus the unsaved Isolation draft (allowlisted to `docker_enabled`). Display only: save paths never read the merged config. Profile mode has no isolation context, so the tier toggle stays hidden there.

#### `profileAreas.js` — Profile area key constants
- Profile area key constants (model, permissions, system_prompt, mcp, isolation, features); mirrors backend `PROFILE_AREAS`

#### `sourceCascade.js` — Config cascade resolution
- Resolves the source of a field value in the S→T→P→EMPTY cascade (Session > Template > Profile > Empty)

#### `toolConstants.js` — Tool-related constants
- Constants for common tools, denied tools, and tool categorization

## Component Organization

New components go into the existing matching folder below; add a new folder row here only when introducing a genuinely new functional area, not for every new file.

| Folder | Purpose |
|---|---|
| `analytics/` | Analytics dashboard: filters, time-series chart, summary cards, session table |
| `audit/` | Audit log view: stream/turns tabs, per-event-type row rendering |
| `common/` | Shared building blocks: banners, buttons, folder browser, full-screen diff/resource/mermaid viewers |
| `configuration/` | Session/app configuration tabs (MCP, features, providers, notifications, secrets, pricing) |
| `configuration/fields/` | Reusable field widgets (toggle, text, range, tag input, etc.) consumed by `FieldRenderer` |
| `configuration/providers/` | LiteLLM provider params editor and provider status/pending-restart cards |
| `layout/` | App chrome: project/agent navigation strip (`ProjectPillBar` → `AgentStrip` → `AgentChip`/`StackedChip`, with `PeekCard` hover preview), header row, right sidebar shell, restart/deleted-agent modals |
| `legion/` | Multi-agent minion tree navigation and minion detail modal |
| `messages/` | Message list and per-type message rendering (user/assistant/system/thinking), input area, attachments, timeline banners |
| `messages/tools/` | Activity timeline: per-message tool-call nodes, expansion detail, inline permission prompt, hook execution list |
| `portfolio/` | Portfolio page (issue #2428; menus / confirmation bar / toasts: #2441, see "Portfolio actions"): `PortfolioView` (grid frame: scope / timeline / footer; later stages add the control and selection regions), `PortfolioScopeBar`, `PortfolioProjectSelect` (custom listbox with live counts), `PortfolioFooter`, and (issue #2429, P2) `PortfolioRows` (role `treegrid`, mounted in the timeline area when the app data is loaded and the scope has sessions; the P1 placeholder text remains for loading / failed / no projects / no sessions) with `PortfolioRowsHeader`, `PortfolioGroupRow`, `PortfolioSessionRow`, `PortfolioStatusDot`. Scope and counts: `utils/portfolioScope.js` (`resolveScope` returns `pending` until `appDataStatus === 'loaded'`, so a cold load never flashes the unknown-project notice). The header switch lives in `layout/PortfolioViewSwitch.vue` |
| `project/` | Project overview view and create/edit dialogs |
| `session/` | Chat interface container, session info/manage dialogs, per-session MCP server detail |
| `settings/` | Settings editor shell: layout, sidebar navigation, toolbar, dirty-guard modal, field source markers |
| `settings/sections/` | Per-area settings sections rendered within `SettingsLayout` (General, Model, System Prompt, Tools/Permissions, Isolation, Features, MCP, Schedule, App-wide and Library sections) |
| `statusbar/` | Session state/processing indicator and API rate limit badge |
| `tasks/` | Right sidebar panels: SDK task list, git diff summary, edit history, proxy access log, resource gallery, message queue |
| `tools/` | Per-tool-type rendering handlers (Read/Edit/Bash/Agent/etc.) — see [TOOL_HANDLERS.md](../TOOL_HANDLERS.md) |

## Portfolio theme tokens (issue #2428)

All Portfolio colours come from `assets/portfolio-theme.css` (`--pf-*`, defined for all four themes). Only that file may hold colour literals: `accent-btn`, `on-accent` and the six status colours per theme; everything else is derived from `--bs-*`. `src/__tests__/portfolioNoColorLiterals.test.js` scans every file whose path matches `/portfolio/i` (components, utils, stores, CSS) for hex, `rgb()/hsl()/...` and CSS named colours and has no escape hatch (comments are ignored). `src/assets/__tests__/portfolioTheme.test.js` holds the contrast and distinguishability gates (sensitive-light unread has the one documented fill exemption; the derived `--pf-st-unread-edge` carries the 3:1 for the unread ring). Status is never colour only; shape/label table (the P2 contract, also in the theme-file header): processing = filled circle "Processing"; paused = half-filled circle "Paused on you"; error = triangle "Error"; idle = hollow ring "Idle"; stopped = square "Stopped"; unread = ring overlay modifier "Unread" (2 px ring + 1 px `--pf-st-unread-edge` on both sides). Idle is the green family in every theme (issue #2463): emerald `#047857` in the light themes, `#34d399` in the dark ones; the contrast table is in the theme-file header and `portfolioTheme.test.js` (`idle green`) gates it, including the real selected-row background read from `PortfolioSessionRow.vue`. Portfolio components use `var(--pf-*)` plus `transparent`/`currentColor`/`inherit` only.


## Portfolio rows (issue #2429, P2)

Rows for the timeline area, derived only from the existing stores (no fetch, no extra polling). Pure logic first: `utils/portfolioStatus.js` (`displayStatus`: active+processing = processing, active = idle, paused = paused whatever `is_processing` says (deliberately NOT `getDisplayState`, whose paused+processing is `pending-prompt`), error, starting, everything else = stopped; shapes per the P1 table), `utils/portfolioLabels.js` (`formatDuration` 1m/59m/1h/23h/1d floors, never `0m`/`NaN`; `sessionLabel` precedence starting, processing, paused, error, unread, stopped, quiet (idle >= `QUIET_DAYS` = 5), idle; `groupSummary`; `activityMs` = newest of `last_activity_at` / `latest_message_time` / `last_completion_at`, else `created_at`), `utils/portfolioHierarchy.js` (`buildPortfolioRows` -> flat DFS rows + counts), `utils/portfolioScope.js` (`assignSessions`: `session.project_id` if that project exists, else the project listing it in `session_ids`, else the synthetic `__none__` "No project" group, shown last only under All scope and only when non-empty; ephemeral sessions are excluded; `countSessions` / `projectCounts` use the same assignment, so footer == visible rows).

- **Hierarchy**: parent = `parent_overseer_id` only when that parent is in the same project's set; a missing, other-project, self, empty or non-string parent makes a root; cycles are broken at the member that sorts first (deterministic), every session appears exactly once. Sibling order = the Portfolio's own sort (#2440, below; no longer the overview's). Collapse state (`usePortfolioCollapse`, per grouping, keys `p:<projectId>` / `s:<sessionId>` / `st:` / `cg:`) survives live updates, leaving the page and reloads since #2462 (persisted, see Collapse below; #2440's reset on leaving is superseded). The synthetic "No project" id is not a real project: P8 menus must special-case `__none__`.
- **Age anchor** (`usePortfolioStatusSince`): a transition this page observed (client map; first sight records nothing) -> `activityMs` chain -> none. After a reload paused / error / stopped ages therefore come from the heartbeat-based chain and may over- or understate. `sessionLabel` takes explicit `sinceMs`, so a real state-entry field can replace the chain later. Unread age comes from `last_completion_at`.
- **Unread** is `sessionStore.isUnreviewed(id)` only (same function as the overview); a test forbids `last_viewed_at` logic in Portfolio files.
- **One now-tick**: `usePortfolioNow` (single 60 s interval, ref-counted, refreshed on `visibilitychange`); rows receive `nowMs` as a prop.
- **Selection context** (issue #2458 made it live, see "Portfolio selection mode"): `usePortfolioSelection` (`provide`/`inject`, `PORTFOLIO_SELECTION`; the standalone default is inert). `isInteractiveClick(event)` keeps clicks on `button, a, input, [role=checkbox], [data-pf-no-open]` from opening the session: later controls (checkbox, row menu) must be one of those.
- **Interaction**: row click = `router.push({name: 'session'})`; caret buttons (`aria-expanded`, 32 px hit area, `@click.stop`) and the group row toggle collapse; Enter / Space on a focused row opens (group: toggles); ArrowUp/Down move between rows, ArrowLeft/Right collapse / expand (full treegrid roving tabindex is left to P14: every row is a Tab stop). Row `title` = trimmed `latest_message`. The focus ring is a `::after` border (cells have opaque backgrounds that would hide an outline).
- **Layout**: CSS grid `name | track (P4, below) | last activity`, 34 px rows, 320 / 124 px columns, phone (< 768 px) 168 / 100 px with the role, crown, "children" word and cwd hidden; sticky name and activity columns use opaque `--pf-*` backgrounds; group summary = status glyph + count (error / paused / processing) with `title`, else the newest activity. The page itself never scrolls horizontally. The processing / starting pulse only runs under `prefers-reduced-motion: no-preference`.
- **Tests**: `utils/__tests__/portfolio*.test.js`, `composables/__tests__/portfolioComposables.test.js`, `components/portfolio/__tests__/PortfolioRows.test.js` (+ P2 cases in the growing `PortfolioView.test.js`), e2e `tests/e2e/portfolio-rows.spec.ts` (rewrites `GET /api/sessions` in the browser to reach paused / error / unread states the mock SDK cannot produce; `playwright.config.ts` sets the keyring env for the test server, no manual env needed).

## Portfolio timeline track (issue #2436, P4)

Fills the middle column of the P2 treegrid. Data: `GET /api/portfolio/stints` (#2430) through `stores/portfolioStints.js`, live overlay from the session store, drawing from pure functions in `utils/portfolioTimeline.js`.

- **One scroller**: `.pf-grid` (`PortfolioRows.vue`) is the only scroll container (`height:100%; overflow:auto`); `.pf-timeline` no longer scrolls. Every row is `width: max(100%, name + --pf-track-min (600px) + activity)`, so the sticky header, the sticky name/activity columns and the track scroll together (rows use `overflow: clip`: `hidden` would make each row the scroller its sticky cells stick to). Phone name/activity widths are unchanged.
- **Scale seam (zoom/pan contract)**: `createScale({originMs, endMs, pxPerMs})` -> `{x(t), t(px), widthPx}`; drawing takes `{scale, range, nowMs}` and nothing else about time, `visibleRange` / `clipSegment` cull to a range. P4 builds the scale with `buildTrackScale` (last 14 days fitted to the track cell, never under 600 px; the loaded window is 14 d + 3 d margin). P5 (#2438) changes `pxPerMs`/origin and the loaded window (see "Portfolio time navigation"); #2437 only the data.
- **Time alignment (AC9)**: `serverOffsetMs = server_time*1000 - (tSend+tRecv)/2`; `store.alignedNow()` = `Date.now() + offset`. Server epochs are used as-is. `PortfolioRows` derives `trackNow` from the shared 60 s tick (`usePortfolioNow`) plus a bump when stints change, and passes it as `nowMs` to rows (labels and track advance together).
- **Store** (`status` idle|loading|ready|unavailable|partial; since #2438 windowed, see "Portfolio time navigation"): the first load fetches the default view's wanted range (~17 days); 413s bisect, 503 / network errors set a notice (`PortfolioStintsNotice`, Retry only for 503/network); a stale scope response is ignored (sequence token); `reconcile()` refetches on tab visible again and on poll-transport reconnect (no periodic refetch). `usePortfolioLiveStints` feeds status transitions (`applyTransition`) into the store; the first sight at mount (and of a session that appears while the base is loading) records nothing.
- **AC22**: the paused / error label age is the start of the open stint of that status, else the page-observed transition / activity chain.
- **Drawing**: one inline `<svg>` per row (`PortfolioTrack.vue`, aria-hidden; the row `aria-label` carries the stint summary). Lifeline solid from first-seen; dotted (dots) when the session has no lifecycle rows; dashed low-opacity quiet tail only for non-live sessions with activity older than ~2 min; stints merged per type when the gap is < 1.5 px, min width 1.5 px (tiny ones get a transparent 8 px hover target), open stints end at now; group rows draw an 8 px priority union (error > paused > processing). End marker = the P2 shapes (+ unread ring; see End markers #2448). Non-colour encoding (AC19): processing solid, paused diagonal hatch, error cross-hatch + 2 px top edge; ALL patterns live in `PortfolioTrackDefs.vue` (rendered once). Axis (`PortfolioTrackAxis.vue`) shows local-midnight day labels and "Now"; one overlay column in the grid draws the grid lines and the 2 px now line. Tokens: `--pf-grid`, `--pf-grid-strong`, `--pf-now` in `portfolio-theme.css`. Tooltip: `PortfolioStintTooltip.vue` through pointer delegation on `[data-stint]`.
- **End markers (issue #2448)**: `endMarkerSpec` (pure, `portfolioTimeline.js`) decides what a session row draws at its lifeline end: processing / paused / error = shape at now (processing, paused, starting also a pulse ring), idle / starting = ring, unread overlay only on idle and stopped, **stopped = no marker** (the square stays only in `PortfolioStatusDot`; stopped + unread = the unread overlay alone at the last activity, clamped >= outer radius + 1). `markerGeometry(size)` derives every radius from R = size / 2 (16 px normal, 12 px compact). The halo disc fills `var(--pf-row-bg, var(--pf-card))`: `--pf-row-bg` is set on the session row (card at rest, accent-soft on hover) and drives the row/name/activity backgrounds too, so a selected state (P9) only has to set it. The svg is `z-index: 1` (above the grid's now-line overlay, which therefore shows only in empty track space), the sticky name/activity cells are 2, the header 3. The marker group is `pointer-events: none`; stint hit targets keep their tooltips. Pulse ring: static `opacity .5`; the opacity animation exists only under `prefers-reduced-motion: no-preference`.
- **Right inset**: `buildTrackScale(..., rightInsetPx = TRACK_END_INSET_PX = 16)` puts now 16 px left of the cell edge (`scale.widthPx` stays the cell width); the "Now" label is centered on that x. P5 (zoom/pan) must keep passing the inset through the scale seam.
- **Density seam (bound by P7, #2440)**: `TRACK_METRICS = {normal: {rowH 34, barH 14, marker 16}, compact: {26, 12, 12}}`; `PortfolioRows` takes `density` (default `normal`), provides it in the track ctx and sets `--pf-row-h`.
- **Off-screen rows draw nothing**: `PortfolioTrack` observes its svg through one shared `IntersectionObserver` (`observeRowVisibility`, 800 px margin; no observer = always visible) and renders content only while near the viewport. Profile (headless Chromium, 500 sessions x 40 stints = the 20,000-stint API cap, 1440x900): 54.6k DOM nodes / first render 8.4 s / 1.06 s re-render on the 60 s tick without it; 8.1k nodes / 4.7 s / 90 ms with it.
- **Known limitation**: pre-#2430 processing history does not exist (paused / error history does); #2437 backfills it. Sessions without lifecycle rows use the dotted lifeline.
- **Tests**: `utils/__tests__/portfolioTimeline.test.js`, `stores/__tests__/portfolioStints.test.js`, `components/portfolio/__tests__/PortfolioTrack.test.js` (+ scroller structure in `PortfolioRows.test.js`), e2e `tests/e2e/portfolio-track.spec.ts` (stints endpoint fulfilled from a fixture; `E2E_SHOTS_DIR` writes evidence frames and zoomed stint crops).

## Portfolio time navigation (issue #2438, P5)

Control bar, zoom / pan, adaptive axis and windowed loading. The time axis is VIRTUAL (view state); the native horizontal scroll of the grid (phones, track min 600 px, P4 AC24) only moves the sticky columns.

- **View model** (`utils/portfolioView.js`, pure): view = `{spanMs, pinned, rightMs, activeRange}`; `buildViewScale` keeps the 16 px right inset (`x(right) = trackPx - inset`, `widthPx` = cell width, the default 2-week view equals `buildTrackScale`). `ZOOM_STEP` 1.6, span 3 h .. 90 d (a zoom past a limit clamps; `canZoomIn/Out` drive `aria-disabled`), right edge <= now and visible left >= now - 90 d. `zoomAt` keeps the time under the anchor fixed: buttons / keys anchor at the right edge when pinned, else at the centre of the VISIBLE track portion; the wheel anchors at the pointer. `pinned` = right edge within half a pixel of now. Range buttons (`1d 1w 2w 6w All`) set span + pin + `activeRange`; any zoom clears `activeRange`, pan / resize / scope change keep span and range (scope change re-pins). Range text: "Dec 19 09:30 – now" under 2 days, "Dec 5 – Dec 19" otherwise, year added when it differs / crosses.
- **`composables/usePortfolioTimeView.js`**: `PortfolioView` creates and provides ONE view (`PORTFOLIO_TIME_VIEW`); the control bar and `PortfolioRows` / the axis consume it (`PortfolioRows` provides its own when mounted standalone). It owns the server-aligned `nowMs`, the scale, the measured viewport (`visible` = the track part between the sticky columns) and the actions (since #2462 the span and the range key persist in `localStorage` `webui-portfolio-time`; restored PINNED at now, the pan position is never stored; the phone range buttons are the same path; `zoomStep`, `zoomAtPx`, `pan`, `panFraction`, `toNow` (bumps `nowTick`: `PortfolioRows` resets its native scroll), `setRange`, `repin`).
- **Controls** (`PortfolioControlBar.vue` + `PortfolioTimeControls.vue`, rendered only when rows are shown): the bar holds ONLY the time controls, right-aligned (P6 adds the left side). Order: range text, `Now` (only when away from now), range group (`aria-pressed`, `aria-label` "1 day" .. "All (90 days)"), zoom group (`aria-label` "Zoom out" / "Zoom in", `aria-disabled` at limits, click ignored). Buttons >= 32 px; the bar wraps (`flex-wrap`, groups never split), two lines at 360 px, no page scroll. `Now` jumps and moves focus to the timeline region.
- **Gestures** (`usePortfolioTimeGestures.js`, bound to `.pf-grid`): a drag on a track cell (mouse primary button, pen, touch; `touch-action: pan-y` on track cells) pans after >= 4 px of movement in any direction (only dx pans, pointer capture after the threshold) and the click that follows a drag is swallowed (capture-phase listener), so a drag never opens a row or toggles a caret. Ctrl / Cmd + wheel over the track zooms around the pointer (`deltaMode` normalised, ZOOM_STEP ^ (-deltaY / 100), batched once per animation frame, capped at 3 steps per frame; Chrome's trackpad pinch arrives the same way); a plain wheel and a Ctrl wheel elsewhere are untouched (the listener is non-passive only so it can `preventDefault`).
- **Keyboard rule**: keys act only on the element that HAS focus (`e.target === element`). The header axis is the focusable region (`role=group`, `tabindex=0`, `aria-label="Timeline, <range text>"`, `aria-describedby` instructions): Left / Right pan 25 % of the visible track, `+` / `=` zoom in, `-` zoom out, `End` jumps to now (focus stays); Ctrl / Meta / Alt combinations are ignored. The row handler in `PortfolioRows.onKeydown` (Up / Down / Left / Right) requires the focused element to be the row itself, so the two never both fire and row keys are unchanged. There is no Home key.
- **Axis** (`TICK_LADDER` / `selectTick` / `axisTicks` in `portfolioTimeline.js`, ONE table-driven place for steps and label formats; aligned with the owner's spec 6.1): steps 1 h, 3 h, 6 h, 12 h, 1 d, 2 d, 1 w, 2 w, 1 month, the smallest with >= 78 px per step; ticks come from local `Date` arithmetic per local day (DST safe: a nonexistent hour is skipped, a repeated one yields two ticks; 2 d = even local day index, weeks = Mondays, 2 w = every second Monday, month = the 1st). Labels: "HH:00", day "Sat 20" (bold; also at hour steps for midnight), 2 d / week "Dec 14" (owner's spec 6.1), month "Dec" / "Jan 2027". A label whose box overlaps the "Now" label box is dropped (`showLabel` false), labels that would leave the cell are dropped, ticks wholly outside are not returned. The "Now" label and line render only while now is inside the cell. The grid overlay lines use the same ticks.
- **Windowed loading** (`utils/portfolioWindows.js` pure, `stores/portfolioStints.js` queue, `composables/usePortfolioWindowLoader.js`): the store keeps `coverage` (the exact since / until windows fetched), `loadingRanges`, `failedRanges`, `tooLargeRanges`, `lastWant`. `ensureRange(want)` fetches only what is missing: ONE request in flight, pieces <= 30 d (All from the 17-day base = 3 requests), each gap grown to >= 7 d toward the pan direction, nothing before the earliest known session (floor) or older than 90 d, the plan is recomputed after every response. Responses merge through `mergeWindow` (incoming stints win inside their window, boundary-crossing duplicates collapse by `type:startMs`, overlapping same-type stints coalesce, overlay-touched sessions keep their local stint, sessions absent from the newest response are dropped unless the overlay created them). `status` changes ONLY for the first load / scope change (`PortfolioRows` scrolls to now on every status change); extra windows never touch it. 413: `limit=sessions` fails the range at once, otherwise it bisects (newest half first, down to a day, at most 6 extra requests per piece), then `tooLargeRanges` + the notice "Too many stints for Nov 3 – Nov 20. Pick a project or use a shorter range." (never retried until a scope change); 503 / network: `failedRanges` + notice with Retry, data stays, panning does not retry, `retry()` does. `refresh()` (#2437) is coalesced (one in flight + one trailing): every window turns stale (data stays) and only `lastWant` is refetched silently; other windows refetch lazily when panned to. `reconcile()` invalidates only time since the last sync (minus 15 min) and refetches silently. Hard memory cap `MAX_LOADED_STINTS` = 75,000: after a merge the covered slice (<= 7 d) farthest from the wanted range is evicted until under the cap. A scope change drops everything before its first request. The loader debounces view changes 250 ms (600 ms max wait), the first load and scope changes run at once, range buttons flush after the frame.
- **Loading state**: `PortfolioWindowStatus.vue` (in the grid overlay, below stints) hatches loading / failed / too-large ranges with `--pf-*` tokens (static under reduced motion), `aria-busy` on the grid and a visually hidden polite status line ("Loading history for Nov 3 – Nov 20") while ranges load. Rows and stints stay.
- **Per frame**: group rows cache the data-only union (`unionPieces`) and merge per frame (`mergePieces`); `drawRects` culls to the visible range before merging; the open-stint minimum-width clamp uses `x(nowMs)`; an end marker wholly outside the cell is not drawn. No row DOM windowing (D5 -> P14).
- **Tests**: `utils/__tests__/portfolioView.test.js`, `portfolioWindows.test.js`, the ladder / DST cases in `portfolioTimeline.test.js`, store cases in `portfolioStints.test.js`, `composables/__tests__/usePortfolioTimeNavigation.test.js` (loader + gestures), `components/portfolio/__tests__/PortfolioTimeNavigation.test.js`, e2e `tests/e2e/portfolio-time-nav.spec.ts` (request log, pan-back trace, 413 / 503, phone bar, Now-vs-tick geometry, frame-time probe, contact sheets with `E2E_SHOTS_DIR`).

## Portfolio status counts, filters and options panel (issue #2439, P6)

Left side of the control bar: options button, six status counts as one-click filters, a scope summary. All state is frontend only.

- **Count definitions** (`utils/portfolioFilter.js`): `classifySession` = `labelKind` (`utils/portfolioLabels.js`, the ONE first-match order behind `sessionLabel`: starting, processing, paused, error, unread, stopped, quiet, idle; `sessionLabel` output is pinned byte-identical by `utils/__tests__/fixtures/labelGridFrozen.json`) restricted to `processing | paused | error | unread | quiet | stopped`; starting, and idle with recent or unknown activity, belong to no count. A session is in at most one bucket (processing / paused / error beat unread; stopped + unread = Unread; unread idle = Unread, not Quiet; quiet = idle with activity >= 5 days). `STATUS_FILTERS` is the one table the bar, the panel Status list and the Key render from. Counts ignore the active filter and search, use `timeView.nowMs` (same as the row labels) and are computed once in `PortfolioView` from `sessionsInScope` (footer == rows == counts share one assignment).
- **State** (`composables/usePortfolioFilters.js`): `{status, query}` created by `PortfolioView` (instance state: cleared when the page unmounts, kept on scope change, not in the URL); one status at a time, the same one again clears. Inject default = inactive no-op, so standalone `PortfolioRows` mounts work.
- **Flat rule** (`buildPortfolioRows({filter})`): `makeSessionFilter` (trimmed case-insensitive substring, never a regex, on name, role and project name; the synthetic "No project" group is not matched by name; status AND query) gives a predicate; active = every match is a depth-1 root (no parents, no session carets), empty groups are dropped, group `items` / `sessionCount` / the P5 track union cover SHOWN sessions only (`totalCount` = "n of m" aria label). `p:` collapse is honoured while filtering; `s:` keys are neither read nor written and the collapsed Set is never mutated, so clearing restores the hierarchy exactly. Zero matches show `role=status` "No sessions match" + Clear under the header (the bar stays).
- **Panel** (`PortfolioOptionsMenu` + `PortfolioOptionsPanel`; sections Search, Status, [View: #2440 inserts here], Key; each injects its own state): non-modal `role=group aria-label=Options` disclosure anchored to the control bar (`z-index: 30`, above the sticky header 3 and the stint tooltip 20), single column <= 767 px. Esc: an Esc layer (`optionsPanel`, #2458; before it a bubble-phase listener) that closes, focuses the button when focus was inside or on the body and ignores an already handled (`defaultPrevented`) Esc; outside `pointerdown` closes without taking focus; Tab never closes; an open project list handles its own Esc first. The Key explains in words that "Quiet over 5 days" shares the idle ring.
- **P7**: see "Portfolio view options" below (View and Time range sections sit after Status).
- **Cost**: `countStatuses` at 1000 sessions ~0.4 ms median (50 runs); filtered `buildPortfolioRows` ~0.4-1 ms.
- **Tests**: `utils/__tests__/portfolioFilter.test.js`, `components/portfolio/__tests__/PortfolioFilters.test.js`, e2e `tests/e2e/portfolio-filters.spec.ts` (`E2E_SHOTS_DIR` writes contact sheets).

## Portfolio view options (issue #2440, P7)

Grouping, sort, density, collapse / expand all and the phone time range, all in the ☰ panel. No backend change.

- **Settings** (`composables/usePortfolioViewOptions.js`): module-level refs, per browser, plain-string keys `webui-portfolio-group` (`project|status|custom|none`, default project), `webui-portfolio-sort` (`created|name|activity|quiet`, default **created**), `webui-portfolio-density` (`normal|compact`, default normal). A missing, invalid or unreadable value falls back to the default silently; blocked / full storage never throws (the in-memory value still applies). Setters reject unknown values. `PortfolioView` provides it; a standalone `PortfolioRows` gets the defaults with inert setters. Nothing here reads or writes the overview's `agentSort*` (independent in both directions, tested). `groupingLabel` ("by project", "by status", "custom groups", "no grouping") feeds the scope summary through the existing `groupingLabel` prop.
- **Sort** (`utils/portfolioSort.js`, directions are fixed per option, final tie-break `session_id`, so order is a deterministic total order): Created = `created_at` oldest first (missing last, then `order`); Name = A-Z numeric-aware case-insensitive; Most recent activity = newest `activityMs` first (never active last); Longest quiet = ascending `activityMs` (quiet longest first), then never-active sessions, then live sessions (processing, paused, starting; "not quiet") last. Applies within each group and among hierarchy siblings; group order is fixed.
- **Grouping** (`utils/portfolioGrouping.js`, used by `buildPortfolioRows({grouping})`): project (unchanged, empty projects kept); status (Error, Paused on you, Processing, Unread, Idle, Stopped; bucket = `labelKind` order, so live states beat unread, unread = not live, stopped + unread = Unread, starting folds into Idle; empty groups hidden; keys `st:<key>`); custom (per project its `kanban_groups` in order, then Unassigned for a missing assignment or deleted group; empty groups hidden; label `Project › Group` when more than one project is in scope, else the plain name; "No project" = one plain group `cg:__none__`; keys `cg:<projectId>:<groupId|unassigned>`); none (no group rows; per-project parent trees, roots of all projects sorted together, a child follows its parent; root rows have `level` 1). Hierarchy (parents, carets, `s:` collapse) exists in project and none only; status and custom are always flat; an active filter forces the flat path in every grouping (grouping still decides the groups). The search predicate receives the session's PROJECT whatever the grouping. Status / custom group rows show no path (`cwd` empty) and no menu.
- **Collapse** (`usePortfolioCollapse`): one key set per grouping, so switching groupings keeps each state; persisted per browser since #2462 (supersedes the P7 reset on leaving): `localStorage` `webui-portfolio-collapse` = JSON `{project, status, custom, none: [keys]}` (`utils/portfolioPersist.js`; validated on read, <= 500 keys per grouping, silent fallback to expanded), written on every toggle / Collapse all / Expand all. Keys are id based and scope independent, so All and a single project share one state. `PortfolioView` prunes keys of deleted projects / groups / sessions ONCE per visit after `appDataStatus === 'loaded'`, against all stores (`collapseKeyExists`), never during the initial load. Collapse all / Expand all (View section) use the fully expanded row model of the current grouping (`setRowsProvider`): groups plus parents with children in hierarchy modes, groups only in flat ones.
- **Density**: `viewOptions.density` -> `TRACK_METRICS` (row 34 / 26 px) and a `pf-compact` class (12 px type and glyphs); the caret keeps a 32 px wide target and the whole row is the click target.
- **Panel**: `PortfolioOptionsView.vue` (three native radio groups styled as segments, Collapse all / Expand all buttons >= 32 px; selecting keeps the panel open) and `PortfolioOptionsTimeRange.vue` (shown only at <= 600 px, `usePortfolioNarrowBar`). `PortfolioRangeButtons.vue` is the one range component: in the bar when wider, in the panel when narrow (never both). Zoom and Now stay in the bar.
- **Tests**: `utils/__tests__/portfolioViewOptions.test.js`, `composables/__tests__/usePortfolioViewOptions.test.js`, `components/portfolio/__tests__/PortfolioViewOptions.test.js`, e2e `tests/e2e/portfolio-view-options.spec.ts`.

## Portfolio actions (issue #2441, P8)

Row / project / custom-group menus, the bottom confirmation bar, toasts and the Actions section of the options panel. Everything is provided once by `PortfolioView` (`providePortfolioActions({getScope, getProjectIds})`, `composables/usePortfolioActions.js`; instance state, inert default `{enabled: false}` so standalone row mounts render no buttons) and exposes `menus`, `toasts`, `confirm`, `fleet` plus the item builders and `runSession` / `runProject` / `runGroup`. P9 (selection) reuses the same menu, confirm and toast slots.

- **Rule tables** (`utils/portfolioMenus.js`, pure, tested over a state grid): session menu order = Open; Mark read | Mark unread (needs `last_completion_at`; disabled while processing); Start (stopped; disabled "Stopping…" while terminating); Restart (`isRestartable`, i.e. active / error, never paused or stopped; disabled while starting); Stop (processing / idle / paused; NOT error, where Restart is the recovery; disabled while starting); Edit session…; Manage session…; New session from this configuration; "Move to group" (the session project's custom groups + Unassigned, minus the current one; hidden without a project or groups). No Select / Show last turn. Project menu = New session in project; Edit project…; Show only this project (hidden when scoped to it); Resume (N); Stop all (N); N is live (stop = the engine's target rule `captureStopTargets`, i.e. not TERMINATED; resume = the persisted snapshot after `planResume`, `?` + disabled when the snapshot could not be read, never a silent 0). Custom group menu = Rename group…, Move up / down (edges disabled); status groups, Unassigned, the synthetic "No project" group and project groups under other groupings have none. Custom group rows now carry `groupId` (`unassigned` / `__none__` for the pseudo groups).
- **Menu** (`PortfolioMenu.vue` + `PortfolioMenuButton.vue` + `usePortfolioMenu.js`): one generic component fed an items array, teleported to `body` with `position: fixed` (rows clip overflow), placed by the pure `utils/menuPlacement.js::placeMenu` (below, flips above, clamps). `role=menu` / `menuitem`, roving focus over ENABLED items (arrows wrap, Home / End), first enabled item focused on open, Esc returns focus to the ⋯ button. Closes on outside pointerdown, select, resize, scroll outside the menu (ignored for 300 ms after opening), anchor leaving the DOM and when its items disappear (deleted session); items re-derive reactively. The ⋯ button is `data-pf-no-open` + `@click.stop` (the row never opens), quiet at rest, always visible on touch, 32 px wide (row height tall; compact rows are 26 px). Shift+F10 / ContextMenu on a focused row opens its menu.
- **Esc order**: one registry decides it since #2458 ("Portfolio selection mode" below); the P8 order (menu above the confirmation above the panel) is preserved and pinned by the P8 tests.
- **Confirmation bar** (`PortfolioConfirmBar.vue` + `usePortfolioConfirm.js`, grid area `selection` between the timeline and the footer): single slot, states `closed -> confirming -> running -> closed`. `ask` replaces an open confirmation (the old one performs nothing) and is REFUSED while `running` (toast "An operation is already in progress"); Cancel / Esc only act in `confirming`; `confirm` runs once (double click guarded) and a disabled Confirm (invalid fields) does nothing, also on Enter in a field. Focus goes to Cancel for destructive kinds, back to the invoking button on close; the region is `role=region` + polite `aria-live`. Resume fields (batch size, delay) start from the saved prefs, are validated whole-number (size >= 1, delay >= 0) with an inline error, and are used for that run only (never saved back).
- **Toasts** (`PortfolioToasts.vue` + `usePortfolioToasts.js`): success 2 s, info 4 s (both paused on hover / focus), warning / danger persist with Dismiss; `key` replaces in place (resume progress); max 3 stacked (auto-dismissing ones are dropped first); an always-present polite live region above the bottom region (`--pf-bottom-h`, measured by `PortfolioView`).
- **Fleet** (`composables/usePortfolioFleet.js`, on `utils/fleetEngine.js`): snapshots per project read with concurrency 4 on page load / scope change, re-read just before a Resume confirm and after an operation (after a STOP without releasing ACTIVE sessions: the live poll may not have flipped them to TERMINATED yet and the backend's entries are valid). Stop all text `Stop N sessions? M mid-turn will be interrupted.` (second sentence only when M > 0; mid-turn = processing + paused among the targets; project name in the context label); All scope `Stop N sessions in P projects?`. A request failure reconciles with progress in the bar (the bar stays `running` and the project stays busy until the 130 s window ends, unlike the Overview which unlocks at once). All-projects Stop / Resume run per project IN TURN, one failing project never aborts the next, and the final toast lists per-project outcomes. Single-session Stop is `terminateSession` and is NOT recorded in the snapshot. Resume uses `RESUME_MESSAGE` for sessions that were processing, `startSession` for the rest, in the confirm's batch size / delay.
- **Manage modal opened from the Portfolio (issue #2471)**: the row menu's Manage passes `{fromPortfolio: true, notify}` to `showModal('manage-session', ...)` (fallback: current route name `portfolio` at open time). `SessionManageModal` then never navigates away: End Session only terminates (no `disconnectSession`, `currentSessionId` untouched) and reports through `notify` (`Ended <name>` / `Could not end <name>: ...`, also on failure; the session page keeps navigating to `/` even on failure), Mark Unread skips its disconnect + `/project/<id>` push. Delete / Reset / Restart / Move to parent / Delete history already never navigate off a non-session route. New session from this configuration still navigates (deliberate). Tests: `SessionManageModal.portfolio.test.js`, e2e `portfolio-end-session.spec.ts`.
- **Edit page note** (AC5): `GeneralSection.vue` shows `utils/sessionRules.js::settingsTimingNote(state)` for an existing session: active = changes apply to the running session now; stopped / paused / created / error = at the next start; none while starting / terminating or for a new session. Edit session and New session navigate to the settings route (leave the page; the scope is kept in the URL).
- **Tests**: `utils/__tests__/portfolioMenus.test.js` (grids, placement, note), `composables/__tests__/portfolioControllers.test.js` + `portfolioFleet.test.js`, `components/portfolio/__tests__/PortfolioActions.test.js` (menus, the destructive-action checklist, Actions section, Esc order, toasts) and `PortfolioCrossSurface.test.js` (shared snapshot with the Overview), e2e `tests/e2e/portfolio-actions.spec.ts`.

## Portfolio selection mode (issue #2458, P9, PR-A)

Select mode, checkboxes, range, the selection bar, Mark read N, Move to group, the Esc layer registry and the compatibility matrix (PR-A), plus batch Start / Stop / Reset N (PR-B, below). Pure rules: `utils/portfolioSelection.js` (`visibleSessionIds`, `rangeBetween`, `triState`, `subtreeIds`, `pruneIds`, `applicable` (stop / start / unread / midTurn / projects: the one source for bar counts and later batch code), `moveAvailability`, `moveTargetItems`); `buildPortfolioRows` additionally returns `shownIds` (every session passing scope + filter + search, collapse independent; equals `shown`) and `projectOf`.

- **Controller** (`createPortfolioSelection` in `usePortfolioSelection.js`, created and provided by `PortfolioView`, returned as a `reactive` object so templates read `selection.active`): instance state `active`, `ids` (Set), `anchor`; never `uiStore.selectedSessionIds` (the overview's set). `PortfolioRows` registers a model provider (`setModelProvider`: rows, `shownIds`, `projectOf`, `expandedRows()`), the same seam idea as `collapse.setRowsProvider` without touching it. A watcher over the in-scope session ids prunes deleted / out-of-scope ids silently (filter-hidden ids stay); select mode stays on when the set empties; leaving the page discards everything.
- **Decisions D1-D6** (owner-approved): D1 in select mode a session row click (or Space / Enter) TOGGLES, shift = range over the rows on screen, Open session stays in the menu, a group row body still collapses; **the turn panel (P11/P12) must open a panel only when `!selection.active`** (it opens from the menu's "Show last turn"). D2 counts and batch actions act on selected AND shown; selected-but-filtered sessions stay selected and appear as "+K hidden by filter" with "Clear hidden". D3 Start N excludes ERROR (backend `STARTABLE_STATES`; Restart is the recovery). D4 Reset confirm sentence, concurrency 3; D6 Select all, header and group checkboxes include sessions inside collapsed groups / parents, a collapsed group with part selected is indeterminate. D5 Move to group needs all selected-shown sessions in ONE real project with at least one custom group; otherwise disabled with a visible reason line.
- **UI**: checkbox = first element of the name cell content (after the tree indent, `.pf-check`, 32 px target through negative margins, native `<input type=checkbox>`; `aria-label="Select <name>"`, group `Select <group>`, header "Select all shown"; group / header are tri-state through the DOM `indeterminate` property, re-synced after the click because the native click resets it). The track cell width and x never change (the name cell is fixed width). Selected row: `--pf-row-bg` accent tint + left accent bar on the sticky name cell; `aria-selected` on rows. `PortfolioSelectionBar.vue` sits in the `selection` grid area and is `v-show`n only while `selection.active` and the confirmation is closed (the confirmation takes the slot, selection untouched, `returnFocus` still lands because the bar stays mounted). Empty: "Select sessions" + hint + Select all shown + Done; selected: "N selected", "+K hidden by filter" + Clear hidden, Select all shown, Mark read N (only with unread, not while processing), Move to group, Done. `max-height: 40vh`, buttons wrap, 32 px targets. `PortfolioView.measureBottom` counts whichever bar is shown, so toasts sit above it.
- **Entry points** (pure rule tables take opt-in options, so standalone use is unchanged): session menu "Select" (after Open) and "Select with children (N)" (only with children; N includes the session; collapsed descendants included), project menu "Select all (N)" (shown sessions, disabled at 0), custom group menu "Select all (N)", options panel Actions "Select sessions…". `enter(ids)` ADDS to an existing selection; entering from one row makes it the range anchor.
- **Mark read N** (`actions.markReadSelected`): selected-shown unread (`sessionStore.isUnreviewed`, not processing), concurrency 6, selection kept, toast "Marked N read" / persistent danger "Marked X of N read; m failed: names". **Move to group** (`actions.moveSelected`): menu on the shared `PortfolioMenu` (Unassigned + groups, the group all selected share omitted), sequential `projectStore.assignSessionKanbanGroup`, one summary toast (this is not `moveKanbanGroup`, which reorders groups).
- **Esc layer registry** (`composables/usePortfolioEsc.js`): layers `{id, priority, isOpen(), close()}` registered by components for their lifetime; ONE capture-phase `document` listener (installed while at least one layer exists; a standalone mount gets a private registry) closes exactly one layer per Esc, the open one with the highest priority, with `preventDefault` + `stopPropagation`. It does nothing with no open layer, while a Bootstrap dialog is open (`.modal.show` or `uiStore.activeModal`), while composing, or for an already `defaultPrevented` Esc. Priorities: `turnPanel` 100 (seam for P11: register a layer, nothing else changes), dialog 90 (yield rule), menu 80, **confirm 75** (open only while `confirming`; a `running` confirmation ignores Esc and select mode does not end under it), projectSelect 70, optionsPanel 60, select 10 (`selection.done()`). The plan drafted confirm at 50; the P8 tests (confirmation closes before the panel) pin the old listener order, so it sits above the project list and the panel. `PortfolioMenu`, `PortfolioConfirmBar`, `PortfolioOptionsMenu` and `PortfolioProjectSelect` register layers instead of own listeners (their close bodies, incl. focus restore, are unchanged). A component cannot inject what it provides itself, so `PortfolioView` passes its registry to `providePortfolioSelection(ctx, {esc})`.
- **Tests**: `utils/__tests__/portfolioSelection.test.js`, `components/portfolio/__tests__/PortfolioSelection.test.js` (entry points, checkboxes, range, bar, Mark read, Move, the compatibility matrix), `PortfolioEsc.test.js` (registry unit + layered pairs through the page), e2e `tests/e2e/portfolio-selection.spec.ts` (real Backend with the mock SDK; `E2E_SHOTS_DIR` writes contact sheets).

### Batch Start / Stop / Reset N (issue #2458, PR-B)

`composables/usePortfolioBatch.js` (`createPortfolioBatch`, built by `createPortfolioActions` as `actions.batch`; the bar renders Start N / Stop N / Reset N from `batch.counts()`, each disabled at 0 with a title). All three use the single P8 confirm slot and `applicable()` of the selected AND shown sessions (`start` = created / paused / terminated, `stop` = not terminated, `reset` = not starting / terminating, `midTurn` / `resetMidTurn` = processing or paused). Targets are shown when the confirm opens and **recomputed at Confirm** (0 targets = "Nothing to ..." toast); hidden selected sessions are never touched; the touched real projects are `fleet.setBusy` for the run (☰ / project menus show "In progress"); a busy project refuses a new ask; the selection is cleared (`selection.clear()`, select mode stays) after a completed run and untouched by Cancel / Esc.

- **Stop** (parity with the overview's Stop Selected): `Promise.allSettled(terminateSession)`, successes `recordStopped` per project (fleet snapshot, Resume stays the single undo) then `loadSnapshot(release:false)`. Confirm "Stop N sessions? M mid-turn will be interrupted." (second sentence only when M > 0), danger, Cancel focused. Toast `Stopped X of N selected (n already stopped, m failed: names)`; failures persist (danger).
- **Start** (parity with Start Selected, minus ERROR): fields prefilled from `uiStore.resumeBatchSize` / `resumeBatchDelaySeconds`, validated by `fleet.parsePrefs`, `normalizeBatchPrefs` + `runResumeBatches` per project with the persisted snapshot's processing set (those get `RESUME_MESSAGE` through the queue instead of `startSession`; started ids leave the snapshot). Progress "Started 3 of 7" in the bar and a keyed info toast; final `Started X of N selected (n already active, k in error, use Restart, m failed: names)`.
- **Reset**: `sessionStore.resetSession` (PR-0) through `pool(..., RESET_CONCURRENCY = 3)`; `success === false` or a throw = failed. Confirm "Reset N sessions? Each conversation is cleared and restarted; the previous run is archived." + " M mid-turn will be interrupted." when M > 0; progress "Reset 3 of 12"; toast `Reset X of N selected (n starting or stopping, m failed: names)`.
- **Tests**: `PortfolioBatch.test.js` (checklist), `PortfolioBatchParity.test.js` (same fixture through `ProjectOverview` and the Portfolio; the ERROR exclusion is the one named difference; cross-surface snapshot), e2e `tests/e2e/portfolio-batch.spec.ts` (mock backend only; asserts no request leaves the app origin).

## Portfolio column width and name tooltip (issue #2470)

- **Width**: the Session column is resized by the handle in the header cell (`PortfolioNameResizer.vue`, `role=separator`, 12 px hit area, 24 px on coarse pointers; drag, Left/Right +-16, Shift +-64, Home/End = min/max, Enter or double click = reset). It acts only on the width: events stop at the handle, `touch-action: none`, the time gestures are bound to the track cells. `PortfolioRows` owns the width (`usePortfolioNameCol.js`, provided to the header) and writes inline `--pf-name-w` on `.pf-grid` only when a width is stored, so the header, rows and the overlay stay aligned from one variable. Defaults stay in CSS (320 desktop / 168 phone) and in `NAME_W_DEFAULT` (`utils/portfolioColumns.js`; a test asserts they agree).
- **Bounds** (`clampNameWidth`): desktop 140..max(default, min(640, grid - activity - 360)); phone 120..max(default, grid - activity - 48); select mode raises the minimum to 140. Stored values are clamped at USE, never rewritten.
- **Persistence**: `webui-portfolio-name-w-desktop` / `-phone` (plain integers 100..800, else default), per device class (`matchMedia('(max-width: 767.98px)')`, same breakpoint as the CSS). A phone width change keeps a grid at its right edge there (P5 scroll-to-now) without setting `userScrolled`.
- **Name tooltip** (`PortfolioNameTip.vue` + `usePortfolioNameTip.js`, one delegated listener set on the grid): only for a TRUNCATED `[data-pf-name]` (checked at show time). Mouse/pen: hover after 350 ms; keyboard: a row with `:focus-visible`; touch: 500 ms long press on the name (move > 8 px, lift or scroll cancels; the click after a fired press is swallowed; the tip leaves on the next pointerdown, scroll or after 5 s). Content: full name + description (the session's `latest_message`) as a muted second line. While a row's tip is up it drops its native `title` (`pfNameTipRow`), so there are no double tooltips; a fitting name keeps the native title. Esc hides the tip but is never consumed (it is not an Esc-registry layer).

## Portfolio history rebuild indicator (issue #2437, Part B)

The backend rebuilds missing processing history in the background (A7 contract: per session `history {coverage, covered_from, reason?}`, top level `history_rebuild {state: idle|running, sessions_total, sessions_done, sessions_unrebuildable, generation}` on `GET /api/portfolio/stints`; `GET /api/portfolio/history-rebuild` returns `{history_rebuild}`). Absent or malformed fields degrade to idle / `unknown` (old backend), so nothing shows.

- **Store** (`stores/portfolioStints.js`): `historyRebuild {state, total, done, unrebuildable, generation}`, `baseGeneration` (generation of the response the current base came from), per-entry `history {coverage, coveredFromMs, reason}` (`normalizeHistory` / `normalizeRebuild` in `utils/portfolioTimeline.js`). `refresh()` is a **silent** reload of the current scope: it never changes `status` (no skeleton; `PortfolioRows` scrolls to now on a status change, so `reconcile()` is not usable here), keeps a partial (413) load's 7-day window and notice, ignores a response overtaken by `load()` or a newer refresh, swallows errors, and keeps the local entry of any session whose live overlay changed while the request was in flight. `fetchRebuild()` reads the light endpoint (null on error).
- **Poll** (`composables/usePortfolioHistoryRebuild.js`, mounted by `PortfolioView`): the only Portfolio poll. Every 5 s, only while `state === 'running'`, the view is mounted and the document is visible (immediate poll on visible again). A generation different from `baseGeneration` -> one `refresh()`; running -> idle -> one final `refresh()`; errors leave the indicator as is.
- **Indicator** (`PortfolioHistoryRebuild.vue`): `role=status aria-live=polite` line directly above the footer (below the rows, so appearing never shifts them; independent of the 413 / 503 notice): "Rebuilding history… N of M", "… finishing" when done >= total, "…" with an unknown total; the title names unrebuildable sessions. Tokens only; the spinner is static under `prefers-reduced-motion`.
- **Tests**: store cases in `portfolioStints.test.js`, `composables/__tests__/usePortfolioHistoryRebuild.test.js` (fake timers), `PortfolioHistoryRebuild.test.js`, scroll / focus / selection preservation and 413 coexistence in `PortfolioView.test.js`, e2e `tests/e2e/portfolio-history-rebuild.spec.ts` (mocked rebuild that runs, advances, idles; `E2E_SHOTS_DIR` writes evidence frames).

## Viewed / unread signal (issue #2472)

Being subscribed to a session's poll stream is NOT viewing it: `POST /api/poll` never writes `last_viewed_at`.
The server learns "viewed" only from `POST /api/sessions/{id}/viewed` (`sessionStore.reportViewed`, skipped when the
loaded session is already read, errors swallowed so an older Backend without the route is harmless) and from `mark-read`.

- **`sessionStore.displayedSessionId`** (one computed) = the first non-null getter among registered *displayed sources*,
  or null while the document is hidden (`setDocumentVisible`). `isUnreviewed` suppresses only the displayed session, so a
  *current* session shown on the Portfolio still shows unread after Mark unread.
- **Registration seam**: `registerDisplayedSource(name, getter) -> unregister`. `composables/useViewedReporting.js` (mounted
  once in `App.vue`) registers `session-route` (route `session` whose id is the current session). The upcoming turn panel
  (P11), which shows a session's turn without the session route, registers its own source the same way; not built yet.
- **Triggers** (no timer): the displayed session changes (open, back from Portfolio, tab becomes visible) or its
  `last_completion_at` changes while displayed. Mark unread on a displayed session therefore sticks until the next trigger.
- **Upgrade note**: reload open tabs after upgrading the Backend; a stale tab never calls `/viewed`.

## Naming Conventions

- **camelCase**: Variables, functions, computed properties, store actions
- **PascalCase**: Component names, component file names
- **kebab-case**: CSS classes
- **UPPER_SNAKE**: Constants

## Development Workflow

```bash
# Terminal 1: Backend
uv run python main.py --host 0.0.0.0 --port 8001 --debug-all

# Terminal 2: Frontend dev server with HMR
cd frontend && npm run dev   # http://localhost:5173
```

Production build: `cd frontend && npm run build` → output in `frontend/dist/`
