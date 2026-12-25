import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, currentTheme, type Theme } from './helpers/contrast';
import { SCENARIOS, serveTurns } from './helpers/turnsFixture';

/**
 * Issue #2538: the non-blocking turn panel (fly-in) and the split view.
 * Real Backend (mock SDK) supplies projects and sessions; sessions and turns are fulfilled in the browser (helpers/turnsFixture.ts).
 *   E2E_SHOTS_DIR  write frames (4 themes: 1440x900 fly-in with a second session selected, split default, split wide, toggle states;
 *                  1920x1080 split; 390 phone)
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const MODE_KEY = 'webui-portfolio-panel-mode';
const WIDTH_KEY = 'webui-portfolio-panel-w';
const D = { width: 1440, height: 900 };
const H = 3600_000;
const A = 'docs-rewrite';
const B = 'nightly-report';
const ids: Record<string, string> = {};
const idToName: Record<string, string> = {};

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
  for (const n of [A, B]) { ids[n] = await createSession(api, pid, n); idToName[ids[n]] = n; }
});

async function open(browser: Browser, theme: Theme, viewport = D, seed: Record<string, string> = {}) {
  const context = await browser.newContext({ viewport });
  await applyThemeOnLoad(context, theme);
  await context.addInitScript((kv) => { if (!sessionStorage.getItem('seeded')) { for (const [k, v] of Object.entries(kv as Record<string, string>)) localStorage.setItem(k, v); sessionStorage.setItem('seeded', '1'); } }, seed);
  const page = await context.newPage();
  await routes(page);
  await page.goto('/#/portfolio');
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[data-testid=portfolio-session-row]')).toHaveCount(2, { timeout: 20_000 });
  return { context, page };
}
const row = (p: Page, name: string) => p.locator('[data-testid=portfolio-session-row]', { has: p.locator(`.pf-name:text-is("${name}")`) });
const panel = (p: Page) => p.getByTestId('turn-panel');
const root = (p: Page) => p.getByTestId('turn-panel-root');
const toggle = (p: Page) => p.getByTestId('turn-layout-toggle');
const timelineW = async (p: Page) => Math.round((await p.getByTestId('portfolio-timeline').boundingBox())!.width);
/** Click the visible part of a row (its centre can lie under a fly-in panel). */
const pick = (p: Page, name: string) => row(p, name).click({ position: { x: 90, y: 12 } });
const panelBox = async (p: Page) => (await panel(p).boundingBox())!;
async function settled(page: Page, name: string) {
  await expect(panel(page)).toBeVisible();
  await expect(page.getByTestId('turn-name')).toHaveText(name);
  await expect(panel(page)).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
  await page.waitForTimeout(250);
}
async function headCrop(page: Page) {
  const b = (await panel(page).boundingBox())!;
  return { x: b.x, y: b.y, width: b.width, height: 60 };
}
async function shot(page: Page, theme: Theme, name: string, clip?: { x: number; y: number; width: number; height: number }) {
  expect(await currentTheme(page)).toBe(theme);
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, `${theme}__${name}.png`), clip });
}

test('fly-in is non-blocking: no backdrop, nothing inert, a row click switches the session in place', async ({ browser }) => {
  const { context, page } = await open(browser, 'light');
  await pick(page, A);
  await settled(page, A);
  await expect(page.getByTestId('turn-scrim')).toHaveCount(0);
  await expect(panel(page)).toHaveAttribute('role', 'dialog');
  await expect(panel(page)).toHaveAttribute('aria-modal', 'false');
  expect(await page.locator('[inert]').count()).toBe(0);
  await panel(page).evaluate((el) => el.setAttribute('data-marker', 'same'));
  await pick(page, B);
  await settled(page, B);
  await expect(panel(page)).toHaveAttribute('data-marker', 'same'); // switched in place, not reopened
  await expect(page).toHaveURL(new RegExp(`panel=${ids[B]}`));
  await expect(row(page, B)).toHaveAttribute('data-turn-open', 'true');
  await expect(row(page, A)).not.toHaveAttribute('data-turn-open', 'true');
  await expect(page.getByTestId('turn-live')).toContainText(`${B}: turn`);
  await pick(page, B); // the shown session again: nothing happens
  await expect(page.getByTestId('turn-name')).toHaveText(B);
  await context.close();
});

test('drafts stay per session while switching; Esc closes and focus returns to the row', async ({ browser }) => {
  const { context, page } = await open(browser, 'light');
  await pick(page, A);
  await settled(page, A);
  await page.getByTestId('turn-reply-bar').click();
  await page.getByTestId('turn-reply-input').fill('draft for A');
  await pick(page, B);
  await settled(page, B);
  await page.getByTestId('turn-reply-bar').click();
  await expect(page.getByTestId('turn-reply-input')).toHaveValue('');
  await page.getByTestId('turn-reply-input').fill('draft for B');
  await pick(page, A);
  await settled(page, A);
  await page.getByTestId('turn-reply-bar').click();
  await expect(page.getByTestId('turn-reply-input')).toHaveValue('draft for A');
  await page.keyboard.press('Escape'); // collapses the composer first
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await expect(row(page, A)).toBeFocused();
  await context.close();
});

test('the timeline stays live: a row menu opens over the panel and Esc closes it before the panel; select mode toggles instead of switching', async ({ browser }) => {
  const { context, page } = await open(browser, 'light');
  await pick(page, A);
  await settled(page, A);
  await row(page, B).getByTestId('portfolio-menu-button').click();
  await expect(page.getByRole('menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(panel(page)).toBeVisible();
  await row(page, A).getByTestId('portfolio-menu-button').click();
  await page.getByTestId('portfolio-menu-item-select').click();
  await pick(page, B);
  await expect(row(page, B)).toHaveAttribute('data-selected', 'true');
  await expect(page.getByTestId('turn-name')).toHaveText(A);
  await context.close();
});

test('split view: the toggle docks the panel, the timeline narrows, the choice persists across reload, Esc and close work', async ({ browser }) => {
  const { context, page } = await open(browser, 'light');
  const full = await timelineW(page);
  await pick(page, A);
  await settled(page, A);
  await expect(toggle(page)).toHaveAttribute('aria-pressed', 'false');
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(root(page)).toHaveAttribute('data-mode', 'split');
  await expect(panel(page)).toHaveAttribute('role', 'complementary');
  expect(await page.evaluate((k) => localStorage.getItem(k), MODE_KEY)).toBe('split');
  const pb = await panelBox(page);
  expect(Math.round(pb.width)).toBe(480); // no stored width: the split view opens at 1/3 of the viewport
  await expect.poll(() => timelineW(page)).toBeLessThanOrEqual(full - 460);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  // the sticky Session column is still the first column of the narrowed grid and the rows are clickable beside the panel
  await pick(page, B);
  await settled(page, B);
  await expect(root(page)).toHaveAttribute('data-mode', 'split');
  await page.reload();
  await expect(page.getByTestId('portfolio-rows')).toBeVisible();
  await settled(page, B);
  await expect(root(page)).toHaveAttribute('data-mode', 'split');
  await expect(toggle(page)).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await expect.poll(() => timelineW(page)).toBe(full); // the page has its width back
  await pick(page, A);
  await settled(page, A);
  await page.getByTestId('turn-close').click();
  await expect(panel(page)).toHaveCount(0);
  await context.close();
});

test('split view is resized with the #2535 handle; the timeline keeps at least 640 px (1440 - 640 = 800 max)', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', D, { [MODE_KEY]: 'split' });
  await pick(page, A);
  await settled(page, A);
  const h = page.getByTestId('turn-resizer');
  await expect(h).toHaveAttribute('aria-valuemax', '800');
  await h.focus();
  await page.keyboard.press('Home');
  await expect(h).toHaveAttribute('aria-valuenow', '480');
  await expect.poll(async () => Math.round((await panelBox(page)).width)).toBe(480);
  const wide = await timelineW(page);
  await page.keyboard.press('End');
  await expect.poll(async () => Math.round((await panelBox(page)).width)).toBe(800);
  expect(await timelineW(page)).toBeLessThan(wide - 250);
  expect(await timelineW(page)).toBeGreaterThanOrEqual(640 - 1);
  const b = (await h.boundingBox())!;
  await page.mouse.move(b.x + 3, b.y + 100);
  await page.mouse.down();
  await page.mouse.move(b.x + 203, b.y + 100, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => Math.round((await panelBox(page)).width)).toBe(600);
  await expect(panel(page)).toBeVisible();
  await context.close();
});

test('narrow window: the toggle is disabled with its reason and the panel stays modal', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', { width: 1000, height: 800 }, { [MODE_KEY]: 'split' });
  await pick(page, A);
  await settled(page, A);
  await expect(root(page)).toHaveAttribute('data-mode', 'modal');
  await expect(page.getByTestId('turn-scrim')).toBeVisible();
  await expect(panel(page)).toHaveAttribute('aria-modal', 'true');
  await expect(toggle(page)).toHaveAttribute('aria-disabled', 'true');
  await expect(toggle(page)).toHaveAttribute('title', /1100/);
  await toggle(page).click({ force: true }); // aria-disabled: the click does nothing
  await expect(root(page)).toHaveAttribute('data-mode', 'modal');
  await page.setViewportSize({ width: 1400, height: 800 }); // growing past the threshold applies the stored choice at once
  await expect(root(page)).toHaveAttribute('data-mode', 'split');
  await expect(page.getByTestId('turn-scrim')).toHaveCount(0);
  await context.close();
});

test('phone: no toggle, modal full-screen behaviour unchanged', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', { width: 390, height: 844 });
  await pick(page, A);
  await settled(page, A);
  await expect(toggle(page)).toHaveCount(0);
  await expect(page.getByTestId('turn-scrim')).toBeAttached();
  await expect(panel(page)).toHaveAttribute('aria-modal', 'true');
  expect(Math.round((await panelBox(page)).width)).toBe(390);
  await context.close();
});

if (SHOTS_DIR) {
  for (const theme of THEMES) {
    test(`frames: ${theme}`, async ({ browser }) => {
      test.setTimeout(180_000);
      {
        const { context, page } = await open(browser, theme);
        await pick(page, A); await settled(page, A);
        await pick(page, B); await settled(page, B);
        await shot(page, theme, '1440-flyin-second-selected');
        await shot(page, theme, 'toggle-off', await headCrop(page));
        await toggle(page).click();
        await page.waitForTimeout(200);
        await shot(page, theme, '1440-split-default');
        await shot(page, theme, 'toggle-on', await headCrop(page));
        await context.close();
      }
      {
        const { context, page } = await open(browser, theme, D, { [MODE_KEY]: 'split', [WIDTH_KEY]: '0.6667' });
        await pick(page, A); await settled(page, A);
        await shot(page, theme, '1440-split-wide');
        await context.close();
      }
      {
        const { context, page } = await open(browser, theme, { width: 1920, height: 1080 }, { [MODE_KEY]: 'split' });
        await pick(page, A); await settled(page, A);
        await shot(page, theme, '1920-split');
        await context.close();
      }
      {
        const { context, page } = await open(browser, theme, { width: 1920, height: 1080 });
        await pick(page, A); await settled(page, A);
        await pick(page, B); await settled(page, B);
        await shot(page, theme, '1920-flyin-second-selected');
        await context.close();
      }
      {
        const { context, page } = await open(browser, theme, { width: 1000, height: 800 });
        await pick(page, A); await settled(page, A);
        await shot(page, theme, 'toggle-disabled', await headCrop(page));
        await context.close();
      }
      {
        const { context, page } = await open(browser, theme, { width: 390, height: 844 });
        await pick(page, A); await settled(page, A);
        await shot(page, theme, '390-phone');
        await context.close();
      }
    });
  }
}
