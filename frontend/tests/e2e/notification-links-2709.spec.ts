import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { applyThemeOnLoad } from './helpers/contrast';
import { serveTurns, turn } from './helpers/turnsFixture';

/**
 * Issue #2709: notification links open the turn view of the triggering turn.
 *
 * SAFETY: the mock-SDK Backend supplies the project and session; GET .../turns, the run list and the archive turns are fulfilled in
 * the browser, so no real session is touched. The service worker's own notificationclick cannot be fired from Playwright: the
 * worker's message to the page is simulated with the same MessageEvent it posts, and a cold start is a plain navigation to the
 * notification's URL (the address the worker opens).
 *   E2E_SHOTS_DIR  one single-state screenshot per theme x width of the turn view over At a Glance and over the Portfolio
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
let sid = '';
let pid = '';
let waitingOn: number | null = null;
let runInfo: any;
const archiveHits: string[] = [];

const scenario = () => ({
  latest: 4, readThroughTurn: 4, waitingOn,
  turns: { 1: turn(1), 2: turn(2), 3: turn(3), 4: turn(4) },
});

async function routes(page: Page) {
  await page.route('**/api/sessions/*/turns*', (route) => route.fulfill({ json: serveTurns(scenario(), new URL(route.request().url()).searchParams) }));
  await page.route('**/api/portfolio/sessions/*/runs', (route) => route.fulfill({ json: runInfo }));
  await page.route('**/api/projects/*/archives/*/*/turns*', (route) => {
    archiveHits.push(new URL(route.request().url()).pathname);
    return route.fulfill({ json: { ...serveTurns(scenario(), new URL(route.request().url()).searchParams), archived: true, archive_id: 'A1' } });
  });
}

const entry = (id: string, over: Record<string, any> = {}) => ({ id, eventType: 'task_complete', title: 'Task Complete', body: 'done', sessionId: sid, sessionName: 'notif', timestamp: Date.now(), ...over });
async function seedTray(page: Page, entries: any[]) {
  await page.addInitScript((e) => { if (!localStorage.getItem('webui-notification-tray')) localStorage.setItem('webui-notification-tray', JSON.stringify(e)); }, entries);
}
async function openTray(page: Page) {
  await page.getByLabel('Notification tray').first().click();
  await expect(page.locator('.tray-popover')).toBeVisible();
}
const hash = (page: Page) => new URL(page.url()).hash;
const shownTurn = async (page: Page, n: number) => {
  await expect(page.getByTestId('turn-panel')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('turn-panel')).toContainText(`Turn ${n}`);
};

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  pid = await createProject(api, 'Alpha Project');
  sid = await createSession(api, pid, 'notif-2709');
});
test.beforeEach(() => { waitingOn = null; runInfo = { session_id: sid, run: 1, runs: [], run_count: 0, truncated: false }; archiveHits.length = 0; });

test.describe('Notification links open the turn view (#2709)', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('tray: each entry opens its own turn over At a Glance, the older one although the session moved on; old entries open the latest turn', async ({ page }) => {
    await routes(page);
    await seedTray(page, [entry('a', { turn: 2, run: 1 }), entry('b', { turn: 3, run: 1, eventType: 'session_error', title: 'Session Error' }), entry('old')]);
    await page.goto('/#/');
    await openTray(page);
    await page.locator('.tray-entry').nth(0).click();
    await shownTurn(page, 2);
    expect(hash(page)).toContain(`panel=${sid}`);
    expect(hash(page)).toContain('turn=2');
    expect(hash(page)).not.toContain('nrun');
    await expect(page.locator('.tray-popover')).toHaveCount(0);
    // the desktop fly-in covers the header tray: close it, then pick the next entries (the second belongs to the same session)
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('turn-panel')).toHaveCount(0);
    await openTray(page);
    await expect(page.locator('.tray-entry')).toHaveCount(2);
    await page.locator('.tray-entry').nth(0).click();
    await shownTurn(page, 3);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('turn-panel')).toHaveCount(0);
    await openTray(page);
    await page.locator('.tray-entry').nth(0).click();
    await shownTurn(page, 4); // stored before #2709: the latest turn, no error
    expect(hash(page)).not.toContain('turn=');
    await page.keyboard.press('Escape');
    await openTray(page);
    await expect(page.locator('.tray-entry')).toHaveCount(0);
  });

  test('Portfolio keeps its scope and filter; any other page opens At a Glance', async ({ page }) => {
    await routes(page);
    await seedTray(page, [entry('a', { turn: 2, run: 1 }), entry('b', { turn: 3, run: 1 })]);
    await page.goto(`/#/portfolio?project=${pid}`);
    await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
    await page.getByTestId('portfolio-options-button').click();
    await page.getByTestId('portfolio-search-input').fill('notif');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('portfolio-scope-summary')).toContainText('flat while filtering');
    await openTray(page);
    await page.locator('.tray-entry').nth(0).click();
    await shownTurn(page, 2);
    expect(hash(page)).toContain('/portfolio');
    expect(hash(page)).toContain(`project=${pid}`);
    await expect(page.getByTestId('portfolio-scope-summary')).toContainText('flat while filtering');
    // the open turn view switches to another notification's turn in place (native click on the open tab)
    await page.evaluate((h) => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'cc-notification-click', hash: h } })), `#/?panel=${sid}&turn=3&nrun=1`);
    await shownTurn(page, 3);
    expect(hash(page)).toContain('/portfolio');
    await page.keyboard.press('Escape');

    await page.goto(`/#/session/${sid}`);
    await openTray(page);
    await page.locator('.tray-entry').nth(0).click();
    await shownTurn(page, 3);
    expect(hash(page)).toMatch(/^#\/\?/);
  });

  test('prompt: the turn that raised the request, not the latest', async ({ page }) => {
    waitingOn = 2;
    await routes(page);
    await page.goto('/#/');
    const url = await page.evaluate(async (id) => {
      const t = await import('/src/utils/notificationTarget.js');
      return t.notificationTargetUrl({ sessionId: id, ...(await t.resolveNotificationTurn('permission_prompt', id)) });
    }, sid);
    expect(url).toBe(`/#/?panel=${sid}&turn=2&nrun=1`);
  });

  test('each kind resolves its turn', async ({ page }) => {
    await routes(page);
    await page.goto('/#/');
    const turns = await page.evaluate(async (id) => {
      const t = await import('/src/utils/notificationTarget.js');
      const out: Record<string, number> = {};
      for (const k of ['permission_prompt', 'task_complete', 'session_error', 'session_restart_error', 'session_self_restart', 'minion_comm']) out[k] = (await t.resolveNotificationTurn(k, id)).turn;
      return out;
    }, sid);
    expect(turns).toEqual({ permission_prompt: 4, task_complete: 4, session_error: 4, session_restart_error: 4, session_self_restart: 4, minion_comm: 4 });
  });

  test('native: the worker shows the turn address; a click on an open tab opens the turn view, a cold start does too', async ({ page, context }) => {
    await context.grantPermissions(['notifications']);
    await routes(page);
    await page.goto('/#/portfolio');
    await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
    const shown = await page.evaluate(async (id) => {
      const m = await import('/src/composables/useNotifications.js');
      m.updateSettings({ nativeEnabled: true, trayEnabled: false });
      m.notify('task_complete', { sessionName: 'notif', sessionId: id });
      const r = await navigator.serviceWorker.ready;
      for (let i = 0; i < 40; i++) {
        const n = await r.getNotifications();
        if (n.length) return n.map((x) => x.data && x.data.url);
        await new Promise((res) => setTimeout(res, 100));
      }
      return [];
    }, sid);
    expect(shown).toEqual([`/#/?panel=${sid}&turn=4&nrun=1`]);
    // what the worker posts to the open tab
    await page.evaluate((h) => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'cc-notification-click', hash: h } })), `#/?panel=${sid}&turn=2&nrun=1`);
    await shownTurn(page, 2);
    expect(hash(page)).toContain('/portfolio');
    // app closed: the worker opens the address directly
    const cold = await page.context().newPage();
    await routes(cold);
    await cold.goto(`/#/?panel=${sid}&turn=3&nrun=1`);
    await shownTurn(cold, 3);
    expect(hash(cold)).not.toContain('nrun');
  });

  test('reset since the notification: the previous run when archived, else the latest turn; deleted session', async ({ page }) => {
    await routes(page);
    runInfo = { session_id: sid, run: 2, run_count: 1, truncated: false, runs: [{ number: 1, started_at: 1, ended_at: 2, archive_id: 'A1', available: true, reason: null, turns: 4 }] };
    await page.goto(`/#/?panel=${sid}&turn=2&nrun=1`);
    await expect(page.getByTestId('turn-panel')).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => hash(page)).toContain('run=A1');
    expect(archiveHits.length).toBeGreaterThan(0);

    runInfo = { ...runInfo, runs: [{ number: 1, started_at: 1, ended_at: 2, archive_id: null, available: false, reason: 'no_archive', turns: null }] };
    const p2 = await page.context().newPage();
    await routes(p2);
    await p2.goto(`/#/?panel=${sid}&turn=2&nrun=1`);
    await shownTurn(p2, 4);
    expect(hash(p2)).not.toContain('turn=');
    expect(hash(p2)).not.toContain('run=');

    const p3 = await page.context().newPage();
    await p3.goto('/#/?panel=does-not-exist&turn=2&nrun=1');
    await expect(p3.getByText('That session no longer exists')).toBeVisible({ timeout: 20_000 });
  });
});

const SHOTS = [{ w: 1440, h: 900 }, { w: 390, h: 844 }];
for (const theme of SHOTS_DIR ? (['light', 'dark'] as const) : []) {
  for (const vp of SHOTS) {
    for (const over of ['at-a-glance', 'portfolio']) {
      test(`evidence: turn view over ${over} ${theme} ${vp.w}`, async ({ browser }: { browser: Browser }) => {
        const context = await browser.newContext({ viewport: { width: vp.w, height: vp.h } });
        await applyThemeOnLoad(context, theme);
        const page = await context.newPage();
        await routes(page);
        await seedTray(page, [entry('a', { turn: 2, run: 1 })]);
        await page.goto(over === 'portfolio' ? `/#/portfolio?project=${pid}` : '/#/');
        if (over === 'portfolio') {
          await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
          if (vp.w >= 768) {
            await page.getByTestId('portfolio-options-button').click();
            await page.getByTestId('portfolio-search-input').fill('notif');
            await page.keyboard.press('Escape');
          }
        }
        await openTray(page);
        await page.locator('.tray-entry').first().click();
        await shownTurn(page, 2);
        await page.waitForTimeout(800); // the panel's slide-in settles
        mkdirSync(SHOTS_DIR!, { recursive: true });
        await page.screenshot({ path: `${SHOTS_DIR}/turn-view-over-${over}-${theme}-${vp.w}.png` });
        await context.close();
      });
    }
  }
}
