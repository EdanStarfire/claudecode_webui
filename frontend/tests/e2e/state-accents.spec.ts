import { test, expect, type Page } from '@playwright/test';
import path from 'node:path';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, measureContrast, formatReport, type Theme } from './helpers/contrast';
import { SCENARIOS, serveTurns } from './helpers/turnsFixture';
import { appendFileSync, mkdirSync } from 'node:fs';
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
  ['gray: idle+off', ['idle', 'off']], ['running', ['working']], ['running+waiting', ['working', 'waiting']], ['running+error', ['working', 'error']],
  ['running+waiting+error', ['working', 'waiting', 'error']], ['waiting', ['waiting']], ['waiting+error', ['waiting', 'error']], ['error', ['error']],
];
const EXPECT: Record<string, string> = { running: 'working', waiting: 'waiting', error: 'error', 'running+waiting': 'working waiting', 'running+error': 'working error', 'waiting+error': 'waiting error', 'running+waiting+error': 'working waiting error', 'gray: idle+off': 'none' };

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  const pid = await createProject(api, 'Accent Project');
  for (const n of ['docs-rewrite', 'flaky-tests', 'research-scout']) ids.push(await createSession(api, pid, n));
});

const rows: string[] = [];
function record(theme: string, w: number, what: string, el: string, ratio: number | null, min: number) {
  const ok = ratio !== null && ratio >= min;
  rows.push(`| ${theme} | ${w} | ${what} | ${el} | ${ratio === null ? 'n/a' : ratio.toFixed(2)} | ${min} | ${ok ? 'pass' : 'FAIL'} |`);
  expect.soft(ok, `${theme} ${w} ${what} ${el}: ${ratio}`).toBe(true);
}
test.afterAll(() => {
  if (!SHOTS_DIR || !rows.length) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  appendFileSync(path.join(SHOTS_DIR, 'contrast.md'), rows.join('\n') + '\n');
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
/** WCAG ratio of the bar's text colour against the rendered background behind it (children hidden, pixel read from a screenshot). */
async function barContrast(page: Page, selector: string): Promise<number> {
  const bar = page.getByTestId('header-accent');
  const box = await page.locator(selector).first().boundingBox();
  const fg = await page.locator(selector).first().evaluate((e) => getComputedStyle(e).color);
  await page.addStyleTag({ content: '.header-row1 *{transition:none!important} .header-row1 > *:not(.pf-sr){visibility:hidden!important}' });
  const dpr = await page.evaluate(() => devicePixelRatio);
  const png = (await bar.screenshot()).toString('base64');
  const bb = (await bar.boundingBox())!;
  await page.evaluate(() => { document.querySelectorAll('style').forEach((st) => { if (st.textContent?.includes('visibility:hidden!important')) st.remove(); }); });
  return page.evaluate(async ({ png, fg, x, y }) => {
    const img = new Image(); img.src = `data:image/png;base64,${png}`; await img.decode();
    const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
    const g = c.getContext('2d')!; g.drawImage(img, 0, 0);
    const lum = (r: number, gg: number, b: number) => { const f = (v: number) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(gg) + 0.0722 * f(b); };
    const d = g.getImageData(Math.round(x), Math.round(y), 1, 1).data;
    const nums = fg.match(/-?[\d.]+/g)!.map(Number);
    const m = fg.startsWith('color(') ? nums.slice(0, 3).map((v) => v * 255) : nums;
    const a = lum(d[0], d[1], d[2]), b = lum(m[0], m[1], m[2]);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }, { png, fg, x: (box!.x + box!.width / 2 - bb.x) * dpr, y: (box!.y + box!.height / 2 - bb.y) * dpr });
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
        await reload(page, states);
        await expect(bar).toHaveAttribute('data-accent', EXPECT[label], { timeout: 10_000 });
        expect((await bar.boundingBox())!.height).toBe(heightBefore);
        expect(await noHScroll(page)).toBe(true);
        await snap(label);
        if (vp.w > 575) record(theme, vp.w, `bar: ${label}`, 'title text', await barContrast(page, '.header-title'), 4.5);
        for (const [what, sel] of [['settings icon', '.settings-btn'], ['theme icon', '.theme-toggle-btn']]) record(theme, vp.w, `bar: ${label}`, what, await barContrast(page, sel), 3);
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
        for (const [name, selector, min] of [['name', '[data-testid=turn-name]', 4.5], ['project', '.pf-tp-proj', 4.5], ['headline', '[data-testid=turn-headline]', 4.5], ['mode', '.pf-mode-name', 4.5], ['mode icon', '.pf-mode-icon', 3]] as const) {
          const r = (await measureContrast(page, theme, [{ name, selector, threshold: min, optional: true }]))[0];
          if (r.status !== 'missing') record(theme, vp.w, `panel: ${st}`, name, r.ratio, min);
        }
        frames.push({ label: `${theme} ${vp.w}: panel ${st}`, w: vp.w > 800 ? 560 : vp.w, buf: await head.screenshot() });
      }
      // archived run: gray whatever the live session does
      current = ['working'];
      const archive = 'a-2682';
      await page.route(`**/api/sessions/${ids[0]}/runs*`, (r) => r.fulfill({ status: 404, json: {} }));
      await page.route(`**/api/projects/*/archives/${ids[0]}/${archive}/turns*`, (r) =>
        r.fulfill({ json: { ...serveTurns(SCENARIOS['docs-rewrite'], new URL(r.request().url()).searchParams), archived: true, archive_id: archive } }));
      await page.goto(`/#/portfolio?panel=${ids[0]}&run=${archive}&turn=3`);
      await page.reload();
      const ahead = page.getByTestId('turn-header');
      await expect(ahead).toHaveAttribute('data-session-state', 'archived', { timeout: 20_000 });
      await page.waitForTimeout(400);
      frames.push({ label: `${theme} ${vp.w}: panel archived run`, w: vp.w > 800 ? 560 : vp.w, buf: await ahead.screenshot() });
      for (const [name, selector, min] of [['name', '[data-testid=turn-name]', 4.5], ['headline', '[data-testid=turn-headline]', 4.5]] as const) {
        const r = (await measureContrast(page, theme, [{ name, selector, threshold: min, optional: true }]))[0];
        if (r.status !== 'missing') record(theme, vp.w, 'panel: archived', name, r.ratio, min);
      }
      if (SHOTS_DIR) await sheet(browser, SHOTS_DIR, `panel__${theme}__${vp.w}`, `Turn panel header, ${theme}, ${vp.w}px`, frames, vp.w > 800 ? 2 : 1);
      await context.close();
    });
  }
}
