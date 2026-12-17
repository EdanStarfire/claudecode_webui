# Changelog

All notable changes to claudecode_webui are documented here.
Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versioning: [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Relay inbound (stage 3a): the owner can instruct a session from their own Slack self-DM. A top-level message containing `!handle` is delivered through Socket Mode (app-level token) to that session, which starts if stopped and waits for idle if busy; replies in the thread need no handle and the session's replies there need no approval. Only the owner's own self-DM messages (no app/bot id, no agent marker) are ever instructions; edits, other users and channels are ignored. Library -> Relays shows the connection status and a "Receive instructions from Slack" switch. Known limitation: an instruction queued for a busy or stopped session is lost if the Backend restarts before it is drained (pre-existing queue behavior, #2362), and a later delivery failure is not reported back to Slack (#2103 stage 3a, part of #2103)

- Relay inbound (stage 3b-i): a session can watch Slack threads and channels. New relay tools `monitor_thread`, `monitor_channel` (keywords and/or people; both = AND), `unmonitor`, `list_monitors`. Matching messages are coalesced for about a minute and delivered as ONE message that is marked untrusted external content (fixed framing, nonce fence; never an instruction, no reaction or Slack post for monitored events); the session's own and other relay agents' posts are never delivered back. Creating a monitor follows the channel's read policy (blocked refused, unlisted prompts, refused in don't-ask and unattended sessions), the owner must be a member, the self-DM and DMs cannot be monitored. A blocked channel suspends the monitor and unblocking resumes it from then on. Flood limits (50 messages / 24 000 characters per message, `+N more` tallies, 12 envelopes per hour, auto-suspend after repeated flooded windows), a durable per-monitor cursor advanced only once the session received the envelope (a Backend restart redelivers, so a repeat is possible), instruction failure/cancel replies in Slack, queue panel "Slack monitor: N messages", a collapsed timeline card and humanized audit rows. Sessions started before the upgrade need a restart to see the new tools (#2103 stage 3b-i, part of #2103)

- Relay inbound (stage 3b-ii): a session can watch every Slack message that mentions the owner (`monitor_mentions`) and the direct and group messages other people send the owner (`monitor_dms`), optionally with keyword / sender filters. Creating one asks the owner ONE plain-language consent question (also in bypass mode; refused instead of asked in don't-ask and unattended sessions; an identical monitor is returned without asking); channels the owner blocked stay excluded, the owner's own messages, the self-DM and the session's own posts are never delivered. After a reconnect, DM / group-DM conversations are caught up per conversation and mentions through a newest-first Slack search whose every hit is re-fetched and checked against the echo rule before delivery (capped, fail closed, a gap notice tells the session when a backfill was incomplete). New REST routes list / pause / resume / delete monitors per relay or per session (audited with `source=owner`), the permission prompt gains a consent card and the audit view shows mentions / DMs rows. Sessions started before the upgrade need a restart to see the new tools (#2103 stage 3b-ii, part of #2103)

### Changed
- Relay inbound: a self-DM instruction that is accepted and about to be dispatched (top-level `!handle` or thread follow-up) now gets a `flying_saucer` (🛸) reaction from the relay on the owner's Slack message, so the owner sees it was received even if the agent is busy or stopped. Ignored, refused, late, rate-limited, replayed and non-self-DM messages get none; the reaction is added at most once (also across reconnects and restarts), never delays or blocks delivery, is removed again if delivery then fails, and is recorded in the relay audit log as "Slack acknowledgement". The instruction text delivered to the agent is shortened to the channel, thread timestamp and the reply-tool instruction, and the refusal of a reply containing `!handle` now explains why (#2364, part of #2103)
- Relay don't-ask mode now fails closed: a send (post, reply, upload_file, react) to an `ask` channel or a channel with no policy is refused immediately (`approval_unavailable_dont_ask` / `policy_unset_dont_ask`, audited as denied) instead of prompting; a read_thread / mark_read on a channel with no policy is refused the same way (it would have raised a choose-policy prompt). `auto`, `blocked`, `read_only`, other reads and all other modes are unchanged; bypass still prompts (deliberate). The mode is read per call, so switching needs no restart, and a prompt already waiting stays answerable. The send tools' descriptions (and read_thread / mark_read) now state the don't-ask and unattended behavior; existing sessions need a restart to see the new descriptions (#2360, part of #2103)

### Fixed
- Docker proxy: the sidecar no longer records all proxied traffic. `mitm.flows` (every request and response, including injected credentials) was written by default and mitmdump printed all headers to the sidecar output. Capture is now opt-in (`--debug-proxy-capture`, not implied by `--debug-all`), written through a redacting writer (credential headers, known secret values incl. URL-encoded / JSON-escaped forms, URL query, bodies; 32 MiB cap, HTTP only), headers are no longer printed, ALLOW/DENY lines and `access.log` carry no query string, a stale `mitm.flows` is removed at sidecar start, the proxy log directory is `0711` instead of `0777`, and the launcher's failure dump is filtered and limited to 200 lines. Rebuild `claude-proxy:local` and restart sessions (#2416)
- A permission prompt could log two `awaiting_permission` records on one tool card (one with an empty input) when the permission request reached the tracker before the assistant message announcing the tool call, as in a turn that started with a text-only message; the card now gets exactly one record carrying the full input, in every permission mode and for every permission-gated tool (#2355)
- Relay `search` now flags the agent's own self-DM posts as agent messages (the owner's message in the owner's self-DM that starts with the agent marker); messages elsewhere or from other users are never flagged by the marker (#2355, part of #2103)
- A `blocked` / `read_only` relay refusal now reaches the agent with the same structured detail (code, channel, action, policy) in default and Accept Edits mode as in auto mode; `blocked` still reveals nothing beyond "not accessible to this session" (#2355, part of #2103)
- Relay policy changes are now audited whatever made them: the session policy editor, a config save, create-time overrides and profile/template edits (once per changed target per tier edit, session-less, no per-session fan-out) join prompt answers in the relay audit log with old and new policy and a source (`editor`, `config`, `prompt`, `template`, `profile`); the audit viewer shows `old → new` with a source/tier tag (#2355, part of #2103)
- Relay approval for `ask` and unlisted channels never prompted in auto or bypass mode (the send failed with `approval_required` / `policy_unset`). The relay tool now raises the approval prompt itself, so channel policy holds in every permission mode: only a channel's `auto` policy sends without a prompt, bypass no longer fails closed, unattended sessions (denied prompts, ephemeral/scheduled, no permission callback) refuse immediately with `approval_unavailable`, and interrupting/stopping/restarting while a prompt waits ends the call refused (`approval_cancelled`). Prompts time out after 10 minutes (`approval_timeout`); the owner's decline is `approval_denied`; the relay audit log records `prompt_via` (`callback`/`handler`). In the rare case the tool card cannot be linked, the prompt appears on a standalone card (#2353, part of #2103)
- LiteLLM proxy failing to boot on every catalog-selected session after the #2177 litellm 1.98.0 → 1.105.1 bump — litellm 1.105 added a boot-time master-key check that our embedded proxy tripped on every start. Backend now provisions a per-boot, process-local `LITELLM_MASTER_KEY` (never exposed via config, logs, or any API response); a catalog session whose proxy failed to boot now fails clearly at session start instead of hanging or surfacing an opaque connection error (#2183)

## [1.6.0] - 2026-09-10

### Backend/Frontend Process Split
The app now runs as two processes: Frontend API (public-facing, relays every request) and Backend (owns all session execution — SessionCoordinator, ClaudeSDK, Legion, MCP tools). For the default single-user setup, Frontend auto-starts and supervises a local Backend transparently — no CLI or config changes are needed to upgrade. A genuinely remote Backend is supported via `--remote-backend-url`/`--remote-backend-token` (#1834, supersedes the reverted LOCAL/REMOTE dual-mode design from #1821/#1826)

### Auto Mode & Docker Session Config
- Customizable Auto Mode classifier config — `environment`/`allow`/`soft_deny`/`hard_deny`/`classifyAllShell` rules (#1891)
- Fixed Docker sessions failing to start when auto-memory-directory or Auto Mode settings were configured — the settings file wasn't being mounted into the container (#1895)
- Docker/BuildKit stderr classified before logging or forwarding, instead of surfacing as raw noise (#1881)
- Auto-started Backend reachable from Docker on native Docker Engine hosts; dynamic LiteLLM proxy port allocation (#1850, #1851, #1853)
- `mitm.flows` truncated and re-owned at proxy sidecar start to prevent stale-state buildup (#1879)

### OAuth & Shared MCP Servers
- Guided initial-authorization flow for standalone OAuth2 vault secrets (#1892)
- Confidential OAuth client support for pre-registered MCP servers; refresh-only OAuth2 vault secrets no longer require a mandatory scrub (#1870, #1872)
- Per-server custom OAuth callback path/port for Shared MCP servers; live tool list view and test-connect for MCP servers in Library settings (#1798, #1802, #1808)
- Token-refresh reconnect serialized against the reopen path; per-config open-lock scoping; connection-leak race on first-ever open closed (#1804, #1810, #1811)

### Remote Backend & Restart
- Dual-tier git drift display with independent restart targets; Backend restart now orchestrated before Frontend restarts (#1863, #1865)
- `remote_fetch_failed` warning surfaced in the restart branch/commit picker (#1880)
- Backend-unreachable log cascade collapsed into one suppressed notice; auto-start failure reasons propagated through `send_comm` errors (#1861, #1876)

### Analytics & Session Info
- Cache Write tokens surfaced in the analytics table and summary cards; per-turn usage/cost now computed as deltas instead of summed cumulative SDK snapshots (#1883, #1852)
- Analytics chart and summary cards correctly scoped to the active session/model filter (#1887)
- Session Info modal shows the actual SDK init-message config; real model identifiers shown instead of collapsing to "(unknown)"; model falls back to the SDK-reported value when no config override resolves (#1885, #1862, #1859)
- Subagent (Agent tool) token usage now captured in analytics (#1864)

### Messaging & Sync
- Live-polled user messages propagate `message_id` to close a reload dedup gap; `syncMessages()` dedupes by `message_id` instead of `id`; Frontend's local poll queue adopts Backend's real event cursor (#1888, #1878, #1889)
- Session-poll stall-heal liveness now derives from its own heartbeat (#1797)
- Collapsible comm cards with a summary header for `send_comm` (#1868)

### UI Polish
- Cross-project attention state surfaced in the breadcrumb nav header (#1893)
- Full-screen diff view for Edit entries in the Edits sidebar (#1855)
- Jump to previous/next turn-boundary message near autoscroll/read-aloud controls (#1856)
- Tool parameter/result panels overflow width instead of scrolling/wrapping; chrome header icons made visually consistent and semantically accurate (#1857, #1854)
- Agent breadcrumb session dropdown always fully expands (#1813)

### Session Config & Reliability
- Session `template_id` changes made after creation now persist; genuine session config customization detected via `model_fields_set` (#1874, #1882)
- CLI entrypoint crash fixed — replaced removed FastAPI `add_event_handler` with lifespan wiring (#1823)
- `legion_id` included in broadcasted schedule events (#1801)

### Message List & Performance
- Message list offset model and real DOM culling continue the virtual-scrolling work from 1.5.0; configurable delay between Resume All batches (#1792, #1793, #1794)

### Dependencies
- `aiohttp` bumped to 3.14.0; `vitest` bumped to 4.1.8; transitive dependencies upgraded to close Dependabot security alerts (#1624, #1622, #1816)

[1.6.0]: https://github.com/EdanStarfire/claudecode_webui/releases/tag/v1.6.0

## [1.5.0] - 2026-08-20

### Message List, Subagents & Performance
A full redesign of how the message list handles large sessions and concurrent subagents, plus a chain of performance fixes for typing/scrolling responsiveness.
- Full-bleed accented row layout replaces the old bubble/dot-strip timeline; concurrent subagents render as a persistent gutter with per-leg causal timeline and full transcript; permission requests move to a floating queue (desktop corner stack, mobile FAB + sheet) decoupled from the inline record (#1746)
- Virtual scrolling for the message list — only messages near the viewport render, so scrolling and typing stay smooth regardless of session size (#1748)
- Message textarea no longer forces a synchronous layout on every keystroke, and on large sessions measures against an offscreen clone instead of the live page — fixes typing lag that scaled with session size (#1786, #1787, #1788, #1790)
- Tool detail panels expand directly beneath the clicked pill instead of always at the end of the list (#1770)
- Backgrounded plain `Bash` calls no longer misrender as subagent cards, hiding the real command and output (#1775)
- Permission grouping/cleanup fixed for concurrent per-session requests; permission-mode and API-retry summaries reconstruct correctly on reload (#1753, #1757, #1758)
- Outbound comm row header/status placement and sender-recipient gradient styling corrected (#1759, #1762)
- Message history no longer truncates at a fixed cap on long sessions (#1749)

### Permissions & Secrets
- AskUserQuestion requests in the floating permission queue link to full context instead of showing Approve/Deny; AskUserQuestion answers no longer incorrectly show "No answers recorded" (#1776, #1777)
- Secrets settings UI shows how many sessions, templates, profiles, and MCP servers reference each secret, including OAuth2 client-secret dependencies (#1782)
- Basic Auth secrets now allow only a username or only a password (#1742)
- Permission prompt ordering race fixed with a backend barrier and frontend anchoring (#1715)
- `PERMISSION CALLBACK` log entries no longer silently dropped (#1718)

### Project Overview & Sessions
- User-managed kanban priority groups (#1734)
- Collapsible parent nodes in the minion tree, plus a fixed kebab menu icon (#1702, #1751)
- Resume Sessions runs in configurable batches, now with a configurable delay between batches (#1738, #1794)
- Automatic timestamp injection into user messages — per-profile/template/session, "every message" or "once per day", configurable timezone, applies to live and queued/scheduled messages (#1785)
- Clickable jump links between agents in a project (#1721)
- Resume All routes based on `is_processing` state at stop time (#1667)

### Notifications
- Global in-app notification tray for actionable events (#1729)
- Native browser/OS notifications alongside sound alerts (#1719)
- Notification tray no longer covered by agent chips; notifications fire only on genuine session state transitions (#1737, #1735)

### Settings & Configuration
- Extra environment variable editor under Isolation settings (#1700)
- Several `CLAUDE_CODE_*` toggles exposed directly in profile/template/session settings: process wrapper, max subagent spawn depth, max subagents per session, forward-subagent-text, background Agent execution (#1679, #1681, #1682, #1685, #1689, #1686)
- Live model switching without a session restart; `register_repo_root` real-time directory support without a restart (#1683, #1684)
- Branch/commit selection in the restart modal (#1763)
- Experimental breadcrumb navigation header, raw JSON view for unhandled system message types (#1739, #1745)
- `extra_env`/`max_subagent_spawn_depth` moved to the Features area; "default" permission mode now displays as "Manual"; `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` correctly wired (#1712, #1678, #1693)
- Settings sidebar groups stay visible with "No results" during search (#1701)

### UI Polish
- Escape fully exits Settings instead of only discarding a draft (#1750)
- Full-screen resource preview: handles a new file version correctly, stays anchored across reorders, supports video seeking (#1717, #1699, #1720)
- Full-screen markdown viewer preserves list indentation; low-contrast outline button borders fixed in the dark red theme (#1704, #1703)
- Collapse/expand chevron icon visibility fixed; skill re-invocation notice renders correctly; `send_comm` attachment chips resolve to the correct file version (#1709, #1727, #1736)
- Failed `send_comm` calls show the raw input and full error text instead of a bare failure badge (#1783)
- Sidebar panels with many entries no longer push other panels off-screen (#1784)

### Dependencies
- `claude-agent-sdk` bumped to 0.2.128 (#1668)

[1.5.0]: https://github.com/EdanStarfire/claudecode_webui/releases/tag/v1.5.0

## [1.4.0] - 2026-07-01

### Added
- **Hook events in parent session UI** — hook trigger/result events fired by minion agents are now surfaced in the parent session's message stream (#1350)
- **Emergency Stop All / Resume All** — bulk-stop all running sessions in a project from the overview page; a resume bar tracks the stopped batch and lets you restart them in one click (#1619)
- **Compact Agent Overview** — toggle a condensed view of the agent overview panel to fit more sessions on screen (#1618)
- **Schedule grouping and bulk actions** — schedules panel now groups rows and supports bulk pause/resume/delete (#1625)
- **Pre-compaction history distillation** — session history is summarised to a compact digest before context compaction, giving long-running sessions better continuity (#1637)
- **Mark as Read** — mark sessions as read from the project overview without navigating into them (#1648)
- **Run Now for schedules** — ⚡ button on each schedule row triggers an immediate run without shifting the cron time; shows a spinner while in flight and a brief inline error on conflict (#1662)

### Fixed
- **Streaming deduplication** — duplicate streaming chunks no longer appear in assistant messages (#1615)
- **Agent chip clipping** — agent chip labels no longer overflow or clip in the session header bar (#1616)
- **Sidebar panel headers** — right-sidebar section headers now render with correct styling (#1617)
- **Stop All pre-terminated exclusion** — Stop All no longer counts or resumes sessions that were already terminated before the action was triggered (#1621)
- **Scroll-to-bottom focus** — scroll focus behaviour corrected after navigating between sessions (#1632)
- **Auto-scroll persistence** — auto-scroll enabled/disabled state now persists correctly across session switches (#1633)
- **Orphaned AskUserQuestion blocks** — permission prompts that never received a response are now resolved on session reload instead of remaining in a permanently pending state (#1636)
- **Permission prompt display** — permission prompts render and resolve correctly following the SDK update (#1626)
- **Compaction state pill** — the compaction indicator in the session header correctly reflects live store state (#1644 related)
- **thinking_tokens suppression** — thinking-token content is correctly hidden in contexts where it should not be shown (#1644)
- **task_updated events — live** — agent task-update events are now displayed in real time during active streaming (#1655, #1656)
- **task_updated events — reload** — task_updated history is restored correctly when the page is reloaded; blank pills no longer appear (#1657, #1659)
- **Stop All resume count** — the resume-sessions bar count now decrements automatically whenever a stopped session restarts by any means (manual, scheduled, or API) (#1661, #1663)
- **MCP stale config snapshots** — MCP server settings no longer show inherited profile values as session-level overrides after a profile update; inherited snapshots are pruned at spawn time and on startup (#1660, #1664)

### Changed
- **claude-agent-sdk 0.2.93 → 0.2.107** — multiple patch bumps with SDK stability improvements (#1623, #1647, #1650, #1652, #1654)

[1.4.0]: https://github.com/EdanStarfire/claudecode_webui/releases/tag/v1.4.0

## [1.3.0] - 2026-05-30

### Added
- **HTML resource viewer** — HTML files registered by agents now open in a full-screen overlay with three modes: Rendered (authenticated iframe, default), Source (raw markup), and Pop-out (new browser tab) (#1608)
- **Flat list view for project overview** — toggle between tree and flat list layout in the project sessions view (#1604)
- **Mark Unread action** — manually restore the orange unread indicator on any session from the session management modal (#1602)

### Fixed
- **Outbound comm attachment chips** — send_comm attachment chips are now always clickable; backend resolves resource IDs at tool-result time instead of relying on a timing-sensitive frontend store lookup (#1609)
- **Stale session preview in minion tree** — visiting a session no longer permanently overrides its preview text for all future background updates (#1607)
- **Streaming placeholder content drop** — collect-and-replace approach prevents assistant message content being silently dropped when streaming placeholders were resolved mid-stream (#1603)
- **Session viewed timestamp** — unread indicator now clears correctly; timestamp is recorded at poll start rather than poll end, preventing a race that left sessions incorrectly marked unread (#1600)
- **Diff panel untracked directories** — untracked directories are now expanded to individual files in the diff panel; tree view added (#1596)
- **Peek stack overflow** — recursion depth sentinel added to prevent stack overflow on deeply nested peek chains; depth cap is configurable (#1592)
- **Schedule pagination** — `loadSchedules` now auto-paginates to retrieve all schedules instead of silently truncating to the first page (#1591)
- **Unreviewed indicator** — clears immediately on session selection without waiting for the next poll cycle (#1594)
- **System messages in project overview** — status and requesting SystemMessages are excluded from last-message display and sync (#1576, #1590)
- **LinksPanel reactivity** — links panel now correctly updates when the session's link list changes (#1578)
- **Streaming after session restart** — streaming resumes correctly after a session is restarted or reset (#1580)
- **Reparent membership check** — uses `get_all_descendants` to correctly detect circular reparent attempts across the full hierarchy (#1582)
- **Settings navigation** — always returns to the last content route when exiting the settings panel (#1588)

### Changed
- **Dependency bumps** — `black` 26.1.0 → 26.3.1, `pytest` 9.0.2 → 9.0.3, `idna` 3.11 → 3.15, `python-dotenv` 1.2.1 → 1.2.2 (#1574)

[1.3.0]: https://github.com/EdanStarfire/claudecode_webui/releases/tag/v1.3.0

## [1.2.0] - 2026-05-26

### Added
- **Per-session opt-in streaming text rendering** — enable "Stream Assistant Text (experimental)" in Session → Settings → Features to see assistant responses appear word-by-word as they are generated; uses comark's native streaming API with thinking block support, live caret indicator, and a global operator kill switch (`features.streaming_text_enabled`) (#1571)

### Fixed
- **LiteLLMParamsEditor crash** — `addRow()` no longer crashes when adding provider parameter rows due to a Vue ref auto-unwrap issue in the `:ref` callback (#1571)
- **count_tokens log noise on OpenAI-catalog routes** — LiteLLM no longer attempts a doomed round-trip to `api.openai.com/v1/responses/input_tokens` for every token count request; local tiktoken fallback is used directly, eliminating error log noise and wasted API traffic (#1570)

### Changed
- **claude-agent-sdk → 0.2.87** (#1569)

[1.2.0]: https://github.com/EdanStarfire/claudecode_webui/releases/tag/v1.2.0

## [1.1.0] - 2026-05-25

### Added
- **Collapsible right sidebar panels** — replaced tab bar with stacked expandable sections (#1540)
- **Schedules** — session-scoped panel, disposable repeat-count scheduling, and inline `__new__` creation flow (#1539, #1541, #1562)
- **Agent-registered persistent links** — agents can pin links to their session panel (#1543)
- **Video resource support** — `.webm`/`.mp4` files displayable in resource gallery (#1555)
- **MCP reconnect button** — always visible in server detail, not just on error (#1554)
- **Unread session state** — orange indicator for completed-but-unviewed sessions (#1517)
- **Secrets section redesign** — matches settings layout (#1561)

### Fixed
- **Edits panel** — repaired data display (backend block detection), removed `/dev/null` false positives, fixed "just now" timestamps, and resolved dark mode unreadable text with intrusive banner replaced by tooltip (#1564, #1566, #1568)
- **Session navigation** — autoscroll race condition, instant switch-back via KeepAlive, scroll position persistence, and duplicate loadMessages on deep-link (#1518, #1521, #1525, #1528, #1529, #1557)
- **Emoticon escaping** — letter-based emoticons no longer mangled in markdown (#1534)
- **Agent ordering** — consistent sort in segmented session bar (#1535)

### Changed
- **Rebranding to ccWebUI** — new favicon, header logo, PWA manifest, and auth-exempt public assets (#1556, #1558, #1559, #1560)
- **claude-agent-sdk → 0.2.85** (#1533)

[1.1.0]: https://github.com/EdanStarfire/claudecode_webui/releases/tag/v1.1.0

## [1.0.0] - 2026-05-22

### Added
- **Legion multi-agent system** — spawn, manage, reparent, and monitor minion hierarchies within projects; compact tree nodes with role subtitle; per-status background tint on minion cards; minion count badge navigates to project overview
- **LiteLLM provider catalog** — full multi-provider model routing with per-tier model assignment, drop_params toggle, per-instance storage, and proxy log UI
- **Scheduled message system** — cron-based schedules with script-type support, conditional filter scripts, history rotation with aggregate metrics, and MCP tools for minion self-management (`create_schedule`, `update_schedule`)
- **OAuth 2.1 vault secrets** — import, auto-refresh, and reconnect recovery for OAuth tokens; proxy credential injection with per-chunk stream scrubbing for MCP, scheduled scripts, and SSE
- **Shared upstream MCP connections** — opt-in passthrough to upstream MCP servers with shared connection lifecycle management
- **Secret references in MCP headers** — HTTP MCP server header values can reference vault secrets
- **Docker proxy enhancements** — allow-all outbound sentinel (`*`), proxy log UI, ZlibError handling for compressed responses
- **Message Queue UX** — clear history button, schedule name label with full-prompt tooltip, timestamps on every queue item
- **Reparent minions** within the legion hierarchy via the session management modal
- **Analytics improvements** — 4-series token cost breakdown chart, mobile viewport support, continuous time axis
- **Alphabetical sort** for agent chips and minion tree nodes
- **Configurable token pricing** UI in app settings
- **Image rendering** in ResourceFullView when a Read tool result contains image data
- **Reconnect button** for OAuth2 vault secrets visible in all health states

### Changed
- Markdown rendering migrated from `marked` / `DOMPurify` / `mermaid` to `@comark/vue` — full MDC component support, mermaid diagrams, KaTeX math, Cytoscape graphs, external links open in new tab
- MCP Servers section moved from Application to Library in settings sidebar
- Session memory now uses Claude Code's built-in memory system instead of a custom implementation
- GitHub token provisioned via vault secret injection instead of `~/.config/gh` host mount
- `claude-agent-sdk` bumped to `0.2.82` with corresponding CLI updates
- Full dark-theme audit — hardcoded colours replaced with Bootstrap 5.3 CSS custom properties across all UI components

### Fixed
- Cross-task cancel scope violation in `SharedMcpConnectionManager` — OAuth token refresh no longer crashes MCP connections (#1506)
- Silent consumer death — watchdog detects when `consume_all_responses` exits unexpectedly and surfaces a visible error instead of a frozen session (#1508)
- Chip navigation desync — `currentSessionId` now commits synchronously on click so URL, chip highlight, and message list always agree (#1509)
- Session message contamination — switching sessions now remounts `MessageList`, preventing previous session's messages from bleeding through (#1512)
- comark `:digit` crash — bare port references like `:8001` in assistant messages no longer throw `InvalidCharacterError` (#1516)
- comark frontmatter blanking — messages beginning with `---` no longer render blank (#1495)
- System messages excluded from latest_message display in the minion tree (#1499)
- Proxy credential scrubbing for OAuth MCP, scheduled scripts, and SSE (#1426)
- Analytics turn recording, schedule error counter, and numerous targeted UI and backend fixes

[1.0.0]: https://github.com/EdanStarfire/claudecode_webui/releases/tag/v1.0.0
