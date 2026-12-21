import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, currentTheme, type Theme } from './helpers/contrast';

/**
 * Issue #2437 (Portfolio P4.5, Part B): history-rebuild indicator.
 *
 * The real Backend supplies projects and sessions; GET /api/portfolio/stints and
 * GET /api/portfolio/history-rebuild are route-mocked (A7 contract) so a rebuild can run, advance
 * its generation and go idle. Optional: E2E_SHOTS_DIR writes evidence frames (<theme>__<vp>__<state>__top|bottom.png).
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [
  { name: '1440x900', size: { width: 1440, height: 900 } },
  { name: '390x844', size: { width: 390, height: 844 } },
  { name: '360x740', size: { width: 360, height: 740 } },
];
const H = 3600;
const ids: Record<string, string> = {};
const names = ['hr-one', 'hr-two', 'hr-three'];
const MANY = Array.from({ length: 60 }, (_, i) => ({
  session_id: `hr-synthetic-${i}`, name: `zzz-hr-${String(i).padStart(3, '0')}`, project_id: '', state: 'active',
  is_processing: false, order: 100 + i, last_activity_at: new Date(Date.now() - (i + 1) * 60_000).toISOString(),
}));

type Rebuild = Record<string, unknown> | undefined;
let rebuild: Rebuild;
let mode: 'ok' | '413' = 'ok';
let stintRequests = 0;
let lightRequests = 0;

const running = (done: number, generation: number, extra: Record<string, unknown> = {}) =>
  ({ state: 'running', sessions_total: 12, sessions_done: done, sessions_unrebuildable: 0, generation, ...extra });
const IDLE = { state: 'idle', sessions_total: 12, sessions_done: 12, sessions_unrebuildable: 0, generation: 9 };

function fixture() {
  const t = Date.now() / 1000;
  return {
    server_time: t, since: t - 17 * 86400, until: t,
    limits: { max_window_days: 90, max_sessions: 1000, max_rows: 100000, max_stints: 20000 },
    ...(rebuild ? { history_rebuild: rebuild } : {}),
    sessions: names.map((n, i) => ({
      session_id: ids[n], project_id: ids.alpha, created_at: t - 12 * 86400, first_seen_at: t - 12 * 86400,
      has_lifecycle_rows: true, last_activity_at: t, current_state: 'active', current_is_processing: false,
      history: { coverage: i === 0 ? 'rebuilding' : 'complete', covered_from: t - 12 * 86400 },
      stints: [{ type: 'processing', start: t - (i + 2) * H, end: t - (i + 1) * H }],
    })),
  };
}

async function mock(page: Page) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = [...body.sessions, ...MANY.map((s) => ({ ...s, project_id: ids.alpha }))];
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/portfolio/stints**', async (route) => {
    stintRequests += 1;
    const u = new URL(route.request().url());
    // issue #2438: a 413 is bisected; time older than 10 days stays too large, the newer half loads
    const wide = Number(u.searchParams.get('since')) < Date.now() / 1000 - 10 * 86400;
    if (mode === '413' && wide) {
      return route.fulfill({ status: 413, json: { detail: { code: 'response_too_large', limit: 'stints', max: 20000, actual: 30000 } } });
    }
    return route.fulfill({ json: fixture() });
  });
  await page.route('**/api/portfolio/history-rebuild**', async (route) => {
    lightRequests += 1;
    return route.fulfill({ json: { history_rebuild: rebuild ?? { ...IDLE, generation: 0 } } });
  });
}

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  ids.alpha = await createProject(api, 'Alpha Project');
  for (const n of names) ids[n] = await createSession(api, ids.alpha, n);
});

async function open(browser: Browser, theme: Theme, viewport: { width: number; height: number }, initial: Rebuild, m: 'ok' | '413' = 'ok') {
  rebuild = initial;
  mode = m;
  stintRequests = 0;
  lightRequests = 0;
  const context = await browser.newContext({ viewport });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await mock(page);
  await page.goto('/#/portfolio');
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator(`[data-session-id="${ids['hr-one']}"] [data-stint]`)).toHaveCount(1, { timeout: 20_000 });
  return { context, page };
}
const indicator = (p: Page) => p.getByTestId('portfolio-history-rebuild');

test.describe('Portfolio history rebuild indicator (issue #2437)', () => {
  test('runs, refreshes silently on each generation, then idles', async ({ browser }) => {
    test.setTimeout(90_000);
    const { context, page } = await open(browser, 'light', VIEWPORTS[0].size, running(3, 1));
    await expect(indicator(page)).toHaveText('Rebuilding history… 3 of 12');
    await expect(indicator(page)).toHaveAttribute('role', 'status');

    await page.evaluate(() => {
      (window as any).__skeleton = false;
      new MutationObserver(() => {
        if (document.querySelector('[data-testid="portfolio-track-skeleton"]')) (window as any).__skeleton = true;
      }).observe(document.body, { childList: true, subtree: true });
      const g = document.querySelector('.pf-grid') as HTMLElement;
      g.scrollTop = 120;
    });
    const scroll = () => page.evaluate(() => {
      const g = document.querySelector('.pf-grid') as HTMLElement;
      return { top: g.scrollTop, left: g.scrollLeft };
    });
    const before = await scroll();
    expect(before.top).toBeGreaterThan(0);
    const stintsBefore = stintRequests;

    rebuild = running(8, 2);
    await expect(indicator(page)).toHaveText('Rebuilding history… 8 of 12', { timeout: 12_000 });
    await expect.poll(() => stintRequests, { timeout: 12_000 }).toBeGreaterThan(stintsBefore);
    expect(lightRequests).toBeGreaterThan(0);

    rebuild = IDLE;
    await expect(indicator(page)).toHaveCount(0, { timeout: 12_000 });
    expect(await scroll()).toEqual(before);
    expect(await page.evaluate(() => (window as any).__skeleton)).toBe(false);

    const polled = lightRequests;
    await page.waitForTimeout(6_000); // idle: no more polling
    expect(lightRequests).toBe(polled);
    await context.close();
  });

  test('an old backend (no history_rebuild) never shows the indicator or polls', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', VIEWPORTS[0].size, undefined);
    await page.waitForTimeout(1_000);
    await expect(indicator(page)).toHaveCount(0);
    expect(lightRequests).toBe(0);
    await context.close();
  });

  test('coexists with the 413 notice', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', VIEWPORTS[0].size, running(3, 1), '413');
    await expect(page.getByTestId('portfolio-stints-notice')).toContainText('Too many stints');
    await expect(indicator(page)).toHaveText('Rebuilding history… 3 of 12');
    await context.close();
  });

  test.describe('evidence frames', () => {
    test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR to capture');
    for (const theme of THEMES) {
      for (const vp of VIEWPORTS) {
        test(`${theme} ${vp.name}`, async ({ browser }) => {
          test.setTimeout(60_000);
          mkdirSync(SHOTS_DIR!, { recursive: true });
          const frames: [string, Rebuild, 'ok' | '413', RegExp | null][] = [
            ['running', running(3, 1, { sessions_unrebuildable: 2 }), 'ok', /^Rebuilding history… 3 of 12$/],
            ['finishing', running(12, 2), 'ok', /^Rebuilding history… finishing$/],
            ['none', IDLE, 'ok', null],
            ['coexist', running(5, 1), '413', /^Rebuilding history… 5 of 12$/],
          ];
          for (const [state, rb, m, text] of frames) {
            const { context, page } = await open(browser, theme, vp.size, rb, m);
            if (text) await expect(indicator(page)).toHaveText(text);
            else await expect(indicator(page)).toHaveCount(0);
            if (m === '413') await expect(page.getByTestId('portfolio-stints-notice')).toBeVisible();
            expect(await currentTheme(page)).toBe(theme);
            const base = path.join(SHOTS_DIR!, `${theme}__${vp.name}__${state}`);
            const nb = m === '413' ? await page.getByTestId('portfolio-stints-notice').boundingBox() : null;
            const topH = Math.ceil(nb ? nb.y + nb.height + 4 : 150);
            await page.screenshot({ path: `${base}__top.png`, clip: { x: 0, y: 0, width: vp.size.width, height: topH } });
            await page.screenshot({ path: `${base}__bottom.png`, clip: { x: 0, y: vp.size.height - 90, width: vp.size.width, height: 90 } });
            await context.close();
          }
        });
      }
    }
  });
});
