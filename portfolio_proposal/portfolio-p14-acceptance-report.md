# Portfolio P14 acceptance report (issue #2487, PR-6)

Verifies `portfolio-page-spec.md` section 19 (acceptance checklist, 12 items) and section 3 (what replaces the project overview page).
Input for P15 (retiring the overview). Run date 2026-12-23, base `main` 5c65c9d9 plus PR-6.

Method: every `portfolio-*` Playwright spec was run **separately** against the real mock-SDK Backend under the shared gate lock (Frontend 5491 / Backend 8491, own data dir).
The vitest and pytest suites named below are part of `uv run python scripts/test_gate.py --run` (its result is in the PR description).

## Summary

| Result | Count | Items |
|---|---|---|
| PASS | 11 | 1 to 11 |
| GAP (tracked) | 1 | 12 (overview controls without a Portfolio equivalent: #2506, #2508; #2507 closed) |

Other tracked follow-ups, none blocking an item: #2500 (row windowing, deferred by the PR-2 verdict), #2503 (selected / hover non-text contrast), #2504 (turn panel closes silently on a 404 turns route), #2505 (360 px axis label clipped).

## E2E runs executed for this report (all green)

| Spec | Result | Spec | Result |
|---|---|---|---|
| portfolio-rows | 5 passed, 1 skipped (evidence sheets) | portfolio-a11y | 8 passed |
| portfolio-track | 12 passed, 3 skipped | portfolio-keyboard | 4 passed |
| portfolio-time-nav | 11 passed, 2 skipped | portfolio-shell | 10 passed, 2 skipped |
| portfolio-filters | 4 passed, 1 skipped | portfolio-name-width | 4 passed, 2 skipped |
| portfolio-view-options | 10 passed, 2 skipped | portfolio-degraded | 11 passed, 4 skipped |
| portfolio-actions | 5 passed, 1 skipped | portfolio-history-rebuild | 3 passed, 12 skipped |
| portfolio-selection | 3 passed, 1 skipped | portfolio-retry-after | 2 passed |
| portfolio-batch | 1 passed, 1 skipped | portfolio-unread-2472 | 6 passed |
| portfolio-end-session | 6 passed | portfolio-unread-turns-2488 | 2 passed |
| portfolio-turn-panel | 6 passed | portfolio-visual-matrix | 9 passed |
| portfolio-turn-menu | 2 passed | **portfolio-reachability (new)** | **22 passed** (11 tests x desktop 1440 / phone 360) |
| portfolio-turn-answer | 6 passed | portfolio-turn-reply | 3 passed |

Skipped tests are the `E2E_SHOTS_DIR` evidence-sheet tests (they run only when the variable is set).

## Section 19 checklist

| # | Item | Result | Evidence |
|---|---|---|---|
| 1 | Rows match the current hierarchy for every project; collapse / expand at project and session level | PASS | e2e `portfolio-rows` "states, hierarchy, labels, collapse and row click"; `portfolio-view-options` "collapse all / expand all per grouping"; `portfolio-reachability` R2; vitest `portfolioHierarchy.test.js`, `PortfolioRows.test.js`, `PortfolioCrossSurface.test.js` (shared fixture through Overview and Portfolio) |
| 2 | Stints match `audit_events` lifecycle rows for a sample session, including a live stint to now | PASS | backend `test_portfolio_stints.py` (22 tests, lifecycle rows -> stints incl. open stint); e2e `portfolio-track` "stints, markers, lifelines and the union bar render" and "live flip: a session starting to process draws a stint with no stints request"; `test_history_backfill_*` for rebuilt history |
| 3 | Every label of section 6.3 under the right condition | PASS | vitest `portfolioLabels.test.js` (first-match grid, byte-frozen `labelGridFrozen.json`), e2e `portfolio-rows` "states, hierarchy, labels, ..." and "contrast of row text in all four themes" |
| 4 | Range buttons, - +, Ctrl-scroll, drag, arrow keys zoom / pan as specified; Now only away from the edge | PASS | e2e `portfolio-time-nav`: "range buttons fill the track and end at now; zoom clears the range; limits disable zoom", "ctrl+wheel zooms anchored at the pointer", "drag pans back in time, shows Now, and never opens a session", "keyboard: region pans / zooms / End"; vitest `portfolioView.test.js`, `PortfolioTimeNavigation.test.js` |
| 5 | Filters, search, grouping and sort combine; list goes flat while filtering | PASS | e2e `portfolio-filters` "counts match the rows, click filters flat, click again restores the hierarchy", "search by name, role and project"; `portfolio-view-options` groupings / sorts; reachability R2, R5, R6, R7; vitest `portfolioFilter.test.js`, `portfolioViewOptions.test.js`. Overview parity gaps (sort direction, Idle filter; the custom-group filter is closed by #2507) are item 12 |
| 6 | Every session and project menu item works and is disabled or hidden by the rules | PASS | vitest `portfolioMenus.test.js` (state grids for session / project / group menus), `PortfolioActions.test.js`; e2e `portfolio-actions` (start / stop / restart / mark read, Stop all, Resume, per-project outcomes); reachability R9, R10, R11. Note: Restart is offered for active and error sessions (`isRestartable`), resolving open decision 18 in the spec |
| 7 | Select mode: checkboxes only in select mode, shift-click ranges, group and header checkboxes, Done and Esc | PASS | e2e `portfolio-selection` "entry from the row menu, checkboxes, range, tri-state, Done; the track never moves", "compatibility: ... Esc order"; vitest `PortfolioSelection.test.js`, `PortfolioEsc.test.js`; reachability R8 |
| 8 | Batch start respects size and delay; stop warns about mid-turn sessions; reset archives | PASS | e2e `portfolio-batch` "destructive checklist: confirm text, Cancel / Esc do nothing, disabled at N=0, then real Stop and Reset"; vitest `PortfolioBatch.test.js`, `PortfolioBatchParity.test.js`; `portfolio-actions` "Resume in batches". The Reset confirmation states that the previous run is archived |
| 9 | Edit dialog shows the apply-timing note per state; manage dialog actions match today's | PASS | The note is `settingsTimingNote` on the Edit page (`GeneralSection.vue`; Edit opens the settings route, a decision of #2441, not a dialog): vitest `portfolioMenus.test.js` (note per state), reachability R11 (Edit opens `/settings/session/<id>/general`). The Manage dialog is the same `SessionManageModal`: e2e `portfolio-end-session` (3 tests), vitest `SessionManageModal.portfolio.test.js`, reachability R12 |
| 10 | Turn panel: opens on the latest turn; full permission input and question options; answering resumes the session; resources preview / download / add to chat; viewing marks read (not while paused) | PASS | e2e `portfolio-turn-panel` (6), `portfolio-turn-answer` ("payloads and post-answer behaviour", "question answers, double click, multi prompt hand-over"), `portfolio-turn-reply`, `portfolio-unread-turns-2488`, `portfolio-unread-2472`; vitest `PortfolioTurnPanel.test.js`, `usePortfolioTurnPanel.test.js`. Edge: #2504 (a 404 turns route closes the panel silently; old Backend only) |
| 11 | Works at 360 px with no horizontal page scroll, light and dark | PASS | e2e `portfolio-shell` "T8: no horizontal scroll at 360 and 390, header controls all reachable"; `portfolio-visual-matrix` (4 themes x 1440 / 768 / 390 / 360 x normal / compact, five surfaces, asserts no horizontal scroll); reachability asserts it per flow at 360. Cosmetic follow-ups: #2505 (axis label clipped at 360), #2503 (selected / hover status-shape contrast below 3:1, recorded as accepted exceptions with numbers in `portfolioTheme.test.js`) |
| 12 | Every project overview control in section 3 is reachable from the Portfolio | **GAP** | 11 of 14 rows fully mapped and asserted (below); two overview controls have no Portfolio equivalent: **#2506** sort direction toggle, **#2508** Idle (and Active) status filter; **#2507** filter by custom group is closed (R7: ☰ -> Custom group, e2e `R7 filter by custom group`) |

## Section 3 reachability (input to P15)

Asserted by `frontend/tests/e2e/portfolio-reachability.spec.ts` at 1440 and 360 px (each test checks existence and an operation, and no horizontal scroll where noted).

| # | Overview control today | Portfolio location | Check (desktop and phone) | Result |
|---|---|---|---|---|
| R1 | Sessions and status cards | Status counts in the control bar (`portfolio-count-*`) | all six counts visible; clicking Unread leaves one row, again restores | OK |
| R2 | Minion hierarchy view | Children nested under the parent, carets; Collapse all / Expand all in ☰ | caret collapses and expands the child; Collapse all empties, Expand all restores | OK |
| R3 | Flat view | Collapse all, or any filter or search (list goes flat) | searching leaves no session carets | OK |
| R4 | Normal / Compact rows | Density in ☰ | Compact shrinks row height, Normal restores it | OK |
| R5 | Sort A-Z, Created, Last active, **direction** | Sort in ☰: Created, Name, Most recent activity, Longest quiet | four radios present and selectable; Name applies | OK, except direction: **#2506** |
| R6 | Group: custom (kanban), Unassigned | Group by project / status / custom groups / none | four radios; custom shows the group and Unassigned; none removes group rows; project restores | OK |
| R7 | Search by name or role; Unread, Prompting, Error, Active, Idle, Terminated filters; **filter by custom group** | Search box and Status list in ☰, counts in the bar | search by role filters and Clear restores; panel lists All plus six statuses and filters Stopped | OK for search, Unread, Prompting (Paused on you), Error, Active (Processing), Terminated (Stopped). **#2508** no Idle filter. Filter by custom group: OK since #2507 (☰ -> Custom group, multi-select of per-project groups plus Unassigned; asserted by `R7 filter by custom group (#2507)`) |
| R8 | Select via status dot, batch | Select mode from row menu, ☰ Actions, project menu "Select all (N)" | each entry shows the selection bar; row checkboxes appear; project menu selects all 5 | OK |
| R9 | Stop All, Resume Sessions | Project menu and ☰ Actions (scoped) | project menu Resume + Stop all (confirmation opens, Cancel dismisses); panel Stop all and a disabled Resume (0) with its reason. Batch size / delay fields: `portfolio-actions` "Resume in batches" | OK |
| R10 | Edit project, Add Minion | Project menu "Edit project…", "New session in project"; ☰ Actions "Edit project", "+ New session" | Edit project opens the edit modal; + New session opens `/settings/session/__new__/general?project_id=` | OK |
| R11 | Session menu (mark read / unread, edit, manage, new from config, move to group) | Row ⋯ menu (+ Start / Stop, Show last turn, Select, Open) | menu items per state (open, show-turn, select, start, edit, manage, new-from-config, move, mark-read, mark-unread, stop, select-subtree); Show last turn opens the panel; Edit navigates | OK |
| R12 | Manage dialog | Same dialog from the row menu | dialog opens with Reset Session, Move to new parent, Delete Session; Delete History / Archives appear only when the session has them (same rule as the overview); Cancel closes | OK |
| R13 | Last-message snippet on rows | Row tooltip (`title`); full text in the turn panel | row `title` equals `latest_message`; the full message in the panel is covered by `portfolio-turn-panel` | OK |
| R14 | Configuration card (working directory, project ID, legion mode) | Project path on the group row; Edit project for the rest | path visible at 1440; hidden at 360 by design (phone CSS) where Edit project opens | OK (phone: via Edit project) |

Note for P15: the overview's project ID and legion-mode display have no read-only equivalent outside the Edit project modal.
Legion projects also lose the overview's minion-specific "Add Minion" wording: the Portfolio offers the generic new session form for the project.

## Tracked issues

| Issue | Subject | Origin |
|---|---|---|
| #2506 | no sort direction toggle | this report (item 12, R5) |
| #2507 | no filter by custom group (closed: panel section Custom group) | this report (item 12, R7) |
| #2508 | no Idle / Active status filter | this report (item 12, R7) |
| #2500 | row windowing (PR-2b, deferred) | PR-2 verdict |
| #2503 | selected / hover status-shape contrast | PR-5 |
| #2504 | turn panel closes silently on a 404 turns route | PR-5 |
| #2505 | 360 px axis header clips the first label | PR-5 |
