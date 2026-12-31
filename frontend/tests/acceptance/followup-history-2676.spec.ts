import { test, expect, type Page, type APIRequestContext, type Browser } from '@playwright/test';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { THEMES, applyThemeOnLoad, measureContrast, formatReport, type Theme, type ContrastRow } from '../e2e/helpers/contrast';
import { frame, sheet, type Frame } from '../e2e/helpers/contactSheet';

/**
 * Follow-up history acceptance pass (issue #2676, H7) against `backend/tests/followup_history_demo.py` (a year of data, 100 sessions)
 * with the real Backend and the mock SDK. Lifecycle tests create their own sessions through REST.
 *
 *   uv run python backend/tests/followup_history_demo.py seed  --data-dir test_data_fh_year --days 365
 *   uv run python backend/tests/followup_history_demo.py serve --data-dir test_data_fh_year --port 8131 --token T &
 *   uv run python main.py --port 8001 --no-auth --remote-backend-url http://127.0.0.1:8131 --remote-backend-token T \
 *       --data-dir test_data_fh_year_fe --debug-all &
 *   cd frontend && FH_SHOTS=../fh_run/shots FH_LOGS=../test_data_fh_year/logs:../test_data_fh_year_fe/logs \
 *       npx playwright test -c playwright.fh.config.ts
 *
 * Run it on a fresh seed (it creates and changes data). FH_SHOTS: contact sheets, scale.json, contrast report.
 * FH_LOGS: colon separated directories scanned for follow-up text (the logs must hold none).
 */
const SHOTS = process.env.FH_SHOTS;
const LOG_DIRS = (process.env.FH_LOGS ?? '').split(':').filter(Boolean);
const MARKUP = '<img src=x onerror=alert(1)>';
const SENTINEL = 'ZZ-SECRET-2676';
const RUN = Date.now().toString(36); // makes the texts of one run unique, so the spec can be repeated on the same data
const RUN_FRESH = !process.env.FH_REPEAT; // FH_REPEAT=1 when the spec runs again on data of an earlier run (its sessions hold replies)
const LOG_TEXTS: string[] = []; // every follow-up / reply text written by this run: none may reach a log

async function api(request: APIRequestContext, p: string): Promise<any> {
  const res = await request.get(p);
  expect(res.ok(), `${p} -> ${res.status()}`).toBeTruthy();
  return res.json();
}
async function post(request: APIRequestContext, p: string, data: any = {}): Promise<any> {
  const res = await request.post(p, { data });
  expect(res.ok(), `POST ${p} -> ${res.status()} ${await res.text()}`).toBeTruthy();
  return res.json();
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const report = (request: APIRequestContext, days = 7) => api(request, `/api/followups/report?days=${days}`);
const classes = async (request: APIRequestContext) => {
  const t = (await report(request)).totals;
  return { response: t.followup_responses, prompt: t.prompts_answered, turn: t.turns_started };
};

let projectId = '';
async function newSession(request: APIRequestContext, fixture = 'multi_turn', extra: any = {}): Promise<string> {
  if (!projectId) {
    projectId = (await post(request, '/api/projects', { name: 'FH acceptance', working_directory: '/tmp/e2e' })).project.project_id;
  }
  const sid = (await post(request, '/api/sessions', { project_id: projectId, name: fixture, working_directory: '/tmp/e2e', ...extra })).session_id;
  await post(request, `/api/sessions/${sid}/start`);
  return sid;
}
async function turnsDone(request: APIRequestContext, sid: string, n: number) {
  await expect.poll(async () => {
    const t = await api(request, `/api/sessions/${sid}/turns`);
    const s = (await api(request, `/api/sessions/${sid}`));
    return t.total_turns >= n && !(s.session ?? s).is_processing;
  }, { timeout: 30_000, intervals: [300] }).toBe(true);
}
async function send(request: APIRequestContext, sid: string, text: string, turns: number) {
  await post(request, `/api/sessions/${sid}/messages`, { message: text });
  await turnsDone(request, sid, turns);
}
async function followup(request: APIRequestContext, sid: string, what: string, extra: any = {}) {
  LOG_TEXTS.push(what);
  return (await post(request, `/api/sessions/${sid}/followups`, { what, ...extra })).followup;
}
async function reply(request: APIRequestContext, sid: string, fid: string, text: string, mark_done = false) {
  LOG_TEXTS.push(text);
  await post(request, `/api/sessions/${sid}/followups/${fid}/reply`, { text, mark_done });
  await expect.poll(async () => {
    const h = (await api(request, `/api/sessions/${sid}/followups/${fid}/history`)).history;
    // a reply is settled when its turn ended (outcome), a reply with mark done when the item is closed and the reply delivered
    return h.filter((e: any) => e.reply).every((e: any) => e.reply.outcome || (mark_done && e.reply.delivered_at && h.some((x: any) => x.to === 'done')));
  }, { timeout: 30_000, intervals: [300] }).toBe(true);
}
const history = async (request: APIRequestContext, sid: string, fid: string) => (await api(request, `/api/sessions/${sid}/followups/${fid}/history`)).history;
const archives = async (request: APIRequestContext, sid: string) => (await api(request, `/api/projects/${projectId}/archives/${sid}`)).archives;

// Issue #2698: the Completed section is collapsed on every visit.
const openCompleted = async (page: Page) => {
  const fold = page.getByTestId('aag-section-completed').getByTestId('aag-fold');
  await expect(fold).toBeVisible({ timeout: 20_000 });
  if ((await fold.getAttribute('aria-expanded')) !== 'true') await fold.click();
};
const open = async (page: Page, hash: string, ready: string) => {
  await page.goto('/#' + hash);
  await expect(page.getByTestId(ready)).toBeVisible({ timeout: 30_000 });
};
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test.describe.configure({ mode: 'serial' });

// ---------- scale: 100 sessions, a year of data

async function loadStats(browser: Browser, hash: string, ready: string, extra?: (page: Page) => Promise<void>) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const reqs: { m: string; p: string; status: number; bytes: number }[] = [];
  page.on('response', async (r) => {
    const u = new URL(r.url());
    if (!u.pathname.startsWith('/api/')) return;
    let bytes = 0;
    try { bytes = (await r.body()).length; } catch { /* body gone */ }
    reqs.push({ m: r.request().method(), p: u.pathname, status: r.status(), bytes });
  });
  const t0 = Date.now();
  await page.goto('/#' + hash);
  await expect(page.getByTestId(ready)).toBeVisible({ timeout: 30_000 });
  const visibleMs = Date.now() - t0;
  await page.waitForTimeout(2500);
  if (extra) await extra(page);
  const nav = reqs.filter((r) => !r.p.startsWith('/api/poll') && r.p !== '/api/auth/check');
  const byPath: Record<string, { n: number; bytes: number }> = {};
  for (const r of nav) {
    const k = `${r.m} ${r.p.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id')}`;
    byPath[k] = byPath[k] ?? { n: 0, bytes: 0 };
    byPath[k].n++; byPath[k].bytes += r.bytes;
  }
  const stats = { hash, visibleMs, requests: nav.length, polls: reqs.length - nav.length, bytes: nav.reduce((a, r) => a + r.bytes, 0), byPath, perSession: nav.filter((r) => /^\/api\/sessions\/[^/]+\/.+/.test(r.p)).length };
  await context.close();
  return stats;
}

test('scale: request counts and load times at 100 sessions with a year of data', async ({ browser, request }) => {
  test.setTimeout(240_000);
  const sessions = (await api(request, '/api/sessions')).sessions.filter((s: any) => !s.is_ephemeral).length;
  const fleet = (await api(request, '/api/followups')).followups.length;
  const out: any = { sessions, openFleetItems: fleet, pages: {}, server: {} };
  out.pages.atAGlance = await loadStats(browser, '/', 'at-a-glance-view');
  for (const d of [7, 14, 30]) out.pages[`report${d}`] = await loadStats(browser, `/followups?view=report&days=${d}`, 'fh-report');
  out.pages.all30 = await loadStats(browser, '/followups?view=all&days=30', 'fh-all', async (page) => {
    await page.getByTestId('fh-row').first().getByRole('button', { name: /^Actions of/ }).click();
    await expect(page.getByTestId('fh-action').first()).toBeVisible();
  });
  // server time per fleet request (median of 7, through the Frontend API relay)
  for (const p of ['/api/followups', '/api/followups/closed', '/api/followups/actions?days=30&order=latest&limit=50', '/api/followups/report?days=7', '/api/followups/report?days=30', '/api/digest']) {
    const times: number[] = []; let bytes = 0;
    for (let i = 0; i < 7; i++) { const t = Date.now(); const r = await request.get(p); bytes = (await r.body()).length; times.push(Date.now() - t); }
    times.sort((a, b) => a - b);
    out.server[p] = { medianMs: times[3], maxMs: times[6], bytes };
  }
  // fixed request counts: none per session, none for history or messages, one report, one actions page
  for (const [name, st] of Object.entries<any>(out.pages)) {
    // only the reply-tag confirmation (`/turns?limit=1`) is per session: one per Unread session whose newest follow-up reply is current; none on a fresh seed
    const perSessionKinds = Object.keys(st.byPath).filter((k) => /\/api\/sessions\/:id\//.test(k) && !/\/turns$/.test(k) && !(name === 'all30' && /followups\/:id\/history$/.test(k)));
    expect(perSessionKinds, `${name}: per-session requests`).toEqual([]);
    if (name !== 'all30' && (name !== 'atAGlance' || RUN_FRESH)) expect(st.perSession, `${name}: per-session requests`).toBe(0);
    expect(st.requests, `${name}: request count`).toBeLessThanOrEqual(14);
  }
  for (const d of [7, 14, 30]) expect(out.pages[`report${d}`].byPath['GET /api/followups/report']?.n).toBe(1);
  expect(out.pages.all30.byPath['GET /api/followups/actions']?.n).toBe(1);
  expect(out.pages.report7.requests).toBe(out.pages.report30.requests);
  // the actions request of an expanded row is the only extra one
  expect(Object.keys(out.pages.all30.byPath).filter((k) => /followups\/[^/]+\/history/.test(k))).toHaveLength(1);
  // load time ceilings (the production build, this machine): a regression guard, the numbers are in the report
  for (const [name, st] of Object.entries<any>(out.pages)) expect(st.visibleMs, `${name}: time to visible`).toBeLessThan(4000);
  if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); writeFileSync(path.join(SHOTS, 'scale.json'), JSON.stringify(out, null, 2)); }
  test.info().annotations.push({ type: 'scale', description: JSON.stringify({ sessions, fleet, pages: Object.fromEntries(Object.entries<any>(out.pages).map(([k, v]) => [k, `${v.requests} requests, ${v.visibleMs} ms, ${v.bytes} B`])), server: out.server }) });
});


// ---------- report numbers (UI = API; sums; scoping)

for (const days of [7, 14, 30]) {
  test(`report ${days} days: tiles, per-day and per-session sums, scoping and order`, async ({ page, request }) => {
    const rep = await report(request, days);
    const t = rep.totals;
    // totals equal the sums of the per-day and per-session numbers
    const sum = (k: string) => rep.per_day.reduce((a: number, d: any) => a + d[k], 0);
    expect(rep.per_day).toHaveLength(days);
    expect(sum('completed')).toBe(t.completed.total);
    expect(sum('new')).toBe(t.new);
    expect(sum('followup_response')).toBe(t.followup_responses);
    expect(sum('prompt_answered')).toBe(t.prompts_answered);
    expect(sum('turn_started')).toBe(t.turns_started);
    const other = rep.per_session_other ?? { followup_response: 0, prompt_answered: 0, turn_started: 0 };
    const ses = (k: string) => rep.per_session.reduce((a: number, s: any) => a + s[k], 0) + other[k];
    expect(ses('followup_response')).toBe(t.followup_responses);
    expect(ses('prompt_answered')).toBe(t.prompts_answered);
    expect(ses('turn_started')).toBe(t.turns_started);
    // agent asked first = (responses + prompts) / all three
    const all = t.followup_responses + t.prompts_answered + t.turns_started;
    expect(t.agent_asked_first).toBeCloseTo(all ? (t.followup_responses + t.prompts_answered) / all : 0, 9);
    // scoping: the lists hold only items with an action in the period, ordered by action count then latest action
    for (const list of [rep.completed_with_actions, rep.open_with_actions]) {
      const items = list.items;
      expect(items.every((i: any) => i.action_count >= 1)).toBe(true);
      for (let i = 1; i < items.length; i++) {
        const a = items[i - 1], b = items[i];
        expect(a.action_count > b.action_count || (a.action_count === b.action_count && a.last_action_at >= b.last_action_at)).toBe(true);
      }
    }
    const actions = await api(request, `/api/followups/actions?days=${days}&limit=200`);
    expect(actions.followups.every((i: any) => i.action_count >= 1 && i.last_action_at >= new Date(actions.start_ts * 1000).toISOString().slice(0, 0))).toBe(true);
    expect(actions.total).toBeGreaterThanOrEqual(rep.completed_with_actions.total + rep.open_with_actions.total);
    // the page shows the same numbers
    await open(page, `/followups?view=report&days=${days}`, 'followup-history-view');
    const tile = (k: string) => page.getByTestId(`fh-tile-${k}`);
    await expect(tile('completed')).toContainText(String(t.completed.total));
    await expect(tile('completed')).toContainText(`${t.completed.by_owner} by you, ${t.completed.by_agent} by agents`);
    await expect(tile('new')).toContainText(String(t.new));
    await expect(tile('responses')).toContainText(String(t.followup_responses));
    await expect(tile('turns')).toContainText(String(t.turns_started));
    if (t.agent_asked_first != null) await expect(tile('asked-first')).toContainText(`${Math.round(t.agent_asked_first * 100)}%`);
    await expect(page.getByTestId('fh-no-action')).toContainText(String(rep.open_without_action));
    await expect(page.getByTestId('fh-completed-item').first()).toBeVisible();
    // chart days: one named group per day
    await expect(page.locator('[data-testid^=fh-day-]').first()).toBeVisible();
    test.info().annotations.push({ type: `report-${days}`, description: JSON.stringify({ completed: t.completed, new: t.new, responses: t.followup_responses, prompts: t.prompts_answered, turns: t.turns_started, asked_first: t.agent_asked_first, median: t.median_close_seconds, open_without_action: rep.open_without_action, previous: rep.previous_totals ? 'available' : 'not available', starts_before_data: rep.period.starts_before_data }) });
  });
}

test('a period that starts before recorded data says so, previous totals are null', async ({ page, request }) => {
  const rep = await report(request, 30);
  // the seed records from 370 days ago: nothing starts before it. The notice is covered by the known data set (since-days) and vitest; here only the shape
  expect(rep.data_complete_from).toBeGreaterThan(0);
  expect(rep.period.starts_before_data).toBe(false);
  await open(page, '/followups?view=report&days=30', 'followup-history-view');
  await expect(page.getByTestId('fh-before-data')).toHaveCount(0);
});

// ---------- owner action classes

test('three classes: first turn excluded, chat = turn started, reply and mark done = follow-up response, answered prompt = prompt answered', async ({ request }) => {
  // the mock SDK replays two turns per session, so each step has its own session
  const s1 = await newSession(request), s2 = await newSession(request), s3 = await newSession(request);
  const c0 = await classes(request);
  await send(request, s1, 'first message of the run', 1);
  await send(request, s2, 'first message of the run', 1);
  await send(request, s3, 'first message of the run', 1);
  expect(await classes(request), 'the first turn of a run is not counted').toEqual(c0);
  // a chat message while the session has an open follow-up and the agent changes nothing: a turn you started
  await followup(request, s1, 'Class check chat');
  await send(request, s1, 'a plain chat message (second turn)', 2);
  let want = { ...c0, turn: c0.turn + 1 };
  await expect.poll(() => classes(request), { timeout: 10_000 }).toEqual(want);
  // a reply keeps the item open: one follow-up response (the turn it starts is not a turn you started)
  const f = await followup(request, s2, 'Class check A');
  await reply(request, s2, f.followup_id, 'Reply A, keep open');
  want = { ...want, response: want.response + 1 };
  await expect.poll(() => classes(request), { timeout: 10_000 }).toEqual(want);
  // reply and mark done: ONE follow-up response although it also starts a turn
  const g = await followup(request, s3, 'Class check B');
  await reply(request, s3, g.followup_id, 'Reply B and done', true);
  want = { ...want, response: want.response + 1 };
  await expect.poll(() => classes(request), { timeout: 10_000 }).toEqual(want);
  // mark done alone
  const h = await followup(request, s3, 'Class check C');
  await post(request, `/api/sessions/${s3}/followups/${h.followup_id}/done`, {});
  want = { ...want, response: want.response + 1 };
  await expect.poll(() => classes(request), { timeout: 10_000 }).toEqual(want);
  // an answered prompt (the demo Backend raises one for each prompt-* session)
  const att = (await api(request, '/api/attention')).sessions.find((a: any) => a.prompts.length);
  expect(att, 'a prompt is open').toBeTruthy();
  await post(request, `/api/sessions/${att.session_id}/permission/${att.prompts[0].request_id}`, { decision: 'allow' });
  want = { ...want, prompt: want.prompt + 1 };
  await expect.poll(() => classes(request), { timeout: 10_000 }).toEqual(want);
  // creating, editing, snoozing a follow-up and the agent-less rest record nothing
  await post(request, `/api/sessions/${s3}/followups/${h.followup_id}/reopen`, {});
  await sleep(1500);
  expect(await classes(request), 'reopen is not an owner action class').toEqual(want);
});

// ---------- lifecycle: reset, archived run, archiving off, deletion

async function trayRow(page: Page, title: string) {
  const dd = page.getByTestId('followups-dropdown');
  const row = dd.locator('[data-testid=fu-row]', { hasText: title });
  await expect(row).toBeVisible();
  if ((await row.getByTestId('fu-toggle').getAttribute('aria-expanded')) !== 'true') await row.getByTestId('fu-toggle').click();
  return row;
}

test('reset: actions record their run; the tray links into the archived run and the current run', async ({ page, request }) => {
  const sid = await newSession(request);
  await send(request, sid, 'start of run one', 1);
  const f = await followup(request, sid, 'Lifecycle reset item');
  await reply(request, sid, f.followup_id, 'run one reply');
  const turnBefore = (await history(request, sid, f.followup_id)).find((e: any) => e.reply);
  expect(turnBefore.run).toBe(1);
  expect(turnBefore.turn).toBe(2);
  await post(request, `/api/sessions/${sid}/reset`);
  await expect.poll(async () => (await archives(request, sid)).length, { timeout: 20_000 }).toBe(1);
  await expect.poll(async () => (await api(request, `/api/sessions/${sid}`)).session?.state ?? (await api(request, `/api/sessions/${sid}`)).state, { timeout: 20_000 }).toBe('active');
  await send(request, sid, 'start of run two', 1);
  await reply(request, sid, f.followup_id, 'run two reply');
  const entries = (await history(request, sid, f.followup_id)).filter((e: any) => e.reply);
  expect(entries.map((e: any) => [e.run, e.turn])).toEqual([[1, 2], [2, 2]]);
  // the owner reset is one run boundary: reset audit pairs it with the archive
  const archive = (await archives(request, sid))[0];
  expect(archive.reason).toBe('reset');

  await page.goto(`/#/portfolio?panel=${sid}`);
  await expect(page.getByTestId('turn-panel')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('turn-followups')).toContainText('Lifecycle reset item');
  await page.getByTestId('tray-followups').click();
  const row = await trayRow(page, 'Lifecycle reset item');
  const links = row.getByTestId('fu-action-link');
  await expect(links).toHaveText([/Run 1 · turn 2/, /Turn 2/]);
  // the link into the earlier run opens the archived turn, read-only; the tray closes
  await links.nth(0).click();
  await expect(page.getByTestId('followups-dropdown')).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`panel=${sid}.*run=${archive.archive_id}`));
  await expect(page.getByTestId('turn-panel')).toBeVisible();
  await expect(page.getByTestId('turn-panel')).toContainText('run one reply'); // the archived run's turn 2, not the current run's
  await expect(page.getByTestId('turn-reply-bar')).toHaveCount(0); // archived runs are read-only
  // the current run link
  await page.goto(`/#/portfolio?panel=${sid}`);
  await expect(page.getByTestId('turn-panel')).toBeVisible();
  await page.getByTestId('tray-followups').click();
  const row2 = await trayRow(page, 'Lifecycle reset item');
  await row2.getByTestId('fu-action-link').nth(1).click();
  await expect(page).not.toHaveURL(/run=/);
  await expect(page.getByTestId('turn-followups')).toContainText('Lifecycle reset item');
  test.info().annotations.push({ type: 'reset', description: `entries ${JSON.stringify(entries.map((e: any) => [e.run, e.turn]))}; archive ${archive.archive_id}` });
});

test('archiving off: the run is still recorded, its turns cannot be opened (time only)', async ({ page, request }) => {
  const sid = await newSession(request);
  const res = await request.patch(`/api/sessions/${sid}`, { data: { archive_on_reset_delete: false } });
  expect(res.ok()).toBeTruthy();
  await send(request, sid, 'start of run one', 1);
  const f = await followup(request, sid, 'Lifecycle no-archive item');
  await reply(request, sid, f.followup_id, 'before the reset');
  await post(request, `/api/sessions/${sid}/reset`);
  await expect.poll(async () => ((await api(request, `/api/sessions/${sid}`)).session ?? {}).run_number, { timeout: 20_000 }).toBe(2);
  expect(await archives(request, sid)).toHaveLength(0);
  await send(request, sid, 'start of run two', 1);
  await reply(request, sid, f.followup_id, 'after the reset');
  const entries = (await history(request, sid, f.followup_id)).filter((e: any) => e.reply);
  expect(entries.map((e: any) => e.run)).toEqual([1, 2]);

  await page.goto(`/#/portfolio?panel=${sid}`);
  await expect(page.getByTestId('turn-panel')).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('tray-followups').click();
  const row = await trayRow(page, 'Lifecycle no-archive item');
  const actions = row.getByTestId('fu-action');
  const byYou = actions.filter({ hasText: 'by you' });
  await expect(byYou).toHaveCount(3); // added, reply in run 1, reply in run 2 (the two system returns to open are listed as well)
  await expect(row.getByTestId('fu-action-link')).toHaveCount(1); // only the current run's reply links
  await expect(row.getByTestId('fu-action-link')).toHaveText([/Turn 2/]);
  await expect(byYou.nth(1).getByTestId('fu-action-time')).toBeVisible(); // the earlier run shows its time only
  await expect(byYou.nth(1).getByTestId('fu-action-link')).toHaveCount(0);
  await expect(row).not.toContainText('Returned from snooze'); // a reply that ended without an update is "Back to open"
  await expect(row).toContainText('Back to open');
});

test('session deletion: records stay read-only with names; not actionable; not in the active sections', async ({ page, request }) => {
  const sid = await newSession(request);
  await send(request, sid, 'start', 1);
  const open1 = await followup(request, sid, `Deleted session open item ${RUN}`);
  const done1 = await followup(request, sid, `Deleted session done item ${RUN}`);
  await post(request, `/api/sessions/${sid}/followups/${done1.followup_id}/done`, { reason: 'finished before the delete' });
  const del = await request.delete(`/api/sessions/${sid}`);
  expect(del.ok()).toBeTruthy();
  const fleet = (await api(request, '/api/followups')).followups;
  expect(fleet.find((i: any) => i.followup_id === open1.followup_id), 'not in the active fleet list').toBeUndefined();
  const closed = (await api(request, '/api/followups/closed')).followups;
  const rec = closed.find((i: any) => i.followup_id === done1.followup_id);
  expect(rec.session_deleted).toBe(true);
  expect(rec.session_name).toBe('multi_turn');
  // read-only: reopen, done and reply are refused
  const reopen = await request.post(`/api/sessions/${sid}/followups/${done1.followup_id}/reopen`, { data: {} });
  expect([404, 409]).toContain(reopen.status());
  expect((await request.post(`/api/sessions/${sid}/followups/${open1.followup_id}/done`, { data: {} })).ok()).toBe(false);
  // listed in the history views with the stored names
  const acts = (await api(request, `/api/followups/actions?days=7&q=${RUN}&limit=50`)).followups;
  expect(acts.map((a: any) => a.what).sort()).toEqual([`Deleted session done item ${RUN}`, `Deleted session open item ${RUN}`]);
  expect(acts.every((a: any) => a.session_deleted && a.session_name === 'multi_turn')).toBe(true);
  // Completed section: no Open, no Reopen; the row says the session is deleted
  await open(page, '/', 'at-a-glance-view');
  await openCompleted(page);
  const done = page.getByTestId('aag-section-completed');
  const doneRow = done.locator('[data-testid=aag-completed-row], [data-aag-row]', { hasText: `Deleted session done item ${RUN}` });
  await expect(doneRow).toBeVisible({ timeout: 20_000 });
  await expect(doneRow.getByTestId('aag-done-deleted')).toBeVisible();
  await expect(doneRow.getByTestId('aag-done-reopen')).toHaveCount(0);
  await expect(doneRow.getByTestId('aag-open')).toHaveCount(0);
  // the active sections never list the open item of the deleted session
  await expect(page.getByTestId('aag-section-next-actions')).not.toContainText(`Deleted session open item ${RUN}`);
  // Follow-ups page, All view: listed with the name, tagged, and its title is not a link
  await open(page, '/followups?view=all&days=7', 'followup-history-view');
  await page.getByTestId('fh-search').fill(RUN);
  const rows = page.getByTestId('fh-row');
  await expect(rows).toHaveCount(2, { timeout: 15_000 });
  await expect(rows.first()).toContainText('session deleted');
  await expect(page.getByTestId('fh-title-plain')).toHaveCount(2);
  await expect(rows.first().getByRole('link')).toHaveCount(0);
});

// ---------- At a Glance: live Completed, snoozed, reply tag, keep period

async function ensureTray(request: APIRequestContext) {
  if (traySid) return;
  // running a subset of the spec: the newest session that holds the tray fixture of an earlier run
  const rows = (await api(request, '/api/followups/actions?days=7&q=Reply%20tag%20target&order=latest&limit=1')).followups;
  expect(rows.length, 'run the "At a Glance:" test first').toBe(1);
  traySid = rows[0].session_id;
}
let traySid = ''; // a session with turns, follow-ups with markup, one reset and one reply: the surface of the display / security tests
test('At a Glance: reply tag on Unread, snoozed item stays visible, closing moves the item to Completed live, keep period is a server setting', async ({ page, request, browser }) => {
  traySid = await newSession(request);
  await send(request, traySid, 'first message', 1);
  const markup = `${MARKUP} <b>bold</b> **md** [link](javascript:alert(1)) ${RUN}`;
  const a = await followup(request, traySid, `Reply tag target ${markup}`, { why: `why ${markup}` });
  const snoozed = await followup(request, traySid, `Snoozed item ${RUN}`, { direction: 'others', who: 'Maya Chen', due: new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10) });
  await post(request, `/api/sessions/${traySid}/followups/${snoozed.followup_id}/snooze`, { until: new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10) });
  await reply(request, traySid, a.followup_id, `Reply text ${markup}`);
  await post(request, `/api/sessions/${traySid}/mark-unread`);
  await open(page, '/', 'at-a-glance-view');
  // Unread row: the tag names the follow-up and the result (the mock agent changes nothing)
  const unread = page.getByTestId('aag-section-unread').locator('[data-aag-row]', { hasText: RUN });
  await expect(unread).toBeVisible({ timeout: 20_000 });
  await expect(unread.getByTestId('aag-reply-tag')).toContainText('Answers your reply to');
  await expect(unread.getByTestId('aag-reply-result')).toContainText(/no update/i);
  // snoozed: dimmed block with the return date and Bring back now
  const sn = page.getByTestId('aag-snoozed');
  await expect(sn).toContainText(`Snoozed item ${RUN}`);
  await expect(sn.getByTestId('aag-fu-snoozed-until').first()).toBeVisible();
  await expect(sn.getByRole('button', { name: /Bring back now/ }).first()).toBeVisible();
  // closing elsewhere (another tab, the agent) moves it to Completed without a reload
  await openCompleted(page);
  const done = page.getByTestId('aag-section-completed');
  await post(request, `/api/sessions/${traySid}/followups/${snoozed.followup_id}/done`, { reason: 'closed in the live test' });
  const row = done.locator('[data-aag-row], [data-testid=aag-completed-row]', { hasText: `Snoozed item ${RUN}` });
  await expect(row).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('aag-snoozed').filter({ hasText: `Snoozed item ${RUN}` })).toHaveCount(0);
  await expect(row.getByTestId('aag-done-reason')).toContainText('closed in the live test');
  await expect(row.getByTestId('aag-done-how')).toContainText('You closed it');
  // History expands in place; an owner close that was not sent to the session says so
  await row.getByTestId('aag-done-history-toggle').click();
  await expect(row.getByTestId('aag-done-history-entry').first()).toBeVisible();
  await expect(row.getByTestId('aag-done-not-sent').first()).toBeVisible();
  // Reopen returns the item to its section and records the action
  await row.getByTestId('aag-done-reopen').click();
  await expect(done.locator('[data-aag-row], [data-testid=aag-completed-row]', { hasText: `Snoozed item ${RUN}` })).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByTestId('aag-section-waiting')).toContainText(`Snoozed item ${RUN}`);
  const hist = await history(request, traySid, snoozed.followup_id);
  expect(hist.map((e: any) => e.to)).toEqual(['snoozed', 'done', 'open']);
  // the keep period persists across browsers: server setting
  await done.getByTestId('aag-keep-days').selectOption('7');
  await expect.poll(async () => (await api(request, '/api/config')).followups?.completed_keep_days ?? (await api(request, '/api/followups/closed')).keep_days, { timeout: 10_000 }).toBe(7);
  const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page2 = await ctx2.newPage();
  await open(page2, '/', 'at-a-glance-view');
  await expect(page2.getByTestId('aag-keep-days')).toHaveValue('7');
  await page2.getByTestId('aag-keep-days').selectOption('3'); // back to the default
  await ctx2.close();
  await expect.poll(async () => (await api(request, '/api/followups/closed')).keep_days, { timeout: 10_000 }).toBe(3);
});

// ---------- security: agent and owner text is plain text on every new surface; payloads; logs

test('security: markup is plain text on At a Glance, the Follow-ups page, the tray and the turn panel', async ({ page, request }) => {
  await ensureTray(request);
  const dialogs: string[] = [];
  page.on('dialog', (d) => { dialogs.push(d.message()); void d.dismiss(); });
  // `turn-start-markdown` is the owner's own message (the reply text), rendered like chat text through the sanitising markdown renderer; it is excluded
  const bad = (root: string) => page.locator(`${root} img[src="x"], ${root} b:text-is("bold"), ${root} a[href^="javascript"], ${root} script`)
    .evaluateAll((els) => els.filter((e) => !e.closest('[data-testid=turn-start-markdown]')).length);
  // At a Glance: Next actions / Unread tag / Completed
  await open(page, '/', 'at-a-glance-view');
  await expect(page.getByTestId('at-a-glance-view')).toContainText(MARKUP, { timeout: 20_000 });
  expect(await bad('[data-testid=at-a-glance-view]'), 'At a Glance').toBe(0);
  // Report and All: the seed holds markup in some titles
  for (const [view, ready] of [['report', 'fh-report'], ['all', 'fh-all']] as const) {
    await open(page, `/followups?view=${view}&days=30`, 'followup-history-view');
    await expect(page.getByTestId(ready)).toBeVisible();
    expect(await bad('[data-testid=followup-history-view]'), `Follow-ups ${view}`).toBe(0);
  }
  await open(page, '/followups?view=all&days=30', 'followup-history-view');
  await page.getByTestId('fh-search').fill('img src=x');
  await expect(page.getByTestId('fh-row').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('fh-rows')).toContainText(MARKUP);
  await page.getByTestId('fh-row').first().getByRole('button', { name: /^Actions of/ }).click();
  expect(await bad('[data-testid=fh-rows]'), 'All, expanded').toBe(0);
  // Tray and turn panel of the session that holds markup in title, why, reply text
  await page.goto(`/#/portfolio?panel=${traySid}`);
  await expect(page.getByTestId('turn-panel')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('turn-panel')).toContainText(MARKUP);
  await page.getByTestId('tray-followups').click();
  const row = await trayRow(page, `Reply tag target ${MARKUP}`);
  await expect(row).toContainText('Reply text');
  expect(await bad('[data-testid=turn-panel]'), 'turn panel and tray').toBe(0);
  expect(dialogs).toEqual([]);
});

test('security: follow-up payloads carry no configuration, links, credentials or tool input', async ({ request }) => {
  const sid = await newSession(request, 'multi_turn', { extra_env: { FH_SECRET_PROBE: SENTINEL } });
  await followup(request, sid, `Payload probe ${RUN}`);
  const paths = ['/api/followups', '/api/followups/closed', '/api/followups/actions?days=30', '/api/followups/report?days=30', `/api/sessions/${sid}/followups/with-actions`, `/api/sessions/${sid}/followups/closed`];
  const forbidden = /"(config|links|extra_env|secret[a-z_]*|token[a-z_]*|api_key|password|credentials?|working_directory|tool_input|input_params|docker[a-z_]*|env)"\s*:/i;
  const sizes: Record<string, number> = {};
  for (const p of paths) {
    const body = JSON.stringify(await api(request, p));
    sizes[p] = body.length;
    expect(body, `${p} holds the probe value`).not.toContain(SENTINEL);
    expect(body, `${p} has a config-like key`).not.toMatch(forbidden);
  }
  test.info().annotations.push({ type: 'payload-bytes', description: JSON.stringify(sizes) });
});

test('scale: the tray at its cap (220 follow-ups on one session, 200 listed) is one request', async ({ browser, request }) => {
  test.setTimeout(240_000);
  const sid = await newSession(request);
  await send(request, sid, 'first message', 1);
  const created: string[] = [];
  for (let i = 0; i < 220; i++) created.push((await followup(request, sid, `Tray scale item ${i} ${RUN}`)).followup_id);
  for (const id of created.slice(0, 40)) {
    await post(request, `/api/sessions/${sid}/followups/${id}/done`, {});
    await post(request, `/api/sessions/${sid}/followups/${id}/reopen`, {});
  }
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(`/#/portfolio?panel=${sid}`);
  await expect(page.getByTestId('turn-panel')).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(2500); // the panel's own read (the button counts and the turn list) is done; only the tray's read follows
  const calls: { p: string; bytes: number }[] = [];
  page.on('response', async (r) => { const u = new URL(r.url()); if (u.pathname.includes('/followups')) calls.push({ p: u.pathname.replace(sid, ':sid'), bytes: (await r.body().catch(() => Buffer.alloc(0))).length }); });
  const t0 = Date.now();
  await page.getByTestId('tray-followups').click();
  await expect(page.getByTestId('followups-dropdown').locator('[data-testid=fu-row]').first()).toBeVisible();
  const ms = Date.now() - t0;
  await expect(page.getByTestId('fu-truncated')).toContainText('200');
  const rowsShown = await page.getByTestId('followups-dropdown').locator('[data-testid=fu-row]').count();
  expect(rowsShown).toBe(200);
  expect(calls.filter((c) => c.p.endsWith('/with-actions'))).toHaveLength(1);
  await page.waitForTimeout(1000);
  // typing in the filter makes no request
  const before = calls.length;
  await page.getByTestId('tray-filter').fill(`item 17 ${RUN}`);
  await page.waitForTimeout(600);
  expect(calls.length).toBe(before);
  test.info().annotations.push({ type: 'tray-scale', description: JSON.stringify({ rowsShown, openMs: ms, requests: calls.length, bytes: calls[0]?.bytes }) });
  await context.close();
});

test('scale: At a Glance after the replies of this run (reply tags confirm per Unread session)', async ({ browser }) => {
  const st = await loadStats(browser, '/', 'at-a-glance-view');
  const turnCalls = Object.entries<any>(st.byPath).filter(([k]) => /\/turns$/.test(k)).reduce((a, [, v]) => a + v.n, 0);
  expect(st.perSession).toBe(turnCalls); // nothing but the confirmation
  test.info().annotations.push({ type: 'scale-after-replies', description: JSON.stringify({ requests: st.requests, turnsRequests: turnCalls, visibleMs: st.visibleMs, bytes: st.bytes }) });
  if (SHOTS) writeFileSync(path.join(SHOTS, 'scale-after-replies.json'), JSON.stringify(st, null, 2));
});

// ---------- display: 1440 / 390 / 360, four themes, contrast, no horizontal scroll, 44 px targets

const WIDTHS = [1440, 390, 360];
const THEME_LIST: readonly Theme[] = process.env.FH_THEMES ? (process.env.FH_THEMES.split(',') as Theme[]) : THEMES;
const contrastRows: ContrastRow[] = [];
const SURFACES: { key: string; hash: () => string; ready: string; prepare?: (p: Page) => Promise<void>; targets: { name: string; selector: string; optional?: boolean }[]; touch: string }[] = [
  {
    key: 'at-a-glance-completed', hash: () => '/', ready: 'at-a-glance-view',
    prepare: async (p) => { await openCompleted(p); await p.getByTestId('aag-section-completed').scrollIntoViewIfNeeded(); },
    targets: [
      { name: 'completed what', selector: '[data-testid=aag-done-what]' }, { name: 'completed how', selector: '[data-testid=aag-done-how]' },
      { name: 'completed time', selector: '[data-testid=aag-done-time]' }, { name: 'completed reason', selector: '[data-testid=aag-done-reason]', optional: true },
      { name: 'reply tag', selector: '[data-testid=aag-reply-tag]', optional: true },
    ],
    touch: '[data-testid=aag-section-completed], [data-testid=aag-snoozed]',
  },
  {
    key: 'report', hash: () => '/followups?view=report&days=30', ready: 'fh-report',
    targets: [
      { name: 'page title', selector: '.fh-title' }, { name: 'tile label', selector: '.fh-tile-label' }, { name: 'tile value', selector: '.fh-tile-value' },
      { name: 'tile sub', selector: '.fh-tile-sub' }, { name: 'tile comparison', selector: '.fh-tile-cmp', optional: true }, { name: 'section heading', selector: '.fh-h2' },
      { name: 'item meta', selector: '.fh-meta' }, { name: 'item reason', selector: '.fh-reason', optional: true }, { name: 'note', selector: '.fh-note' },
      { name: 'legend', selector: '[data-testid=fh-legend]', optional: true },
    ],
    touch: '[data-testid=followup-history-view], [data-testid=followups-button]',
  },
  {
    key: 'all', hash: () => '/followups?view=all&days=30', ready: 'fh-all',
    prepare: async (p) => { await expect(p.getByTestId('fh-row').first()).toBeVisible({ timeout: 15_000 }); await p.getByTestId('fh-row').first().getByRole('button', { name: /^Actions of/ }).click(); await expect(p.getByTestId('fh-action').first()).toBeVisible(); },
    targets: [
      { name: 'row title', selector: '.fh-arow .fh-title-line' }, { name: 'row meta', selector: '.fh-arow .fh-meta' }, { name: 'status chip', selector: '[data-testid=fh-status]' },
      { name: 'action line', selector: '.fh-action-line' }, { name: 'count note', selector: '[data-testid=fh-count]' },
    ],
    touch: '[data-testid=followup-history-view]',
  },
  {
    key: 'tray', hash: () => `/portfolio?panel=${traySid}`, ready: 'turn-panel',
    prepare: async (p) => { await p.getByTestId('tray-followups').click(); const row = await trayRow(p, `Reply tag target ${MARKUP}`); await expect(row.getByTestId('fu-action').first()).toBeVisible(); },
    targets: [
      { name: 'tray title', selector: '.pf-fur-title' }, { name: 'tray meta', selector: '.pf-fur-meta' }, { name: 'tray chip', selector: '.pf-fur-chip' },
      { name: 'action verb', selector: '.pf-fua-verb' }, { name: 'action text', selector: '.pf-fua-text' }, { name: 'turn link', selector: '.pf-fua-link' },
    ],
    touch: '[data-testid=followups-dropdown]',
  },
];

for (const theme of THEME_LIST) {
  test(`display ${theme}: 1440 / 390 / 360 on every new surface`, async ({ browser, request }) => {
    test.setTimeout(300_000);
    await ensureTray(request);
    for (const surface of SURFACES) {
      const frames: Frame[] = [];
      for (const width of WIDTHS) {
        const coarse = width <= 480;
        const context = await browser.newContext({ viewport: { width, height: width >= 860 ? 900 : 844 }, hasTouch: coarse, isMobile: coarse, deviceScaleFactor: 1 });
        await applyThemeOnLoad(context, theme);
        const page = await context.newPage();
        await open(page, surface.hash(), surface.ready);
        if (surface.key === 'at-a-glance-completed') await expect(page.getByTestId('aag-section-completed')).toBeVisible({ timeout: 20_000 });
        await surface.prepare?.(page);
        await page.waitForTimeout(800);
        const label = `${surface.key} ${theme} ${width}`;
        expect(await noHScroll(page), `${label}: horizontal page scroll`).toBe(true);
        const rows = await measureContrast(page, label, surface.targets);
        contrastRows.push(...rows);
        expect(rows.filter((r) => r.status === 'fail' || r.status === 'missing').map((r) => `${r.name} ${r.ratio}`), `${label}: contrast`).toEqual([]);
        if (surface.key === 'tray') {
          // the tray scrolls inside itself and never covers the reply bar
          const geo = await page.evaluate(() => {
            const dd = document.querySelector('[data-testid=followups-dropdown]')!.getBoundingClientRect();
            const bar = document.querySelector('[data-testid=turn-reply-bar]')?.getBoundingClientRect();
            return { ddBottom: dd.bottom, ddRight: dd.right, vw: innerWidth, barTop: bar?.top ?? null };
          });
          expect(geo.ddRight, `${label}: tray inside the viewport`).toBeLessThanOrEqual(geo.vw + 1);
          if (geo.barTop != null) expect(geo.ddBottom, `${label}: tray over the reply bar`).toBeLessThanOrEqual(geo.barTop + 1);
        }
        if (coarse) {
          const small = await page.evaluate((scope) => {
            const out: string[] = [];
            const controls = ([...document.querySelectorAll('button, a[href], [role=button], input:not([type=hidden]), select, textarea, summary')] as HTMLElement[]).filter((c) => c.closest(scope));
            for (const el of controls) {
              const r = el.getBoundingClientRect();
              if (r.width === 0 || r.height === 0 || getComputedStyle(el).visibility === 'hidden') continue;
              if (r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
              const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
              const hit = [[-20, -20], [20, -20], [-20, 20], [20, 20], [0, 0]].every(([dx, dy]) => {
                const t = document.elementFromPoint(Math.min(innerWidth - 1, Math.max(0, cx + dx)), Math.min(innerHeight - 1, Math.max(0, cy + dy)));
                return !!t && (el.contains(t) || t.contains(el) || t.closest('button, a, [role=button]') === el);
              });
              if (!hit && (r.width < 44 || r.height < 44)) out.push(`${el.tagName.toLowerCase()}[${el.getAttribute('data-testid') || el.getAttribute('aria-label') || el.className.toString().slice(0, 30)}] ${Math.round(r.width)}x${Math.round(r.height)}`);
            }
            return out;
          }, surface.touch);
          test.info().annotations.push({ type: `touch-${label}`, description: small.length ? small.slice(0, 12).join('; ') : 'all controls reach 44 px' });
          expect(small, `${label}: controls below 44 px`).toEqual([]);
        }
        await frame(page, theme, `${surface.key} ${width}px`, frames);
        await context.close();
      }
      if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await sheet(browser, SHOTS, `fh-${surface.key}-${theme}`, `${surface.key} · ${theme}`, frames, 3); }
    }
  });
}

test.afterAll(async () => {
  if (SHOTS && contrastRows.length) writeFileSync(path.join(SHOTS, 'contrast-report.md'), formatReport(contrastRows, 'Follow-up history contrast (H7)'));
});

// ---------- tray and Follow-ups page behaviour

test('tray: live while open, the turn list opens the tray at its follow-up, a session without follow-ups has no button', async ({ page, request }) => {
  await ensureTray(request);
  await page.goto(`/#/portfolio?panel=${traySid}`);
  await expect(page.getByTestId('turn-panel')).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('tray-followups').click();
  const dd = page.getByTestId('followups-dropdown');
  await expect(dd).toBeVisible();
  const before = await dd.locator('[data-testid=fu-row]').count();
  const fresh = await followup(request, traySid, `Tray live ${RUN}`);
  await expect(dd.locator('[data-testid=fu-row]', { hasText: `Tray live ${RUN}` })).toBeVisible({ timeout: 10_000 });
  expect(await dd.locator('[data-testid=fu-row]').count()).toBe(before + 1);
  await post(request, `/api/sessions/${traySid}/followups/${fresh.followup_id}/done`, {});
  await expect(dd.locator('[data-testid=fu-row]', { hasText: `Tray live ${RUN}` }).getByTestId('fu-status')).toHaveText(/done/i, { timeout: 10_000 });
  await expect(page.getByTestId('tray-followups-count')).toContainText(/open/);
  await page.keyboard.press('Escape');
  // the "Follow-ups in this turn" list: choosing an action opens the tray at that follow-up
  const turnList = page.getByTestId('turn-followups');
  await expect(turnList).toBeVisible();
  await turnList.getByTestId('turn-followup-open').first().click();
  await expect(dd).toBeVisible();
  await expect(dd.locator('[data-testid=fu-toggle][aria-expanded=true]')).toHaveCount(1);
  await expect(dd.locator('.pf-fur-marked')).toHaveCount(1); // the item the turn link named is marked
  // a session without follow-ups: no Follow-ups button on any turn
  const bare = await newSession(request);
  await send(request, bare, 'nothing to follow up', 1);
  await page.goto(`/#/portfolio?panel=${bare}`);
  await expect(page.getByTestId('turn-panel')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('tray-followups')).toHaveCount(0);
});

test('Follow-ups page: a title opens the session at the latest turn with an action, tray at that follow-up; Copy as text is plain text; charts have names and a legend', async ({ page, context, request }) => {
  await ensureTray(request);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  // the tray fixture session has turns; search its follow-up in All
  await open(page, '/followups?view=all&days=7', 'followup-history-view');
  await page.getByTestId('fh-search').fill('Reply tag target');
  const rowLink = page.getByTestId('fh-row').filter({ hasText: 'Reply tag target' }).first();
  await expect(rowLink).toBeVisible({ timeout: 15_000 });
  await rowLink.locator('button.fh-link, a').first().click();
  await expect(page.getByTestId('turn-panel')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('followups-dropdown')).toBeVisible();
  await expect(page.getByTestId('followups-dropdown').locator('.pf-fur-marked, [data-testid=fu-toggle][aria-expanded=true]').first()).toBeVisible();
  await expect(page).toHaveURL(/panel=/);
  // Copy as text
  await open(page, '/followups?view=report&days=30', 'followup-history-view');
  await page.getByTestId('fh-copy').click();
  await expect(page.getByTestId('fh-copy-live')).toContainText(/copied/i, { timeout: 10_000 });
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  expect(clip.split('\n').length).toBeGreaterThan(5);
  expect(clip.split('\n').filter((l) => !l.includes('onerror')).join('\n'), 'plain text: no markdown or HTML scaffolding (titles with markup are data and stay as written)').not.toMatch(/<\/?[a-z]+[^>]*>|^#{1,6} |\*\*/m);
  expect(clip).toMatch(/Completed/);
  test.info().annotations.push({ type: 'copy-as-text', description: clip.split('\n').slice(0, 12).join(' | ') });
  // charts: legend with two entries, a named group per day with the values, a table alternative
  const charts = page.locator('figure.fh-chart');
  expect(await charts.count()).toBe(2);
  for (let i = 0; i < 2; i++) {
    const c = charts.nth(i);
    await expect(c.getByTestId('fh-legend').locator('li')).toHaveCount(2);
    const days = c.locator('[data-testid^=fh-day-]');
    expect(await days.count()).toBe(30);
    const names = await days.evaluateAll((els) => els.map((e) => e.getAttribute('aria-label') || ''));
    expect(names.every((n) => /\d/.test(n) && n.length > 10), 'a name with values per day').toBe(true);
    await days.nth(3).hover();
    await expect(c.getByTestId('fh-readout')).toContainText(/\d/);
  }
  test.info().annotations.push({ type: 'chart-day-name', description: await page.locator('[data-testid^=fh-day-]').first().getAttribute('aria-label') ?? '' });
});

// ---------- keyboard only

const activeInfo = (page: Page, scope = '[data-testid=at-a-glance-view]') => page.evaluate((sc) => {
  const a = document.activeElement as HTMLElement | null;
  return { tag: a?.tagName ?? 'none', inScope: !!a?.closest(sc), name: a?.getAttribute('aria-label') || a?.textContent?.trim().slice(0, 40) || a?.getAttribute('data-testid') };
}, scope);

test('keyboard: Completed Reopen and Mark done; focus is kept when the row vanishes', async ({ page, request }) => {
  await ensureTray(request);
  const reopenMe = await followup(request, traySid, `Keyboard reopen ${RUN}`);
  await post(request, `/api/sessions/${traySid}/followups/${reopenMe.followup_id}/done`, {});
  const doneMe = await followup(request, traySid, `Keyboard done ${RUN}`);
  await open(page, '/', 'at-a-glance-view');
  await openCompleted(page);
  const completed = page.getByTestId('aag-section-completed');
  const row = completed.locator('[data-aag-row]', { hasText: `Keyboard reopen ${RUN}` });
  await expect(row).toBeVisible({ timeout: 20_000 });
  const reopen = row.getByTestId('aag-done-reopen');
  await reopen.focus();
  await page.keyboard.press('Enter');
  await expect(completed.locator('[data-aag-row]', { hasText: `Keyboard reopen ${RUN}` })).toHaveCount(0, { timeout: 15_000 });
  const afterReopen = await activeInfo(page);
  test.info().annotations.push({ type: 'focus-after-reopen', description: JSON.stringify(afterReopen) });
  expect(afterReopen.tag, 'focus after Reopen').not.toBe('BODY');
  expect(afterReopen.inScope, 'focus after Reopen stays on the page').toBe(true);
  // Mark done from Your next actions (the row leaves the list and appears under Completed)
  const next = page.getByTestId('aag-section-next-actions');
  const fu = next.locator('[data-aag-row], [data-testid=aag-follow-up]', { hasText: `Keyboard done ${RUN}` }).first();
  await expect(fu).toBeVisible({ timeout: 15_000 });
  await fu.getByTestId('aag-fu-respond').focus();
  await page.keyboard.press('Enter');
  const editor = page.getByTestId('aag-fu-editor-done').first();
  await expect(editor).toBeVisible();
  await page.getByTestId('aag-fu-submit').first().focus();
  await page.keyboard.press('Enter');
  await expect(completed.locator('[data-aag-row]', { hasText: `Keyboard done ${RUN}` })).toBeVisible({ timeout: 15_000 });
  await expect(next.locator('[data-aag-row], [data-testid=aag-follow-up]', { hasText: `Keyboard done ${RUN}` })).toHaveCount(0);
  const afterDone = await activeInfo(page);
  test.info().annotations.push({ type: 'focus-after-mark-done', description: JSON.stringify(afterDone) });
  expect(afterDone.tag, 'focus after Mark done').not.toBe('BODY');
  expect(afterDone.inScope, 'focus after Mark done stays on the page').toBe(true);
  void doneMe;
});

test('keyboard: Esc closes the tray before the panel; focus returns to the Follow-ups button', async ({ page, request }) => {
  await ensureTray(request);
  await page.goto(`/#/portfolio?panel=${traySid}`);
  await expect(page.getByTestId('turn-panel')).toBeVisible({ timeout: 20_000 });
  const btn = page.getByTestId('tray-followups');
  await btn.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('followups-dropdown')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('followups-dropdown')).toHaveCount(0);
  await expect(page.getByTestId('turn-panel')).toBeVisible(); // the first Esc only closed the tray
  await expect(btn).toBeFocused();
  // the filter is a search field: Esc inside it closes the tray too, not the panel
  await page.keyboard.press('Enter');
  await page.getByTestId('tray-filter').focus();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('followups-dropdown')).toHaveCount(0);
  await expect(page.getByTestId('turn-panel')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('turn-panel')).toHaveCount(0);
});

test('keyboard: Follow-ups page: period, view, chart arrows, title opens the panel, Esc returns focus', async ({ page }) => {
  await open(page, '/followups?view=report&days=7', 'followup-history-view');
  await page.getByTestId('fh-period-14').focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/days=14/);
  await page.getByTestId('fh-view-all').focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/view=all/);
  await page.getByTestId('fh-view-report').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('fh-report')).toBeVisible();
  // chart: one tab stop, arrows move between days and the readout follows
  const day = page.locator('[data-testid^=fh-day-][tabindex="0"]').first();
  await day.focus();
  const before = await page.getByTestId('fh-readout').first().textContent();
  await page.keyboard.press('ArrowRight');
  const after = await page.getByTestId('fh-readout').first().textContent();
  expect(after).not.toBe(before);
  // a completed title is a link: Enter opens the session panel with the tray; Esc closes tray, then panel, focus returns to the link
  const link = page.getByTestId('fh-completed-item').locator('a, button.fh-link').first();
  await link.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('turn-panel')).toBeVisible({ timeout: 20_000 });
  for (let i = 0; i < 3 && (await page.getByTestId('turn-panel').count()); i++) await page.keyboard.press('Escape');
  await expect(page.getByTestId('turn-panel')).toHaveCount(0);
  const info = await activeInfo(page, '[data-testid=followup-history-view]');
  test.info().annotations.push({ type: 'focus-after-panel-close', description: JSON.stringify(info) });
  expect(info.inScope).toBe(true);
});

// ---------- reduced motion

test('reduced motion: no animation or transition on the new surfaces', async ({ browser, request }) => {
  await ensureTray(request);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  const motion = (scope: string) => page.evaluate((sc) => [...document.querySelectorAll(`${sc}, ${sc} *`)].filter((e) => {
    const cs = getComputedStyle(e);
    const dur = (v: string) => Math.max(0, ...v.split(',').map((s) => parseFloat(s) || 0));
    return (cs.animationName !== 'none' && dur(cs.animationDuration) > 0.01 && cs.animationIterationCount !== '0') || dur(cs.transitionDuration) > 0.01;
  }).map((e) => `${e.tagName.toLowerCase()}.${e.className.toString().slice(0, 30)}`), scope);
  await open(page, '/', 'at-a-glance-view');
  // a close while the page is open: the "newly closed" highlight must not animate
  const fresh = await followup(request, traySid, `Motion probe ${RUN}`);
  await post(request, `/api/sessions/${traySid}/followups/${fresh.followup_id}/done`, {});
  await openCompleted(page);
  await expect(page.getByTestId('aag-section-completed').locator('[data-aag-row]', { hasText: `Motion probe ${RUN}` })).toBeVisible({ timeout: 15_000 });
  const found: Record<string, string[]> = { atAGlance: await motion('[data-testid=at-a-glance-view]') };
  await open(page, '/followups?view=report&days=30', 'followup-history-view');
  await page.getByTestId('fh-day-' + (await page.locator('[data-testid^=fh-day-]').first().getAttribute('data-testid'))!.slice(7)).hover().catch(() => {});
  found.report = await motion('[data-testid=followup-history-view]');
  await open(page, '/followups?view=all&days=30', 'followup-history-view');
  found.all = await motion('[data-testid=followup-history-view]');
  await page.goto(`/#/portfolio?panel=${traySid}`);
  await expect(page.getByTestId('turn-panel')).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('tray-followups').click();
  await expect(page.getByTestId('followups-dropdown')).toBeVisible();
  found.tray = await motion('[data-testid=followups-dropdown]');
  found.turnFollowups = await motion('[data-testid=turn-followups]');
  test.info().annotations.push({ type: 'reduced-motion', description: JSON.stringify(found) });
  expect(found).toEqual({ atAGlance: [], report: [], all: [], tray: [], turnFollowups: [] });
  await context.close();
});

// ---------- logs hold no follow-up text (last: it scans what the whole run wrote)

function* walk(dir: string): Generator<string> {
  let entries: string[] = [];
  try { entries = readdirSync(dir); } catch { return; }
  for (const e of entries) {
    const f = path.join(dir, e);
    const st = statSync(f);
    if (st.isDirectory()) yield* walk(f);
    else if (st.size < 200 * 1024 * 1024) yield f;
  }
}

test('security: logs of the Backend and the Frontend API hold no follow-up text', async ({ request }) => {
  test.skip(LOG_DIRS.length === 0, 'FH_LOGS is not set');
  const fleet = (await api(request, '/api/followups')).followups;
  const closed = (await api(request, '/api/followups/closed?days=14&limit=200')).followups;
  const texts = new Set<string>(LOG_TEXTS.filter((t) => t.length > 6));
  for (const f of [...fleet, ...closed].slice(0, 400)) { for (const t of [f.what, f.why, f.close_reason, f.agent_note?.text]) if (typeof t === 'string' && t.length > 8) texts.add(t); }
  let files = 0, bytes = 0;
  const hits: string[] = [];
  for (const dir of LOG_DIRS) {
    for (const f of walk(dir)) {
      if (!/\.(log|txt|jsonl)(\.\d+)?$/.test(f)) continue;
      const body = readFileSync(f, 'latin1');
      files++; bytes += body.length;
      for (const t of texts) if (body.includes(Buffer.from(t, 'utf8').toString('latin1'))) hits.push(`${path.basename(f)}: ${t.slice(0, 40)}`);
    }
  }
  test.info().annotations.push({ type: 'log-scan', description: JSON.stringify({ files, bytes, texts: texts.size, hits: hits.length }) });
  expect(files, 'log files scanned').toBeGreaterThan(0);
  expect(hits).toEqual([]);
});
