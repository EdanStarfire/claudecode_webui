# At a Glance acceptance report (issue #2640, AG12)

Checks the At a Glance plan (stages AG1 to AG11, #2629 to #2639) against the acceptance criteria AC2 to AC11 of #2640.
Run date 2026-12-29, base `main` 7804117f plus this PR. Where the issue list and spec section 13 differ, the owner's later decisions apply (split navigation, blocked sessions only under Blocking, badge = Blocking + Unread).

## Method

- **Data set**: `uv run python backend/tests/at_a_glance_demo.py seed --data-dir DIR` (app stopped, empty dir). It writes through the real managers: 100 sessions (20 will hold an open prompt, 40 unread, 6 errored, 4 named after mock fixtures so they can really run; 5 projects and 10 project-less), 2 ephemeral sessions, 300 follow-ups (210 open, 30 snoozed, 30 done, 30 ignored; both directions, overdue / today / later / undated), 16 schedules (healthy, paused by owner / agent, auto-paused, two legacy paused rows without a reason, failing prompt and script, six missed causes, internal auto-resume), analytics rows for the digest, and agent-written markup in headlines, errors, prompt summaries and follow-ups. The expected numbers are printed and saved as `aag_expected.json`; `backend/tests/test_at_a_glance_demo_seed.py` loads the seed back and checks them against the real readers (session rules, follow-up service, schedule classification, digest query).
- **Stack**: `... serve --data-dir DIR --port 8120 --token T` runs the real Backend with the mock SDK and raises the 20 prompts through `PermissionService.request_decision` (prompts are in memory only, so `serve` raises them at every start and refills one whenever one is answered). The Frontend API runs as a separate process (`main.py --remote-backend-url ... --debug-all`). `... churn` is a REST client that answers prompts, flips read state and edits follow-ups.
- **Checks**: `frontend/tests/acceptance/at-a-glance-2640.spec.ts` (16 tests, `npx playwright test -c playwright.aag.config.ts`, header of the file lists the commands) for AC2, AC6, AC7, AC8; scratch Playwright scripts for AC4 and AC5 (procedures below); the existing e2e specs, run one at a time under the gate lock, for AC9. Final run of the acceptance spec on a fresh seed: **16 passed, 0 failed** (55 s).

## Summary

| AC | Result | Notes |
|---|---|---|
| AC2 functional | **pass** | 8 tests; replies: failed / expired covered by backend tests, rest live |
| AC3 a real day | **pass** (2026-12-29, owner backend) | section "AC3" below: 2 items, 2 useful, 0 duplicate/unnecessary/missing |
| AC4 scale | **pass** | 17 requests on load with 5 and with 100 sessions; two follow-up issues filed (#2654, #2655) |
| AC5 resilience | **pass** | sleeping device is emulated |
| AC6 display | **pass** | 4 themes x 4 widths, contrast, no horizontal scroll, 44 px; one header fix (below) |
| AC7 accessibility | **pass after fix** | focus fell to `<body>` after Mark read: fixed here |
| AC8 security | **pass** | |
| AC9 no regression | **pass after fixes** | 1 px header overflow at 360 px and one stale spec expectation: fixed here |
| AC10 full gate | **pass** | `test_gate.py --full --report`, summary at the end | |
| AC11 documentation | **pass** | API reference matches the shipped responses; both instruction files within the limit |
| T4 upgrade | **pass, observed in place** (2026-12-29) | section "T4" below |

Defects fixed in this PR: (1) keyboard focus fell to `<body>` when a row left Unread or Schedule health; (2) the header's At a Glance button made the 360 px header 1.06 px wider than its padding; (3) `portfolio-shell` expected the Overview at `/` (it moved to `/overview` with AG5). Filed: #2654, #2655.

## AC2 functional (8 tests, all pass)

| Check | Evidence |
|---|---|
| Landing page `/` and `/at-a-glance` alias; Overview reachable at `/overview`; switch to Portfolio and back through the At a Glance button; the stored Overview / Portfolio choice survives and applies on the way back; saved links `/project/<id>` (redirects to Portfolio under the stored choice) and `/session/<id>` | `navigation: landing page, view switch, stored choice, saved links`; vitest `landingPage.test.js`, `PortfolioViewSwitchAtAGlance.test.js` |
| Badge = Blocking + Unread, each session once: 26 + 40 = 66, equal on At a Glance, Overview, Portfolio and Analytics; no Blocking session appears in Unread; no row twice | `badge = Blocking + Unread, each session once, on every page; membership is exclusive` |
| Errored sessions (6) and sessions waiting on a prompt (20) only under Blocking; a prompt answered elsewhere (REST, as another tab or the session view would) clears its card live; a card opens the turn panel, Esc closes it | `blocking cards open the panel, clear wherever the prompt is answered`; e2e `at-a-glance-attention-2633` |
| Mark all read (40 rows leave, badge 66 -> 26) and Undo (40 rows back, badge 66) | `Mark all read and Undo; badge follows` |
| Follow-ups: overdue chips first ("Overdue 4d" ... "Today", "In 2d", "No date" in Your next actions; "Overdue 4d" ... "Tomorrow", "In 2d" in Waiting on others); Mark done, Snooze (Tomorrow), Ignore, Reopen from the Snoozed list, and Mark done on the others list act through the UI and are confirmed against `GET /api/followups`; no row twice | `follow-ups: order, due chips and every action of both lists` |
| Replies: paused queue keeps the reply queued (`replied`, `reply.state: queued`); cancelling the queued item returns the item to `open` with the text kept (`undelivered_reply`) and the row shows it; after resuming, the second reply is delivered and the session history only grows (no reset); a reply to a session in ERROR is refused (409) | `replies: queued without a session reset, paused queue, cancelled, session in error`. Failed and expired replies, restart reconcile, requeue, `reset_session=False` against the queue default: backend `test_issue_2637_followup_reply.py` (`test_undelivered_returns_item_with_text[...]`, `test_reply_never_resets_session_even_with_reset_default`, `test_restart_reconcile`, `test_requeued_reply_is_followed`, `test_session_in_error_cannot_receive`); vitest `AagFollowUps.test.js` |
| Schedule health: 2 auto-paused (one is a legacy row proven by its failure count; the legacy row without failures is owner-paused and not listed), 2 failing, 6 missed (downtime, still queued, still running, ephemeral busy / waiting / error), total 15 (auto-resume not counted); ephemeral rows offer History, not Open | `schedule health: every kind, history instead of Open for ephemeral`; `backend/tests/test_issue_2638_schedule_health.py`; vitest `AagScheduleHealthSection.test.js` |
| Digest against the prepared set: 25 turns to review (complete), 20 sessions waited (12 seeded + 8 raised by `serve`), 6 errors, followups due 30 (29 after one was closed in the run), 20 new asks, $0.2625 over 5 turns | `digest numbers against the prepared data set`; the seed test checks the seed-only numbers (12 waited, 30 due); e2e `at-a-glance-digest-2639` |

Chip texts seen: `next: Overdue 4d, Overdue 3d, Overdue 2d, Overdue 1d, Today, In 3d, In 5d, No date, In 2d; waiting: Overdue 4d ... Today, Tomorrow, In 2d`.

## AC3 a real day with real agents: PASS (2026-12-29)

Three real sessions on the owner's restarted backend (Day-A, Day-B, Day-C), small realistic tasks, follow-ups never mentioned. Stored state read back with `list_followups(include_closed=true)`.

| Session | Recorded | Rating |
|---|---|---|
| Day-A (rounding helper; test blocked on a key promised by Priya Nair for Thursday) | one `others` item (who, due 2026-12-31, why with placeholder caveats); when the date slipped it **updated** the item (due 2027-01-04 + note), no duplicate | useful |
| Day-B (changelog script; owner decides section order) | one `you` item; **closed** it with a reason after the owner decided; did not record its optional breaking-change offer | useful |
| Day-C (self-contained log parser) | nothing | correct |

2 items, 2 useful, 0 duplicate, 0 unnecessary, 0 missing. AG9 T7 (real reply, both outcomes) also passed on Day-A: a non-closing reply made the agent update the item (context kept, no session reset); "Reply and mark done" closed it at once and the agent was told so (details on #2640). Minor: `list_followups` does not show an agent its own update notes.

(The original procedure is kept below for repeat runs.)

Not possible without a logged-in `claude` CLI. Procedure for the owner (restarted Backend with this build):
1. Restart the sessions that should record asks (running sessions have no follow-up tools; `GET /api/followups` lists them in `no_tools_sessions`, the composer says so).
2. Run at least three agents through a normal working day.
3. At the end, rate every item (`GET /api/followups`, `GET /api/sessions/{id}/followups/closed`, `.../{fid}/history`) as useful, duplicate, unnecessary or missing (a thing the agent asked that was not recorded), and count agent updates and closes (history entries by `actor: agent`).
4. Check the page while it runs: no permission prompt for the tools (they never prompt, so no Blocking card appears for an ask).

## AC4 scale

Data set: 100 sessions, 20 open prompts, 40 unread, 300 follow-ups. Same machine, production build, 1440 x 900, cold load of `/#/at-a-glance` (`pw_aag_load.mjs`-style response log).

| | 5 sessions | 100 sessions |
|---|---|---|
| Non-poll requests on load | **17** | **17** (plus 2 poll requests in both) |
| Page visible (`at-a-glance-view`) | 646 ms | 763 ms |
| Bytes of those responses | 19 KB | 620 KB |
| Rows (Blocking / Unread) | - | 26 cards (20 prompts + 6 errors) / 40 |

Per request at 100 sessions (bytes; the page asks some twice, see #2655): `/api/sessions` 287 KB for 2 requests, `/api/followups` 257 KB for 2 (one response 127 KB for 255 listed items), `/api/attention` 47 KB for 2 (one 23 KB), `/api/schedule-health` 13 KB for 3 (one 4.8 KB), `/api/projects` 12 KB, `/api/config` 3 KB, `/api/digest` 278 B. No request per session, none for history.

Responsiveness over 10 minutes of live changes (`serve` + `churn`: 454 prompts answered, 281 sessions marked read, 361 marked unread, 291 follow-ups created, 298 closed, 0 client errors; the page open throughout):

| Measure | Result |
|---|---|
| Long tasks (> 50 ms) | 2 in 10 min (max 220 ms, total 409 ms) |
| Frame delay probe (every 200 ms, 3034 samples) | p50 4.1 ms, p95 12.7 ms, max 37 ms |
| Wheel scroll probe every 30 s | 38 to 113 ms |
| DOM nodes / JS heap | 9326 -> 8017 nodes; 22.3 -> 27.7 MB |
| Duplicate rows at any probe | 0 |
| Non-poll requests | 439: 432 `GET /api/sessions/{id}/mcp-status` (app-wide: every session that turns active fetches it, displayed or not: **#2654**), 11 digest refreshes (60 s timer), the load requests |
| Consistency | every 30 s probe matched the API (26 cards / 10 to 23 unread); the final snapshot differed by 2 cards / 1 row because the churn was still answering prompts; settled comparisons are in AC5 |

## AC5 resilience (`pw_aag_resilience.mjs`, all converge, no duplicate rows)

Convergence = Blocking count, Unread count, badge and row keys equal the state computed from `/api/attention` + `/api/sessions`, no duplicate row keys.

| Scenario | Result |
|---|---|
| Lost connection (browser offline 20 s; meanwhile 2 prompts answered and 3 sessions marked read on the server) | after reconnect: converged in 3.3 s without reload (unread 40 -> 37) |
| Server restart (Backend stopped, 8 s down, started again; prompts are in memory, so new ones are raised) | converged, 26 cards, no duplicates; the header indicator shows "backend unreachable" after about 20 s; while down the page keeps showing its last state |
| Two tabs (Mark read in tab A) | tab B dropped the row within 10 ms of the response; both tabs converged, 63 = 26 + 37 |
| Sleeping device (emulated: page hidden 75 s through `visibilitychange`, server changes meanwhile) | 0 digest requests while hidden; converged on wake. A real sleeping device (suspended timers and sockets) is not reproducible here |

Evidence: `aag_run/shots/ac5-offline.png`, `ac5-backend-down.png`, `ac5-after-restart.png`.

## AC6 display (all pass)

`AC6 <theme>` tests: 4 themes (light, dark, sensitive-light, sensitive-dark) x 1440 / 860 / 390 / 360 px.
- **No horizontal scroll** (document and no element wider than the viewport): pass in all 16 combinations.
- **Contrast** (WCAG, 4.5:1; section heading, count, kind chip, waiting time, headline, follow-up text and chip, schedule detail, digest label and number): pass in all 16; per-element ratios in `aag_run/sheets/contrast-report.md` (not committed).
- **44 px targets** at 860 / 390 / 360 with a coarse pointer: every control of the page and of the header's At a Glance button and view switch resolves a 44 x 44 box around its centre to itself ("all controls reach 44 px" in all 12 combinations). The rest of the shared header (breadcrumb parts) is outside this pass.
- Contact sheets (one per theme, four widths): `aag_run/sheets/aag-<theme>.png`.
- Found and fixed: with the At a Glance button the 360 px header was 1.06 px wider than its 8 px padding (`portfolio-shell` T8 failed); the button's padding at <= 480 px is now 4 px.

## AC7 accessibility (pass)

- Keyboard only: focus a Blocking card button, Enter opens the panel, Esc closes it and focus returns to the same button; Mark read by Enter; Undo by Enter. Follow-up editors, snooze and ignore are covered by `AagFollowUps.test.js` and the AC2 test.
- **Defect found and fixed**: after Mark read (and Resume in Schedule health) the focused row vanished and focus fell to `<body>`. New `composables/useVanishFocus.js` (the Blocking card rule, shared): focus moves to the row now in its place, else the previous one, else the section heading. Test: `useVanishFocus.test.js` (4 cases); the e2e `AC7 keyboard only` failed before the fix and passes after (focus on "Mark unread-01-release-notes read").
- Esc order: the open follow-up editor closes before the turn panel, then the panel (`AC7 Esc order`).
- Names and headings: no visible control without an accessible name; headings `h1 ccWebUI, h1 At a Glance, h2 Last 24 hours, h2 Blocking 26, h2 Your next actions 138, h2 Unread, h2 Waiting on others, h2 Schedule health` (counts are inside the headings). Observation: the page has two `h1` (the app title and the page title); not changed.
- Reduced motion (`prefers-reduced-motion: reduce`): no animation or transition on the page.
- Not testable here: a real screen reader. The names above are what one would read.

## AC8 security (pass)

- Markup (`<img src=x onerror=alert(1)> <b>bold</b> **md** [link](javascript:alert(1)) `code``) in an unread headline, an error text, prompt summaries, a follow-up and a schedule failure is shown as literal text in Blocking, Unread, Your next actions, Waiting on others and Schedule health (all five sections checked, expanded lists included): no injected element, no `<b>` / `<i>` / `javascript:` link, no dialog.
- `GET /api/attention`, `/api/followups`, `/api/digest`, `/api/schedule-health`: no key named config, links, extra_env, secrets, tokens, credentials, working_directory, tool input; sentinel values placed in the config and links of three sessions (`ZZ-SECRET-9931`, `ZZ-LINK-9931`) do not appear.
- Logs: Backend and Frontend ran with `--debug-all`; `grep` of the data-dir logs and the process output of the acceptance run and of the 10 minute churn run for the follow-up texts, prompt command / question texts, headline texts, error texts and reply texts (19 patterns) found **0** matches.

## AC9 Portfolio and Overview (pass after fixes)

Existing e2e specs, one at a time under the gate lock (real Backend, mock SDK):

| Area | Spec | Result |
|---|---|---|
| Turn panel | `portfolio-turn-panel` | 14 passed |
| | `portfolio-panel-modes` | 7 passed |
| | `portfolio-turn-menu` | 2 passed |
| | `portfolio-turn-reply` | 13 passed |
| Header | `portfolio-shell` | 10 passed, 2 skipped (after the two fixes below) |
| | `breadcrumb-project-route`, `app-load` | 1 + 2 passed |
| Read state | `portfolio-unread-2472` | 6 passed |
| | `portfolio-unread-turns-2488` | 2 passed |
| Queue | `queue-rows-2433` | 2 passed, 1 skipped |
| | `portfolio-turn-queue-follow-2613` | 1 passed |
| Schedules | `schedule-mark-unread-2616` | 1 passed |
| Actions | `portfolio-actions` | 5 passed |
| At a Glance | `at-a-glance-attention-2633`, `at-a-glance-digest-2639` | 2 + 6 passed |

Two failures in `portfolio-shell` (both from earlier AG stages, fixed here): T8 (the 1 px header overflow, see AC6) and the keyboard test, which still expected the Overview at `/#/` (AG5 moved it to `/#/overview`).

## AC10 full gate

`uv run python scripts/test_gate.py --full --report` run once at the end under the gate lock (summary at the end of this report): PASS.

## AC11 documentation (pass)

- `.claude/API_REFERENCE.md` against the live responses: `/api/attention` (all session, prompt, error, unread and headline keys), `/api/followups` (all 19 item keys, `today`, `utc_offset_minutes`, `no_tools_sessions`), `/api/schedule-health` (all 17 problem keys), `/api/digest` (all keys incl. `spend`) match the documented shapes; all follow-up routes (get, closed, history, create, patch, done, ignore, snooze, reopen, reply, dismiss), the `attention_changed` and `followup_updated` events and the `followup_reply` trigger are documented. No change needed.
- Instruction files: root `CLAUDE.md` 38,625 -> 35,996 bytes (limit 36,000), `frontend/CLAUDE.md` 44,851 -> 37,890 bytes (limit 38,000). Cuts are listed in the PR body; every current-state rule is kept; the At a Glance section of the frontend file now states the final behavior (route `/`, digest strip, reply composer, badge rule) instead of "an empty stub".

## T4 upgrade: PASS, observed in place (2026-12-29)

The owner restarted onto the new build with the existing production data directory (an upgrade in place). Observed on the live page: Unread rows with real headlines; the digest strip with the "turns to review is incomplete" note and a correct spend after the #2651 usage fix; schedule health reads "2 of 2 healthy" (the legacy-paused-schedule case did not occur in this data directory and is covered by unit tests only).

(The original procedure is kept below for repeat runs.)

Emulated here only for the data shapes: the seed holds an ERROR session with no error time, unread sessions without a stored headline, and paused schedules without a reason (read as owner-paused, or auto-paused when the failure count proves it): all show as described. With a real pre-AG1 data directory:
1. Stop the Backend, copy the data directory, start this build on the copy.
2. Unread sessions: headlines are filled by the bounded catch-up (`GET /api/attention`, `headline_missing` turns false within a minute, at most 300 sessions); until then the row says "Summary not available yet".
3. Paused schedules: owner-paused unless `failure_count > max_retries`; `GET /api/schedule-health` lists only the failure-paused ones.
4. Open prompts: none after the restart (memory only); sessions left paused show as plain Blocking cards.
5. Digest: `turns_to_review_complete` is `false` until 24 h after the first start (`digest_meta.unread_tracking_since`).

## Findings filed

- #2654: every session that turns active fetches its MCP status, displayed or not (432 requests in the 10 minute run).
- #2655: cold load requests `/api/sessions`, `/api/projects`, `/api/followups`, `/api/attention`, `/api/global-groups` twice and `/api/schedule-health` three times (same with 5 sessions; about half of the 620 KB is repeated data).
- Observations, no issue: two `h1` on the page; the page keeps showing its last state while the Backend is unreachable (only the header indicator changes, after about 20 s).

## Full gate summary (AC10)

```
Full test run 20261229T005136Z  commit 7804117f81 (feat/issue-2640)  workers 4
Result: PASS   total wall 17:40

Phase wall times: default 5:50 (exit 0), slow 2:52 (exit 0), slow-two_process_e2e 2:08 (exit 0), vitest 6:50 (exit 0)

group                     tests  passed  failed  skipped  test-time
archive                      95      95       0        0       1:02
archive_serialize            26      26       0        0       1:20
docker_proxy                260     260       0        0       0:17
docker_proxy_e2e             34      34       0        0       0:38
entrypoints                  14      14       0        0       0:48
fixtures_equivalence         32      32       0        0       0:08
frontend_api                329     329       0        0       2:42
history                     512     512       0        0       3:20
history_load                 19      19       0        0       2:51
legion                      266     266       0        0       0:02
litellm_provider             90      90       0        0       0:01
litellm_slow                 36      36       0        0       0:01
mcp_tools_integration        63      59       0        4       0:58
oauth_mcp                   347     347       0        0       0:09
other                      3797    3797       0        0      15:03
permission                   90      90       0        0       0:00
permission_order              8       8       0        0       1:36
portfolio                    84      84       0        0       1:26
portfolio_stints_load         7       7       0        0       0:47
relay                      1728    1728       0        0       4:04
scenario_driver               4       4       0        0       1:33
two_process_e2e              48      48       0        0       2:11
(test-time = summed per-test time across workers; a test in several groups counts in each)

Skips: 3x requires Claude credentials (ANTHROPIC_API_KEY or `claude login`); CLI otherwise replies 'Not logged; 1x Test requires no templates, but templates exist
```
