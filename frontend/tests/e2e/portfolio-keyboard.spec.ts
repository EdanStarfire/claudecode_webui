import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, currentTheme, type Theme } from './helpers/contrast';

/**
 * Issue #2487 (Portfolio P14, PR-3): the treegrid keyboard model, keyboard only.
 *
 * Real Backend (mock SDK) supplies projects and sessions; GET /api/sessions is rewritten in the browser so a
 * parent / children hierarchy and a 500-row fleet exist. Optional environment:
 *   E2E_SHOTS_DIR  write the focus-ring frames (4 themes x 1440x900 / 390x844 / 360x740)
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [
  { name: '1440x900', size: { width: 1440, height: 900 } },
  { name: '390x844', size: { width: 390, height: 844 } },
  { name: '360x740', size: { width: 360, height: 740 } },
];
const DESKTOP = VIEWPORTS[0].size;
const ids: Record<string, string> = {};
const BIG = Number(process.env.E2E_KEYBOARD_ROWS ?? 500);

const NAMES = ['lead', 'kid-a', 'kid-b', 'solo-1', 'solo-2'];

async function rewrite(page: Page, big = false) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    if (big) {
      const proto = body.sessions[0];
      body.sessions = Array.from({ length: BIG }, (_, i) => ({ ...proto, session_id: `big-${i}`, name: `big-${String(i).padStart(4, '0')}`, order: i }));
    } else {
      body.sessions = body.sessions.map((s: any) => (['kid-a', 'kid-b'].includes(s.name) ? { ...s, parent_overseer_id: ids.lead } : s));
    }
    await route.fulfill({ response: res, json: body });
  });
}

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  const pid = await createProject(api, 'Alpha Project');
  for (const n of NAMES) ids[n] = await createSession(api, pid, n);
});

async function open(browser: Browser, theme: Theme, viewport: { width: number; height: number }, big = false) {
  const context = await browser.newContext({ viewport });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await rewrite(page, big);
  await page.goto('/#/portfolio');
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[data-testid=portfolio-session-row]')).toHaveCount(big ? BIG : NAMES.length, { timeout: 30_000 });
  return { context, page };
}

const sess = (p: Page, name: string) => p.locator('[data-testid=portfolio-session-row]', { has: p.locator(`.pf-name:text-is("${name}")`) });
const stops = (p: Page) => p.locator('[data-pf-row][tabindex="0"]');
const activeName = (p: Page) => p.evaluate(() => (document.activeElement as HTMLElement | null)?.querySelector('.pf-name, .pf-group-name')?.textContent?.trim() ?? null);

test.describe('Portfolio treegrid keyboard (#2487)', () => {
  test('Tab lands on exactly one row; arrows, Home, End, PageDown; Left / Right on the hierarchy', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    await expect(stops(page)).toHaveCount(1);
    // header axis is a Tab stop outside the roving set; the next Tab stop is the single active row
    await page.getByRole('group', { name: /^Timeline/ }).focus();
    await page.keyboard.press('Tab');
    const first = page.locator('[data-pf-row]').first();
    await expect(first).toBeFocused();
    await page.keyboard.press('ArrowDown');
    expect(await activeName(page)).toBe('lead');
    await expect(stops(page)).toHaveCount(1);
    await expect(sess(page, 'lead')).toHaveAttribute('tabindex', '0');
    await page.keyboard.press('ArrowRight'); // expanded parent -> first child
    expect(await activeName(page)).toBe('kid-a');
    await page.keyboard.press('ArrowLeft'); // child -> parent
    expect(await activeName(page)).toBe('lead');
    await page.keyboard.press('ArrowLeft'); // expanded parent collapses
    await expect(sess(page, 'lead')).toHaveAttribute('aria-expanded', 'false');
    await expect(sess(page, 'kid-a')).toHaveCount(0);
    await page.keyboard.press('ArrowRight'); // collapsed parent expands
    await expect(sess(page, 'kid-a')).toBeVisible();
    await page.keyboard.press('End');
    expect(await activeName(page)).toBe('solo-2');
    await page.keyboard.press('Home');
    await expect(first).toBeFocused();
    await page.keyboard.press('PageDown');
    await expect(first).not.toBeFocused();
    // Tab leaves the grid through the active row's own controls, then out (never through the other rows)
    await page.keyboard.press('Home');
    await page.keyboard.press('Tab');
    await expect(first.getByTestId('portfolio-caret')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(first.getByTestId('portfolio-menu-button')).toBeFocused();
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => !!document.activeElement?.closest('[data-pf-row]'))).toBe(false);
    await context.close();
  });

  test('Shift+F10 menu then Esc returns to the row; Show last turn then Esc returns to the same row', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    const solo = sess(page, 'solo-1');
    await solo.focus();
    await page.keyboard.press('Shift+F10');
    await expect(page.getByTestId('portfolio-menu')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('portfolio-menu')).toHaveCount(0);
    await expect(solo.getByTestId('portfolio-menu-button')).toBeFocused();
    await solo.focus();
    await page.keyboard.press('Shift+F10');
    await page.getByTestId('portfolio-menu-item-show-turn').click();
    await expect(page.getByTestId('turn-panel')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('turn-panel')).toHaveCount(0);
    // focus returns to the invoking control INSIDE the same row, which stays the one roving stop
    await expect(solo.getByTestId('portfolio-menu-button')).toBeFocused();
    await expect(stops(page)).toHaveCount(1);
    await expect(solo).toHaveAttribute('tabindex', '0');
    await context.close();
  });

  test('filter and clear keep one stop; select mode Space toggles; a live update keeps focus', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    const solo = sess(page, 'solo-2');
    await solo.focus();
    // filter: the row is gone -> one stop remains and focus is not stolen from the search field
    await page.getByTestId('portfolio-options-button').click();
    const input = page.getByTestId('portfolio-search-input');
    await input.fill('kid-b');
    await expect(sess(page, 'solo-2')).toHaveCount(0);
    await expect(stops(page)).toHaveCount(1);
    await expect(input).toBeFocused();
    await input.fill('');
    await expect(sess(page, 'solo-2')).toBeVisible();
    await expect(stops(page)).toHaveCount(1);
    await page.keyboard.press('Escape');
    // select mode: Space toggles the focused row
    const row = sess(page, 'solo-1');
    await row.focus();
    await page.keyboard.press('Shift+F10');
    await page.getByTestId('portfolio-menu-item-select').click();
    // "Select" from the menu selects that row; Space on the focused row toggles it off and on
    await expect(row).toHaveAttribute('aria-selected', 'true');
    await row.focus();
    await expect(row.getByTestId('portfolio-row-check')).toHaveAttribute('tabindex', '0');
    await page.keyboard.press('Space');
    await expect(row).toHaveAttribute('aria-selected', 'false');
    await page.keyboard.press('Space');
    await expect(row).toHaveAttribute('aria-selected', 'true');
    await page.getByTestId('portfolio-selection-done').click();
    // live update: a new session arrives through the poll stream, focus stays on its row
    await row.focus();
    const api = await getApi();
    const sid = await createSession(api, (await (await api.get('/api/projects')).json()).projects[0].project_id, 'late-arrival');
    await expect(sess(page, 'late-arrival')).toBeVisible({ timeout: 15_000 });
    await expect(row).toBeFocused();
    await expect(stops(page)).toHaveCount(1);
    await api.delete(`/api/sessions/${sid}`);
    await context.close();
  });

  test(`${BIG}-row fleet: Home / End / PageDown timing recorded`, async ({ browser }) => {
    test.setTimeout(120_000);
    const { context, page } = await open(browser, 'light', DESKTOP, true);
    await page.locator('[data-pf-row]').first().focus();
    const measure = (key: string) => page.evaluate(async (k) => {
      const grid = document.querySelector('[data-testid=portfolio-rows]') as HTMLElement;
      const before = document.activeElement;
      const t0 = performance.now();
      (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return { ms: performance.now() - t0, moved: document.activeElement !== before, rows: grid.querySelectorAll('[data-pf-row]').length };
    }, key);
    const end = await measure('End');
    const home = await measure('Home');
    const pd = await measure('PageDown');
    console.log(`keyboard ${BIG} rows: End ${end.ms.toFixed(0)} ms, Home ${home.ms.toFixed(0)} ms, PageDown ${pd.ms.toFixed(0)} ms (load ${(await import('node:fs')).readFileSync('/proc/loadavg', 'utf8').split(' ')[0]})`);
    expect(end.moved && home.moved && pd.moved).toBe(true);
    expect(await activeName(page)).not.toBeNull();
    await expect(stops(page)).toHaveCount(1);
    await context.close();
  });
});

const THEME_SET: readonly Theme[] = SHOTS_DIR ? THEMES : [];
for (const theme of THEME_SET) {
  for (const vp of VIEWPORTS) {
    test(`focus ring on the active row: ${theme} ${vp.name}`, async ({ browser }) => {
      const { context, page } = await open(browser, theme, vp.size);
      await page.getByRole('group', { name: /^Timeline/ }).focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('ArrowDown');
      await expect(page.locator('[data-pf-row]:focus')).toHaveCount(1);
      expect(await currentTheme(page)).toBe(theme);
      mkdirSync(SHOTS_DIR!, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS_DIR!, `${theme}__${vp.name}__focus-ring.png`) });
      await context.close();
    });
  }
}
