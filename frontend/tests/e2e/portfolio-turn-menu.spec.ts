import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, startSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, currentTheme, type Theme } from './helpers/contrast';
import { SCENARIOS, serveTurns } from './helpers/turnsFixture';

/**
 * Issue #2485: the session actions menu and the permission mode picker of the turn panel header.
 *
 * Real Backend with the MOCK SDK. GET /api/sessions is rewritten in the browser only to reach display states
 * (paused / stopped) the mock SDK cannot hold still; GET .../turns comes from the P11 fixtures. The permission
 * mode change and the Manage modal are real. Single Stop has no confirmation bar (as in the row menu): its
 * terminate call is fulfilled in the browser so the shared session keeps running for the next frames.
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

const ROLES: Record<string, { fixture: string; start: boolean; override: Record<string, unknown> }> = {
  'idle-one': { fixture: 'single_turn', start: true, override: { state: 'active', is_processing: false } },
  'paused-one': { fixture: 'tool_use', start: true, override: { state: 'paused', is_processing: false } },
  'stopped-one': { fixture: 'raw', start: false, override: { state: 'terminated', is_processing: false } },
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
const menu = (p: Page) => p.getByTestId('portfolio-menu');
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
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, `${theme}__${vp}__${state}.png`) });
}
const inViewport = (page: Page, testid: string) => page.evaluate((t) => {
  const r = (document.querySelector(`[data-testid="${t}"]`) as HTMLElement).getBoundingClientRect();
  return r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight;
}, testid);

for (const theme of THEME_SET) {
  for (const vp of VP_SET) {
    test(`session menu and mode picker: ${theme} ${vp.name}`, async ({ browser }) => {
      test.setTimeout(180_000);
      const { context, page } = await open(browser, theme, vp.size);
      const k = (s: string) => `${s}`;

      // header: quiet menu button (the chrome icon-button size, issue #2549: 28 px; the 44 px touch target is a ::before on a coarse pointer), mode chip
      await openPanel(page, 'idle-one');
      const btn = page.getByTestId('turn-menu');
      const box = (await btn.boundingBox())!;
      expect(Math.round(box.width)).toBe(28);
      expect(Math.round(box.height)).toBe(28);
      await expect(page.getByTestId('turn-mode')).not.toContainText('Mode:');
      await expect(page.getByTestId('turn-mode')).toHaveAttribute('aria-label', /^Permission mode: .+\. Change$/);
      await shot(page, theme, vp.name, k('01-header'));

      // menu: above the panel, no Show last turn / Select, Open session stays
      await btn.click();
      await expect(menu(page)).toBeVisible();
      await expect(page.getByTestId('portfolio-menu-item-open')).toBeVisible();
      await expect(page.getByTestId('portfolio-menu-item-show-turn')).toHaveCount(0);
      await expect(page.getByTestId('portfolio-menu-item-select')).toHaveCount(0);
      const top = await page.evaluate(() => { const r = document.querySelector('.pf-menu')!.getBoundingClientRect(); const e = document.elementFromPoint(r.left + 8, r.top + 8); return !!e?.closest('.pf-menu'); });
      expect(top).toBe(true);
      await shot(page, theme, vp.name, '02-menu-idle');

      // Esc order: menu, then the panel
      await page.keyboard.press('Escape');
      await expect(menu(page)).toHaveCount(0);
      await expect(panel(page)).toBeVisible();
      await expect(btn).toBeFocused();

      // mode picker from the menu item: radio items, current checked; change posts the mode and the chip follows
      await btn.click();
      await page.getByTestId('portfolio-menu-item-permission-mode').click();
      await expect(page.locator('[role=menuitemradio]')).toHaveCount(6);
      await expect(page.locator('[role=menuitemradio][aria-checked=true]')).toHaveCount(1);
      await shot(page, theme, vp.name, '03-mode-picker');
      const posted = page.waitForRequest((r) => r.url().endsWith(`/api/sessions/${ids['idle-one']}/permission-mode`) && r.method() === 'POST');
      await page.getByTestId('portfolio-menu-item-mode:plan').click();
      expect(JSON.parse((await posted).postData() || '{}')).toEqual({ mode: 'plan' });
      await expect(page.getByTestId('turn-mode')).toContainText('Plan');
      await expect(panel(page)).toBeVisible();
      await shot(page, theme, vp.name, '04-mode-changed');
      await page.getByTestId('turn-mode').click();
      await page.getByTestId('portfolio-menu-item-mode:default').click();
      await expect(page.getByTestId('turn-mode')).toContainText('Manual');

      // Manage modal over the panel; closing returns to the panel with its URL
      await btn.click();
      await page.getByTestId('portfolio-menu-item-manage').click();
      await expect(page.locator('.modal.show')).toBeVisible();
      await expect(panel(page)).toBeVisible();
      await shot(page, theme, vp.name, '05-manage-over-panel');
      await page.waitForTimeout(500); // Bootstrap's fade, so its own Esc handler is armed
      await page.keyboard.press('Escape');
      await expect(page.locator('.modal.show')).toHaveCount(0);
      await expect(panel(page)).toBeVisible();
      expect(page.url()).toContain(`panel=${ids['idle-one']}`);

      // Stop: no confirmation bar, result toast, nothing covers the panel controls
      await page.route('**/api/sessions/*/terminate', (route) => route.fulfill({ json: { success: true } }));
      await btn.click();
      await shot(page, theme, vp.name, '06-menu-stop');
      await page.getByTestId('portfolio-menu-item-stop').click();
      await expect(page.getByText(/^Stopped \S+/)).toBeVisible();
      expect(await inViewport(page, 'turn-close')).toBe(true);
      await expect(page.getByTestId('portfolio-confirm')).toHaveCount(0);
      await shot(page, theme, vp.name, '07-stop-toast');
      await page.unroute('**/api/sessions/*/terminate');
      await closePanel(page);

      // menus for other states
      await openPanel(page, 'paused-one');
      await page.getByTestId('turn-menu').click();
      await shot(page, theme, vp.name, '08-menu-paused');
      await page.keyboard.press('Escape');
      await closePanel(page);
      await openPanel(page, 'stopped-one');
      await page.getByTestId('turn-menu').click();
      await expect(page.getByTestId('portfolio-menu-item-start')).toBeVisible();
      await shot(page, theme, vp.name, '09-menu-stopped');
      await page.getByTestId('portfolio-menu-item-permission-mode').click();
      await shot(page, theme, vp.name, '10-mode-picker-stopped');
      await page.keyboard.press('Escape');
      await closePanel(page);
      await context.close();
    });
  }
}
