import { test, expect, type Page } from '@playwright/test';
import path from 'node:path';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';
import { sheet, type Frame } from './helpers/contactSheet';

/**
 * Issue #2682: state colour accents on the top bar and the turn panel header.
 * GET /api/sessions is fulfilled in the browser with chosen session states so every mix is reachable.
 *   E2E_SHOTS_DIR  write contact sheets (4 themes x 1440 / 390 / 360)
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [{ w: 1440, h: 900 }, { w: 390, h: 844 }, { w: 360, h: 740 }];
const THEME_SET: readonly Theme[] = SHOTS_DIR ? THEMES : ['light'];
const VP_SET = SHOTS_DIR ? VIEWPORTS : [VIEWPORTS[0]];
const ids: string[] = [];

type St = 'working' | 'waiting' | 'error' | 'idle' | 'off';
const OVERRIDE: Record<St, any> = {
  working: { state: 'active', is_processing: true }, waiting: { state: 'paused', is_processing: true },
  error: { state: 'error', is_processing: false }, idle: { state: 'active', is_processing: false },
  off: { state: 'terminated', is_processing: false },
};
const BAR_CASES: [string, St[]][] = [
  ['running', ['working']], ['waiting', ['waiting']], ['error', ['error']],
  ['running+waiting', ['working', 'waiting']], ['running+error', ['working', 'error']], ['waiting+error', ['waiting', 'error']],
  ['all three', ['working', 'waiting', 'error']], ['gray: idle+off', ['idle', 'off']],
];
const EXPECT: Record<string, string> = { running: 'working', waiting: 'waiting', error: 'error', 'running+waiting': 'working waiting', 'running+error': 'working error', 'waiting+error': 'waiting error', 'all three': 'working waiting error', 'gray: idle+off': 'none' };

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  const pid = await createProject(api, 'Accent Project');
  for (const n of ['docs-rewrite', 'flaky-tests', 'research-scout']) ids.push(await createSession(api, pid, n));
});

let current: St[] = [];
async function route(page: Page) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any, i: number) => ({ ...s, ...OVERRIDE[current[i % current.length]] }));
    await route.fulfill({ response: res, json: body });
  });
}
async function reload(page: Page, states: St[]) {
  current = states;
  await page.reload();
  await expect(page.getByTestId('header-accent')).toBeVisible({ timeout: 20_000 });
}
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

for (const theme of THEME_SET) {
  for (const vp of VP_SET) {
    test(`top bar accents: ${theme} ${vp.w}`, async ({ browser }) => {
      test.setTimeout(180_000);
      const context = await browser.newContext({ viewport: { width: vp.w, height: vp.h } });
      await applyThemeOnLoad(context, theme);
      const page = await context.newPage();
      await route(page);
      current = ['idle'];
      await page.goto('/#/');
      const bar = page.getByTestId('header-accent');
      const frames: Frame[] = [];
      const snap = async (label: string) => frames.push({ label: `${theme} ${vp.w}: ${label}`, w: vp.w > 800 ? Math.round(vp.w * 0.6) : vp.w, buf: await bar.screenshot() });
      const heightBefore = (await bar.boundingBox())!.height;
      for (const [label, states] of BAR_CASES) {
        await reload(page, states.length === 3 ? ['working', 'waiting', 'error'] : states);
        await expect(bar).toHaveAttribute('data-accent', EXPECT[label], { timeout: 10_000 });
        expect((await bar.boundingBox())!.height).toBe(heightBefore);
        expect(await noHScroll(page)).toBe(true);
        await snap(label);
      }
      // backend unreachable: no accent, connection indicator still present
      await page.route('**/api/poll', (r) => r.abort());
      await page.reload();
      await expect(page.getByTestId('connection-indicator')).toBeVisible();
      await expect(bar).not.toHaveAttribute('data-accent', /.+/, { timeout: 20_000 });
      await snap('unreachable (no accent)');
      if (SHOTS_DIR) await sheet(browser, SHOTS_DIR, `bar__${theme}__${vp.w}`, `Top bar accents, ${theme}, ${vp.w}px`, frames, vp.w > 800 ? 2 : 1);
      await context.close();
    });

    test(`turn panel header accents: ${theme} ${vp.w}`, async ({ browser }) => {
      test.setTimeout(180_000);
      const context = await browser.newContext({ viewport: { width: vp.w, height: vp.h } });
      await applyThemeOnLoad(context, theme);
      const page = await context.newPage();
      await route(page);
      const frames: Frame[] = [];
      for (const st of ['working', 'waiting', 'error', 'idle', 'off'] as St[]) {
        current = [st];
        await page.goto(`/#/portfolio?panel=${ids[0]}`);
        await page.reload();
        const head = page.getByTestId('turn-header');
        await expect(head).toBeVisible({ timeout: 20_000 });
        await expect(head).toHaveAttribute('data-session-state', st === 'off' ? 'off' : st);
        expect(await noHScroll(page)).toBe(true);
        await page.waitForTimeout(400);
        frames.push({ label: `${theme} ${vp.w}: panel ${st}`, w: vp.w > 800 ? 560 : vp.w, buf: await head.screenshot() });
      }
      if (SHOTS_DIR) await sheet(browser, SHOTS_DIR, `panel__${theme}__${vp.w}`, `Turn panel header, ${theme}, ${vp.w}px`, frames, vp.w > 800 ? 2 : 1);
      await context.close();
    });
  }
}
