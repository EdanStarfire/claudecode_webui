# API Reference

Complete REST and WebSocket API reference for Claude WebUI. For backend architecture details, see [CLAUDE.md](../CLAUDE.md).

## REST API

### Project Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/projects` | Create project (`name`, `working_directory`, `is_multi_agent`, `max_concurrent_minions`) |
| `GET` | `/api/projects` | List all projects with sessions |
| `GET` | `/api/projects/{id}` | Get project with sessions |
| `PUT` | `/api/projects/{id}` | Update name/expansion state, `max_concurrent_minions`, `summarizer_opt_out` (issue #2724: keeps the sessions of the project out of the summarizer; the same cascade field `summarizer_opt_out` exists on profile, template and session config) |
| `DELETE` | `/api/projects/{id}` | Delete project and all sessions |
| `PUT` | `/api/projects/{id}/toggle-expansion` | Toggle sidebar expansion |
| `PUT` | `/api/projects/reorder` | Reorder projects (`project_ids: string[]`) |
| `PUT` | `/api/projects/{id}/sessions/reorder` | Reorder sessions within project (`session_ids: string[]`) |

### Attention Endpoint (issue #2630)

`GET /api/attention` returns what needs the owner across all non-ephemeral sessions (project-less included), from memory only: zero history reads, `Cache-Control: no-store`. A session is listed when it has an open prompt, is in ERROR or is unread; a session with several of these carries each part. No config, links, credentials or tool input; texts are plain single lines, capped at 200 characters.

```
{schema_version: 1, generated_at, sessions: [{
  session_id, project_id | null, state,
  prompts: [{request_id, kind: "permission"|"question"|"relay", tool, summary, raised_at}],   // oldest first
  error: null | {message | null, at | null, at_known, resume_at | null},
  unread: null | {finished_turns, read_up_to, headline: {text, rule} | null, summary: {text} | null, headline_missing, finished_at | null, latest_turn | null, trigger | null}
}]}
```

- `summary` follows the turn headline rule (`history_turn_text.compute_headline`, e.g. `Wants to run Bash: <command line>`, the first question for questions).
- `error.at` is when the session last entered ERROR (persisted, replaced by a newer error, cleared on leaving ERROR); `at_known: false` (`at: null`) for an ERROR that predates the feature. `resume_at` is the planned auto-resume time, if any.
- `unread.summary` (issue #2732) is the summarizer's headline of exactly that turn (matched by result id), only while `summarizer.use_headlines` is on and the row is usable (done, not marked Bad); else `null`. `headline` stays the rule-based one. The setting and new summaries refresh the entry (`attention_changed`, reasons `summary_changed`, `summary_setting`). Turns API (`GET /api/sessions/{id}/turns`, live sessions only, both views): a finished turn of rule `heading|sentence` gets `headline.summary {text, changed[<=10]}` when its (current run, turn number) has a usable summary written against the same rule headline, one query per page.
- `unread.headline` is the headline of the latest finished turn, equal to the turns API's (`GET /api/sessions/{id}/turns`), stored when the turn finishes. `headline_missing: true` until it is known (sessions unread at upgrade are filled by a bounded background catch-up; the request never waits). `finished_at` is `null` while the headline is missing. `latest_turn` / `trigger` are the turns-API `number` / `trigger` (`user|comm|schedule|followup_reply|queue`) of that same latest finished turn, stored with the headline (`null` while it is missing); they let the At a Glance reply tag ("Answers your reply to ...") be confirmed without a per-session turns request: the tag shows when `trigger` is `followup_reply` and `latest_turn` equals the `last_reply.turn` of the follow-up.
- Prompts are in memory: a restart lists none. Clients reload this endpoint after a lost connection or a `stream_reset`; the result is the full state.

Event (ui queue): `attention_changed` `{data: {session_id, reason, attention}}`, where `attention` is that session's complete entry above (replace the client's entry), or `null` when the session no longer needs anything (remove it). `reason`: `prompt_raised`, `prompt_answered`, `prompt_denied`, `prompt_cancelled`, `prompt_abandoned`, `error_entered`, `error_cleared`, `headline_changed`, `read_state_changed`, `state_changed`, `session_reset`, `session_deleted`. Emitted only when the entry changed (a reset always).

### Fleet Status Endpoint (issue #2681)

`GET /api/fleet-status` feeds the At a Glance status line. Memory only, `Cache-Control: no-store`, no message content, config or credentials; the client calls it about every 15 s while the page is visible (the number of requests never depends on the number of sessions).

```
{schema_version: 1, generated_at (epoch seconds), quiet_threshold_minutes,
 sessions: [{session_id, last_activity_at (epoch | null), processing_since (epoch | null),
             doing (string <= 40 | null), started_by (user|comm|schedule|queue|followup_reply|relay | null), started_by_name (string <= 120 | null)}]}
```

- Non-ephemeral sessions that have a `last_activity_at` (in memory: set on every message, null after a restart until the next one) or a running turn. `processing_since`, `doing`, `started_by` and `started_by_name` are set only while `is_processing` and are cleared when the turn ends (result, interrupt, error, recovery). `started_by` is the trigger of the message that opened the turn, classified from that message's own metadata (`history_turns.classify_trigger`, a message folded into the running turn keeps the first); `started_by_name` is the sender or schedule name for `comm` / `schedule` (relay inbound shows as `relay` with the kind). `doing` is a tool NAME (e.g. `Bash`) or `Thinking` / `Writing the answer`, taken from the live stream; never tool input, output or message text. All in memory: no history read, no event per message.
- States, counts and the rest of the line come from the session payloads. A working session is *quiet* when `now - last_activity_at` (else the turn start) exceeds the threshold; a hint only.
- **Setting** `at_a_glance.quiet_threshold_minutes` (`GET/PUT /api/config`, section `at_a_glance`): whole minutes 1 to 120, default 10 (a value outside the range is a 400 on write and reads as 10); independent of the watchdog idle timeout; read live on every request.

### Digest Endpoint (issue #2639)

`GET /api/digest` returns the At a Glance "Last 24 hours" numbers in one response (`Cache-Control: no-store`), 503 `{detail}` when analytics is unavailable. Counts and sums only: no text, names or ids. The window is `[now - 86400 s, now]`, both ends inclusive; cost does not depend on the number of sessions or the length of histories (index range scans over the window + a memory scan of follow-up items).

```
{schema_version: 1, generated_at, window_seconds, since,
 turns_to_review, turns_to_review_complete,
 sessions_waited, errors, followups_due, new_asks,
 spend: {usd: number | null, turns, turns_without_cost}}
```

- `turns_to_review`: finished turns that left their session unread (`unread_turns` table; quiet scheduled turns from #2616 are not recorded). `turns_to_review_complete` is `false` until recording has been running for 24 h (`digest_meta.unread_tracking_since`, set when the table is first created).
- `sessions_waited`: distinct sessions with a permission/question request in the window (answered and asked again counts once). `errors`: transitions into ERROR.
- `followups_due`: items whose due moment (00:00 local on the due date; 08:00 for a snoozed item) fell in the window, that existed then and were neither closed nor ignored at that moment. `new_asks`: agent-created follow-ups for the owner (`direction: "you"`) created in the window.
- Ephemeral sessions are excluded from every count except `spend` (their `audit_events` rows carry `eph: 1` in `extra_json`). Deleted or reset sessions still count.
- `spend.usd` is the Analytics page's calculation (per-model token sums priced with the same rates, deleted sessions included). A turn whose model has no rates at all is counted in `turns_without_cost` and adds nothing; `usd` is `null` when every turn is without cost, `0` when there are no turns.

### Global Group Endpoints (issue #2550)

Groups that span projects. Definitions in `data/global_groups.json` (list order = display order); membership is `SessionInfo.global_group_id` (in the session payload, `null` = ungrouped; a dangling id reads as ungrouped). Names: trimmed, 1-100 chars, case-insensitively unique (409). Project payloads carry no group fields (converted into global groups at start, see CLAUDE.md). `member_count` counts sessions that carry the id (dangling ids excluded); `create`/`rename` return the group with its `member_count`. Deleting removes the definition first, then clears the members; a project delete leaves the groups. `reorder` and `members` are registered before `/{group_id}` (route order matters). Dev seed: `backend/tests/global_groups_demo.py`.

| Method | Path | Body | Result |
|--------|------|------|--------|
| `GET` | `/api/global-groups` | | `{groups: [{group_id, name, created_at, promoted_from, member_count}]}` |
| `POST` | `/api/global-groups` | `{name}` | `{success, group, groups}` (409 duplicate, 422 invalid name) |
| `PUT` | `/api/global-groups/reorder` | `{group_ids}` | `{success, groups}` (400 unless ids equal the current set) |
| `PUT` | `/api/global-groups/members` | `{session_ids (<=200), group_id: str\|null}` | `{updated[], unchanged[], missing[], rejected[]}` (partial success; `rejected` = ephemeral; sessions without a project are accepted; 404 unknown `group_id`) |
| `PUT` | `/api/global-groups/{group_id}` | `{name}` | `{success, group}` (404, 409) |
| `DELETE` | `/api/global-groups/{group_id}` | | `{success, cleared: N}` (members cleared, sessions never deleted; 404) |

**Retired project groups** (`project_group_conversion.py`, run in `SessionCoordinator.initialize()` after the projects load): old `kanban_groups` / `kanban_group_assignments` live on in `ProjectInfo.legacy_groups` (never in the payload, kept on disk by every project write) until converted to global groups `<group> (<project>)` (numeric suffix on a name clash, 100 chars keeping the project part, ordered by project name then group order). A created group records `promoted_from {project_id, group_id}` and a rerun reuses it (no duplicates); a session already in a global group is skipped, missing / ephemeral / unknown-group assignments dropped; the old fields are cleared only after the whole project succeeded. Log: counts only.

Events (ui queue): `global_groups_updated` `{data: {groups: [{group_id, name, created_at, promoted_from}]}}` after create/rename/reorder/delete and the start-up conversion; `global_group_assignment` `{data: {changes: [{session_id, group_id}]}}` once per batch assign and once per group delete (`group_id: null` = removed). `project_updated` is not used.

### Move Sessions (issue #2744)

`POST /api/sessions/move` `{session_ids (1-200), target_project_id, include_children: true, renames: {session_id: new_name}, dry_run: false}` (owner only; agents have no tool for it). `dry_run` changes nothing. Response `{target: {project_id, name}, dry_run, moved, refused, results: [{session_id, name, status: ok|moved|refused|failed, reasons: [{code, message, session_id?, session_name?, suggestion?}], moves: [{session_id, name}], parent_kept {session_id, name, project_id, project_name}, children_kept, summaries_warning, schedule_count, moves_with?}]}`. One group = the session plus (default) everything below it; it moves completely or not at all (the same-project subtree: a parent left behind stays the parent, children of other projects keep their link, issue #2746); a session selected together with its parent joins the parent's group (`moves_with`). Reason codes: `not_found no_project same_project summarizer schedule_owned inconsistent working waiting starting stopping name_clash (suggestion) agent_limit move_failed`. Request errors: 400 `no_sessions|invalid_name`, 404 `target_not_found`, 409 `target_system`. Event (ui queue): `sessions_moved` `{data: {moves: [{session_id, from_project_id, to_project_id}], projects: [project dicts of source and target], schedule_ids}}` once per moved group (the moved sessions also get `session_metadata_updated`; schedules get `schedule_updated`, deleted on the old project). Crash safety: `data/project_move_journal.json` (plan with new and previous fields) is completed at start-up before anything loads.

`GET /api/sessions/{id}/reach` (issue #2745): the result of the Reach / Reachable by settings, read live: `{reach, reach_include_siblings, reachable_by, reachable_by_include_siblings, address, limited_by_creator, can_message: [row], messaged_by: [row], selected: {sessions, projects, global_groups: [{id, label, missing}]}}`, row = `{session_id, name, address, project_id, project_name, other_project}`. `DELETE /api/sessions/{id}/reach/limit` lifts the limits inherited from the creating agents (owner only, no MCP tool). Settings: cascade fields `reach` (`project_tree|project|global_tree|global|selected`), `reach_include_siblings`, `reach_selected` `{sessions, projects, global_groups}`, `reachable_by` (`anyone|own_tree|own_project_tree|nobody`), `reachable_by_include_siblings` (profile area `reach`; 422 on a bad value); `PUT /api/projects/{id}` takes `reachable_by` (`""` clears) and `reachable_by_include_siblings`; `features.cross_project_messages_per_hour` (1-1000, default 30). Audit rows: `event_type=reach`, status `sent|refused`, extra `{from, from_address, to, to_address, to_project, reason, via, channel}`, never text.

`POST /api/legions/{project}/minions/{id}/reparent` `{new_parent_id: id|null}` (owner): the parent may be in another project (issue #2746); 400 with the reason for itself, a loop / a parent below the session, ephemeral or system sessions. `GET /api/sessions/{id}/descendants` lists same-project descendants (`total` counts them) plus `cross_project_children: [{session_id, name, project_id, parent_id}]`, which survive a delete as top-level sessions.

### Follow-up Endpoints (issue #2631)

Next steps recorded per session. All rules live in `backend/followups.py::FollowUpService` (REST, AG7 agent tools and AG9 replies share it). Storage: `sessions/{id}/followups.json` (survives restart/reset; kept after the session is deleted, see Deleted sessions; an unreadable file is kept aside as `followups.corrupt-<ts>.json` and logged without text). Non-ephemeral sessions only (409 `ephemeral_session`).

Item: `followup_id, session_id, direction (you|others), who, what, why, due (YYYY-MM-DD, server local time zone, no time), status (open|snoozed|replied|done|ignored), source (agent|owner), closed_by (owner|agent|system), close_reason, close_sent (true once a `mark_done` reply was delivered), reply (in flight, see Reply), undelivered_reply (see Reply), created_at, updated_at, closed_at, agent_updated, agent_note, created_turn, created_run, turn_backfill (the one-time turn backfill ran for this item), session_deleted (+ session_name, project_id, project_name, session_deleted_at on deleted-session records), revision`. `agent_note` = `{text, at}` of the agent's latest `update_followup` note (text <= 1000 characters, plain text, never logged), or `null` when the agent left none; derived from the history entries (no separate store), present on every payload that carries an item (fleet, events, `list_followups` incl. `include_closed`); no other history is added. `replied` is entered only by the reply flow. Limits (characters, after trimming): `what` 500, `why` 2000, `who` 200, `reason` 1000. `what` is required; `others` needs `who` and `due`. Text is stored as entered and is plain text.

Rules: an operation whose target status already holds is a no-op (`changed: false`, no history entry, no event); one that does not fit the status is refused 409 `invalid_transition` and changes nothing. `done`/`ignore` from open, snoozed, replied; `snooze` from open (or re-snooze a snoozed item to a different date) and only with a due date, `until` must be after today (server local date) and becomes the new `due`; `reopen` from snoozed, replied, done, ignored; closed items cannot be edited (reopen first). Clearing the due date of a snoozed `you` item reopens it (history reason `due_cleared`). Every status change appends a history entry `{at, actor, from, to, reason}`. Optional `expected_revision` on every change: mismatch is 409 `revision_conflict` with `current`; without it changes are applied to the current state under a per-session lock. Snooze return: at 08:00 server local time on the due date a sweeper (every 60 s and at start, so also after downtime) returns the item to `open` once (actor `system`, reason `snooze_expired`), one event. Errors: `detail` is `{code, message, field?}`; codes `validation` (422, `field` names the input), `not_found`/`session_not_found` (404), `ephemeral_session`/`invalid_transition`/`revision_conflict` (409).

| Method | Path | Body | Result |
|--------|------|------|--------|
| `GET` | `/api/followups` | | Fleet request, no history reads: `{followups: [item], today (server local date), utc_offset_minutes}` with open, snoozed and replied items, ignored ones with `agent_updated` and closed ones with an `undelivered_reply`; the clock lets a client in another time zone place due dates against the server's day |
| `GET` | `/api/sessions/{id}/followups/closed` | `?limit=100 (<=500)&offset` | `{followups: [item], total}` done/ignored, newest closed first |
| `GET` | `/api/sessions/{id}/followups/with-actions` | | Issue #2674 (turn panel tray): every follow-up of the session (live, or kept after deletion) WITH its history in one read: `{followups: [item + {history, action_count, actions_truncated}], total, truncated}`, most recent activity first, at most 200 items and the newest 100 history entries each (`action_count` = full count). Agent-created items have no creation entry (see `created_turn` / `created_run`) |
| `GET` | `/api/sessions/{id}/followups/{fid}/history` | | `{history: [{at, actor, from, to, reason, turn, run, update? (true on an agent update entry), reply?: {reply_id, text, mark_done, sent_at, delivered_at, queue_id, outcome}, after_reply?}]}` |
| `POST` | `/api/sessions/{id}/followups` | `{what, direction?="you", who?, why?, due?}` | `{success, followup}` |
| `PATCH` | `/api/sessions/{id}/followups/{fid}` | any of `what, why, who, due, direction` (null clears who/why/due), `expected_revision?` | `{success, followup, changed}` |
| `POST` | `/api/sessions/{id}/followups/{fid}/done` | `{reason?, expected_revision?}` | `{success, followup, changed}` |
| `POST` | `/api/sessions/{id}/followups/{fid}/ignore` | same | same |
| `POST` | `/api/sessions/{id}/followups/{fid}/snooze` | `{until, reason?, expected_revision?}` | same |
| `POST` | `/api/sessions/{id}/followups/{fid}/reopen` | `{reason?, expected_revision?}` | same |
| `POST` | `/api/sessions/{id}/followups/{fid}/reply` | `{text (<=10000), mark_done?=false, send_anyway?=false, expected_revision?}` | `{success, followup, changed}` |
| `POST` | `/api/sessions/{id}/followups/{fid}/reply/dismiss` | `{expected_revision?}` | `{success, followup, changed}` clears `undelivered_reply` |

**Turn and run** (issue #2670): turn numbers restart after a reset, so a turn is always recorded together with its run (run = 1 + the number of OWNER resets of the session, the same boundaries as `GET /api/portfolio/sessions/{id}/runs`; `SessionInfo.run_number`, persisted in `state.json`, 1 at creation, counted once from the audit reset rows for a session from before the counter, never guessed: `null` while unknown; queue/clear resets do not advance it, and it advances even when archiving on reset is off). Every history entry has `turn` and `run` (integers, or both `null`): an agent action (add_followup, update_followup, close_followup, also an update that returns a snoozed/replied item to open) records the latest turn of the session's live history (turn N = Nth display-user record, as in the turns API) and the current run; an agent-created item records it as `created_turn` / `created_run` (the add has no history entry; owner-created items: `null`). A reply entry records the turn its message opened, set when that record is written (`null` while it is queued and when it never starts), so a queued reply gets the turn it actually started in; owner actions that start no turn (done, ignore, snooze, edit, reopen, owner-created) and system entries record none. When the turn cannot be read at that moment (history index still building) the action records none. Entries written before this existed get a turn once, in the background at startup and every 6 h (`turn_backfill` on the item marks it done; only sessions that still exist and whose turns could be read): an agent entry (and an agent-created item) only when its time lies between the start and end of ONE turn of the current run (or inside the turn still running), a reply entry only when the turn opened by its queue item is found; everything else, including everything before the last reset, gets `null`. Idempotent; no revision change, no event.

**Deleted sessions** (issue #2670): deleting a session (also by cascade, project delete or dispose) keeps its follow-ups: before anything is removed they are also written to `followup_records/{session_id}.json` (`{version, session: {session_id, session_name, project_id, project_name, deleted_at}, items}`; a delete that fails drops the copy again, a file whose session directory still exists is discarded at boot, an unreadable one is kept aside as `{id}.corrupt-<ts>.bak`). The records are read-only: every change returns 409 `session_deleted` (also reply, reopen, snooze return); they carry `session_deleted: true`, `session_name`, `project_id`, `project_name`, `session_deleted_at` (every other item payload has `session_deleted: false`), never appear in `GET /api/followups`, the digest counts or the snooze sweeper, and are served by `FollowUpService.list_kept()`, `get`, `history` and `list_closed(session_id)`. They are read through `GET /api/sessions/{id}/followups/with-actions` (the tray of a session) and the fleet history endpoints below (`/api/followups/closed`, `/actions`, `/report`); no endpoint writes them.

**Retention** (issue #2670): closed (`done`/`ignored`) items and their history follow `analytics.retention_days` (default 365, minimum 30; read live), counted from `closed_at`; open, snoozed and replied items of existing sessions are never pruned (an item the owner reopens leaves the pruning), nor are items still in the fleet view (a closed item with an `undelivered_reply` or reply in flight, an ignored one the agent updated). Records of a deleted session follow the same rule, an open one counted from `session_deleted_at`; a record file is removed with its last item. Runs at startup and every 6 h inside the follow-up service (independent of the analytics database job), at most 200 items per write with a pause between writes; the cutoff is anchored to the newest stored follow-up record (never later than now), like the analytics retention. No event is sent for a pruned item.

**Reply** (issue #2637): one owner message, queued WHEN_IDLE through `enqueue_message(reset_session=False)` (the session is never reset, a stopped one is started, several replies keep their order). Its metadata carries `followup_reply {followup_id, reply_id, what, text, done}`; the turn it starts has trigger `followup_reply` (detail = the follow-up's `what`), classified before `queue`. Without `mark_done` the item becomes `replied`; with it the item is closed at once (`closed_by` owner, text as reason, message says so). `reply` on the item: `{reply_id, queue_id, state: queued|delivered, text, mark_done, sent_at, delivered_at}` while in flight (one at a time: 409 `reply_in_flight`). Outcomes come from the queue item's saved status (never from queue events): agent close -> `done`; agent update -> `open` with the note; turn ended / failed / interrupted / session reset / server restart without an agent action -> `open` with reason "No update from the agent after your reply"; the queue item cancelled, failed or expired (24 h at server start) -> `open` with the reason and `undelivered_reply {reply_id, text, mark_done, reason, at}` (text kept; for a `mark_done` reply or an item the owner closed meanwhile the status stays and only `undelivered_reply` is set). A paused queue keeps the reply queued. Requeueing a cancelled/failed reply from the queue list makes the item follow the new queue id. Refusals: 409 `session_error` (session in ERROR: restart first), 409 `closed` (item already done/ignored; resend with `send_anyway`, which sends the message and changes nothing else), 409 `reply_in_flight`, 409 `reply_not_queued`, 422 `validation`. History entries of a reply carry `reply`; agent actions after a reply carry `after_reply`.

**Fleet-wide history** (issue #2672, H3; three read-only endpoints over the in-memory follow-up records, deleted sessions' records included, read-only; zero history reads of session messages; plain text only; `Cache-Control: no-store`; every response also carries `today` and `utc_offset_minutes`). A **period** is `days` whole LOCAL days, today included (`days` = 7, 14 or 30, else 422 `{code: validation, field: days}`): it starts at the local midnight `days - 1` days before today and ends at the next local midnight (exclusive); real midnights, so a 23 or 25-hour day (daylight-saving change) is still one day; the **previous period** has the same length and ends where the period starts. Every number of a response uses the same boundaries. An **action** = the creation of an item (by its `source`) or one history entry written by the owner or the agent (close, ignore, reopen, snooze, reply, agent update); `system` entries are not actions. A follow-up without an action in the period is never a row. Row (all three lists): `{followup_id, session_id, session_name, project_id, project_name, session_deleted (names of a deleted session are the stored ones), what, who, direction, due, status, source, created_at, closed_at, closed_by, close_reason, agent_note}`; no history, reply text or `why`. Pages: `limit` 1..200 (default 50), `offset >= 0` (else 422 field `limit`). Cost: one pass over memory plus, for the report, one aggregate query on `owner_actions` (measured with 100 sessions, 4000 follow-ups with history and 100000 owner-action rows over a year: report ~50 ms, actions ~7 ms, closed ~2 ms).

| Method | Path | Query | Response |
|---|---|---|---|
| `GET` | `/api/followups/closed` | `days?` (1..14, default = setting `followups.completed_keep_days`), `limit`, `offset` | Recently closed: `{followups: [row + closed_how (reply\|owner\|agent\|system: how the latest close happened), sent_to_session (the close was sent to the session, = `close_sent`), closed_after_reply (the closing action was the agent's after the owner's reply), agent_updated, last_reply], total, days, keep_days (the setting), since (epoch, start of the window)}`; done and ignored items whose LATEST close lies in the last `days` whole local days (an item reopened and closed again is one row with the latest close, a reopened one is not listed), newest close first |
| `GET` | `/api/followups/actions` | `days` (7/14/30, default 7), `q` (text in what, why, agent note), `person` (who), `session` (id or name part), `project` (id or name part), `status` (comma list of open,snoozed,replied,done,ignored), `direction` (`you`\|`others` = who acts next), `order` (`actions` default \| `latest`), `limit`, `offset` | `{followups: [row + action_count (in the period), last_action_at], total, days, start, end (local dates), start_ts, end_ts}`; all filters are case-insensitive substrings (<= 200 chars, else 422) except `status`/`direction`; ordered by `action_count`, then latest action, newest first; `order=latest`: latest action first, then `action_count`, then id (stable paging) |
| `GET` | `/api/followups/report` | `days` (7/14/30, default 7) | 503 `{detail}` when analytics is unavailable. `{days, data_complete_from (epoch, = `complete_from` of `GET /api/analytics/owner-actions/status`), recording_since, period {start, end, start_ts, end_ts, starts_before_data (the period starts before `data_complete_from`: numbers are lower bounds)}, previous_period {start, end, start_ts, end_ts, starts_before_data, available (false when it starts before `data_complete_from`)}, totals, previous_totals (null unless `previous_period.available`), per_day [{date, completed, completed_by_owner, completed_by_agent, completed_by_system, ignored, new, followup_response, prompt_answered, turn_started}] (one entry per day of the period, oldest first), per_session [{session_id, session_name, project_id, project_name, session_deleted, followup_response, prompt_answered, turn_started}] (most actions first, <= 500 rows), per_session_other (null, or the summed counts of the rest + `sessions`: rows plus `other` always equal the totals), completed_with_actions / open_with_actions {total, items [row + action_count, last_action_at] (10 rows, most actions then latest action first)}, open_without_action}`. `totals` = `{completed {total, by_owner, by_agent, by_system}, ignored, new, median_close_seconds (first ask = `created_at` to the latest close, over the items completed in the period; null when none), followup_responses, prompts_answered, turns_started, agent_asked_first}`; `agent_asked_first` = (responses + prompts) / (responses + prompts + turns started), **null** without any of the three (never 0). Completed = status `done` closed in the period by its latest close (per local day of `closed_at`), `new` = created in the period (any source), `ignored` counted apart. `totals` equal the sums of `per_day` and of `per_session` (+ `other`) for the same period. `completed_with_actions` = done items, `open_with_actions` = open/snoozed/replied items, each with >= 1 action in the period; `open_without_action` = open, snoozed or replied items of existing sessions with none (records of deleted sessions are not counted) |

Every item payload (fleet, event, action result) and every closed row also carries `closed_how` (null while not closed; payloads only) and `last_reply` (issue #2673): `{reply_id, turn, run, mark_done, outcome}` of the newest owner reply, never its text; `turn`/`run` are the turn its message opened (null until known), `outcome` the settled result (`agent_done`, `agent_update`, `no_update`, `not_delivered`, `owner_*`, else null), or null without a reply; `closed_after_reply` is true when the closing history entry is an agent action after a reply.

The existing live `followup_updated` event keeps these views current (no new event). **Setting** `followups.completed_keep_days` (`GET/PUT /api/config`, section `followups`): how long the Completed section keeps closed items, one of 1, 3, 7 or 14 (default 3; anything else is a 422/400 on write and reads as 3), stored server-side in the app config; it is the default `days` of `/api/followups/closed`.

`GET /api/followups` also returns `no_tools_sessions` (running sessions started without the follow-up tools).

Event (ui queue): `followup_updated` `{data: {followup}}`, exactly one per change (create, edit, status change, snooze return); none for refusals or no-ops, and none on session delete (`session_deleted` covers it). Separate from the attention event. Only the reply sends anything to the session.

### Session Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/sessions` | Create session (`project_id`, `permission_mode`, `tools`, `model`, `name`) |
| `GET` | `/api/sessions` | List all sessions |
| `GET` | `/api/sessions/{id}` | Get session info |
| `GET` | `/api/sessions/{id}/tasks` | SDK task-list snapshot `{session_id, tasks:[{id, subject, description, status, activeForm, owner, blocks, blockedBy, metadata}]}` reduced server-side from stored `TaskCreate`/`TaskUpdate` tool_call records (browser order: numeric id ascending, deleted excluded); conversation state, survives process restarts, cleared on history reset/delete (issue #2030) |
| `GET` | `/api/sessions/{id}/background_tasks` | Latest snapshot of running background tasks `{session_id, tasks:[{task_id, task_type, description}]}`; empty unless the SDK process is alive (issue #2145) |
| `GET` | `/api/sessions/{id}/history_index` | Server-owned history index `{history_id, total_bytes, turns:[[cursor, message_id, size_hint]], compactions:[first-record message_id]}` over the WHOLE history (turns = the displayable user rows the browser's turn navigation counts; compactions = group keys), lazily built by a bounded cold scan, kept warm by the live feed, dropped on stop/delete/reset, LRU-capped. No `event_cursor`/`epoch` (match by `history_id`, dedupe by `message_id`). `503 index_building` (`Retry-After`) when the scan does not finish within `performance.history_index_wait_s` (default 20 s) — the scan keeps running, retry (issue #2030 stage 2) |
| `GET` | `/api/sessions/{id}/turns?before=&after=&limit=&view=full\|headlines` | Per-session turns (issue #2459, Portfolio P10), **newest first**. Turn N = Nth entry of `history_index` (the browser's turn navigation); unprompted activity (assistant-while-idle, background resumes) stays inside the preceding turn (`segments`, `unprompted_segments`), records before the first display-user record are `leading_unprompted_segments` (null when that region exceeds 8 MiB). `before=<turn number>` (turns < n) / `after=<turn number>` (the newest `limit` turns > n), not both (400); non-integer / bad `view` 422; out-of-range clamps or yields `turns: []`. `limit` default 1 max 10 (`view=headlines`: 20 / 50). Page: `{schema_version:1, session_id, history_id, total_turns, latest_turn, waiting_on_turn (oldest turn that owns a request open in the session's LIVE permission state, searched up to 40 turns back; else null), leading_unprompted_segments, has_more_before, next_before, warnings:[], turns:[...]}`. Turn (`full`): `number, message_id, cursor ("b:<off>", use with ?around=), started_at, ended_at (null while running/waiting), duration_s, paused_s, status running\|waiting_on_you\|done\|error\|interrupted\|continued (the next display-user message arrived while the turn was still running: no terminal, interrupt or boundary record in its range; `interrupted` is ONLY a real `system/interrupt` record or an explicit client_launched/session_failed boundary), continued_in (number of the turn the work continues in, else null), ended_by result\|interrupt\|error\|next_turn\|boundary\|null, trigger user\|comm\|schedule\|followup_reply\|queue, queue_id (issue #2613, both views: `metadata.queue.queue_id` of the opening record, i.e. the queue item that started the turn, else null; no extra scan; lets a client follow its own queued message), trigger_detail, headline {text, rule permission\|question\|error\|short_message\|heading\|sentence\|trigger_text (continued turn without text: first line of the message that started it)\|fallback}, segments, unprompted_segments, starting_message {text (markdown source of the opening user record, <= 64000 chars like final_message; for a comm the sender's own text, never the delivered wrapper; the appended "Attached files" block is removed), truncated, total_chars, message_id, timestamp, source user\|comm\|schedule\|followup_reply\|queue (= `trigger`), source_detail (= `trigger_detail`), sender {name, minion_id}\|null (comm only), comm_type, comm_summary, schedule_name, queued (delivered through the message queue), followup_reply {followup_id, what, text (the owner's own words), done}\|null (trigger `followup_reply`; `text` above is the full delivered message), slack {kind instruction\|monitor\|digest\|unread}\|null (relay inbound; for `instruction` the text is the delivered wrapper, the client folds it), attachments[<= 20: name, type (guessed MIME), is_image, resource_id] (no stored path), attachments_count}\|null (issue #2511, `view=full` only, read from the opening record the trigger classification already loads: no extra scan; null only when the range has no record; older records degrade to `source user` with no details), final_message {text (<= 64000 chars), truncated, total_chars, message_id, timestamp}\|null, structured_output {value, truncated}\|null (issue #2722: `metadata.structured_output` of the turn's result record; `value` null above 256 KiB), pending_prompts[] (the latest turn, or an earlier turn whose unresolved `awaiting_permission` request is still open live: that turn then reads `waiting_on_you` instead of `continued`; the latest turn that only follows it reads `waiting_on_you` with `pending_prompts: []`, `waiting_on_turn: N`, headline rule `waiting_elsewhere`; never for relay prompts or archives. kind permission\|question\|relay, request_id, tool_use_id, tool, input (full, <= 256 KiB else null + input_truncated), suggestions, message, risk_level, decision_reason, blocked_path, title, display_name, description, relay_prompt, requested_at, answerable (live `PermissionService` check), questions[] for AskUserQuestion), tool_calls[] (<= 200: tool_use_id, name, summary (one line), status, is_error, parent_tool_use_id, subagent, started_at, completed_at, requires_permission, permission_granted; no input, no result), tool_calls_total, tool_calls_truncated, links[] (from completed `register_link` calls), answered_questions[] (issue #2568, `view=full`: one entry per AskUserQuestion call, own cap 20 per turn and 256 KiB serialized, outside the 200-call list cap, `answered_questions_truncated` on overflow: tool_use_id, asked_at, answered_at, outcome answered\|waiting\|running\|denied\|interrupted\|failed\|unknown, reason (<= 300 chars), questions[] (question, header, multi_select, options[label, description]), answers {question: text; multi-select joined with ", ", own words verbatim}\|null, answers_source permission_response\|result_text\|null, annotations {question: {notes}}\|null, result_text (only when answers could not be recovered); a `waiting` entry duplicates `pending_prompts`), resource_calls, resources[] (registered in the turn window `[start, next start)`; version_number/version_count/marker new\|vN, preview_url, download_url, add_to_chat; no host path), as_of_offset, skipped_lines, tail_truncated`. `view=headlines`: `number, message_id, cursor, started_at, ended_at, status, trigger, queue_id, headline, ended_by, continued_in, pending_kinds`. Cost: warm calls are O(requested turns): backward tail scan (<= 2 MiB) for outcome / final message, forward scan <= 8 MiB per turn and 24 MiB per request for calls (overflow = `tool_calls_truncated`, never an error); finished turns cached (LRU 64). `404` unknown session, `422 {code: legacy_format}`, `503 index_building` (`Retry-After: 5`), `503 turns_busy` (2 concurrent reads per session, 5 s wait). Live sessions only (no archives). Trigger `queue`/`schedule` is forward-only: records written before #2459 read as `user` |
| `GET` | `/api/analytics/usage-recovery?session_id=` | Issue #2651, read-only dry run of the usage recovery (writes nothing; scan runs in a worker thread, minutes on large data): `{mode:"dry_run", since, retention_cutoff, pricing_applied_at:"read_time", unpriced_models[], models_in_history[{model (SDK id from model_usage), sessions, turns, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, sdk_cost_usd, first_seen, last_seen, pricing_known}], recovered_row_labels[same shape, keyed by the label pricing is looked up by], totals{rows_to_update, rows_to_insert, rows_to_repair, ...tokens, sdk_cost_usd}, repair_since (null here), sources{sessions_live_only, sessions_archive_only, sessions_live_and_archive, archive_files_read, source_files_skipped, duplicate_results}, session_sources[{session, live, archives, deleted, skipped_files, rows_to_update, rows_to_insert, rows_to_repair, unmatched_rows}], unrecoverable_sessions[], sessions_without_history[{session, deleted}], archives}`. Issue #2658: every stored history is read (live `sessions/<id>/messages.jsonl` + each `archives/minions/<id>/<ts>/messages.jsonl`). Apply is CLI only: `python -m backend.analytics.usage_recovery --data-dir DIR --apply [--repair-since ISO]` (`--repair-since` also rewrites non-zero rows written at or after it that differ from the recomputed values). Counts, ids and model names only. 503 analytics unavailable |
| `GET` | `/api/analytics/owner-actions/status` | Issue #2671 (follow-up history H2). `{recording_since (epoch the live recording began: `digest_meta.owner_actions_since`, set when the table is first created), complete_from (= max(recording_since, now - retention_days*86400): the data is complete from this moment on), retention_days, backfill{sessions_complete, sessions_unrebuildable, sessions_total}}`, `Cache-Control: no-store`, 503 analytics unavailable. Rows older than `recording_since` come from the backfill and cover only the certain cases (lower bounds, never complete). **Storage**: table `owner_actions(id, ts REAL, session_id, project_id, class, key UNIQUE, source live\|backfill)`, no text, pruned by the analytics retention (`ts`). `class` is `followup_response` (owner reply delivered, reply and mark done, owner mark done; a chat message sent while the session had an open or snoozed follow-up that the agent closed or updated in the turn the message started is re-classed from `turn_started`, once however many follow-ups change), `prompt_answered` (permission prompt or question the owner answered; auto-approved tools never prompt), `turn_started` (any other owner message that starts a turn: chat, message queued by the owner, Slack self-DM instruction). `key` is the idempotence key shared with the backfill: `msg:<message id>`, `reply:<reply id>`, `prompt:<request id>`, `done:<follow-up id>:<closed_at>`. Not recorded: schedule, agent comm and Slack monitor turns, the first turn of a run (new session or owner reset; `owner_action_runs`), ephemeral sessions, owner Legion comms. "Agent asked first" = (followup_response + prompt_answered) / all three. Backfill (`analytics.history_backfill` switch; coverage table `owner_action_backfill`): `python -m backend.analytics.owner_actions_backfill --data-dir DIR --dry-run` (read-only, counts only); allowed only for follow-up reply turns, answered prompts (`allow`, or `deny` with the owner's own text) and chat turns that ended before the session's first follow-up existed |
| `GET` | `/api/sessions/{id}/turns/{n}/tool-calls/{tool_use_id}` | Tool call detail of turn `n` (issue #2563): `{schema_version, session_id, turn, tool_use_id, name, status, is_error, parent_tool_use_id, subagent, created_at, started_at, completed_at, requires_permission, permission_granted, permission {message, decision_reason, blocked_path}\|null, input (string leaf <= 128 KiB, whole <= 512 KiB, largest leaves emptied first), input_truncated [paths] (`["$"]` = input dropped), result {blocks [text {text <= 256 KiB, truncated, total_chars} \| image {media_type, bytes, data (null above 512 KiB base64)} \| json {text}], total_chars, truncated}\|null, result_available, error, answered_question (the turns `answered_questions` entry, AskUserQuestion only), open_in_session {tool_use_id}, scan_truncated}`. Reads ONE turn range with a regex prefilter on the quoted id (only `tool_call` lines decoded; not O(file)), folds every record of the call (`history_tool_calls.fold_call`), and follows a call that continues past the turn end until its terminal record (bounded 8 MiB from the turn start). `Cache-Control: no-store`, nothing cached, content never logged. `404 {code: turn_not_found\|tool_call_not_found}` (also a call that began in another turn) or unknown session; `422 {code: invalid_tool_use_id\|legacy_format}`; `503 index_building` / `turns_busy` (`Retry-After`, shares the turns concurrency) |
| `GET` | `/api/projects/{pid}/archives/{sid}/{archive_id}/history_index` | Same payload for an archive (cached by path/size/mtime) |
| `GET` | `/api/projects/{pid}/archives/{sid}/{archive_id}/turns?before=&after=&limit=&view=full\|headlines` | Turns of an ARCHIVED run (issue #2548): the same page shape, numbering (`history_index` order of the archive), headline rules, caps and cost bounds as `GET /api/sessions/{id}/turns`, read from the archive's `messages.jsonl` through the same bounded readers; read-only, nothing is live: a last turn without a terminal record reads `status: interrupted`, `ended_by: archive` (never running / waiting_on_you), `pending_prompts` is `[]`, `resources` is `[]` (the archive session view has them). The page adds `archived: true` and `archive_id`. Turns carry the same `answered_questions` field. `404` unknown project or missing / unsafe archive (`Archive not found`), `400` `before` + `after`, `422` bad value / `legacy_format`, `503 index_building` (`Retry-After: 5`) / `turns_busy`. An archive that predates turn records reads as zero turns (archives are read leniently). |
| `GET` | `/api/projects/{pid}/archives/{sid}/{archive_id}/turns/{n}/tool-calls/{tool_use_id}` | Archive twin of the tool call detail route (issue #2563): same payload plus `archived: true`, `archive_id`; read-only; `404` unknown project / missing or unsafe archive (`Archive not found`) or the live `{code}` errors; `422` / `503` as the live route |
| `GET` | `/api/sessions/{id}/search` | Whole-history search (issue #2030 stage 3): `?q=<text>&cursor=<opaque>&limit<=50&client_id=<opaque>`. Case-insensitive SUBSTRING (no regex; trimmed, 2-256 UTF-16 units) over the same fields as the browser's `findMatches` (message `content`, `metadata.thinking_content`, and for each `metadata.tool_uses` entry the tool's `name`, `JSON.stringify(input)`, `JSON.stringify(result.content)`), live and archive through the same reader. NEWEST-FIRST pages: `{results:[{message_id, tool_id, field: content\|thinking\|tool_name\|tool_input\|tool_result, match_start, match_length (UTF-16 units), snippet, occurrence_index, cursor, size_hint, type, timestamp, more_in_message?}], next_cursor, exhausted, history_id, scanned_bytes, scanned_fraction, total_bytes, dropped_tool_hits, superseded}`. A message's matches are emitted atomically (so `occurrence_index` is exact), a tool hit belongs to the PARENT message that lists the tool id; one message reports at most 100 matches (`more_in_message` marks the cut) and a page may exceed `limit` by that. `results[].cursor` / `size_hint` are the MATCHING record's own start offset (`b:<offset>` / the offset): the message record for message fields, the `tool_call` record for tool fields (an upper bound for the parent message, which a window snapped back to a turn boundary / a `before=` walk reaches); a search needs no id->cursor resolve. A page stops at 50 results / 64 MiB scanned / 2 s, then `next_cursor` continues (`exhausted:false` means "N+"; the total is never computed); `exhausted:true` ends the walk. Optional `client_id` (random per tab/page load, <= 64 chars): a new query from the SAME `client_id` supersedes that client's older query on the session (`200 {superseded:true, results:[]}`, never an error; the browser treats it as expected for its own older query and as "retry" when it has no newer own query); other clients' searches, and requests without a `client_id`, are never superseded or cancelled by it. Identical (session, normalized query, cursor) searches share one scan across clients (it stops when its last waiter is gone); at most `performance.search_max_flights_per_session` (default 2) distinct search flights run per session, further ones answer `503 search_busy`. A client disconnect cancels the scan; a stop/terminate of the session does NOT (the history file is unchanged), delete/reset do. The pool is separate from the cold-scan pool and the default executor. Errors: `400` (`query_too_short` / `query_too_long`), `409 cursor_invalid` (cursor from another file generation / malformed: restart the search), `503 search_busy` (`Retry-After: 1`, per-session flight cap reached or no search slot within `max_wall_s + 2 s`: fall back to loaded-only search), `404` unknown session |
| `GET` | `/api/projects/{pid}/archives/{sid}/{archive_id}/search` | Same contract for an archive |
| `GET` | `/api/sessions/{id}/descendants` | Get all descendant sessions (minion tree) |
| `PATCH` | `/api/sessions/{id}` | Update session fields (model, tools, permissions, cli_path, etc.). Issue #2333: a full `config` replace on a running session recomputes the runtime `restart_required` reasons (session payload field; cleared on (re)start, never persisted) |
| `POST` | `/api/sessions/{id}/start` | Start or resume session. A stale `terminating` session is recovered to `terminated` first; `409` "still stopping" only while a termination is really in flight (issue #2584; same for `restart` and `reset`) |
| `POST` | `/api/sessions/{id}/terminate` | Terminate session |
| `POST` | `/api/sessions/{id}/restart` | Restart session (keep message history); allowed from ACTIVE/ERROR/TERMINATED (a stale `terminating` is recovered first), else 409; on failure returns `{success:false, error}` (issue #2293) |
| `POST` | `/api/sessions/{id}/viewed` | Owner is displaying this session (issues #2472, #2488). Required JSON body `{turn: N}` = finished-turn count the browser displayed: `read_up_to = max(read_up_to, min(N, finished_turn_count))`, never lowered; `turn` must be a non-negative integer. A missing, empty or invalid body, `{}`, or a bool / string / negative `turn` -> 422 `required {turn: N}`, no state change. 404 unknown session. Browser sends it for the DISPLAYED session in a visible document only; `POST /api/poll` never marks viewed. Session payloads carry `finished_turn_count`, `read_up_to` and derived `unread` (`count > read_up_to`; absent counters = not initialised, never unread) and `read_through_at` (ISO time the owner last read through the newest finished turn, null = never / after Mark unread; the turn panel boundary). `last_completion_at` is the last-completion fact only |
| `POST` | `/api/sessions/{id}/reset` | Clear messages and fresh start. Archives the session first unless its live effective `archive_on_reset_delete` is false (issue #2512; no archive written, response unchanged) |
| `POST` | `/api/sessions/{id}/disconnect` | End SDK session, keep state |
| `DELETE` | `/api/sessions/{id}` | Delete session (archived first unless the session's own live effective `archive_on_reset_delete` is false; cascaded children each use their own value, issue #2512) |
| `PUT` | `/api/sessions/{id}/name` | Update session name |
| `PUT` | `/api/sessions/{id}/permission-mode` | Set permission mode |
| `POST` | `/api/sessions/{id}/provider-model` | Issue #2333: switch a provider-routed (LiteLLM catalog) session's model. Body `{provider_catalog_id, provider_model_id}`. Stopped session: persists only (applies at next start). Active/permission-paused single-model session: applies live first (non-Docker: SDK `set_model(alias)` — the proxy routes the alias with that catalog entry's own credentials; Docker: routing-registry swap the proxy sidecar re-reads within ~1 s), then persists `provider_*` + `current_model`. Returns `{success, model: alias, applied, restart_required: [reason,...]}`. A change that cannot be live (session not single-model routed, alias in the catalog but not yet in the running LiteLLM router) is persisted with `applied:false` and a `restart_required` reason. 400 `{detail}` when the alias is not in the catalog or the live switch fails (config unchanged); 404 unknown session. Distinct from `POST /api/sessions/{id}/model` (plain Model field, #1673) |
| `GET` | `/api/sessions/{id}/proxy-logs` | Proxy logs of a session. Query `log_type` = `http` (default) / `dns` / `socks5` (legacy views; `http` lists `source:http` lines only) / `events` (issue #1464: `access.log` from the sidecar + `litellm.log` from the Backend merged by time), `limit` (default 200; `events` clamps to 1..5000). Returns `{entries, total_lines, log_type}`; `events` adds `truncated` and returns v2 entries `{v, ts (ISO ms, UTC), file, source: http\|socks5\|litellm\|routing, event: allow\|deny\|route\|error\|startup\|log_capped, original_host, rewritten_host, routed_via_litellm, scheme, port, method, path, status, bytes (null = unknown), latency_ms, credential_used (vault secret name), litellm_model, catalog_entry, deny_reason (not_allowlisted\|ip_literal\|no_address\|empty_address), error_code (class name / code, never message text), detail}`; legacy v1 lines (no `v`, `%z` seconds timestamps) are normalized. Reads at most the last 8 MiB of each file; corrupt/partial lines and missing files are skipped. 400 other `log_type`; 404 unknown session |
| `GET` | `/api/projects/{project_id}/archives/{session_id}/{archive_id}/proxy-logs/{log_name}` | Chunk of an archived proxy log (`offset`, `limit`, `from_end`); `log_name` is `access.log`, `dns.log`, `socks5.log`, `dropped.log`, `litellm.log` (raw lines) or the virtual `events` (merged v2 stream as normalized JSON lines, newest 5000); other names 400. The list endpoint `.../proxy-logs` does not list `events` |
| `GET`/`PUT` | `/api/provider-catalog/favorites` | Issue #2403: display-only provider/model stars `{providers:[id], models:{provider_id:[model_id]}}` stored in `data/provider_favorites.json` (never `providers.json`). PUT replaces the whole document (unknown ids dropped, deduped, max 1000, 422/400 on bad shape); it never sets `pending_changes` and never touches the LiteLLM proxy or sessions. `GET /api/provider-catalog` also returns `favorites`. Deleting a provider, or updating one so a model id disappears (a renamed id), prunes the matching stars |
| `POST` | `/api/sessions/{id}/messages` | Send message to session |
| `GET` | `/api/sessions/{id}/messages` | Get messages (paginated: `limit`, `offset`) — epic #1990 stage 5a: a dedicated Frontend-side route (`src/routers/sessions.py`), not blind-relayed; substitutes the Frontend-local `event_cursor` for Backend's own via `PollRelay.wait_until_relayed()`. Issue #2030: `window=tail` returns the newest turn-snapped window `{messages, start_cursor, has_more_before, history_id, snapped, total_bytes, latest_init, event_cursor, epoch}` (defaults 2 turns / 400 records / 512 KiB; optional `min_turns`, `max_records`, `max_bytes`); `before=<opaque cursor>` returns an older page `{messages, start_cursor, has_more_before, history_id, snapped, total_bytes}` (no `event_cursor`/`epoch`; the Frontend route skips cursor resolution). A cursor that is not a line start (file rewritten) -> HTTP 409 `cursor_invalid`; bad `window` or `window`+`before` -> 422. `history_id` changes when the file is rewritten. Without `window`/`before`, legacy `limit`/`offset` is unchanged. Stage 3 (PR 3A, on-demand windows; exactly ONE of `window`/`before`/`around`/`around_id`/`after` per request, else 422): `around=<cursor>` or `around_id=<message_id or tool_use_id>` (+ optional `before_bytes` default 384 KiB / `after_bytes` default 128 KiB, each clamped to 1 MiB) returns a window `{messages, start_cursor, end_cursor, anchor_cursor, has_more_before, has_more_after, history_id, snapped, total_bytes}`: the start is snapped back to a turn boundary (the same `_is_turn_boundary` incl. the compaction-continuation rule as `window=tail`; the anchor's turn is always whole, up to a 2 MiB hard ceiling, so a turn-start anchor also pulls in the turn above it), the end is cut at a record boundary after `after_bytes`; `after=<cursor>` (+ optional `until=<cursor>` exclusive stop, `max_bytes` default 256 KiB, max 4 MiB) returns a forward page of the same shape starting exactly at the cursor, stopping at `until`, the byte budget (always >= 1 record) or EOF; `end_cursor` feeds the next `after=`; with `until`, `has_more_after` means "more records before `until`" (false once `end_cursor == until`), without it "more records before EOF"; the three modes tile the file with `before=`. None of these carry `event_cursor`/`epoch`/`latest_init` (the Frontend route skips cursor resolution for them, like `before=`), `until` requires `after`, `before_bytes`/`after_bytes` require `around`/`around_id`. `around_id` accepts a `message_id` (including the PARENT `message_id` of a `/search` hit) or a `tool_use_id` (-> the message that launched the tool). `around_id` must be 1-256 ASCII characters without `"`, `\` or control characters (ids are uuid-like or `toolu_*`), else `422`, so the raw byte find cannot be steered by crafted input. Candidates are confirmed by parsing and only TOP-LEVEL `message_id`/`id` (or `metadata.tool_uses[].id` of a message, `tool_use_id` of a `tool_call` record) count: an id quoted inside content never matches. The earliest record wins; a `tool_call` record found before its launching message (not the normal order) keeps the scan going for up to 8 MiB for the parent, else the window is anchored on the `tool_call` record and carries `parent_unresolved: true`. The id lookup is the only O(file) step (a raw bytes find in 1 MiB batches, each candidate line confirmed by parsing) and runs on the cold-scan pool under kind `resolve:<id hash>`, single-flight per (session, id), at most 4 distinct lookups per session, waiter cap 5 s; cold-scan pool saturation delays only `around_id`, never `around`/`after`/`before`/`window=tail` (default executor). Errors: `404 message_not_found` (no record carries the id; also when the session was deleted/reset mid-lookup), `409 cursor_invalid` (cursor/`until` not at a line start, beyond the file, or `until` < `after`), `503 resolve_busy` (`Retry-After: 2`; flight cap or waiter cap), `422` bad/conflicting params. The archive messages route (`/api/projects/{pid}/archives/{sid}/{archive_id}/messages`) accepts the same params (no `event_cursor`/`epoch`; for the stage-3 modes an unsafe or missing archive -> `404 Archive not found`) |

### File Upload Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/sessions/{id}/upload` | Upload file to session storage |
| `POST` | `/api/sessions/{id}/files` | Upload a file (multipart `file`). Any file type is accepted (#2536); `mime_type` is derived server-side from the name (the client's content type is ignored). Errors: 404 session, 400 `File size (X MB) exceeds maximum allowed size (5MB).`, 500 storage. Resource endpoints serve with `X-Content-Type-Options: nosniff`; inline only for passive types, HTML/SVG/XML inline under `Content-Security-Policy: sandbox allow-scripts`, everything else as `attachment` |
| `GET` | `/api/sessions/{id}/files` | List uploaded files |
| `DELETE` | `/api/sessions/{id}/files/{file_id}` | Delete uploaded file |

### Resource Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/sessions/{id}/resources` | Get resource gallery metadata, grouped by filename (`version_count`, `versions[]` newest first; `original_path` is never returned). `limit` is clamped to 1..500 (default 50) |
| `GET` | `/api/sessions/{id}/links` | Registered links `[{label, url, registered_at (last update), first_registered_at (first registration; legacy links fall back to `registered_at`, so their order is approximate)}]` |
| `DELETE` | `/api/sessions/{id}/links?label=` | Remove a link by exact label (query param, free text); `404` unknown session or label; emits `link_removed {label}` (issue #2593). An agent re-registering the label recreates it |
| `GET` | `/api/sessions/{id}/resources/{resource_id}` | Get single resource |
| `GET` | `/api/sessions/{id}/resources/{resource_id}/download` | Download resource file |
| `DELETE` | `/api/sessions/{id}/resources/{resource_id}` | Soft-remove resource |

### Diff Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/sessions/{id}/diffs` | Get diff summary (changed files, commit list) |
| `GET` | `/api/sessions/{id}/diffs/{file_path}` | Get diff content for specific file |
| `GET` | `/api/sessions/{id}/edit-history` | Chronological Edit/Write/Bash tool calls (see Host paths below) |

#### Host paths in payloads (issue #2279)

`edit-history` entries carry `file_path` and `input.file_path` **relative to the session working
directory** (`old_string`/`new_string`/`content` are untouched). A path outside the working directory
stays absolute and the entry gets `file_path_outside_workdir: true`. Diff payloads are already
repo-relative. These fields intentionally remain absolute **display fields** (registry:
`backend/path_display.py::DISPLAY_PATH_FIELDS`): session and project `working_directory`,
`GET /api/filesystem/browse` paths, resource `file_path`, upload `stored_path`, and tool_use/message
payloads. Archived sessions keep their recorded `working_directory`.

### Queue Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/sessions/{id}/enqueue` | Add message to queue (`content`, `reset_session`, `metadata`) |
| `GET` | `/api/sessions/{id}/queue` | Get queue status and items. Each item (additive, issue #2433) also carries `summary`, `comm_type`, `from_minion_name`, `from_user`, `sender_type`, `attachments_count` and `attachments[<= 20: name, size, mime_type]` (no resource ids or paths) so a row identifies a comm that has no body |
| `POST` | `/api/sessions/{id}/queue/{queue_id}/cancel` | Cancel queued item |
| `POST` | `/api/sessions/{id}/queue/{queue_id}/requeue` | Re-queue item at front |
| `POST` | `/api/sessions/{id}/queue/clear` | Clear all pending items |
| `POST` | `/api/sessions/{id}/queue/pause` | Pause/resume queue (`paused: bool`) |
| `PATCH` | `/api/sessions/{id}/queue/config` | Update queue timing config |

### Legion Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/legions/{id}/hierarchy` | Get minion hierarchy tree |
| `POST` | `/api/legions/{id}/comms` | Send comm to minion |
| `POST` | `/api/legions/{id}/minions` | Create new minion |
| `POST` | `/api/legions/{id}/halt` | Emergency halt all minions |
| `POST` | `/api/legions/{id}/resume` | Resume all minions |

### Schedule Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/legions/{id}/schedules` | List schedules (optional: `minion_id`, `status`) |
| `POST` | `/api/legions/{id}/schedules` | Create schedule (`minion_id`, `name`, `cron_expression`, `prompt`, `reset_session`, `max_retries`, `timeout_seconds`, `mark_unread` (issue #2616, default `false`: a finished run of this schedule does not make the session unread; it still shows as waiting on the owner while it waits; `true` = the earlier behaviour; stored on the schedule, absent in older `schedules.json` = `false`, `auto_resume` runs always mark unread)) |
| `GET` | `/api/legions/{id}/schedules/{schedule_id}` | Get schedule details |
| `PATCH` | `/api/legions/{id}/schedules/{schedule_id}` | Update schedule fields (incl. `mark_unread`) |
| `POST` | `/api/legions/{id}/schedules/{schedule_id}/pause` | Pause schedule |
| `POST` | `/api/legions/{id}/schedules/{schedule_id}/resume` | Resume schedule |
| `POST` | `/api/legions/{id}/schedules/{schedule_id}/cancel` | Cancel schedule permanently |
| `DELETE` | `/api/legions/{id}/schedules/{schedule_id}` | Delete schedule |
| `GET` | `/api/legions/{id}/schedules/{schedule_id}/history` | Get execution history (`limit`, `offset`) |
| `GET` | `/api/schedule-health` | Schedule health of all projects (issue #2638), `no-store`: `{total (all schedules except internal auto-resume ones), next_run (issue #2681: epoch of the earliest `next_run` of an active schedule, internal auto-resume ones excluded; null when none), problems: [{schedule_id, project_id, project_name, name, schedule_type, kind auto_paused\|failing\|missed, at (epoch of the problem), last_error, last_error_at (failing / auto-paused only), retries_used, retries_left, next_run, missed_count, missed_cause downtime\|still_queued\|still_running\|session_busy\|session_waiting\|session_error (missed only), session_id, session_name, can_open (permanent schedule with an existing session; ephemeral-session and session-less script schedules offer History)}]}`. Order: auto-paused, failing, missed; a schedule appears once. Auto-paused = the scheduler paused it after failures (`paused_reason: failures`; owner/agent pauses are not listed). Failing = active with a failed run (prompt schedules: the prompt could not be queued; script schedules: the run failed), cleared by the next good run or Resume. Missed = a run came due while the server was down, the previous run was still queued / running, or an ephemeral-session schedule skipped the run because its session was busy, waiting or in error; cleared by the next cron run that starts in time or a cron edit. Nothing is caught up. No prompts, commands or outputs. Changes arrive over the existing `schedule_updated` event (its `schedule` carries `paused_reason`, `paused_at`, `last_failure_at`, `last_failure_message`, `missed_at`, `missed_cause`, `missed_count`); missed runs also add a history entry with `status: missed`. Schedules paused before #2638 read as `owner` unless `failure_count > max_retries` proves a failure pause. |

### Template Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/templates` | List all minion templates |
| `GET` | `/api/templates/{id}` | Get template details |
| `POST` | `/api/templates` | Create template |
| `PATCH` | `/api/templates/{id}` | Update template fields |
| `DELETE` | `/api/templates/{id}` | Delete template |

### Relay Endpoints (issue #2103)

Responses never contain token values. Credentials are references to existing vault secrets: records carry the
referenced secret NAMES (`user_token_secret`, `app_token_secret`), `has_user_token` / `has_app_token` (false when the
referenced secret no longer exists), `user_secret_missing` / `app_secret_missing` and `has_oauth_client_secret`. One relay per Backend (second `POST` -> 409). Records also carry `owner_user_id`, `workspace_id` / `workspace_name` and `self_dm_channel_id` (the owner's self-DM `D…`, not secret; resolved with `conversations.open` on credential save / Test connection / OAuth, cleared when the owner changes, `null` when it could not be resolved).

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/relays` | List relays (`{relays: [...]}`) |
| `POST` | `/api/relays` | Create (`name`, `adapter_type="slack"`, optional `oauth_client_id`, `oauth_client_secret`); 201, 409 if one exists |
| `GET`/`PUT`/`DELETE` | `/api/relays/{id}` | Read / rename + OAuth client fields + `inbound_enabled` (default true; a change restarts the relay's inbound connection) / `default_footer_enabled` + `default_footer_template` (relay-wide footer default, issue #2377: absent = leave, `null` = clear, validated like the per-tier template, read live, below profile/template/session and above the built-in; a session can use the built-in over it only by writing the text itself) / delete (also deletes its vault secrets and inbound state files). The record carries `inbound_enabled`, `inbound_status`, `inbound_detail` |
| `GET` | `/api/relays/{id}/inbound/status` | Live Socket Mode status (in memory): `{relay_id, enabled, status, detail, connected_at}`; `status` in `disabled\|transport_unavailable\|connecting\|connected\|backoff\|auth_failed\|stopped`, `detail` a sanitised code (e.g. `no_app_token`, `token_revoked`, `slack_sdk_missing`). 404 unknown relay |
| `PUT` | `/api/relays/{id}/secrets` | Reference existing vault secrets: `{user_token_secret?, app_token_secret?}` (names, either alone). Each secret must exist and its value must start with `xoxp-` / `xapp-` (read in-process, never returned);  a secret also used elsewhere is allowed (relay references show in `GET /api/secrets` `usage.relays`); the user token is verified with `auth.test` (records `owner_user_id`, workspace). 400 with a message naming the secret on any failure (record untouched), 404 unknown relay. Replaces the removed paste-token route |
| `POST` | `/api/relays/{id}/test` | `auth.test` with the stored user token -> `{ok, workspace_*, user_id}` |
| `POST` | `/api/relays/{id}/oauth/initiate` | Best effort. Body `{redirect_uri}` (https, or http on localhost; otherwise 400) -> `{auth_url, state}` |
| `GET` | `/api/relays/{id}/oauth/status?state=` | `pending` / `complete` / `error` / `unknown` |
| `GET` | `/api/sessions/{id}/relay` | Effective attachment: `relay_id`, `relay_handle`, footer fields, per-field `sources`, `adapter_type`, `policy_model` (adapter-owned `describe()`), `policies` (`{target: {policy, source}}` for the attached relay, per-key merged live) |
| `PUT` | `/api/sessions/{id}/relay/handle` | `{handle}`; `^[a-z0-9][a-z0-9-]{1,31}$`, not `all/here/channel/everyone/subteam`; 409 duplicate, 422 invalid |
| `PUT`/`DELETE` | `/api/sessions/{id}/relays/{relay_id}/policies/{target}` | Set (`{policy}`) / remove the SESSION-tier policy of one relay (issue #2346; replaces the removed adapter-less `/relay/policies/{channel_id}`, no alias); returns the `GET /relay` body; immediate, no restart. 404 unknown session or relay, 409 `relay_id` is not the session's attached relay, 422 the relay's adapter rejects target/value (Slack: `policy` in `blocked\|read_only\|ask\|auto`, `target` matching `^[CGDW][A-Z0-9]{6,}$`) |
| `GET` | `/api/relays/{id}/policy-model` | Adapter-owned policy model: `{relay_id, adapter_type, values[], target_pattern, target_label, actions[], value_help{value: text}}` (`value_help` is the adapter's one-line meaning per value, for the editor's explanation). 404 unknown relay |
| `GET` | `/api/relays/{id}/conversations` | Policy-editor picker (UI stage 2b): `?q=&kinds=public,private,dm,group_dm,person&limit=20(max 50)&cursor=` -> `{entries: [{id, kind, name, label, user?, is_bot?, dm_id?}], next_cursor, truncated}`. Thin wrapper over `RelayDirectory.search` with NO policies applied, so blocked and unlisted entries are all listed (the agent's `find_channels` hides blocked ones); session-agnostic. `label` is plain text (`#name`, `DM with <name>`, `group DM <name>`, `your self-DM`); a `person` row carries `dm_id` (the known DM with them, else `null`: the UI shows it disabled, the first agent message opens the DM). `person` needs `q` >= 2 chars. Slack is touched only on a snapshot refresh (TTL, single flight, back-off), never per keystroke. 400 `{code, message}` (`query_required`, `invalid_arguments`), 502 `{code, message}` with a sanitized provider code, 404 unknown relay, 409 relay has no user token. With `?ids=C…,D…` (<= 50, each validated by the relay's policy model) it instead returns `{labels: {id: label}}` via `NameResolver.channel_label` (best effort, falls back to the ID) |
| `GET` | `/api/relays/{id}/manifest` | Slack app manifest for the setup guide (UI stage 2a), generated from `backend/relay/slack_scopes.py`: `{manifest, manifest_json, scopes: {required[], optional[], inbound[]} (each `{name, kind: scope\|event\|setting, reason}`), steps[], include_inbound}`. `?include_inbound=false` drops the inbound events/Socket Mode. No tokens, relay IDs or relay-record fields; no bot user / bot scopes. 404 unknown relay |
| `GET` | `/api/relays/{id}/audit` | Relay write/mark-read audit (outbound-1b): `?session_id=&channel=&limit=100(max 500)&before=<ISO ts>&events=&since=&outcome=` (3d-i: `events` = comma-separated exact event names, a trailing `*` is a prefix, e.g. `inbound_*,monitor_flood`, at most 20 entries of `[a-z_]{1,40}*?`; `since` = inclusive ISO lower bound (early exit, normalised to UTC); `outcome` = exact; a malformed `events` / `since` -> 400) -> `{records: [...]}` newest first. Records: `ts, event (tool\|policy_change), session_id, handle, session_name, tool, channel_id, channel_name, thread_ts, message_ts, outcome (ok\|denied\|error), code, policy, approval (auto\|prompt_allow\|prompt_promote), prompt_via (callback\|handler\|null), text_sha256, text_preview(<=200)`, monitor events (3b-i: `monitor_created|removed|suspended|resumed|paused|delivered|delivery_failed|expired|flood|backfill`; 3b-ii kinds `monitor_mentions` / `monitor_dms`, `source=owner` for REST actions, `approval=prompt_allow` for a consented scope monitor, `monitor_backfill` `code=gap_notice` with `reason_counts`, fields `monitor_id, monitor_kind, envelope_id, omitted`; keywords only as `query_sha256` + `count`, never text), and for `get_identity` / `find_channels` (1c-ii) `query_sha256, query_preview(<=40), kinds, result_count` (no contents, no channel names); never tokens. 404 unknown relay |
| `GET` | `/api/relays/{id}/inbound/health` | Owner-facing inbound health (3d-i; no Slack call, never message text): `{relay_id, enabled, status, detail, status_since, connected_at, inflight, monitors{total, active, paused, suspended, by_reason{}, scheduled, next_run (earliest epoch of an active scheduled monitor)\|null}, last_backfill{at, gap, gap_from, truncated, counts}\|null (live only: since restart), last_backfill_audit{ts, code, reason_counts}\|null (from the audit: survives a restart), window_24h{since, truncated (counts are "at least"), rows_read, delivered_envelopes, delivered_messages, dropped_messages, flood_events, delivery_failed, gap_events, cap_events, instructions{delivered, refused, late, rate_limited, delivery_failed}, connection_changes}, attention[{code, severity (attention\|info), since, count, session_ids?, audit{events[], session_id?}}]}`. The 24 h counters come from `RelayAuditLog.scan_since` (newest-first, early exit at the window start, at most 5000 rows read, JSON parsed outside the audit lock, cached 30 s per relay with single flight); `status_since` is the last status change in this process, after a restart seeded from the newest `inbound_connection` audit row of the current status, else the service start. Answers in every state (the store is read-only loaded when no service runs). Attention rules are constants in `backend/relay/inbound/health.py`. 404 unknown relay |
| `GET` | `/api/relays/{id}/monitors` | Owner list of inbound monitors (3b-ii): `?session_id=&status=active\|paused\|suspended&kind=&mode=live\|digest\|unread&limit=100(max 200)&offset=` -> `{relay_id, monitors: [public monitor], total}` sorted by `created_at` (3c-iii: `mode` filters on the row's `mode`; 422 on an unknown value). Public monitor: `{id, kind (monitor_thread\|monitor_channel\|monitor_mentions\|monitor_dms), session_id, session_name, handle, created_by, created_at, expires_at, status, suspended_reason, paused, effective_state (active\|paused\|suspended), channel, channel_label, thread_ts, filters{keywords, users, user_labels}, consent{at, via}\|null, last_delivered_at, last_error, counters, last_seen_ts (where it has caught up to), last_activity_at, failures, flood_windows, mode (live\|digest\|unread), schedule\|null, schedule_text\|null (the schedule in words with timezone and its source), tz, tz_source (slack\|explicit\|utc_fallback), next_run (epoch), last_run_at, last_run{at, outcome, messages, omitted, gap, late, trigger, code?, retry?, retry_at?}\|null, last_run_trigger, run_failures, unread{dms, channels, exclude, mentions_only, repeat, labels}\|null, unread_text, notified_count}` (3c-iii; live rows carry `mode: "live"` and null / zero schedule fields); labels are plain text via `NameResolver` (owner-facing), never message content. 404 unknown relay, 409 inbound not running for the relay, 422 bad `status`/`kind` |
| `GET` | `/api/sessions/{session_id}/relays/{relay_id}/monitors` | Same list restricted to one session. 404 unknown session or relay, 409 the relay is not the session's attached relay |
| `PATCH` | `/api/relays/{id}/monitors/{monitor_id}` and `/api/sessions/{session_id}/relays/{relay_id}/monitors/{monitor_id}` | Body `{paused: bool}`. Pause stops matching (buffered messages are dropped at the next flush); resume restarts the cursor FROM NOW (the paused period is not backfilled) and does NOT lift a system suspension (`suspended_reason` stays in the returned public monitor). Audited `monitor_paused` / `monitor_resumed` with `source=owner`. 404 unknown monitor (or one of another session in the session-qualified form), 409 as above, 422 body |
| `DELETE` | `/api/relays/{id}/monitors/{monitor_id}` and `/api/sessions/{session_id}/relays/{relay_id}/monitors/{monitor_id}` | Remove a monitor (cancels its queued, not yet dispatched envelopes) -> `{deleted, monitor_id}`; audited `monitor_removed` `source=owner`. Same 404/409 |
| `POST` | `/api/relays/{id}/monitors/{monitor_id}/run` and `/api/sessions/{session_id}/relays/{relay_id}/monitors/{monitor_id}/run` | Owner **Run now** of a scheduled (digest / unread) monitor (3c-iii); no body. Starts the run in the background and returns at once `{started: true, monitor: <public row>}` (the row's `last_run` updates when it finishes; `next_run` is never changed). Owner spacing 60 s. Every attempt is audited `monitor_digest` `source=owner`. Errors carry `detail: {code, message}`: 404 unknown relay / session / monitor (`monitor_not_found`), 409 `monitor_paused` / `monitor_suspended` (message names the reason) / `run_in_progress` / `inbound_unavailable` (owner switch off or no user token), 422 `not_a_digest_monitor` (live monitors have no run), 429 `run_too_soon` (`Retry-After` header and `retry_after_seconds`) |

`POST /api/sessions/{id}/permission/{request_id}` accepts an optional `relay_choice` `{policy: blocked|read_only|ask|auto|null, promote: bool}` for relay prompts (`tool_call.permission.relay_prompt.kind` `ask_send` / `choose_policy`): `promote` sets the channel to `auto` at SESSION tier; for `choose_policy` a `policy` is required (without one the request is denied). Ignored on deny. The same request/answer path serves prompts the relay tool handler raises itself (auto / bypass / pre-approved rules, issue #2353): unanswered for 600 s the send is refused (`approval_timeout`); interrupt/stop/restart/reset clear the prompt (`approval_cancelled`). Refusal codes: `approval_denied`, `approval_timeout`, `approval_unavailable` (unattended session), `approval_cancelled`.

**Session ownership (issue #2461, D7):** the request id must be pending for the session in the path (`PermissionService.pending_by_session[session_id]`); another session's path answers `404 No pending permission with that ID` and leaves the request untouched. `409` = already resolved (race). The Portfolio turn panel answers through this same route (allow once, allow + `apply_suggestions`/`selected_suggestions`, deny + `clarification_message`, AskUserQuestion `updated_input`); a 404 or 409 is shown there as "Answered elsewhere or no longer pending".

Session payloads also carry `state_changed_at` (ISO timestamp of the last real `state` change; unrelated writes do not move it; `null` in files written before issue #2584, clients fall back to `updated_at`): the browser shows "Stuck stopping" / Force stop for a `terminating` session after 30 s. Session payloads (`GET /api/sessions`, the session poll events) carry the runtime-only `relay_summary` (null without a relay; never persisted): `{relay_id, adapter_type, handle, policy_count, monitors: {active, paused, suspended, scheduled}, attention}` (3d-ii: `monitors` counts the session's own monitors by effective state; `attention` is true only when the session has monitors and one needs the owner or the inbound connection is attention-level, by the same rules as the `/inbound/health` attention items; in memory, broadcast only on change). Message metadata `relay_inbound` of Slack instructions and monitor envelopes carries `envelope_id` (the comm id; instruction audit rows too).

Attachment fields (`relay_id`, `relay_footer_enabled`, `relay_footer_template`, `relay_channel_policies` (keyed by relay: `{relay_id: {target: policy}}`; flat input is rejected, stored flat dicts are normalised on read),
`relay_handle`) travel through the normal profile (area `relay`), template and session config endpoints.
`assigned_secrets` entries starting with `relay-` (secrets the relay created itself) are rejected (422 on session
create/template update, 400 on profile/template config); a secret the relay merely references stays assignable.

### Permission Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/preview-permissions` | Preview effective permissions for a working directory (`working_directory`, `setting_sources`, `session_allowed_tools`) |

### System Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/git-status` | Get git status of the project |
| `POST` | `/api/restart-server` | Restart the backend server (rate-limited) |

### Debug Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/debug/client-buffer` | Submit a frontend debug ring buffer (`session_id`, `browser`, `submitted_at`, `reason`, `events`); logged to `client_debug.log` (issue #1931) |

### Utility Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/` | Serve index.html (frontend) |
| `GET` | `/health` | Health check |
| `GET` | `/api/filesystem/browse` | Browse directories (`path` query param) |

---

### Portfolio Endpoints (issue #2430)

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/portfolio/stints` | Session stints for a time window, built from `lifecycle` rows of the audit store (read-only; rows are never pruned or modified). Query: `since`, `until` (required; epoch seconds or ISO-8601 with offset/`Z`), `project_id` (optional), `resolution_ms` (optional integer 0 to 86,400,000, see **Resolution**), `runs` (`all` default | `current`) and `session_id` (one session; see **Resets and runs**). Window: `since < until`, at most 90 days. Returns every session that currently exists (deleted sessions are never returned) with `{session_id, project_id, created_at, first_seen_at, has_lifecycle_rows, last_activity_at, current_state, current_is_processing, stints[{type, start, end, end_inferred?}]}`. All times are epoch seconds (float). |
| `GET` | `/api/portfolio/sessions/{id}/runs` | Earlier runs of one session for the turn panel's "Previous runs" (issue #2548): `{session_id, run (current run number), run_count (owner resets, all-time), truncated, runs: [{number, started_at, ended_at, archive_id, available, reason, turns}]}` newest first. A run is the span between two OWNER resets (#2537: queue / schedule / clear resets create no run); run k ends at the k-th owner reset and starts at the previous one (run 1: first record, or the session's creation; `started_at` is null only for the oldest listed run of a session with more than 1000 owner resets). Its archive is the reset archive (`disposal_metadata.reason == "reset"`) whose directory timestamp lies in `[reset - 180 s, reset + 2 s]` (each archive serves one reset; archives of automated resets and of deletes are never listed). `available: false` carries `reason`: `no_archive` (archiving was off, or the archive was erased) or `archive_empty`; `turns` = the archive's `state.json` `finished_turn_count` (completed turns, null when unknown). Reads audit rows, one directory listing and two small JSON files per matched archive: never an archive's messages. `404` unknown session, `503` audit unavailable. Archives older than the reset audit rows (#2537) have no row and are not listed (the old archive view still shows them). |
| `GET` | `/api/portfolio/history-rebuild` | Just `{history_rebuild: {...}}` (cheap, for polling; see "History backfill fields"). |
| `POST` | `/api/portfolio/history-rebuild` | Force a rebuild: `{session_id, mode: "resume"|"full"}`; `full` deletes only that session's `bf:` rows first. 404 unknown session, 422 bad body, 503 when the backfill is off. |

**Stint rules.** A stint runs from one lifecycle row to the session's NEXT lifecycle row of any state and is typed by that first row: `processing` (state `active` and `is_processing` true), `paused`, `error`. Other states (created, starting, active idle, terminating, terminated) produce no stint and end the preceding one, so no stint spans a stopped period. Adjacent stints of the same type are merged. Stints that cross `since` or `until` are returned whole (real `start`/`end`, not clipped); the client clips while drawing. A stint that is still running has `end: null` and ends at `server_time` (returned in the response); if the live session no longer matches the last row (for example after a Backend crash), the stint is closed at the session's last update and carries `end_inferred: true`; a live paused/error/processing state with no matching row yet (unflushed flip, or processing begun before this endpoint shipped) is returned as an open stint starting at the session's last update.
**History.** `first_seen_at` = earliest lifecycle row of the session (any time), else `created_at`; `has_lifecycle_rows: false` means the session predates the audit store or has no rows: draw a dotted lifeline from `created_at`. Rows exist only since the audit store began; there is no backfill. Processing flips were not audited between #2184 and #2430, so `processing` stints exist from the deploy of #2430 forward only (older history shows `paused` / `error` stints only).
**Resolution (issue #2546, additive).** `resolution_ms` (absent or `0` = exact, byte-identical to the former output) merges, per session and per type, consecutive stints with `next.start - cur.end < resolution_ms/1000` (strict; types chain independently, so a paused stint between two processing stints does not stop the processing merge; nothing merges after an open stint). A stint that absorbed at least one other is returned as `{type, start, end, end_inferred?, merged: true, count, total_s}`: `start` = first member, `end` = last member (`null` when it is open), `end_inferred` = OR of the members, `total_s` = summed duration of the CLOSED members, plus `open_start` (start of the open last member) when `end` is `null`; the client shows `total_s + (now - open_start)`. Unmerged stints are unchanged. The response echoes `resolution_ms` (0 when absent) and `limits.max_rows_merged`. 400 `invalid_resolution` (`param: "resolution_ms"`) for a non-integer, negative or > 86,400,000 value. The Portfolio client only sends a ladder step (0, 30 s, 2 min, 10 min, 30 min, 1 h, 2 h, 4 h) that is <= the 1.5 px merge gap of the zoom it was chosen for, so server merging is never coarser than the client's own merge and nothing visible is hidden.
**Resets and runs (issue #2537, additive).** Every reset / clear writes one `audit_events` row (`event_type='reset'`, `status` `reset|clear`, `extra {kind, source}`, no content) at the clear commit point; `source` is `owner` (REST: Manage Session modal, batch Reset N, API), `queue` (queue / schedule / comm `reset_first`) or `clear` (`archive_and_clear_session`). Only `owner` resets are **run boundaries**; queue / clear resets are returned as `boundary: false` ticks (the one constant `AUTOMATED_RESET_SOURCES` in `stints_query.py` flips this to "every reset is a boundary"). Per session: `resets: [{at, kind, source, boundary, run}]` (the newest `MAX_RESETS_PER_SESSION` = 200 inside the window, oldest first; `run` = the run number that STARTS at that boundary reset, `null` for a tick), `resets_truncated`, `reset_count` (all-time boundary resets), `run` (current run number = `reset_count + 1`), `run_started_at` (latest boundary reset, else `first_seen_at` / `created_at`). Run numbers are derived from the rows at read time (never stored); resets before this feature are unknown, so run 1 is everything before the first recorded reset. `runs=current` restricts a session's stints to its current run (rows from `run_started_at` on; earlier rows, including the prior edge row, are not read); `session_id=<id>` restricts the response to one session (a run expansion is one windowed request: `since`/`until` of the run, `session_id`, `runs=all`). The response echoes `runs` and `limits.max_resets_per_session`. 400 `invalid_runs`. Reset rows are never lifecycle rows: they do not count toward `max_rows` and the history backfill never reads or writes them.
**Limits** (also returned in `limits`): window <= 90 days, <= 1000 sessions in scope, <= 20,000 stints returned (about 2 MB; counted AFTER merging when `resolution_ms > 0`), <= 200,000 lifecycle rows in the window for an exact request and <= 1,000,000 (`max_rows_merged`) for a merged one (rows are streamed in keyset pages of 5,000 and never held, so that cap bounds time only). Exceeding a size limit is rejected, never truncated.
**Errors** (`detail` is `{code, message, ...}`): 400 `invalid_time` (missing or malformed `since`/`until`), 400 `invalid_window` (`since >= until`), 400 `window_too_large` (`max_window_days: 90`), 413 `response_too_large` (`limit` is `sessions`, `rows` or `stints`, `max`, `actual` = the count when the limit was hit; narrow the window or filter by `project_id`), 503 `audit_unavailable` (audit store disabled, failed to initialise or a read failed; never a partial or empty success).

**Client behavior (issue #2436, Portfolio P4).** The timeline track requests the last 17 days (14 shown + 3 margin) with `since`/`until` in epoch seconds, adds `project_id` when scoped, and aligns its clock with `server_time` (offset = server_time - request midpoint). 413 on the All scope is retried once with 7 days (the UI says so); 413 on a project or on the retry shows a notice and an empty track; 503 and network errors show "Timeline data unavailable" with Retry. No polling: refetch on scope change, Retry, tab visible again and poll-transport reconnect.

**History backfill fields (issue #2437, additive).** Each session carries `history: {coverage, covered_from, reason?}`: `coverage` is `complete` (rebuilt from `messages.jsonl`; `covered_from` = epoch seconds of the first message-derived time, before it no history exists), `rebuilding` (this session is being scanned now), `pending` (queued), `partial` (checkpointed, interrupted or sliced; will resume), `unrebuildable` (+ `reason`: `legacy_format`, `corrupt_history`, `history_missing`, `history_unreadable`, `too_many_rows`), or `unknown` (backfill disabled or its table unavailable). The response also carries `history_rebuild: {state: "idle"|"running", sessions_total, sessions_done, sessions_unrebuildable, generation}`; `generation` increments after each committed session and each slice, so a client refetches when it changes. A request prioritises its sessions that are not complete (non-blocking). Both fields degrade to `unknown` / `idle` and never add a 503.

Example: `GET /api/portfolio/stints?since=1764979200&until=1766188800&project_id=a1b2`

```json
{
  "server_time": 1766188800.25,
  "since": 1764979200.0,
  "until": 1766188800.0,
  "resolution_ms": 0,
  "limits": {"max_window_days": 90, "max_sessions": 1000, "max_rows": 200000, "max_rows_merged": 1000000, "max_stints": 20000},
  "sessions": [
    {
      "session_id": "5f0c…",
      "project_id": "a1b2…",
      "created_at": 1764000000.0,
      "first_seen_at": 1764000012.5,
      "has_lifecycle_rows": true,
      "last_activity_at": 1766188700.0,
      "current_state": "active",
      "current_is_processing": true,
      "stints": [
        {"type": "processing", "start": 1766187000.0, "end": 1766187400.5},
        {"type": "paused", "start": 1766187400.5, "end": 1766187460.0},
        {"type": "processing", "start": 1766188600.0, "end": null}
      ]
    },
    {"session_id": "9d41…", "project_id": "a1b2…", "created_at": 1765500000.0,
     "first_seen_at": 1765500000.0, "has_lifecycle_rows": false,
     "last_activity_at": null, "current_state": "created", "current_is_processing": false, "stints": []}
  ]
}
```

## Event Streaming (HTTP Long-Polling)

Issue #498 replaced WebSockets with HTTP long-polling across both tiers; issue #2063 (epic
#1990 stage 2a) added a typed event registry server-side, with a temporary browser-compatibility
shim for one event type. Epic #1990 stage 5c replaced the original two per-stream long-poll
endpoints (`GET /api/poll/ui`, `GET /api/poll/session/{id}`) with one multiplexed endpoint
carrying a subscription set. This section describes the real, current wire shape.

### Poll Endpoints

| Method | Path | Body / query params | Description |
|---|---|---|---|
| `POST` | `/api/poll` | `{"timeout": 30, "ui": {"since": N}, "sessions": {"<id>": {"since": N}, ...}}` | Multiplexed long-poll: UI stream plus a subscription set of session streams in one request |
| `GET` | `/api/poll/cursor` | — | One-shot: current UI queue cursor, for client bootstrap |
| `GET` | `/api/poll/session/{session_id}/cursor` | — | One-shot: current session queue cursor, for client bootstrap |

`POST /api/poll` exists on **both** tiers: Backend's (`backend/routers/poll.py`) is the real
one `SessionCoordinator` writes to; the Frontend API's (`src/routers/poll.py`) reads from local
`EventQueue`s kept in sync by `src/poll_relay.py`'s single consolidated background task. The
browser only ever talks to the Frontend API's copy. `ui`/`sessions` are each optional in the
request — a caller interested in only one stream omits the other. Auth is a normal
`Authorization: Bearer` header (not a query-string token, unlike the endpoints this replaced).

Fairness across the subscribed streams in one request — so one noisy session can't delay UI
events or another session's updates — is implemented once in `shared/poll_multiplex.py`,
shared verbatim by both tiers' routers: it races `wait_for_events()` across every subscribed
queue (`asyncio.wait(..., return_when=FIRST_COMPLETED)`), then assembles each stream's slice via
`events_since()`, truncated to a per-stream quota (`DEFAULT_EVENTS_PER_STREAM_QUOTA = 200`).

### Poll Response Envelope

```json
{
  "ui": {
    "events": [ /* array of event dicts — see Event Shape below */ ],
    "next_cursor": 1234,
    "reset": false,
    "evicted": false,
    "epoch": "a1b2c3d4e5f6a7b8"
  },
  "sessions": {
    "<session_id>": {
      "events": [ /* ... */ ],
      "next_cursor": 42,
      "reset": false,
      "evicted": false,
      "epoch": "a1b2c3d4e5f6a7b8"
    }
  },
  "backend_status": "ok"
}
```

`ui` is present iff the request included a `ui` block; `sessions` always present (possibly
`{}`), one entry per subscribed session_id that's still known (an unknown/deleted session_id
is silently omitted from the response rather than failing the whole request). `backend_status`
is Frontend-tier only (issue #1997).

Per-stream fields, identical shape on both tiers now (`shared/poll_protocol.py`'s
`MultiplexStreamResponse`):

- `next_cursor`: pass as this stream's `since` on the next poll. If this stream's slice was
  quota-truncated, `next_cursor` reflects only the truncated portion actually returned (the
  untruncated remainder stays buffered for the next poll cycle) — never the queue's full
  current cursor.
- `reset`: whether the TRUNCATED/actually-delivered `events` array for this stream contains a
  `stream_reset` marker (epic #1990 stage 5c correction: computed from the truncated slice
  only, via `_contains_stream_reset()`, on both tiers now — not a cursor-magnitude inference).
  A marker sitting beyond a truncation cutoff is simply not yet reflected in `reset`; it
  arrives, with an accurate `reset: true`, once the cursor catches up on a later poll. Backend
  never emits this marker on its own queues (nothing there ever restarts mid-process); the
  Frontend relay emits it into a LOCAL queue when it observes the polled Backend `epoch`
  differ from what it last saw for that stream (a Backend restart made explicit).
- `evicted`: computed from the UNTRUNCATED `events_since()` result for this stream — `since`
  predated the buffer's oldest retained event (genuinely-lost history, distinct from a reset),
  independent of truncation. On the Frontend API's response this also surfaces a Backend-
  reported eviction the relay itself observed (`PollRelay.consume_pending_evicted()`) even
  though nothing about the LOCAL queue's own retained window changed.
- `epoch`: which Backend-process generation produced this stream's data (`secrets.token_hex(8)`,
  regenerated once per Backend process at first import of `shared/event_envelope.py` —
  `PROCESS_EPOCH`). Not persisted — every Backend restart is a new epoch by design. The
  Frontend API's own response surfaces the last epoch its poll-relay observed for that stream
  (`PollRelay.last_epoch()`), not necessarily Backend's CURRENT epoch if the relay hasn't
  polled since a restart yet.

Typed on both tiers via `shared/poll_protocol.py`'s `PollBatch`/`parse_poll_response()`
(`events: list[EventEnvelope]`) — consumers (`backend/tools/scenario_driver/poll_consumer.py`,
`src/tests/simulation/fault_harness.py`) call this per-stream, after unwrapping that stream's
own block out of the multiplexed response.

### Event Shape

Every element of `events` is a literal `EventEnvelope.to_dict()` (`shared/event_envelope.py`)
— the wire bytes ARE the envelope, not an ad-hoc dict `EventEnvelope` merely parses:

```json
{
  "type": "state_change",
  "queue": "ui",
  "sequence": 42,
  "timestamp": "2026-10-03T22:03:07.793169+00:00",
  "data": {
    "session_id": "20620d8a-05a9-4a04-a75b-63e0a637134a",
    "session": { "state": "active", "is_processing": false },
    "timestamp": null
  },
  "backend_id": "local",
  "scope": "20620d8a-05a9-4a04-a75b-63e0a637134a",
  "event_id": "local:ui:20620d8a-05a9-4a04-a75b-63e0a637134a:42",
  "epoch": "a1b2c3d4e5f6a7b8"
}
```

- `sequence`: the queue cursor assigned at append — monotonic per queue instance, not
  globally unique across queues.
- `backend_id`: `"local"` (`shared.event_envelope.DEFAULT_BACKEND_ID`) for every
  Backend-originated event in today's single-backend-per-user deployment (issue #1818 will
  introduce other values). `"frontend-local"`
  (`shared.event_envelope.FRONTEND_LOCAL_BACKEND_ID`) for Frontend-tier-direct writes issued
  on a local queue rather than relayed from Backend: `src/routers/system.py`'s
  `server_restarting` (`ui_queue`), and epic #1990 stage 5a's `stream_reset`
  (`src/poll_relay.py`, either queue) — kept distinct so their independently-numbered
  `sequence` can never collide with a relayed Backend event's `event_id` on the same queue.
- `scope`: the session or project id this event is about, when one applies — omitted
  entirely (not `null`) when there isn't one (see `EventEnvelope.to_dict()`).
- `event_id`: `f"{backend_id}:{queue}:{scope or '-'}:{sequence}"` — deterministic (not a
  random UUID, so replaying the same recorded fixture through the real pipeline twice
  produces byte-identical fixtures), unique per distinct `emit()` call, and stable across
  redelivery of the exact same already-emitted event.

The payload every producer passes to `emit()` (`type`/`queue`/`backend_id`/`scope`/`sequence`
are all supplied by `emit()` itself, never by the caller) becomes `data` — but some call sites
nest their own fields under their own `"data"` key rather than passing them flat; either
convention ends up delivered as the same flat `.data` shape, since
`shared/event_envelope.py`'s `fold_payload()` unwraps a nested `"data"` key's contents into
`.data` directly rather than leaving it as a nested field. The registry table below lists each
type's required keys as checked *before* that unwrapping — for a type requiring concrete field
names, those fields land in the delivered `.data` unchanged; for a type requiring `data` itself,
that key's own contents (not a field literally named `data`) are what ends up in the delivered
`.data`.

`shared/event_emitter.py`'s `emit()` is the *only* function allowed to write to an
`EventQueue` (enforced by a static AST-scan test, `shared/tests/test_event_emitter_boundary.py`)
and validates every event's payload against the registry before constructing the envelope —
in production a mismatch is logged, not rejected (`STRICT=False`), so a registry bug can
never silently drop a user-visible event; tests can opt into the strict/raising behavior via
`strict_mode()`.

Both poll routes (`backend/routers/poll.py`, `src/routers/poll.py`) build each stream's entry
via `shared/poll_protocol.py`'s `MultiplexStreamResponse` (`events`/`next_cursor`/`reset`/
`evicted`/`epoch`) — constructed explicitly rather than as an ad-hoc dict — and nest it under
`"ui"`/the session_id in the overall response dict; the Frontend tier adds the top-level
`backend_status` field. `parse_poll_response()`/`PollBatch` remain the consumer-side typed
read (`events: list[EventEnvelope]`), applied per-stream after unwrapping — reading either a
legacy flat dict or a real envelope dict through `EventEnvelope.from_dict()` already produced
the same `.data` shape, so nothing there needed to change when the wire format caught up to it.

### Event Type Registry

Source of truth: `shared/event_registry.py`'s `TOP_LEVEL_EVENT_TYPES`. This table is for human
reference — a programmatic consumer should call `shared.event_registry.export_json()` instead
of hand-copying it. The "Required payload key(s)" column lists keys the registry checks on
the `payload` argument passed to `emit()`, *before* `fold_payload()` normalizes it into the
envelope's `data` — rows naming concrete fields (e.g. `message`, `legion_id`) describe fields
that land in `data` unchanged; rows naming `data` itself mean the producer nests its fields
under that key, which `fold_payload()` then unwraps, so the literal key `data` never survives
into the delivered envelope.

| Type | Queue(s) | Required payload key(s) |
|---|---|---|
| `audit_event` | audit | `data` |
| `audit_event_flush` | audit | — |
| `notification` | ui | `data` |
| `schedule_monitor_error` | ui | `legion_id`, `schedule_id`, `error` |
| `schedule_updated` | ui | `schedule`, `deleted` |
| `schedule_execution` | ui | `execution`, `schedule_id` |
| `project_updated` | ui | `data` |
| `project_deleted` | ui | `data` |
| `global_groups_updated` | ui | `data` (`{groups}`) |
| `global_group_assignment` | ui | `data` (`{changes: [{session_id, group_id}]}`) |
| `sessions_moved` | ui | `data` (`{moves, projects, schedule_ids}`, issue #2744) |
| `attention_changed` | ui | `data` (`{session_id, reason, attention}`) |
| `summary_headline` | ui | `data` (`{session_id, run, turn, rule_headline, summary: {text, changed} \| null}`), only while the setting is on |
| `summary_headlines_changed` | ui | `data` (`{enabled}`) |
| `followup_updated` | ui | `data` (`{followup}`) |
| `session_deleted` | ui | `data` |
| `state_change` | ui | `data` |
| `server_restarting` | ui | `message` |
| `mcp_oauth_complete` | ui | `server_id` |
| `secret_oauth_complete` | ui | `flow_id`, `success` |
| `secret_refreshed` | ui | `secret_name` |
| `secret_refresh_failed` | ui, session | ui: `secret_name`, `error`; session: `data` |
| `mcp_oauth_refreshed` | ui | `server_id` |
| `rate_limits_update` | ui | `data` |
| `session_reset` | ui | `data` |
| `session_watchdog_alert` | ui | `session_id`, `watchdog`, `details` |
| `session_self_restart` | ui | `data` |
| `session_restart_error` | ui | `data` |
| `resource_registered` | session | `resource` |
| `link_registered` | session | `link` |
| `link_removed` | session | `label` |
| `queue_update` | session | `action`, `item` |
| `usage_updated` | session | `session_id`, `usage` |
| `assistant_delta` | session | `session_id`, `data` |
| `message` | session | `session_id`, `data` |
| `context_update` | session | `input_tokens`, `context_window`, `context_pct` |
| `tool_call` | session | `session_id`, `data` |
| `resource_removed` | session | `resource_id` |
| `stream_reset` | ui, session | `old_epoch`, `new_epoch` |
| `proxy_event` | session | `data` |

Epic #1990 stage 5a added `stream_reset` (valid on both `ui` and `session`): emitted by
`src/poll_relay.py` into a LOCAL queue only — never by a Backend-side producer — when the
relay observes the polled Backend `epoch` differ from what it last saw for that stream (a
Backend restart made explicit, replacing the old cursor-magnitude inference). The browser's
per-event dispatch treats it as a mid-batch resync trigger (see `frontend/src/stores/
polling.js`): events before the marker in the same batch are legitimate pre-reset history and
need no unwinding; the marker itself (and anything after it in that same batch) triggers the
same full resync `reset: true` already does, rather than being treated as a normal incremental
update.

Stage 2b-B (#2065 AC7) wired up both previously-orphaned UI types: `server_restarting`
is a cross-tab imminent-restart notice (every connected tab's `UI_EVENT_HANDLERS` calls
`uiStore.showRestartModal({remote: true, message})`, not just the one that initiated the
restart — guarded on `uiStore.restartInProgress` so the initiating tab's own locally-driven
modal isn't reset out from under it), and `session_self_restart` is a lightweight success
acknowledgment paralleling `session_restart_error` (`frontend/src/stores/polling.js`). Same
stage also added session-stream handlers for `secret_refresh_failed`/`proxy_event` (both
routed to `useSecretsStore()`/`console.log` respectively) and removed the dead `sessions_list`
UI case (handled by the browser pre-2b-B but produced by nothing server-side).

#### `message`'s nested `data.type` (`MessageType` enum, `backend/message_parser.py`, + `tool_call`)

`system`, `assistant`, `user`, `result`, `tool_use`, `tool_result`, `tool_error`,
`permission_request`, `permission_response`, `thinking`, `session_start`, `session_end`,
`status_update`, `processing`, `error`, `warning`, `exception`, `unknown`, `tool_call`.

#### `system`-typed messages' `subtype` field

`client_launched`, `interrupt`, `mcp_server_degraded`, `session_failed`, `stderr`,
`task_notification`, `task_progress`, `task_started`, `task_updated`, `unknown`,
`local_command_response`, `agent_notification`, `api_retry`, `permission_mode_change`,
`replay_complete`.

### `tool_call` Shape

One canonical shape for every tool_call lifecycle transition on the session stream:
`{"type": "tool_call", "queue": "session", "sequence": ..., "timestamp": ..., "data":
{"tool_use_id": ..., "status": ..., "session_id": ..., ...}, "backend_id": "local", "scope":
<session_id>, "event_id": ...}` — `data`'s fields follow the presence semantics
`frontend/src/stores/message.js`'s `handleToolCall` relies on (e.g. an absent `turn_id` means
"do not touch the timestamp"): `tool_use_id`, `status`, `turn_id`, `request_id`, `created_at`,
`session_id`, and an optional `display` (`DisplayProjection`, issue #310) payload. The legacy
message-wrapped duplicate shape and its `emit_tool_call()` shim (stage 2a-C) were removed in
stage 2b-C (#2075) — this is the only shape that has ever existed on the wire since.

## `performance` config section (issue #2030 stage 2)

`~/.config/cc_webui/config.json` → `performance` (Backend-owned): `cold_scan_workers` (threads of the dedicated cold-scan pool for every O(file) history scan; `null` = `min(4, cpu_count)`, clamped >= 1), `history_index_cache_max` (sessions whose history index stays cached, default 32, clamped >= 1), `history_index_wait_s` (`/history_index` waiter cap, default 20), `search_max_flights_per_session` (concurrent distinct search flights per session, default 2, clamped >= 1), `search_workers` (threads of the SEPARATE whole-history search pool used by `/search`; default 2, clamped >= 1 — distinct from `cold_scan_workers` and from the default executor that serves the critical-path reads).

## Summarizer (issue #2723)

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/summarizer` | `{enabled, session_count, show_project, use_headlines, daily_limit, jobs_today, limit_reached, dispatcher {waiting, ready, in_flight}, project_id, template_id, sessions [{session_id, name, state, is_processing, active}]}`. `jobs_today` counts done and failed jobs of the local day. |
| `GET` | `/api/summarizer/sessions/{id}/job` | Latest job of a summarizer session (404 otherwise): `{session_id, state, is_processing, job: null \| {status running\|done\|error, message {text, message_id, timestamp, metadata}, started_at, ended_at, duration_s, duration_ms, structured_output, structured_output_status, errors[], usage {input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens}, cost_usd, model}}`. Read from the (reset-per-job) `messages.jsonl`. |
| `POST` | `/api/summarizer/test-job` | `{message?}`: queues one message (default: a sample report) with a reset on a free session; 409 when off or none is free. |
| `GET` | `/api/summarizer/jobs?limit&before&status&kind&unmarked` | Stored summary jobs of issue #2724, newest first (`before` = `ts` of the last row; `status` done\|failed\|skipped, else 400; `unmarked=true` (issue #2731) = done rows without a Good/Bad mark, filtered in SQL, asks never count): `{jobs: [{job_id, session_id, session_name (null once deleted), result_id, run, turn, project_id, ts, status, reason, rule, rule_headline, headline, outcome finished\|partial\|blocked\|needs_you, changed[<=5], asks[<=3 {what, quote}], dropped_asks, model, template_version, input_tokens, output_tokens, cost_usd, duration_s, mark good\|bad\|null, ask_marks (null without asks, else one right\|wrong\|null per ask), agent_followup (the agent added/updated/closed a follow-up in this run+turn), link (the session exists and the row is in its current run), debug (input and raw output kept)}]}`. Only turns sent to a summarizer are listed (`kind` default `turn_summary`; rows carry `kind`; other kinds put their checked result in `output`). Failed / skipped rows keep `reason` (timeout, input_too_large, summarizer_error, summarizer_stopped, invalid_output, submit_failed, no_summarizer, daily_limit, input_unavailable) and no summary text. |
| `GET` | `/api/summarizer/records?limit&before&session_id` | Issue #2733: every recorded finished turn, sent or not, newest first, deleted sessions included: the job row fields plus `status` (`recorded` = never sent), `reason` (`not_needed`, `already_read`, `not_unread`, `superseded`, or null while its summary is pending), `trigger`, `turn_status` (done\|error\|interrupted), `unread`, `finished_at`, `session_name`, `project_name` (as at the time), `kind`. |
| `GET` | `/api/summarizer/stats?days=14` | `{days, since, totals {jobs, done, failed, skipped, cost_usd}, by_reason [{status, reason, count}], by_kind [{kind, jobs, cost_usd}] (every kind; the rest turn summaries only), per_day [{day, jobs, failed, skipped, cost_usd}], median_duration_s, unmarked (all done rows without a mark), marked, good, bad, good_share, asks {total, marked, right, wrong, right_share, right_without_followup}}`; days 1..90. |
| `PUT` | `/api/summarizer/jobs/{job_id}/mark` | `{mark: "good"\|"bad"\|null}`; 400 otherwise, 404 unknown job. |
| `PUT` | `/api/summarizer/jobs/{job_id}/asks/{index}/mark` | `{mark: "right"\|"wrong"\|null}` for one ask (issue #2731); never changes the row's mark; 400 bad mark, 404 unknown job/ask. |
| `GET` | `/api/summarizer/jobs/{job_id}/debug` | `{job_id, ts, input, raw_output}`, the last 100 jobs while `show_project` is on; 404 otherwise (turning the debug view off deletes them). |

`PUT /api/config` accepts `summarizer: {enabled, session_count 1..3, show_project, daily_limit 1..100000}` (400 otherwise) and starts/stops sessions and shows/hides the project at once. Items carry `system_kind`; `GET /api/projects|sessions` and UI events omit them while `show_project` is off. Writes to them except start, restart, reset, terminate, disconnect, interrupt, viewed and mark-read/unread are 409 `{detail: {code: "system_read_only"}}`. `GET /api/analytics/usage?group_by=session` rows carry `system_kind`.
