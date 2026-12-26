import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, startSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, currentTheme, type Theme } from './helpers/contrast';
import { SCENARIOS, serveTurns, turn, type Scenario } from './helpers/turnsFixture';

/**
 * Issue #2461 (Portfolio P12, PR-B): the docked reply / steer bar of the turn panel.
 *
 * Real Backend with the MOCK SDK (never a real Claude backend). Sends go to the real
 * POST /api/sessions/{id}/messages: the started session answers 200, a session that was never started
 * answers a real 409. GET /api/sessions is rewritten in the browser only to reach display states the
 * mock SDK cannot hold still (busy / paused / starting); GET .../turns is fulfilled from the P11 fixtures.
 *   E2E_SHOTS_DIR  write frames (4 themes x 1440x900 / 390x844 / 360x740)
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [
  { name: '1440x900', size: { width: 1440, height: 900 } },
  { name: '390x844', size: { width: 390, height: 844 } },
  { name: '360x740', size: { width: 360, height: 740 } },
];
const THEME_SET: readonly Theme[] = SHOTS_DIR ? THEMES : ['light'];
const VP_SET = SHOTS_DIR ? VIEWPORTS : [VIEWPORTS[0], VIEWPORTS[2]];

// scenario role -> real session. `override` is the display rewrite applied to GET /api/sessions.
const ROLES: Record<string, { fixture: string; start: boolean; override: Record<string, unknown> }> = {
  'idle-one': { fixture: 'single_turn', start: true, override: { state: 'active', is_processing: false } },
  'busy-one': { fixture: 'multi_turn', start: true, override: { state: 'active', is_processing: true } },
  'paused-one': { fixture: 'tool_use', start: true, override: { state: 'paused', is_processing: false } },
  'stopped-one': { fixture: 'raw', start: false, override: { state: 'terminated', is_processing: false } },
  'error-one': { fixture: 'tool_use', start: false, override: { state: 'error', is_processing: false } },
  'starting-one': { fixture: 'compaction_hooks', start: false, override: { state: 'starting', is_processing: false } },
  'conflict-one': { fixture: 'hook_messages', start: false, override: { state: 'active', is_processing: false } }, // really not started: real 409
};
const ids: Record<string, string> = {};
const idToRole: Record<string, string> = {};
const H = 3600_000;

async function routes(page: Page) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any) => {
      const role = idToRole[s.session_id];
      if (!role) return s;
      return { ...s, ...ROLES[role].override, name: role, last_activity_at: new Date(Date.now() - 2 * H).toISOString(),
        last_viewed_at: new Date().toISOString(), last_completion_at: new Date(Date.now() - 3 * H).toISOString() };
    });
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/sessions/*/turns*', async (route) => {
    const url = new URL(route.request().url());
    if (!idToRole[url.pathname.split('/')[3]]) return route.continue();
    await route.fulfill({ json: serveTurns(SCENARIOS['docs-rewrite'], url.searchParams) });
  });
}

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  const pid = await createProject(api, 'Alpha Project');
  for (const [role, r] of Object.entries(ROLES)) {
    ids[role] = await createSession(api, pid, r.fixture);
    idToRole[ids[role]] = role;
    if (r.start) await startSession(api, ids[role]);
  }
});

async function open(browser: Browser, theme: Theme, viewport: { width: number; height: number }) {
  const context = await browser.newContext({ viewport });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await routes(page);
  await page.goto('/#/portfolio');
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[data-testid=portfolio-session-row]')).toHaveCount(Object.keys(ROLES).length, { timeout: 20_000 });
  return { context, page };
}
const panel = (p: Page) => p.getByTestId('turn-panel');
const bar = (p: Page) => p.getByTestId('turn-reply-bar');
const input = (p: Page) => p.getByTestId('turn-reply-input');
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
async function go(page: Page, hash: string) { await page.evaluate((h) => { location.hash = h; }, hash); }
async function openPanel(page: Page, role: string) {
  await go(page, `/portfolio?panel=${ids[role]}`);
  await expect(panel(page)).toBeVisible();
  await expect(panel(page)).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
  await page.waitForTimeout(250);
}
async function closePanel(page: Page) { await go(page, '/portfolio'); await expect(panel(page)).toHaveCount(0); }
async function shot(page: Page, theme: Theme, vp: string, state: string) {
  expect(await currentTheme(page)).toBe(theme);
  expect(await noHScroll(page)).toBe(true);
  expect(await page.evaluate(() => { const p = document.querySelector('[data-testid=turn-panel]') as HTMLElement; return p.scrollWidth <= p.clientWidth; })).toBe(true);
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, `${theme}__${vp}__${state}.png`) });
}
const sentTo = (page: Page) => {
  const sent: string[] = [];
  page.on('request', (r) => { if (r.method() === 'POST' && /\/api\/sessions\/[^/]+\/messages$/.test(r.url())) sent.push(r.url().split('/')[5] + ' ' + r.postData()); });
  return sent;
};

for (const theme of THEME_SET) {
  for (const vp of VP_SET) {
    test(`reply bar states: ${theme} ${vp.name}`, async ({ browser }) => {
      test.setTimeout(180_000);
      const { context, page } = await open(browser, theme, vp.size);

      // idle: collapsed -> expanded -> typed -> sending (held) -> done
      await openPanel(page, 'idle-one');
      await expect(bar(page)).toContainText('Reply or steer idle-one');
      await shot(page, theme, vp.name, '01-collapsed');
      await bar(page).click();
      await expect(input(page)).toBeFocused();
      await shot(page, theme, vp.name, '02-expanded');
      await input(page).fill('Please also update the changelog.\nThen run the checks again, and tell me which of them failed and why.');
      await shot(page, theme, vp.name, '03-typed-multiline');
      let release: () => void = () => {};
      const held = new Promise<void>((r) => { release = r; });
      await page.route('**/api/sessions/*/messages', async (route) => { if (route.request().method() !== 'POST') return route.continue(); await held; await route.continue(); });
      await page.getByTestId('turn-reply-send').click();
      await expect(page.getByTestId('turn-reply-send')).toContainText('Sending');
      await shot(page, theme, vp.name, '04-sending');
      release();
      await expect(panel(page)).toBeVisible(); // real 200: the panel stays open (#2484)
      await expect(input(page)).toHaveCount(0); // composer collapsed, draft cleared
      await expect(bar(page)).toBeFocused();
      await shot(page, theme, vp.name, '04b-sent-stays-open');
      await page.unroute('**/api/sessions/*/messages');

      // real 409 (session never started on the backend): inline error, draft kept
      await openPanel(page, 'conflict-one');
      await bar(page).click();
      await input(page).fill('Does this reach a stopped session?');
      await page.getByTestId('turn-reply-send').click();
      await expect(page.getByTestId('turn-reply-error')).toContainText('Session is not active');
      await expect(input(page)).toHaveValue('Does this reach a stopped session?');
      await expect(panel(page)).toBeVisible();
      await shot(page, theme, vp.name, '05-error-draft-kept');
      await closePanel(page);

      // busy (#2521): two labelled actions + the one-sentence help
      await openPanel(page, 'busy-one');
      await bar(page).click();
      await input(page).fill('Also keep the diff small.');
      await expect(page.getByTestId('turn-reply-send')).toHaveText('Send now');
      await expect(page.getByTestId('turn-reply-later')).toHaveText('Send when idle');
      await expect(page.getByTestId('turn-reply-hint')).toContainText('does not interrupt');
      for (const id of ['turn-reply-send', 'turn-reply-later']) {
        const box = await page.getByTestId(id).boundingBox();
        expect(box!.height).toBeGreaterThanOrEqual(34);
        expect(box!.x + box!.width).toBeLessThanOrEqual(vp.size.width);
      }
      await shot(page, theme, vp.name, '06-busy-two-actions');
      // delayed action (queue API faked here so the frame is deterministic): confirmation toast + "1 queued" chip
      await page.route('**/api/sessions/*/queue-message', (route) => route.fulfill({ json: { queue_id: 'q1', position: 1, item: { queue_id: 'q1', status: 'pending', content: 'Also keep the diff small.' } } }));
      await page.route('**/api/sessions/*/queue?*', (route) => route.fulfill({ json: { items: [{ queue_id: 'q1', status: 'pending', content: 'Also keep the diff small.' }], total: 1, pending_count: 1, has_more: false } }));
      await page.getByTestId('turn-reply-later').click();
      await expect(page.getByTestId('turn-reply-queued')).toHaveText(/1 queued/);
      await expect(page.getByText('Queued, will be sent when the session is idle')).toBeVisible();
      await shot(page, theme, vp.name, '06b-queued-confirmation-chip');
      await page.unroute('**/api/sessions/*/queue-message');
      await page.unroute('**/api/sessions/*/queue?*');
      await expect(page.getByText('Queued, will be sent when the session is idle')).toHaveCount(0, { timeout: 20_000 }); // keep the toast out of later frames
      await closePanel(page);

      // paused (no prompt block on a done turn): both actions
      await openPanel(page, 'paused-one');
      await bar(page).click();
      await expect(page.getByTestId('turn-reply-send')).toHaveText('Send now');
      await expect(page.getByTestId('turn-reply-later')).toBeVisible();
      await shot(page, theme, vp.name, '07-paused-two-actions');
      await closePanel(page);

      // stopped: only the delayed action (the queue auto-starts the session)
      await openPanel(page, 'stopped-one');
      await expect(bar(page)).toBeEnabled();
      await bar(page).click();
      await expect(page.getByTestId('turn-reply-send')).toHaveCount(0);
      await expect(page.getByTestId('turn-reply-later')).toHaveText('Send when idle');
      await shot(page, theme, vp.name, '08-stopped-delayed-only');
      await closePanel(page);

      // error / starting: disabled with the reason
      await openPanel(page, 'error-one');
      await expect(bar(page)).toBeDisabled();
      await expect(page.getByTestId('turn-reply-open')).toBeVisible();
      await shot(page, theme, vp.name, '09-error-disabled');
      await closePanel(page);
      await openPanel(page, 'starting-one');
      await expect(bar(page)).toBeDisabled();
      await expect(page.getByTestId('turn-reply-open')).toHaveCount(0);
      await shot(page, theme, vp.name, '10-starting-disabled');
      await closePanel(page);
      await context.close();
    });
  }
}

const queuePosts = (page: Page) => {
  const posted: string[] = [];
  page.on('request', (r) => { if (r.method() === 'POST' && /\/api\/sessions\/[^/]+\/queue-message$/.test(r.url())) posted.push(r.url().split('/')[5] + ' ' + r.postData()); });
  return posted;
};
const queueItems = async (id: string) => (await (await (await getApi()).get(`/api/sessions/${id}/queue`)).json()).items as Array<{ content: string; status: string }>;

// ---- Issue #2521: Send when idle ------------------------------------------------------------------------------
test('T1 Send when idle creates a real queue item, nothing goes to /messages, chip shows "1 queued"', async ({ browser }) => {
  test.setTimeout(120_000);
  // pause the real queue first so the item stays visible and pending (delivery timing is not under test here)
  await (await getApi()).put(`/api/sessions/${ids['busy-one']}/queue/pause`, { data: { paused: true } });
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  const sent = sentTo(page); const queued = queuePosts(page);
  await openPanel(page, 'busy-one');
  await bar(page).click();
  await input(page).fill('after that, run the tests');
  await page.getByTestId('turn-reply-later').click();
  await expect(input(page)).toHaveCount(0);
  await expect(panel(page)).toBeVisible();
  await expect.poll(() => queued.length).toBe(1);
  expect(queued[0]).toBe(`${ids['busy-one']} {"content":"after that, run the tests","reset_session":false}`);
  expect(sent).toHaveLength(0);
  await expect.poll(async () => (await queueItems(ids['busy-one'])).some((i) => i.content.includes('after that, run the tests') && i.status === 'pending')).toBe(true);
  await expect(page.getByTestId('turn-reply-queued')).toHaveText(/1 queued/);
  await expect(page.getByTestId('turn-reply-pending')).toHaveCount(0);
  // the chip opens the session view with the Queue panel
  await page.getByTestId('turn-reply-queued').click();
  await expect(page).toHaveURL(new RegExp(`/session/${ids['busy-one']}`));
  // the queue stays paused: delivering the item would change the real session state under the display rewrite of later tests
  await context.close();
});

// T2 on a session no other test touches (a real steer changes the real session state, which would override the display rewrite)
test('T2 Send now is unchanged: it reaches /messages, never the queue', async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  const sent = sentTo(page); const queued = queuePosts(page);
  await openPanel(page, 'paused-one');
  await bar(page).click();
  await input(page).fill('steer right now');
  await page.getByTestId('turn-reply-send').click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toBe(`${ids['paused-one']} {"message":"steer right now"}`);
  expect(queued).toHaveLength(0);
  await context.close();
});

test('T5 a queue API failure shows inline and keeps the draft; T3 a stopped session queues through the same API', async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await open(browser, 'light', VIEWPORTS[2].size);
  const queued = queuePosts(page);
  await openPanel(page, 'busy-one');
  await page.route('**/api/sessions/*/queue-message', (route) => route.fulfill({ status: 400, json: { detail: 'Queue full' } }));
  await bar(page).click();
  await input(page).fill('will fail');
  await page.getByTestId('turn-reply-later').click();
  await expect(page.getByTestId('turn-reply-error')).toContainText('Queue full');
  await expect(input(page)).toHaveValue('will fail');
  await expect(panel(page)).toBeVisible();
  await page.unroute('**/api/sessions/*/queue-message');
  await closePanel(page);
  // T3: a stopped session queues (the real queue then starts it per its own rules)
  await openPanel(page, 'stopped-one');
  await bar(page).click();
  await input(page).fill('start and run this');
  await page.getByTestId('turn-reply-later').click();
  await expect(input(page)).toHaveCount(0);
  await expect.poll(() => queued.length).toBeGreaterThan(0);
  await expect.poll(async () => (await queueItems(ids['stopped-one'])).some((i) => i.content.includes('start and run this'))).toBe(true);
  await context.close();
});

test('success reaches the real backend, marks read and updates the row; Esc layering; no auto-send', async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  const sent = sentTo(page);
  await openPanel(page, 'idle-one');
  // Esc sequence: composer open -> Esc collapses (panel stays, draft kept) -> Esc closes the panel
  await bar(page).click();
  await input(page).fill('draft only');
  await page.keyboard.press('Shift+Enter');       // newline, no send (#2583)
  await input(page).type('line two');
  expect(sent).toHaveLength(0);
  await page.keyboard.press('Escape');
  await expect(input(page)).toHaveCount(0);
  await expect(panel(page)).toBeVisible();
  await expect(bar(page)).toBeFocused();
  await bar(page).click();
  await expect(input(page)).toHaveValue('draft only\nline two');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  expect(sent).toHaveLength(0);                   // never auto-sent
  // send with Ctrl+Enter
  await openPanel(page, 'idle-one');
  await bar(page).click();
  await input(page).fill('hello from the panel');
  await page.keyboard.press('Control+Enter');
  // #2484 T1: the panel stays open, the draft is cleared, the composer collapsed, focus on the bar, URL unchanged
  await expect(bar(page)).toBeFocused();
  await expect(panel(page)).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`panel=${ids['idle-one']}`));
  expect(sent).toEqual([`${ids['idle-one']} {"message":"hello from the panel"}`]);
  // T4: an immediate follow-up from the same panel
  await bar(page).click();
  await expect(input(page)).toHaveValue('');
  await input(page).fill('and a follow-up');
  await page.keyboard.press('Enter');             // #2583: desktop Enter sends
  await expect.poll(() => sent.length).toBe(2);
  await expect(panel(page)).toBeVisible();
  // T5: Esc, the close button and the backdrop still close
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await openPanel(page, 'idle-one');
  await page.getByTestId('turn-close').click();
  await expect(panel(page)).toHaveCount(0);
  // the backdrop exists only while the panel is modal (issue #2538: below 1100 px); at 1440 there is none
  await openPanel(page, 'idle-one');
  await expect(page.getByTestId('turn-scrim')).toHaveCount(0);
  await page.getByTestId('turn-close').click();
  await page.setViewportSize({ width: 1000, height: 800 });
  await openPanel(page, 'idle-one');
  await page.getByTestId('turn-scrim').click({ position: { x: 5, y: 200 } });
  await expect(panel(page)).toHaveCount(0);
  const api = await getApi();
  await expect.poll(async () => JSON.stringify(await (await api.get(`/api/sessions/${ids['idle-one']}/messages?limit=50`)).json())).toContain('hello from the panel');
  await context.close();
});

// ---- Issue #2510: follow to the turn the owner's message started --------------------------------------------------
// A private copy of the fixture scenario grows by one turn on demand (served instead of the shared one); the message POST is real.
function liveTurns(page: Page, role: string) {
  const base = SCENARIOS['docs-rewrite'];
  const sc: Scenario = { latest: base.latest, turns: { ...base.turns }, readThroughTurn: base.readThroughTurn };
  const grow = (trigger: 'user' | 'comm' | 'schedule' | 'queue', status = 'running') => {
    const n = sc.latest + 1;
    sc.turns[n] = turn(n, { trigger, status, ended_at: null, duration_s: null, ended_by: null, started_at: Math.floor(Date.now() / 1000),
      headline: { text: status === 'running' ? 'Running: just started' : `Finished turn ${n}`, rule: 'fallback' }, final_message: null });
    sc.latest = n;
    return n;
  };
  const ready = page.route('**/api/sessions/*/turns*', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.split('/')[3] !== ids[role]) return route.fallback();
    await route.fulfill({ json: serveTurns(sc, url.searchParams) });
  });
  return { sc, grow, ready };
}
const meta = (p: Page) => p.getByTestId('turn-meta');
const pending = (p: Page) => p.getByTestId('turn-reply-pending');
async function sendFromBar(page: Page, text: string) {
  await bar(page).click();
  await input(page).fill(text);
  await page.keyboard.press('Control+Enter');
}

test('#2583 phone width: Enter inserts a newline and never sends; the Send button sends', async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await open(browser, 'light', VIEWPORTS[1].size);
  const sent = sentTo(page);
  await openPanel(page, 'idle-one');
  await bar(page).click();
  await input(page).fill('line one');
  await page.keyboard.press('Enter');
  await input(page).type('line two');
  await expect(input(page)).toHaveValue('line one\nline two');
  expect(sent).toHaveLength(0);
  await page.getByTestId('turn-reply-send').click();
  await expect.poll(() => sent.length).toBe(1);
  await context.close();
});

test('idle send: pending, then the panel moves to the new running turn in place', async ({ browser }) => {
  test.setTimeout(90_000);
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  const live = liveTurns(page, 'idle-one'); await live.ready;
  await openPanel(page, 'idle-one');
  await expect(meta(page)).toContainText('Turn 7 of 7');
  await sendFromBar(page, 'steer: also run the linter');
  await expect(pending(page)).toContainText('Message sent, waiting for the session to start the turn');
  await expect(meta(page)).toContainText('Turn 7 of 7');
  live.grow('user');
  await expect(meta(page)).toContainText('Turn 8 of 8', { timeout: 15_000 });
  await expect(meta(page)).toContainText('Processing');
  await expect(pending(page)).toHaveCount(0);
  await expect(page.getByTestId('turn-newer')).not.toHaveAttribute('data-attention', 'true');
  await expect(page).toHaveURL(new RegExp(`panel=${ids['idle-one']}$`)); // latest: no ?turn=
  await expect(panel(page)).toBeVisible();
  await context.close();
});

test('the owner steps away: no move, the notice is used', async ({ browser }) => {
  test.setTimeout(90_000);
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  const live = liveTurns(page, 'idle-one'); await live.ready;
  await openPanel(page, 'idle-one');
  await sendFromBar(page, 'one more thing');
  await expect(pending(page)).toBeVisible();
  await page.getByTestId('turn-older').click();
  await expect(meta(page)).toContainText('Turn 6 of 7');
  live.grow('user');
  await expect(page.getByTestId('turn-newer')).toHaveAttribute('data-attention', 'true', { timeout: 15_000 });
  await expect(meta(page)).toContainText('Turn 6 of 8');
  await page.waitForTimeout(2500);
  await expect(meta(page)).toContainText('Turn 6 of 8');
  await context.close();
});

test('an unrelated new turn (comm / schedule) never moves the view', async ({ browser }) => {
  test.setTimeout(90_000);
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  const live = liveTurns(page, 'idle-one'); await live.ready;
  await openPanel(page, 'idle-one');
  await sendFromBar(page, 'please continue');
  live.grow('comm');
  await expect(page.getByTestId('turn-newer')).toHaveAttribute('data-attention', 'true', { timeout: 15_000 });
  await expect(meta(page)).toContainText('Turn 7 of 8');
  // the reply dock exists only on the latest turn, so the wait is invisible here but still armed
  live.grow('user');
  await expect(meta(page)).toContainText('Turn 9 of 9', { timeout: 15_000 });
  await context.close();
});

test('no turn within 30 s: the wait ends without a stale pending state', async ({ browser }) => {
  test.setTimeout(90_000);
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  const live = liveTurns(page, 'idle-one'); await live.ready;
  await openPanel(page, 'idle-one');
  await sendFromBar(page, 'anyone there?');
  await expect(pending(page)).toBeVisible();
  await expect(pending(page)).toHaveCount(0, { timeout: 40_000 });
  await expect(meta(page)).toContainText('Turn 7 of 7');
  live.grow('comm');
  await expect(page.getByTestId('turn-newer')).toHaveAttribute('data-attention', 'true', { timeout: 15_000 });
  await context.close();
});

for (const theme of THEME_SET) {
  for (const vp of VP_SET) {
    test(`follow states: ${theme} ${vp.name}`, async ({ browser }) => {
      test.setTimeout(120_000);
      const { context, page } = await open(browser, theme, vp.size);
      const idle = liveTurns(page, 'idle-one'); await idle.ready;
      await openPanel(page, 'idle-one');
      await sendFromBar(page, 'steer: also run the linter');
      await expect(pending(page)).toBeVisible();
      await shot(page, theme, vp.name, '10-pending-sent');
      idle.grow('user');
      await expect(meta(page)).toContainText('Turn 8 of 8', { timeout: 15_000 });
      await page.waitForTimeout(300);
      await shot(page, theme, vp.name, '11-followed-turn');
      await closePanel(page);
      await openPanel(page, 'busy-one');
      await sendFromBar(page, 'queued: keep the diff small');
      await expect(pending(page)).toContainText('sent now');
      await shot(page, theme, vp.name, '12-pending-queued');
      await context.close();
    });
  }
}
