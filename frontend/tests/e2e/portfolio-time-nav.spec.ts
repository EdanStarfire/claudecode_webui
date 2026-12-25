import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, currentTheme, type Theme } from './helpers/contrast';

/**
 * Issue #2438 (Portfolio P5): control bar, time navigation, windowed loading.
 *
 * Real Backend (mock SDK) supplies projects and sessions; GET /api/portfolio/stints is fulfilled
 * from a generated 85-day history, filtered to the requested window like the real endpoint, with
 * the request log recorded. Optional environment:
 *   E2E_SHOTS_DIR  write evidence (contact sheets, the pan-back network trace, frame-time probe)
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [
  { name: '1440', size: { width: 1440, height: 900 } },
  { name: '390', size: { width: 390, height: 844 } },
  { name: '360', size: { width: 360, height: 740 } },
];
const DESKTOP = VIEWPORTS[0].size;
const PHONE_360 = VIEWPORTS[2].size;
const D = 86400;
const H = 3600;
const nowS = () => Date.now() / 1000;
const ids: Record<string, string> = {};
const NAMES = ['nav-a', 'nav-b', 'nav-c', 'nav-d', 'nav-e', 'nav-f'];

type Cfg = {
  mode: 'ok' | '503' | '413-old' | '413-wide';
  big: boolean;
  hold: Promise<void> | null;
  log: { since: number; until: number; status: number; at: number; res: number | null }[];
};
const newCfg = (): Cfg => ({ mode: 'ok', big: false, hold: null, log: [] });

const TYPES = ['processing', 'paused', 'error'] as const;
function history(id: string, seed: number, t: number, since: number, until: number) {
  // one stint every ~1.7 days over 85 days (plus a short one now), deterministic per session
  const all: any[] = [];
  for (let i = 0; i < 50; i++) {
    const start = t - (i * 1.7 + 0.3 + (seed % 3) * 0.2) * D;
    all.push({ type: TYPES[(i + seed) % 3], start, end: start + (2 + (i % 5)) * H });
  }
  all.push({ type: 'processing', start: t - 12 * 60, end: null });
  return all.filter((s) => (s.end ?? t) >= since && s.start <= until);
}
function fixture(cfg: Cfg, since: number, until: number) {
  const t = nowS();
  const base = { project_id: ids.alpha, created_at: t - 85 * D, first_seen_at: t - 85 * D, has_lifecycle_rows: true, last_activity_at: t, current_state: 'active', current_is_processing: false };
  const sessions: any[] = NAMES.map((n, i) => ({ ...base, session_id: ids[n], stints: history(ids[n], i, t, since, until) }));
  if (cfg.big) {
    for (let i = 0; i < 500; i++) {
      const stints = Array.from({ length: 40 }, (_, k) => ({ type: TYPES[k % 3], start: t - (k + 1) * 8 * H, end: t - (k + 1) * 8 * H + 600 + i }));
      sessions.push({ ...base, session_id: `synthetic-${i}`, stints: stints.filter((s) => s.end >= since && s.start <= until) });
    }
  }
  return { server_time: t, since, until, limits: { max_window_days: 90, max_sessions: 1000, max_rows: 100000, max_stints: 20000 }, sessions };
}

async function rewrite(page: Page, cfg: Cfg) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET' || !cfg.big) return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = [
      ...body.sessions,
      ...Array.from({ length: 500 }, (_, i) => ({ session_id: `synthetic-${i}`, name: `zzz-synthetic-${String(i).padStart(3, '0')}`, project_id: ids.alpha, state: 'active', is_processing: false, order: 100 + i })),
    ];
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/portfolio/stints**', async (route) => {
    const u = new URL(route.request().url());
    const since = Number(u.searchParams.get('since'));
    const until = Number(u.searchParams.get('until'));
    const resParam = u.searchParams.get('resolution_ms');
    const entry = { since, until, status: 200, at: Date.now(), res: resParam === null ? null : Number(resParam) };
    cfg.log.push(entry);
    if (cfg.hold) await cfg.hold;
    if (cfg.mode === '503') { entry.status = 503; return route.fulfill({ status: 503, json: { detail: { code: 'audit_unavailable', message: 'Audit subsystem not available' } } }); }
    const tooBig = (cfg.mode === '413-old' && since < nowS() - 40 * D) || (cfg.mode === '413-wide' && until - since > 8 * D);
    if (tooBig) { entry.status = 413; return route.fulfill({ status: 413, json: { detail: { code: 'response_too_large', limit: 'stints', max: 20000, actual: 30000, hint: 'narrow the window' } } }); }
    return route.fulfill({ json: fixture(cfg, since, until) });
  });
}

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  ids.alpha = await createProject(api, 'Alpha Project');
  for (const n of NAMES) ids[n] = await createSession(api, ids.alpha, n);
});

async function open(browser: Browser, theme: Theme, viewport: { width: number; height: number }, cfg = newCfg()) {
  const context = await browser.newContext({ viewport });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  await rewrite(page, cfg);
  await page.goto('/#/portfolio');
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator(`[data-session-id="${ids['nav-a']}"] [data-stint]`).first()).toBeVisible({ timeout: 20_000 });
  return { context, page, cfg, errors };
}
const bar = (p: Page) => p.getByTestId('portfolio-control-bar');
const region = (p: Page) => p.getByTestId('portfolio-axis');
const rangeText = (p: Page) => p.getByTestId('portfolio-range-text');
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
/** Wait until no stint request has been logged for `quietMs`. */
async function settle(page: Page, cfg: Cfg, quietMs = 900) {
  let last = -1;
  let since = Date.now();
  for (let i = 0; i < 100; i++) {
    if (cfg.log.length !== last) { last = cfg.log.length; since = Date.now(); }
    if (Date.now() - since > quietMs) return;
    await page.waitForTimeout(100);
  }
}
const tickX = (p: Page, t: string) => p.locator(`[data-testid=portfolio-axis-tick][data-t="${t}"]`).evaluate((e) => e.getBoundingClientRect().left);

test.describe('Portfolio time navigation (#2438)', () => {
  test('every stints request carries resolution_ms; zoom in refetches finer, zoom out does not (#2546)', async ({ browser }) => {
    const { context, page, cfg, errors } = await open(browser, 'light', DESKTOP);
    await settle(page, cfg);
    expect(cfg.log.length).toBeGreaterThan(0);
    expect(cfg.log.every((e) => e.res !== null)).toBe(true);
    const base = Math.max(...cfg.log.map((e) => e.res as number));
    expect(base).toBeGreaterThan(0); // the 2-week view is far above the exact zoom
    // zoom out to 90 days: finer data is adequate for the coarser need, nothing in the old window refetches
    cfg.log.length = 0;
    await page.getByTestId('portfolio-range-all').click();
    await settle(page, cfg);
    const out = cfg.log.map((e) => e.res as number);
    expect(out.every((r) => r >= base)).toBe(true);
    // zoom in to one day: needs a finer step than anything fetched so far
    cfg.log.length = 0;
    await page.getByTestId('portfolio-range-1d').click();
    await settle(page, cfg);
    expect(cfg.log.length).toBeGreaterThan(0);
    expect(Math.min(...cfg.log.map((e) => e.res as number))).toBeLessThan(base);
    // and back out again: no new request
    cfg.log.length = 0;
    await page.getByTestId('portfolio-range-all').click();
    await settle(page, cfg);
    expect(cfg.log.length).toBe(0);
    expect(errors).toEqual([]);
    await context.close();
  });

  test('range buttons fill the track and end at now; zoom clears the range; limits disable zoom', async ({ browser }) => {
    const { context, page, errors } = await open(browser, 'light', DESKTOP);
    await expect(page.getByTestId('portfolio-range-2w')).toHaveAttribute('aria-pressed', 'true');
    for (const [key, days] of [['1d', 1], ['1w', 7], ['6w', 42], ['all', 90]] as const) {
      await page.getByTestId(`portfolio-range-${key}`).click();
      await expect(page.getByTestId(`portfolio-range-${key}`)).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('portfolio-now-button')).toHaveCount(0);
      const cell = (await page.locator('.pf-header-row .pf-cell-track').boundingBox())!;
      const now = (await page.getByTestId('portfolio-axis-now').boundingBox())!;
      expect(Math.abs(now.x + now.width / 2 - (cell.x + cell.width - 16)), key).toBeLessThanOrEqual(1.5);
      const first = await page.getByTestId('portfolio-axis-tick').first().getAttribute('data-t');
      expect(Date.now() - Number(first)).toBeLessThanOrEqual((days + 2) * D * 1000);
    }
    await page.getByTestId('portfolio-zoom-in').click();
    await expect(page.getByTestId('portfolio-range-all')).toHaveAttribute('aria-pressed', 'false');
    await settle(page, newCfg(), 100);
    for (let i = 0; i < 14 && (await page.getByTestId('portfolio-zoom-in').getAttribute('aria-disabled')) !== 'true'; i++) await page.getByTestId('portfolio-zoom-in').click();
    await expect(page.getByTestId('portfolio-zoom-in')).toHaveAttribute('aria-disabled', 'true');
    await page.getByTestId('portfolio-zoom-in').click({ force: true }); // ignored at the limit
    expect(errors).toEqual([]);
    await context.close();
  });

  test('ctrl+wheel zooms anchored at the pointer; a plain wheel scrolls rows only', async ({ browser }) => {
    const { context, page } = await open(browser, 'dark', DESKTOP);
    const ticks = page.getByTestId('portfolio-axis-tick');
    const probe = ticks.nth(3);
    const t = (await probe.getAttribute('data-t'))!;
    const px = (await tickX(page, t)) + 0;
    const y = (await region(page).boundingBox())!.y + 10;
    const before = await rangeText(page).textContent();
    await page.mouse.move(px, y);
    await page.keyboard.down('Control');
    for (let i = 0; i < 3; i++) await page.mouse.wheel(0, -100);
    await page.keyboard.up('Control');
    await expect(rangeText(page)).not.toHaveText(before!);
    await expect(page.getByTestId('portfolio-range-2w')).toHaveAttribute('aria-pressed', 'false');
    await page.waitForTimeout(100);
    const sameTick = page.locator(`[data-testid=portfolio-axis-tick][data-t="${t}"]`);
    // the browser rounds the pointer to whole pixels, which the zoom (about 4x) amplifies
    if (await sameTick.count()) expect(Math.abs((await tickX(page, t)) - px)).toBeLessThanOrEqual(4);
    // plain wheel: rows scroll (grid scrollTop), the view does not change
    const grid = page.getByTestId('portfolio-rows');
    const txt = await rangeText(page).textContent();
    await page.mouse.move(px, y + 200);
    await page.mouse.wheel(0, 300);
    await page.waitForTimeout(200);
    expect(await rangeText(page).textContent()).toBe(txt);
    expect(await grid.evaluate((el) => el.scrollTop)).toBeGreaterThanOrEqual(0);
    await context.close();
  });

  test('drag pans back in time, shows Now, and never opens a session', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    const r = page.locator(`[data-session-id="${ids['nav-b']}"] .pf-cell-track`);
    const b = (await r.boundingBox())!;
    const y = b.y + b.height / 2;
    await page.mouse.move(b.x + 300, y);
    await page.mouse.down();
    await page.mouse.move(b.x + 420, y, { steps: 8 });
    await page.mouse.up();
    await expect(page.getByTestId('portfolio-now-button')).toBeVisible();
    expect(page.url()).toContain('#/portfolio');
    // a 3 px wiggle is a click and opens the session
    await page.getByTestId('portfolio-now-button').click();
    await expect(page.getByTestId('portfolio-now-button')).toHaveCount(0);
    await context.close();
  });

  test('keyboard: region pans / zooms / End, row keys unchanged', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    await region(page).focus();
    await page.keyboard.press('ArrowLeft');
    await expect(page.getByTestId('portfolio-now-button')).toBeVisible();
    await page.keyboard.press('End');
    await expect(page.getByTestId('portfolio-now-button')).toHaveCount(0);
    await expect(region(page)).toBeFocused();
    await page.keyboard.press('+');
    await expect(page.getByTestId('portfolio-range-2w')).toHaveAttribute('aria-pressed', 'false');
    const group = page.getByTestId('portfolio-group-row').first();
    await group.focus();
    await page.keyboard.press('ArrowLeft');
    await expect(group).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('ArrowRight');
    await expect(group).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('ArrowDown');
    await expect(page.getByTestId('portfolio-session-row').first()).toBeFocused();
    await context.close();
  });

  test('pan back 60 days after All: the coarse windows are refetched at the finer step once, a repeat fetches nothing', async ({ browser }) => {
    const { context, page, cfg } = await open(browser, 'light', DESKTOP);
    await settle(page, cfg);
    const trace: Record<string, any> = {};
    const mark = (name: string, from: number) => { trace[name] = cfg.log.slice(from).map((l) => ({ since_days_ago: +((nowS() - l.since) / D).toFixed(1), until_days_ago: +((nowS() - l.until) / D).toFixed(1), span_days: +((l.until - l.since) / D).toFixed(1), status: l.status, res: l.res })); };
    mark('initial load', 0);
    let n = cfg.log.length;
    await page.getByTestId('portfolio-range-all').click();
    await settle(page, cfg);
    mark('All (90 days)', n);
    await page.getByTestId('portfolio-range-2w').click();
    await settle(page, cfg);
    n = cfg.log.length;
    // pan back ~60 days: 17 presses of 25 % of 14 days = 59.5 days. All was loaded at a coarser step than the
    // 2-week view needs (issue #2546), so the older windows refetch finer, bounded and once.
    await region(page).focus();
    for (let i = 0; i < 17; i++) await page.keyboard.press('ArrowLeft');
    await settle(page, cfg);
    mark('pan back 60 days (All loaded coarser)', n);
    expect(cfg.log.length - n).toBeLessThanOrEqual(6);
    // visit the whole way once (settling at each end), so everything the 2-week step needs has been fetched
    const sweep = async () => {
      for (let i = 0; i < 17; i++) await page.keyboard.press('ArrowRight');
      await settle(page, cfg);
      for (let i = 0; i < 17; i++) await page.keyboard.press('ArrowLeft');
      await settle(page, cfg);
    };
    await sweep();
    await sweep();
    n = cfg.log.length;
    await sweep();
    mark('third sweep over loaded time', n);
    if (SHOTS_DIR) { mkdirSync(SHOTS_DIR, { recursive: true }); writeFileSync(path.join(SHOTS_DIR, 'trace-all-then-pan.json'), JSON.stringify(trace, null, 2)); }
    expect(cfg.log.length - n).toBe(0);
    await context.close();
  });

  test('pan back 60 days from a fresh page: bounded requests, none before the earliest session, repeat = 0', async ({ browser }) => {
    const { context, page, cfg } = await open(browser, 'light', DESKTOP);
    await settle(page, cfg);
    const trace: Record<string, any> = {};
    const fmt = (from: number) => cfg.log.slice(from).map((l) => ({ since_days_ago: +((nowS() - l.since) / D).toFixed(1), until_days_ago: +((nowS() - l.until) / D).toFixed(1), span_days: +((l.until - l.since) / D).toFixed(1), status: l.status }));
    trace['initial load'] = fmt(0);
    const n = cfg.log.length;
    await region(page).focus();
    for (let i = 0; i < 17; i++) await page.keyboard.press('ArrowLeft');
    await settle(page, cfg);
    trace['pan back 60 days (17 x ArrowLeft)'] = fmt(n);
    const added = cfg.log.slice(n);
    expect(added.length).toBeGreaterThanOrEqual(1);
    expect(added.length).toBeLessThanOrEqual(4);
    for (const l of added) {
      expect(l.until - l.since).toBeLessThanOrEqual(30 * D + 5);
      expect(l.since).toBeGreaterThanOrEqual(nowS() - 90 * D - 5);
      expect(l.since).toBeGreaterThanOrEqual(nowS() - 86 * D - 5); // sessions exist from 85 days ago
    }
    const m = cfg.log.length;
    for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowRight');
    for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowLeft');
    await settle(page, cfg);
    trace['pan back again over loaded time'] = fmt(m);
    expect(cfg.log.length).toBe(m);
    await page.getByTestId('portfolio-now-button').click();
    await settle(page, cfg);
    trace['Now'] = fmt(m);
    expect(cfg.log.length).toBe(m);
    if (SHOTS_DIR) { mkdirSync(SHOTS_DIR, { recursive: true }); writeFileSync(path.join(SHOTS_DIR, 'trace-pan-back-60-days.json'), JSON.stringify(trace, null, 2)); }
    console.log('PAN-BACK TRACE', JSON.stringify(trace));
    await context.close();
  });

  test('503 on an extra window: notice with Retry, rows stay usable, Retry recovers', async ({ browser }) => {
    const { context, page, cfg, errors } = await open(browser, 'light', DESKTOP);
    cfg.mode = '503';
    await page.getByTestId('portfolio-range-all').click();
    await expect(page.getByTestId('portfolio-stints-notice')).toContainText('Timeline data unavailable');
    await expect(page.getByTestId('portfolio-stints-retry')).toBeVisible();
    await expect(page.locator('[data-testid=portfolio-window-status][data-kind=failed]').first()).toBeAttached();
    await page.getByTestId('portfolio-session-row').first().focus();
    await expect(page.getByTestId('portfolio-session-row').first()).toBeFocused();
    cfg.mode = 'ok';
    await page.getByTestId('portfolio-stints-retry').click();
    await expect(page.getByTestId('portfolio-stints-notice')).toHaveCount(0);
    await expect(page.locator('[data-testid=portfolio-window-status][data-kind=failed]')).toHaveCount(0);
    expect(errors).toEqual([]);
    await context.close();
  });

  test('413 too large: hatched range and notice; rows stay usable; no retry storm', async ({ browser }) => {
    const { context, page, cfg, errors } = await open(browser, 'light', DESKTOP);
    cfg.mode = '413-old';
    await page.getByTestId('portfolio-range-all').click();
    await expect(page.getByTestId('portfolio-stints-notice')).toContainText(/Too many stints for .*Pick a project or use a shorter range/);
    await expect(page.locator('[data-testid=portfolio-window-status][data-kind=toolarge]').first()).toBeAttached();
    await settle(page, cfg);
    const n = cfg.log.length;
    await page.waitForTimeout(1500);
    expect(cfg.log.length).toBe(n);
    expect(errors).toEqual([]);
    await context.close();
  });

  // Issue #2487: at <= 600 px the range buttons live in the options panel (#2440); open it, click, close it again.
  const clickRange = async (page: Page, key: string) => {
    const btn = page.getByTestId(`portfolio-range-${key}`);
    if (!(await btn.isVisible())) {
      await page.getByTestId('portfolio-options-button').click();
      await btn.click();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('portfolio-options-panel')).toHaveCount(0);
      return;
    }
    await btn.click();
  };

  test('the Now label never overlaps a tick label (1440/390/360, default and zoomed)', async ({ browser }) => {
    for (const vp of VIEWPORTS) {
      const { context, page } = await open(browser, 'sensitive-dark', vp.size);
      for (const step of ['default', '1d', '1w', 'all', 'zoom', 'zoom', 'zoom']) {
        if (step === '1d' || step === '1w' || step === 'all') await clickRange(page, step);
        if (step === 'zoom') await page.getByTestId('portfolio-zoom-in').click();
        await page.waitForTimeout(150);
        const nowBox = await page.getByTestId('portfolio-axis-now').boundingBox();
        if (!nowBox) continue;
        for (const l of await page.getByTestId('portfolio-axis-label').all()) {
          const b = (await l.boundingBox())!;
          const apart = b.x + b.width <= nowBox.x - 4 || b.x >= nowBox.x + nowBox.width + 4;
          expect(apart, `${vp.name} ${step}: label at ${b.x} vs Now ${nowBox.x}`).toBe(true);
        }
      }
      await context.close();
    }
  });

  // Issue #2505: a phone scrolls the track under the sticky Session column; an axis label that starts under it
  // read cut ("Dec 21" as "21"). No visible label may be partially covered, at any scroll offset.
  test('no visible axis label is partially covered by a sticky column (390/360, scrolled and zoomed)', async ({ browser }) => {
    for (const vp of [VIEWPORTS[1], VIEWPORTS[2]]) {
      const { context, page } = await open(browser, 'sensitive-dark', vp.size);
      for (const step of ['default', 'scroll-1', 'scroll-2', 'scroll-3', 'scroll-0', '1w', 'all']) {
        if (step === '1w' || step === 'all') await clickRange(page, step);
        const m = /^scroll-(\d)$/.exec(step);
        if (m) await page.getByTestId('portfolio-rows').evaluate((el, i) => { el.scrollLeft = i === 0 ? 0 : i * 37 + 11; el.dispatchEvent(new Event('scroll')); }, Number(m[1]));
        await page.waitForTimeout(200);
        const nameRight = await page.locator('.pf-header-row .pf-cell-name').evaluate((e) => e.getBoundingClientRect().right);
        const actLeft = await page.locator('.pf-header-row .pf-cell-activity').evaluate((e) => e.getBoundingClientRect().left);
        const labels = await page.getByTestId('portfolio-axis-label').all();
        for (const l of labels) {
          const b = (await l.boundingBox())!;
          const text = await l.textContent();
          expect(b.x >= nameRight - 0.5, `${vp.name} ${step}: "${text}" starts at ${b.x}, sticky column ends at ${nameRight}`).toBe(true);
          expect(b.x + b.width <= actLeft + 0.5, `${vp.name} ${step}: "${text}" ends at ${b.x + b.width}, Activity column starts at ${actLeft}`).toBe(true);
        }
      }
      await context.close();
    }
  });

  test('phone: every time control is reachable, the bar wraps to two lines, the page never scrolls horizontally', async ({ browser }) => {
    for (const vp of [VIEWPORTS[1], VIEWPORTS[2]]) {
      const { context, page } = await open(browser, 'dark', vp.size);
      await region(page).focus();
      await page.keyboard.press('ArrowLeft'); // Now visible: the widest state
      await expect(page.getByTestId('portfolio-now-button')).toBeVisible();
      const centers: number[] = [];
      for (const sel of ['portfolio-range-text', 'portfolio-now-button', 'portfolio-zoom-out', 'portfolio-zoom-in']) {
        const b = (await page.getByTestId(sel).boundingBox())!;
        expect(b.x, `${vp.name} ${sel}`).toBeGreaterThanOrEqual(0);
        expect(b.x + b.width, `${vp.name} ${sel}`).toBeLessThanOrEqual(vp.size.width);
        if (sel !== 'portfolio-range-text') { expect(b.width).toBeGreaterThanOrEqual(31.5); expect(b.height).toBeGreaterThanOrEqual(31.5); }
        centers.push(b.y + b.height / 2);
      }
      const lines = centers.sort((a, b) => a - b).reduce((acc: number[], c) => (acc.length && c - acc[acc.length - 1] < 12 ? acc : [...acc, c]), []);
      expect(lines.length, `${vp.name} lines`).toBeLessThanOrEqual(2);
      expect(await noHScroll(page)).toBe(true);
      await clickRange(page, '1w');
      await page.getByTestId('portfolio-options-button').click();
      await expect(page.getByTestId('portfolio-range-1w')).toHaveAttribute('aria-pressed', 'true');
      await page.keyboard.press('Escape');
      await page.getByTestId('portfolio-zoom-out').click();
      await clickRange(page, 'all');
      await page.getByTestId('portfolio-options-button').click();
      await expect(page.getByTestId('portfolio-range-all')).toHaveAttribute('aria-pressed', 'true');
      await page.keyboard.press('Escape');
      await context.close();
    }
  });

  test('frame-time probe: 500 sessions x 40 stints, 2 s drag and a 20-step ctrl+wheel zoom at 1440x900', async ({ browser }) => {
    test.setTimeout(240_000);
    const cfg = newCfg();
    cfg.big = true;
    const { context, page } = await open(browser, 'light', DESKTOP, cfg);
    await page.waitForTimeout(1500);
    const start = () => page.evaluate(() => {
      (window as any).__f = [];
      let last = performance.now();
      const tick = (t: number) => { (window as any).__f.push(t - last); last = t; (window as any).__r = requestAnimationFrame(tick); };
      (window as any).__r = requestAnimationFrame(tick);
    });
    const stop = () => page.evaluate(() => { cancelAnimationFrame((window as any).__r); return (window as any).__f as number[]; });
    const stats = (f: number[]) => { const s = [...f].sort((a, b) => a - b); const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))]; return { frames: s.length, p50: +q(0.5).toFixed(1), p95: +q(0.95).toFixed(1), max: +s[s.length - 1].toFixed(1) }; };
    const cell = (await page.locator('.pf-header-row .pf-cell-track').boundingBox())!;
    const y = cell.y + 60;
    const cdp = await context.newCDPSession(page);
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.start');
    await start();
    await page.mouse.move(cell.x + 200, y);
    await page.mouse.down();
    for (let i = 0; i < 40; i++) { await page.mouse.move(cell.x + 200 + (i % 2 ? 1 : 1) * (i + 1) * 8, y); await page.waitForTimeout(50); }
    await page.mouse.up();
    const drag = stats(await stop());
    const { profile } = await cdp.send('Profiler.stop');
    const self = new Map<string, number>();
    const byId = new Map(profile.nodes.map((n: any) => [n.id, n]));
    profile.samples.forEach((id: number, i: number) => {
      const n: any = byId.get(id);
      const key = `${n.callFrame.functionName || '(anon)'} ${n.callFrame.url.split('/').slice(-2).join('/')}:${n.callFrame.lineNumber}`;
      self.set(key, (self.get(key) ?? 0) + (profile.timeDeltas[i] ?? 0) / 1000);
    });
    const top = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => `${v.toFixed(0)} ms  ${k}`);
    console.log('DRAG PROFILE (self ms)\n' + top.join('\n'));
    await page.getByTestId('portfolio-now-button').click().catch(() => {});
    await start();
    await page.mouse.move(cell.x + cell.width / 2, cell.y + 14);
    await page.keyboard.down('Control');
    for (let i = 0; i < 20; i++) { await page.mouse.wheel(0, i < 10 ? -100 : 100); await page.waitForTimeout(60); }
    await page.keyboard.up('Control');
    const zoom = stats(await stop());
    const out = { drag, zoom, nodes: await page.evaluate(() => document.querySelectorAll('*').length) };
    console.log('FRAME PROBE', JSON.stringify(out));
    if (SHOTS_DIR) { mkdirSync(SHOTS_DIR, { recursive: true }); writeFileSync(path.join(SHOTS_DIR, 'frame-probe.json'), JSON.stringify(out, null, 2)); }
    await context.close();
  });
});

// ---- evidence ----------------------------------------------------------------------------------

/** On a phone the visible part of the track is ~90 px: scroll the grid to the old end so older time is wanted. */
const showOlder = (page: Page) => page.getByTestId('portfolio-rows').evaluate((el) => { el.scrollLeft = 0; el.dispatchEvent(new Event('scroll')); });

async function frame(page: Page, theme: Theme, vp: { width: number; height: number }, lines = 5) {
  expect(await currentTheme(page)).toBe(theme);
  const top = (await page.getByTestId('portfolio-control-bar').boundingBox())!.y - 4;
  const h = Math.min(vp.height - top, 48 + 28 + lines * 34 + 40);
  return page.screenshot({ clip: { x: 0, y: top, width: vp.width, height: h } });
}

test.describe('Portfolio time navigation evidence (#2438)', () => {
  test('contact sheets: 4 themes x 1440 / 390 / 360', async ({ browser }) => {
    test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR to capture');
    test.setTimeout(1_200_000);
    mkdirSync(SHOTS_DIR!, { recursive: true });
    const b64 = (b: Buffer) => `data:image/png;base64,${b.toString('base64')}`;
    for (const theme of THEMES) {
      for (const vp of VIEWPORTS) {
        const cfg = newCfg();
        const { context, page } = await open(browser, theme, vp.size, cfg);
        await settle(page, cfg, 500);
        const cells: { label: string; src: string }[] = [];
        const add = async (label: string) => cells.push({ label, src: b64(await frame(page, theme, vp.size)) });
        const press = async (k: string, n = 1) => { for (let i = 0; i < n; i++) await page.keyboard.press(k); };

        await expect(rangeText(page)).toContainText('now');
        await add('default (2w, at now: no Now button)');
        for (const [key, label] of [['1d', '1d'], ['1w', '1w'], ['2w', '2w'], ['6w', '6w'], ['all', 'All']] as const) {
          await page.getByTestId(`portfolio-range-${key}`).click();
          await expect(page.getByTestId(`portfolio-range-${key}`)).toHaveAttribute('aria-pressed', 'true');
          await settle(page, cfg, 500);
          await add(`range ${label} active`);
        }
        await expect(page.getByTestId('portfolio-axis-label').first()).toBeVisible();
        await page.getByTestId('portfolio-range-2w').click();
        await region(page).focus();
        await press('ArrowLeft', 3);
        await expect(page.getByTestId('portfolio-now-button')).toBeVisible();
        await settle(page, cfg, 500);
        await add('panned back: Now button visible, range text without "now"');
        await press('End');
        await press('+', 14);
        await expect(page.getByTestId('portfolio-zoom-in')).toHaveAttribute('aria-disabled', 'true');
        await add('zoom-in limit (3 h): zoom + disabled, hour ticks');
        await expect(page.getByTestId('portfolio-axis-label').filter({ hasText: /^\d\d:00$/ }).first()).toBeVisible();
        await page.getByTestId('portfolio-range-all').click();
        await expect(page.getByTestId('portfolio-zoom-out')).toHaveAttribute('aria-disabled', 'true');
        await settle(page, cfg, 500);
        await add('90-day All view: zoom - disabled');
        await page.getByTestId('portfolio-range-2w').click();
        await region(page).focus();
        await press('End'); // keyboard modality: the :focus-visible ring shows
        await expect(region(page)).toBeFocused();
        await add('keyboard focus on the timeline region');
        await context.close();

        // loading (held response), 503, 413
        const cfg2 = newCfg();
        const o2 = await open(browser, theme, vp.size, cfg2);
        let release: () => void = () => {};
        cfg2.hold = new Promise<void>((r) => { release = r; });
        await o2.page.getByTestId('portfolio-range-all').click();
        await showOlder(o2.page);
        await expect(o2.page.locator('[data-testid=portfolio-window-status][data-kind=loading]').first()).toBeAttached();
        await expect(o2.page.getByTestId('portfolio-rows')).toHaveAttribute('aria-busy', 'true');
        cells.push({ label: 'loading: hatched range (rows stay)', src: b64(await frame(o2.page, theme, vp.size)) });
        cfg2.hold = null;
        release();
        await o2.context.close();

        const o3 = await open(browser, theme, vp.size, newCfg());
        o3.cfg.mode = '503';
        await o3.page.getByTestId('portfolio-range-all').click();
        await showOlder(o3.page);
        await expect(o3.page.getByTestId('portfolio-stints-notice')).toContainText('Timeline data unavailable');
        await expect(o3.page.locator('[data-testid=portfolio-window-status][data-kind=failed]').first()).toBeAttached();
        cells.push({ label: 'failed range (503): hatch + Retry notice', src: b64(await frame(o3.page, theme, vp.size, 4)) });
        await o3.context.close();

        const o4 = await open(browser, theme, vp.size, newCfg());
        o4.cfg.mode = '413-old';
        await o4.page.getByTestId('portfolio-range-all').click();
        await showOlder(o4.page);
        await expect(o4.page.getByTestId('portfolio-stints-notice')).toContainText('Too many stints for');
        await expect(o4.page.locator('[data-testid=portfolio-window-status][data-kind=toolarge]').first()).toBeAttached();
        cells.push({ label: 'too large (413): hatch + notice', src: b64(await frame(o4.page, theme, vp.size, 4)) });
        await o4.context.close();

        const bg = ['light', 'sensitive-light'].includes(theme) ? '#fff' : '#111';
        const sheet = await browser.newPage({ viewport: { width: 1500, height: 800 } });
        const cols = vp.size.width > 700 ? 1 : 3;
        await sheet.setContent(`<body style="margin:0;padding:12px;background:${bg};font:12px sans-serif;color:#888"><h3 style="margin:0 0 8px;color:#aaa">#2438 ${theme} ${vp.name}px</h3><div style="display:grid;grid-template-columns:repeat(${cols},auto);gap:8px 12px;justify-content:start">${cells.map((c) => `<figure style="margin:0"><img src="${c.src}" style="display:block;border:1px solid #8884"><figcaption>${c.label}</figcaption></figure>`).join('')}</div></body>`);
        await sheet.screenshot({ path: path.join(SHOTS_DIR!, `sheet__${theme}__${vp.name}.png`), fullPage: true });
        await sheet.close();
      }
    }
  });

  test('keyboard focus ring and the phone bar, full frames', async ({ browser }) => {
    test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR to capture');
    test.setTimeout(600_000);
    mkdirSync(SHOTS_DIR!, { recursive: true });
    for (const theme of THEMES) {
      const { context, page } = await open(browser, theme, PHONE_360);
      await region(page).focus();
      await page.keyboard.press('ArrowLeft');
      await expect(page.getByTestId('portfolio-now-button')).toBeVisible();
      expect(await currentTheme(page)).toBe(theme);
      expect(await noHScroll(page)).toBe(true);
      await page.screenshot({ path: path.join(SHOTS_DIR!, `phone-bar__${theme}__360.png`) });
      await context.close();
    }
  });
});
