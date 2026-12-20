import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, startSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, currentTheme, setThemeLive, type Theme } from './helpers/contrast';

/**
 * Issue #2436 (Portfolio P4): timeline track.
 *
 * Real Backend (mock SDK) supplies projects and sessions; GET /api/sessions is rewritten in the
 * browser (states the mock cannot reach) and GET /api/portfolio/stints is fulfilled from a fixed
 * fixture relative to "now" (or answered 413 / 503). Optional environment:
 *   E2E_SHOTS_DIR  write evidence frames (4 themes x 1440 / 390 / 360, states, zoomed stint crops)
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [
  { name: '1440x900', size: { width: 1440, height: 900 } },
  { name: '390x844', size: { width: 390, height: 844 } },
  { name: '360x740', size: { width: 360, height: 740 } },
];
const DESKTOP = VIEWPORTS[0].size;
const PHONE_360 = VIEWPORTS[2].size;

const MIN = 60;
const H = 3600;
const D = 86400;
const nowS = () => Date.now() / 1000;
const ids: Record<string, string> = {};
const iso = (agoS: number) => new Date(Date.now() - agoS * 1000).toISOString();

const OVERRIDES: Record<string, (s: any) => any> = {
  'trk-proc': (s) => ({ ...s, state: 'active', is_processing: true, last_activity_at: iso(MIN) }),
  'trk-paused': (s) => ({ ...s, state: 'paused', last_activity_at: iso(4 * MIN) }),
  'trk-error': (s) => ({ ...s, state: 'error', last_activity_at: iso(25 * MIN) }),
  'trk-unread': (s) => ({ ...s, state: 'active', is_processing: false, last_completion_at: iso(H), last_viewed_at: iso(5 * H), last_activity_at: iso(H) }),
  'trk-stopped': (s) => ({ ...s, state: 'terminated', last_activity_at: iso(3 * D) }),
  'trk-nolife': (s) => ({ ...s, state: 'active', is_processing: false, last_activity_at: iso(2 * H) }),
  'trk-busy': (s) => ({ ...s, state: 'active', is_processing: false, last_activity_at: iso(H) }),
};
const MANY = Array.from({ length: 110 }, (_, i) => ({
  session_id: `synthetic-${i}`, name: `zzz-synthetic-${String(i).padStart(3, "0")}`, project_id: '', state: 'active',
  is_processing: false, order: 100 + i, last_activity_at: new Date(Date.now() - (i + 1) * 60_000).toISOString(),
}));

type Mode = 'ok' | '503' | '413';
let mode: Mode = 'ok';
let stintRequests = 0;

function fixture() {
  const t = nowS();
  const one = (name: string, stints: any[], extra: any = {}) => ({
    session_id: ids[name], project_id: ids.alpha, created_at: t - 12 * D, first_seen_at: t - 12 * D,
    has_lifecycle_rows: true, last_activity_at: t, current_state: 'active', current_is_processing: false, stints, ...extra,
  });
  const busy = Array.from({ length: 60 }, (_, i) => ({ type: 'processing', start: t - D - i * 9 * MIN, end: t - D - i * 9 * MIN + 4 * MIN }));
  return {
    server_time: t, since: t - 17 * D, until: t,
    limits: { max_window_days: 90, max_sessions: 1000, max_rows: 100000, max_stints: 20000 },
    sessions: [
      one('trk-proc', [{ type: 'processing', start: t - 7 * D, end: t - 6 * D }, { type: 'processing', start: t - 2 * D, end: t - 2 * D + 3 * H }, { type: 'processing', start: t - 12 * MIN, end: null }]),
      one('trk-paused', [
        { type: 'paused', start: t - 8 * D, end: t - 7 * D + 6 * H }, { type: 'paused', start: t - 3 * D, end: t - 3 * D + H }, { type: 'processing', start: t - D, end: t - D + 2 * H },
        { type: 'paused', start: t - 4 * MIN, end: null },
      ]),
      one('trk-error', [
        { type: 'processing', start: t - 5 * D, end: t - 5 * D + 40 * MIN }, { type: 'error', start: t - 9 * D, end: t - 8 * D }, { type: 'error', start: t - 4 * D, end: t - 4 * D + 20 * MIN, end_inferred: true },
        { type: 'error', start: t - 25 * MIN, end: null },
      ]),
      one('trk-unread', [{ type: 'processing', start: t - 6 * H, end: t - 5 * H }]),
      one('trk-stopped', [{ type: 'processing', start: t - 8 * D, end: t - 8 * D + H }]),
      one('trk-nolife', [], { has_lifecycle_rows: false, first_seen_at: t - 9 * D, created_at: t - 9 * D }),
      one('trk-busy', busy),
    ],
  };
}

async function rewrite(page: Page) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = [
      ...body.sessions.map((s: any) => (OVERRIDES[s.name] ? OVERRIDES[s.name](s) : s)),
      ...MANY.map((s) => ({ ...s, project_id: ids.alpha })),
    ];
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/portfolio/stints**', async (route) => {
    stintRequests += 1;
    if (mode === '503') return route.fulfill({ status: 503, json: { detail: { code: 'audit_unavailable', message: 'Audit subsystem not available' } } });
    if (mode === '413') {
      const wide = Number(new URL(route.request().url()).searchParams.get('until')) - Number(new URL(route.request().url()).searchParams.get('since')) > 8 * D;
      if (wide) return route.fulfill({ status: 413, json: { detail: { code: 'response_too_large', limit: 'stints', max: 20000, actual: 30000, hint: 'narrow the window' } } });
    }
    return route.fulfill({ json: fixture() });
  });
}

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  ids.alpha = await createProject(api, 'Alpha Project');
  ids.beta = await createProject(api, 'Beta Project');
  for (const n of Object.keys(OVERRIDES)) ids[n] = await createSession(api, ids.alpha, n);
  ids.flip = await createSession(api, ids.beta, 'single_turn');
});

async function open(browser: Browser, theme: Theme, viewport: { width: number; height: number }, opts: { scale?: number } = {}) {
  mode = 'ok';
  stintRequests = 0;
  const context = await browser.newContext({ viewport, deviceScaleFactor: opts.scale ?? 1 });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await rewrite(page);
  await page.goto('/#/portfolio');
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[data-session-id="' + ids['trk-paused'] + '"] [data-stint]')).toHaveCount(4, { timeout: 20_000 });
  return { context, page };
}
const row = (p: Page, name: string) => p.locator('[data-testid=portfolio-session-row]', { has: p.locator(`.pf-name:text-is("${name}")`) });
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

async function sendWhenActive(api: any, id: string, message: string) {
  await startSession(api, id).catch(() => {});
  await expect.poll(async () => (await api.post(`/api/sessions/${id}/messages`, { data: { message } })).status(), { timeout: 20_000 }).toBe(200);
}

async function shot(page: Page, theme: Theme, vp: string, state: string) {
  expect(await currentTheme(page)).toBe(theme);
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, `${theme}__${vp}__${state}.png`) });
}

async function assertStates(page: Page) {
  await expect(row(page, 'trk-paused')).toContainText(/paused · 4m/);
  await expect(row(page, 'trk-error')).toContainText(/error · 25m/);
  await expect(row(page, 'trk-proc')).toContainText('processing');
  await expect(row(page, 'trk-unread')).toContainText(/unread/);
  await expect(row(page, 'trk-stopped')).toContainText(/stopped/);
  await expect(row(page, 'trk-nolife').getByTestId('portfolio-lifeline-dotted')).toHaveCount(1);
  await expect(row(page, 'trk-stopped').getByTestId('portfolio-quiet-tail')).toHaveCount(1);
  await expect(page.getByTestId('portfolio-now-line')).toBeVisible();
  await expect(page.getByTestId('portfolio-axis-now')).toHaveText('Now');
}

test.describe('Portfolio timeline track (#2436)', () => {
  test('AC4: header stays sticky while 110+ rows scroll; the grid is the one scroller', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', { width: 1440, height: 500 });
    const grid = page.getByTestId('portfolio-rows');
    expect(await grid.evaluate((el) => el.scrollHeight > el.clientHeight + 500)).toBe(true);
    expect(await page.getByTestId('portfolio-timeline').evaluate((el) => getComputedStyle(el).overflowY)).not.toBe('auto');
    await grid.evaluate((el) => { el.scrollTop = 1500; });
    const g = (await grid.boundingBox())!;
    const h = (await page.getByTestId('portfolio-rows-header').boundingBox())!;
    expect(Math.abs(h.y - g.y)).toBeLessThanOrEqual(1);
    expect(await noHScroll(page)).toBe(true);
    await context.close();
  });

  test('AC1/AC24: at 360 px the track keeps 600 px, name and activity columns stay sticky', async ({ browser }) => {
    const { context, page } = await open(browser, 'dark', PHONE_360);
    const grid = page.getByTestId('portfolio-rows');
    expect(await noHScroll(page)).toBe(true);
    expect(await grid.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    const trackW = (await page.locator('.pf-header-row .pf-cell-track').boundingBox())!.width;
    expect(trackW).toBeGreaterThanOrEqual(599);
    await grid.evaluate((el) => { el.scrollLeft = 220; });
    const g = (await grid.boundingBox())!;
    const name = (await row(page, 'trk-paused').locator('.pf-cell-name').boundingBox())!;
    const act = (await row(page, 'trk-paused').locator('.pf-cell-activity').boundingBox())!;
    expect(Math.abs(name.x - g.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(act.x + act.width - (g.x + g.width))).toBeLessThanOrEqual(2);
    await context.close();
  });

  test('axis: "Now" is fully inside the track cell and clear of every day label (1440/390/360)', async ({ browser }) => {
    for (const vp of VIEWPORTS) {
      for (const theme of ['light', 'sensitive-dark'] as Theme[]) {
        const { context, page } = await open(browser, theme, vp.size);
        const cell = (await page.locator('.pf-header-row .pf-cell-track').boundingBox())!;
        const now = (await page.getByTestId('portfolio-axis-now').boundingBox())!;
        expect(now.x, `${theme} ${vp.name}`).toBeGreaterThanOrEqual(cell.x);
        expect(now.x + now.width, `${theme} ${vp.name}`).toBeLessThanOrEqual(cell.x + cell.width);
        for (const b of await page.getByTestId('portfolio-axis-label').all()) {
          const l = (await b.boundingBox())!;
          const apart = l.x + l.width <= now.x - 4 || l.x >= now.x + now.width + 4;
          expect(apart, `${theme} ${vp.name}: label at ${l.x} overlaps Now at ${now.x}`).toBe(true);
          expect(l.x + l.width, `${vp.name} label inside cell`).toBeLessThanOrEqual(cell.x + cell.width);
        }
        // the closest drawn label sits left of Now by a visible gap
        await context.close();
      }
    }
  });

  test('phones open scrolled to the right edge: "Now" is visible on load; a user scroll is kept', async ({ browser }) => {
    for (const vp of [PHONE_360, VIEWPORTS[1].size]) {
      const { context, page } = await open(browser, 'light', vp);
      const grid = page.getByTestId('portfolio-rows');
      await expect.poll(() => grid.evaluate((el) => Math.round(el.scrollLeft))).toBeGreaterThan(100);
      const now = (await page.getByTestId('portfolio-axis-now').boundingBox())!;
      const act = (await page.locator('.pf-header-row .pf-cell-activity').boundingBox())!;
      expect(now.x).toBeGreaterThanOrEqual(0);
      expect(now.x + now.width).toBeLessThanOrEqual(act.x + 0.5);
      expect(now.x + now.width).toBeLessThanOrEqual(vp.width);
      // the newest stint is in view, not the empty "Mon 7" end
      const paused = (await row(page, 'trk-paused').locator('[data-stint][data-type=paused][data-open=true]').boundingBox())!;
      expect(paused.x).toBeGreaterThanOrEqual(0);
      // a user scroll is respected when data reloads
      await grid.evaluate((el) => { el.scrollLeft = 0; el.dispatchEvent(new Event('scroll')); });
      mode = 'ok';
      await page.getByTestId('portfolio-rows').evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await page.waitForTimeout(800);
      expect(await grid.evaluate((el) => el.scrollLeft)).toBe(0);
      await context.close();
    }
  });

  test('stints, markers, lifelines and the union bar render; states asserted', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    await assertStates(page);
    const types = await row(page, 'trk-error').locator('[data-stint]').evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.type));
    expect(types.sort()).toEqual(['error', 'error', 'error', 'processing']);
    // many short stints merge: far fewer rects than the 60 fixture stints
    expect(await row(page, 'trk-busy').locator('[data-stint]').count()).toBeLessThan(60);
    // hover shows the tooltip text with type and times
    await row(page, 'trk-paused').locator('[data-stint][data-type=paused][data-open=true]').hover();
    await expect(page.getByTestId('portfolio-stint-tooltip')).toContainText(/Paused on you · .* – now/);
    await context.close();
  });

  test('live flip: a session starting to process draws a stint with no stints request', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    const before = stintRequests;
    const api = await getApi();
    await sendWhenActive(api, ids.flip, 'hello');
    await expect(page.locator(`[data-session-id="${ids.flip}"] [data-stint][data-type=processing]`)).toHaveCount(1, { timeout: 20_000 });
    expect(stintRequests).toBe(before);
    await context.close();
  });

  test('503: message with Retry, rows usable; Retry recovers', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    mode = '503';
    await page.reload();
    await expect(page.getByTestId('portfolio-stints-notice')).toContainText('Timeline data unavailable', { timeout: 20_000 });
    await expect(row(page, 'trk-paused')).toBeVisible();
    mode = 'ok';
    await page.getByTestId('portfolio-stints-retry').click();
    await expect(page.getByTestId('portfolio-stints-notice')).toHaveCount(0, { timeout: 15_000 });
    await expect(row(page, 'trk-paused').locator('[data-stint]')).toHaveCount(4);
    await context.close();
  });

  test('413 on All retries with 7 days and says so', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    mode = '413';
    await page.reload();
    await expect(page.getByTestId('portfolio-stints-notice')).toContainText('Showing the last 7 days', { timeout: 20_000 });
    await context.close();
  });

  test('evidence frames: 4 themes x 3 widths, plus 413 / 503 / live-flip frames', async ({ browser }) => {
    test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR to capture');
    test.setTimeout(600_000);
    for (const theme of THEMES) {
      for (const vp of VIEWPORTS) {
        const { context, page } = await open(browser, theme, vp.size);
        expect(await noHScroll(page), `${theme} ${vp.name}`).toBe(true);
        await assertStates(page);
        await shot(page, theme, vp.name, '1-default');
        if (SHOTS_DIR) {
          // axis close-up: the header's track cell with the Now label (right part)
          const c = (await page.locator('.pf-header-row .pf-cell-track').boundingBox())!;
          const act = (await page.locator('.pf-header-row .pf-cell-activity').boundingBox())!;
          const x0 = Math.max(0, Math.min(c.x + c.width - 280, vp.size.width - 280));
          await page.screenshot({ path: path.join(SHOTS_DIR, `${theme}__${vp.name}__axis-crop.png`), clip: { x: x0, y: c.y - 2, width: Math.min(280 + act.width, vp.size.width - x0), height: c.height + 40 } });
        }
        await row(page, 'trk-paused').locator('[data-stint][data-type=paused][data-open=true]').hover();
        await expect(page.getByTestId('portfolio-stint-tooltip')).toBeVisible();
        await shot(page, theme, vp.name, '2-tooltip');
        await page.mouse.move(0, 0);
        await page.getByRole('button', { name: 'Collapse Alpha Project' }).click();
        await expect(page.getByRole('button', { name: 'Expand Alpha Project' })).toBeVisible();
        await shot(page, theme, vp.name, '3-collapsed-group-bar');
        await context.close();
      }
    }
    for (const theme of ['light', 'dark'] as Theme[]) {
      for (const m of ['503', '413'] as Mode[]) {
        const { context, page } = await open(browser, theme, DESKTOP);
        mode = m;
        await page.reload();
        await expect(page.getByTestId('portfolio-stints-notice')).toBeVisible({ timeout: 20_000 });
        await expect(row(page, 'trk-paused')).toBeVisible();
        await shot(page, theme, '1440x900', `4-state-${m}`);
        await context.close();
      }
      // a fresh session per frame: the mock fixture replays only once per session
      const api = await getApi();
      const flipId = await createSession(api, ids.beta, 'single_turn');
      const { context, page } = await open(browser, theme, DESKTOP);
      await sendWhenActive(api, flipId, 'again');
      await expect(page.locator(`[data-session-id="${flipId}"] [data-stint][data-type=processing]`).first()).toBeVisible({ timeout: 20_000 });
      await shot(page, theme, '1440x900', '5-live-flip');
      await context.close();
    }
  });

  test('zoomed 1.5x / 2x crops of single processing / paused / error stints in all four themes', async ({ browser }) => {
    test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR to capture');
    test.setTimeout(600_000);
    mkdirSync(SHOTS_DIR!, { recursive: true });
    for (const theme of THEMES) {
      for (const scale of [1.5, 2]) {
        const { context, page } = await open(browser, theme, DESKTOP, { scale });
        for (const [type, name] of [['processing', 'trk-proc'], ['paused', 'trk-paused'], ['error', 'trk-error']] as const) {
          // the widest stint of this type (a long one shows the pattern; slivers cannot)
          await row(page, name).scrollIntoViewIfNeeded();
          const els = await row(page, name).locator(`.pf-stint[data-type=${type}]`).all();
          let best: any = null;
          for (const el of els) {
            const b = await el.boundingBox();
            if (b && (!best || b.width > best.width)) best = b;
          }
          expect(best, `${theme} ${type}`).toBeTruthy();
          console.log('CROP', theme, scale, type, JSON.stringify(best));
          await page.screenshot({
            path: path.join(SHOTS_DIR!, `${theme}__zoom${scale}x__${type}.png`),
            clip: { x: Math.max(0, best.x - 40), y: best.y - 10, width: Math.min(best.width + 80, DESKTOP.width - Math.max(0, best.x - 40)), height: best.height + 20 },
          });
        }
        await context.close();
      }
    }
  });

  test('live theme switch restyles the track without reload', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    const fill = () => row(page, 'trk-proc').locator('[data-stint][data-type=processing]').first().evaluate((e) => getComputedStyle(e).fill);
    const a = await fill();
    await setThemeLive(page, 'dark');
    expect(await fill()).not.toBe(a);
    await context.close();
  });
});
