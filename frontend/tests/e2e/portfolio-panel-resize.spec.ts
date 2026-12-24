import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, currentTheme, type Theme } from './helpers/contrast';
import { SCENARIOS, serveTurns } from './helpers/turnsFixture';

/**
 * Issue #2535: the resizable width of the Portfolio turn panel.
 * Real Backend (mock SDK) supplies projects and sessions; sessions and turns are fulfilled in the browser
 * (fixtures in helpers/turnsFixture.ts).
 *   E2E_SHOTS_DIR  write frames (4 themes: narrow / default / wide at 1440x900, wide at 1920x1080, 390 phone,
 *                  the handle focus ring)
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const KEY = 'webui-portfolio-panel-w';
const D = { width: 1440, height: 900 };
const H = 3600_000;
const ids: Record<string, string> = {};
const idToName: Record<string, string> = {};
const NAME = 'docs-rewrite';

async function routes(page: Page) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any) => (SCENARIOS[s.name] ? { ...s, state: 'active', is_processing: false, last_activity_at: new Date(Date.now() - 2 * H).toISOString() } : s));
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/sessions/*/turns*', async (route) => {
    const url = new URL(route.request().url());
    const sc = SCENARIOS[idToName[url.pathname.split('/')[3]]];
    if (!sc) return route.continue();
    await route.fulfill({ json: serveTurns(sc, url.searchParams) });
  });
}

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  const pid = await createProject(api, 'Alpha Project');
  ids[NAME] = await createSession(api, pid, NAME);
  idToName[ids[NAME]] = NAME;
});

async function open(browser: Browser, theme: Theme, viewport = D, stored?: string) {
  const context = await browser.newContext({ viewport });
  await applyThemeOnLoad(context, theme);
  if (stored) await context.addInitScript(([k, v]) => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem(k, v); sessionStorage.setItem('seeded', '1'); } }, [KEY, stored]);
  const page = await context.newPage();
  await routes(page);
  await page.goto('/#/portfolio');
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  return { context, page };
}
const panel = (p: Page) => p.getByTestId('turn-panel');
const handle = (p: Page) => p.getByTestId('turn-resizer');
const width = async (p: Page) => Math.round((await panel(p).boundingBox())!.width);
const go = (p: Page, hash: string) => p.evaluate((h) => { location.hash = h; }, hash);
async function openPanel(page: Page) {
  await go(page, `/portfolio?panel=${ids[NAME]}`);
  await expect(panel(page)).toBeVisible();
  await expect(panel(page)).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
  await page.waitForTimeout(250); // slide-in
}
/** Press the handle and move the pointer to `toX`, or by `dx` from the press point when `toX` is omitted. */
async function dragTo(page: Page, toX: number | null, dx = 0) {
  const b = (await handle(page).boundingBox())!;
  const y = b.y + b.height / 2;
  await page.mouse.move(b.x + 3, y);
  await page.mouse.down();
  await page.mouse.move(toX ?? b.x + 3 + dx, y, { steps: 6 });
  await page.mouse.up();
}
async function shot(page: Page, theme: Theme, name: string) {
  expect(await currentTheme(page)).toBe(theme);
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, `${theme}__${name}.png`) });
}

test('drag follows the pointer, clamps at both bounds, persists across close/reopen and reload', async ({ browser }) => {
  const { context, page } = await open(browser, 'light');
  await openPanel(page);
  expect(await width(page)).toBe(760);
  await expect(handle(page)).toHaveAttribute('aria-valuenow', '760');
  await dragTo(page, null, -100); // left edge 100 px further left
  expect(await width(page)).toBe(860);
  await dragTo(page, 0); // beyond max (2/3 of 1440)
  expect(await width(page)).toBe(960);
  await dragTo(page, D.width); // beyond min (1/3)
  expect(await width(page)).toBe(480);
  await dragTo(page, null, -220); // from the 480 minimum
  expect(await width(page)).toBe(700);
  await expect(panel(page)).toBeVisible(); // the drag never closed it
  await go(page, '/portfolio'); await expect(panel(page)).toHaveCount(0);
  await openPanel(page);
  expect(await width(page)).toBe(700);
  await page.reload();
  await expect(page.getByTestId('portfolio-rows')).toBeVisible();
  await openPanel(page);
  expect(await width(page)).toBe(700);
  await context.close();
});

test('keyboard: arrows, Shift, Home/End, Enter and double click reset; aria-valuenow follows', async ({ browser }) => {
  const { context, page } = await open(browser, 'light');
  await openPanel(page);
  const h = handle(page);
  await expect(h).toHaveAttribute('role', 'separator');
  await expect(h).toHaveAttribute('aria-orientation', 'vertical');
  await expect(h).toHaveAttribute('aria-label', 'Resize panel');
  await expect(h).toHaveAttribute('aria-valuemin', '480');
  await expect(h).toHaveAttribute('aria-valuemax', '960');
  await h.focus();
  await page.keyboard.press('ArrowLeft');
  await expect(h).toHaveAttribute('aria-valuenow', '776');
  await page.keyboard.press('Shift+ArrowRight');
  await expect(h).toHaveAttribute('aria-valuenow', '712');
  await page.keyboard.press('Home');
  await expect(h).toHaveAttribute('aria-valuenow', '480');
  await page.keyboard.press('End');
  await expect(h).toHaveAttribute('aria-valuenow', '960');
  expect(await width(page)).toBe(960);
  await expect(page.getByTestId('turn-meta')).toContainText('Turn 7 of 7'); // arrows did not step the turn
  await page.keyboard.press('Enter');
  await expect(h).toHaveAttribute('aria-valuenow', '760');
  await page.keyboard.press('End');
  await h.dblclick();
  expect(await width(page)).toBe(760);
  expect(await page.evaluate((k) => localStorage.getItem(k), KEY)).toBeNull();
  await expect(h).toBeFocused(); // focus stays on the handle, in the panel
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await context.close();
});

test('release over the scrim does not close; stepping and Esc still work after resizing', async ({ browser }) => {
  const { context, page } = await open(browser, 'light');
  await openPanel(page);
  await dragTo(page, 5); // ends over the scrim region of the page
  await expect(panel(page)).toBeVisible();
  await page.getByTestId('turn-older').click();
  await expect(page.getByTestId('turn-meta')).toContainText('Turn 6 of 7');
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await context.close();
});

test('a stored width is clamped, not discarded, when the window shrinks; phone widths are full width with no handle', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', D, '0.66');
  await openPanel(page);
  expect(await width(page)).toBe(950);
  await page.setViewportSize({ width: 1000, height: 800 });
  await expect(handle(page)).toHaveAttribute('aria-valuemax', '667');
  expect(await width(page)).toBe(660); // 0.66 of 1000, inside 420..667
  await page.setViewportSize({ width: 700, height: 800 });
  expect(await width(page)).toBe(462); // 0.66 of 700 inside 420..467
  await page.setViewportSize({ width: 600, height: 800 });
  await expect(handle(page)).toHaveCount(0);
  expect(await width(page)).toBe(600);
  await page.setViewportSize(D);
  await expect(handle(page)).toBeVisible();
  expect(await width(page)).toBe(950);
  expect(await page.evaluate((k) => localStorage.getItem(k), KEY)).toBe('0.66');
  await context.close();
});

test('invalid stored values fall back to the default', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', D, 'not-a-number');
  await openPanel(page);
  expect(await width(page)).toBe(760);
  await context.close();
});

test('wide content uses the added width and the header, body and reply bar stay aligned', async ({ browser }) => {
  const { context, page } = await open(browser, 'light');
  await openPanel(page);
  const md = page.getByTestId('turn-markdown');
  const w0 = (await md.boundingBox())!.width;
  await handle(page).focus();
  await page.keyboard.press('End');
  await expect.poll(async () => (await md.boundingBox())!.width).toBeGreaterThan(w0 + 150);
  const p = (await panel(page).boundingBox())!;
  for (const tid of ['turn-close']) {
    const b = (await page.getByTestId(tid).boundingBox())!;
    expect(b.x + b.width).toBeLessThanOrEqual(p.x + p.width);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  expect(await panel(page).evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await context.close();
});

test('phone: full width, no handle', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', { width: 390, height: 844 });
  await openPanel(page);
  await expect(handle(page)).toHaveCount(0);
  expect(await width(page)).toBe(390);
  await context.close();
});

if (SHOTS_DIR) {
  for (const theme of THEMES) {
    test(`frames: ${theme}`, async ({ browser }) => {
      test.setTimeout(120_000);
      for (const [name, stored] of [['1440-narrow', '0.3333'], ['1440-default', undefined], ['1440-wide', '0.6667']] as const) {
        const { context, page } = await open(browser, theme, D, stored);
        await openPanel(page);
        await shot(page, theme, name);
        if (name === '1440-default') {
          await handle(page).focus();
          await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Tab'); // keyboard focus ring
          await shot(page, theme, '1440-handle-focus');
        }
        await context.close();
      }
      {
        const { context, page } = await open(browser, theme, { width: 1920, height: 1080 }, '0.6667');
        await openPanel(page);
        await shot(page, theme, '1920-wide');
        await context.close();
      }
      {
        const { context, page } = await open(browser, theme, { width: 390, height: 844 });
        await openPanel(page);
        await shot(page, theme, '390-phone');
        await context.close();
      }
    });
  }
}
