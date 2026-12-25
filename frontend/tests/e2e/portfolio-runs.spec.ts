import { test, expect, type Browser, type Page } from '@playwright/test';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';
import { SCENARIOS, serveTurns } from './helpers/turnsFixture';

/**
 * Issue #2537: runs and resets on the Portfolio timeline.
 *
 * Real Backend (mock SDK) supplies projects and sessions; GET /api/portfolio/stints is answered in the browser
 * by a fixture that mirrors the real endpoint's run semantics (runs=current, session_id, resets, run numbers),
 * and the turns API for one session (the panel header line).
 *   E2E_SHOTS_DIR  write contact sheets (4 themes x 1440 / 390; current run only, placeholder + ticks + chip,
 *                  an expanded run, the muted ticks of a scheduled session, the panel header line)
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const D = 86400;
const H = 3600;
const nowS = () => Date.now() / 1000;
const VIEWPORTS = [
  { name: '1440', size: { width: 1440, height: 900 } },
  { name: '390', size: { width: 390, height: 844 } },
];
const THEME_SET: readonly Theme[] = SHOTS_DIR ? THEMES : ['light'];

type Stint = { type: string; start: number; end: number | null };
type Reset = { at: number; source: string; kind: string };
interface Fx { name: string; first: number; resets: Reset[]; stints: Stint[] }
const ids: Record<string, string> = {};
const byId: Record<string, Fx> = {};

const st = (daysAgo: number, hours: number, type = 'processing'): Stint => ({ type, start: nowS() - daysAgo * D, end: nowS() - daysAgo * D + hours * H });
const owner = (daysAgo: number): Reset => ({ at: nowS() - daysAgo * D, source: 'owner', kind: 'reset' });
const queued = (daysAgo: number): Reset => ({ at: nowS() - daysAgo * D, source: 'queue', kind: 'reset' });
const FIXTURES: Fx[] = [
  // three runs: before 9 d, 9 d .. 4 d, since 4 d
  { name: 'docs-rewrite', first: 13 * D, resets: [owner(9), owner(4)], stints: [st(12, 5), st(11, 3, 'paused'), st(10, 2), st(8, 6), st(7, 1, 'error'), st(6, 4), st(3, 2), st(2, 1, 'paused'), st(0.5, 1)] },
  // scheduled hourly session: automated resets only
  { name: 'sched-hourly', first: 10 * D, resets: [...Array.from({ length: 40 }, (_, i) => queued(4 - i * 0.1)), { at: nowS() - 1 * D, source: 'clear', kind: 'clear' }], stints: Array.from({ length: 30 }, (_, i) => st(3.4 - i * 0.11, 0.2)) },
  { name: 'plain-c', first: 10 * D, resets: [], stints: [st(5, 3), st(2, 1, 'error'), st(0.2, 1)] },
  // six runs: the per-session cap
  { name: 'many-runs', first: 20 * D, resets: [owner(16), owner(13), owner(10), owner(7), owner(4)], stints: [st(18, 1), st(15, 1), st(12, 1), st(9, 1), st(6, 1), st(2, 1)] },
  // first run is older than 90 days
  { name: 'old-runs', first: 130 * D, resets: [owner(100), owner(30)], stints: [st(120, 2), st(60, 2), st(10, 2)] },
];

const requests: URLSearchParams[] = [];
function runStart(f: Fx) {
  const b = f.resets.filter((r) => r.source !== 'queue' && r.source !== 'clear');
  return b.length ? b[b.length - 1].at : null;
}
function sessionPayload(f: Fx, id: string, since: number, until: number, clip: boolean) {
  const t = nowS();
  const boundary = f.resets.filter((r) => r.source !== 'queue' && r.source !== 'clear');
  const rs = runStart(f);
  let k = boundary.length;
  const inWin = f.resets.filter((r) => r.at >= since && r.at <= until).sort((a, b) => b.at - a.at);
  const resets = inWin.map((r) => {
    const isB = r.source !== 'queue' && r.source !== 'clear';
    const out = { at: r.at, kind: r.kind, source: r.source, boundary: isB, run: isB ? k + 1 : null };
    if (isB) k -= 1;
    return out;
  }).reverse();
  const lo = clip && rs !== null ? Math.max(since, rs) : since;
  return {
    session_id: id, project_id: ids.project, created_at: t - f.first, first_seen_at: t - f.first, has_lifecycle_rows: true, last_activity_at: t,
    current_state: 'active', current_is_processing: false,
    stints: f.stints.filter((s) => (s.end ?? t) > lo && s.start < until && (!clip || rs === null || s.start >= rs)),
    resets, reset_count: boundary.length, run: boundary.length + 1, run_started_at: rs ?? t - f.first, resets_truncated: false,
  };
}

async function routes(page: Page) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any) => (byId[s.session_id] ? { ...s, state: 'active', is_processing: false, last_activity_at: new Date(Date.now() - 2 * H * 1000).toISOString() } : s));
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/portfolio/stints**', async (route) => {
    const u = new URL(route.request().url());
    requests.push(u.searchParams);
    const since = Number(u.searchParams.get('since'));
    const until = Number(u.searchParams.get('until'));
    const only = u.searchParams.get('session_id');
    const clip = u.searchParams.get('runs') === 'current';
    if (u.searchParams.get('fail') === '413' || (only && byId[only]?.name === 'plain-c')) {
      return route.fulfill({ status: 413, json: { detail: { code: 'response_too_large', limit: 'stints', max: 20000, actual: 30000 } } });
    }
    const sessions = Object.entries(byId).filter(([id]) => !only || id === only).map(([id, f]) => sessionPayload(f, id, since, until, clip));
    await route.fulfill({ json: { server_time: nowS(), since, until, runs: clip ? 'current' : 'all', limits: { max_window_days: 90, max_sessions: 1000, max_rows: 200000, max_stints: 20000 }, sessions } });
  });
  await page.route('**/api/sessions/*/turns*', async (route) => {
    const url = new URL(route.request().url());
    const id = url.pathname.split('/')[3];
    const sc = byId[id]?.name === 'docs-rewrite' ? SCENARIOS['docs-rewrite'] : null;
    if (!sc) return route.continue();
    await route.fulfill({ json: serveTurns(sc, url.searchParams) });
  });
}

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  ids.project = await createProject(api, 'Runs Project');
  for (const f of FIXTURES) {
    const id = await createSession(api, ids.project, f.name);
    ids[f.name] = id;
    byId[id] = f;
  }
});

async function open(browser: Browser, theme: Theme, size = VIEWPORTS[0].size) {
  const context = await browser.newContext({ viewport: size });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  requests.length = 0;
  await routes(page);
  await page.goto('/#/portfolio');
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator(`[data-session-id="${ids['docs-rewrite']}"] [data-stint]`).first()).toBeVisible({ timeout: 20_000 });
  return { context, page, errors };
}
const row = (p: Page, name: string) => p.locator(`[data-session-id="${ids[name]}"]`);

test.describe('Portfolio runs and resets (#2537)', () => {
  test('the base shows the current run only: placeholder, boundary ticks, run chip; scheduled and never-reset sessions differ', async ({ browser }) => {
    const { context, page, errors } = await open(browser, 'light');
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((p) => p.get('runs') === 'current')).toBe(true);
    const a = row(page, 'docs-rewrite');
    await expect(a.getByTestId('portfolio-run-placeholder').first()).toBeVisible();
    await expect(a.getByTestId('portfolio-reset-tick')).toHaveCount(2);
    await expect(a.locator('[data-testid=portfolio-reset-tick][data-boundary=true]')).toHaveCount(2);
    await expect(a.getByTestId('portfolio-run-chip')).toHaveText('run 3');
    await expect(a.getByTestId('portfolio-run-stint')).toHaveCount(0);
    // only current-run stints (the 3 after 4 days ago) are drawn in the base
    expect(await a.locator('.pf-stint[data-stint]').count()).toBeLessThanOrEqual(4);
    const b = row(page, 'sched-hourly');
    expect(await b.locator('[data-testid=portfolio-reset-tick][data-boundary=false]').count()).toBeGreaterThan(5);
    await expect(b.locator('[data-testid=portfolio-reset-tick][data-boundary=true]')).toHaveCount(0);
    await expect(b.getByTestId('portfolio-run-placeholder')).toHaveCount(0);
    await expect(b.getByTestId('portfolio-run-chip')).toHaveCount(0);
    const c = row(page, 'plain-c');
    await expect(c.getByTestId('portfolio-run-placeholder')).toHaveCount(0);
    await expect(c.getByTestId('portfolio-reset-tick')).toHaveCount(0);
    await expect(a).toHaveAttribute('aria-label', /, run 3$/);
    expect(errors).toEqual([]);
    await context.close();
  });

  test('tick tooltips name the run or the automatic reset', async ({ browser }) => {
    const { context, page } = await open(browser, 'light');
    const tick = row(page, 'docs-rewrite').locator('[data-stint][data-tip^="Reset"]').first();
    await tick.hover({ force: true });
    await expect(page.getByTestId('portfolio-stint-tooltip')).toContainText(/Reset · run 2 starts/);
    await page.mouse.move(5, 5);
    await row(page, 'sched-hourly').locator('[data-stint][data-tip^="Reset"]').first().hover({ force: true });
    await expect(page.getByTestId('portfolio-stint-tooltip')).toContainText(/Reset \((queued|cleared)/);
    await context.close();
  });

  test('one run expands with its own request and collapses again; keyboard and aria', async ({ browser }) => {
    const { context, page } = await open(browser, 'light');
    const a = row(page, 'docs-rewrite');
    const seg = a.locator('[data-testid=portfolio-run-segment][data-run="2"]');
    await expect(seg).toHaveAttribute('aria-label', /^Run 2, .* activate to show stints$/);
    await expect(seg).toHaveAttribute('aria-expanded', 'false');
    requests.length = 0;
    await seg.focus();
    await page.keyboard.press('Enter');
    await expect(a.getByTestId('portfolio-run-expanded')).toHaveCount(1);
    expect(requests).toHaveLength(1);
    expect(requests[0].get('session_id')).toBe(ids['docs-rewrite']);
    expect(requests[0].get('runs')).toBe('all');
    await expect(a.getByTestId('portfolio-run-stint').first()).toBeVisible();
    await expect(seg).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Space');
    await expect(a.getByTestId('portfolio-run-expanded')).toHaveCount(0);
    await context.close();
  });

  test('at most 3 runs per session stay expanded (the least recently used collapses)', async ({ browser }) => {
    const { context, page } = await open(browser, 'light');
    await page.getByTestId('portfolio-range-6w').click();
    const m = row(page, 'many-runs');
    for (const n of [1, 2, 3, 4]) {
      await m.locator(`[data-testid=portfolio-run-segment][data-run="${n}"]`).click();
      await expect(m.locator(`[data-testid=portfolio-run-segment][data-run="${n}"]`)).toHaveAttribute('aria-expanded', 'true');
    }
    await expect(m.getByTestId('portfolio-run-expanded')).toHaveCount(3);
    await expect(m.locator('[data-testid=portfolio-run-segment][data-run="1"]')).toHaveAttribute('aria-expanded', 'false');
    await context.close();
  });

  test('the chip menu opens a run and collapses all; a run older than 90 days is not requested', async ({ browser }) => {
    const { context, page } = await open(browser, 'light');
    await page.getByTestId('portfolio-range-all').click();
    const m = row(page, 'many-runs');
    await m.getByTestId('portfolio-run-chip').click();
    await page.getByRole('menu').getByText(/Run 5,/).first().click();
    await expect(m.getByTestId('portfolio-run-expanded')).toHaveCount(1);
    await m.getByTestId('portfolio-run-chip').click();
    await page.getByText('Collapse earlier runs').click();
    await expect(m.getByTestId('portfolio-run-expanded')).toHaveCount(0);
    const o = row(page, 'old-runs');
    const oldSeg = o.locator('[data-testid=portfolio-run-segment][aria-disabled=true]');
    requests.length = 0;
    if (await oldSeg.count()) {
      await oldSeg.first().click();
      expect(requests.filter((p) => p.get('session_id'))).toHaveLength(0);
    }
    await context.close();
  });

  test('a live reset draws the tick and the chip without a reload', async ({ browser }) => {
    const { context, page } = await open(browser, 'light');
    const c = row(page, 'plain-c');
    await expect(c.getByTestId('portfolio-run-chip')).toHaveCount(0);
    byId[ids['plain-c']].resets.push(owner(0.0001));
    await page.evaluate((id) => {
      const pinia = (document.getElementById('app') as any).__vue_app__.config.globalProperties.$pinia;
      const s = pinia._s.get('portfolioStints');
      s.applyReset(id, s.alignedNow());
    }, ids['plain-c']);
    await expect(c.getByTestId('portfolio-run-chip')).toHaveText('run 2');
    await expect(c.locator('[data-testid=portfolio-reset-tick][data-boundary=true]')).toHaveCount(1);
    byId[ids['plain-c']].resets.pop(); // the fixture is shared with the other tests
    await context.close();
  });

  test('the turn panel header names the run for a reset session only', async ({ browser }) => {
    const { context, page } = await open(browser, 'light');
    await row(page, 'docs-rewrite').click({ position: { x: 40, y: 10 } });
    await expect(page.getByTestId('turn-panel')).toBeVisible();
    await expect(page.getByTestId('turn-run')).toHaveText(/^Run 3 · since reset \w{3} \d+$/);
    await expect(page.getByTestId('turn-meta')).toContainText(/in this run/);
    await context.close();
  });

  test('contact sheets: 4 themes x 1440 / 390', async ({ browser }) => {
    test.skip(!SHOTS_DIR, 'E2E_SHOTS_DIR not set');
    test.setTimeout(300_000);
    // frames are crops (the rows; the panel header) at native size, laid out by width
    const crop = async (page: Page, label: string, box: { x: number; y: number; width: number; height: number }, w: number, frames: Frame[]) => {
      frames.push({ label, w, buf: await page.screenshot({ clip: box }) });
    };
    for (const vp of VIEWPORTS) {
      const frames: Frame[] = [];
      const shown = vp.name === '1440' ? 1000 : 390;
      for (const theme of THEME_SET) {
        const { context, page } = await open(browser, theme, vp.size);
        await page.getByTestId('portfolio-range-6w').click().catch(async () => {
          await page.getByTestId('portfolio-options-button').click();
          await page.getByTestId('portfolio-range-6w').click();
          await page.keyboard.press('Escape');
        });
        await page.waitForTimeout(800);
        const grid = async () => {
          const b = (await page.locator('.pf-grid').boundingBox())!;
          return { x: b.x, y: b.y, width: Math.min(b.width, vp.size.width), height: Math.min(215, b.height) };
        };
        await crop(page, `${theme}: current run only (plain-c), placeholder + ticks + run chip (docs-rewrite), muted ticks only (sched-hourly)`, await grid(), shown, frames);
        await row(page, 'docs-rewrite').locator('[data-testid=portfolio-run-segment][data-run="2"]').click();
        await page.waitForTimeout(600);
        await crop(page, `${theme}: run 2 of docs-rewrite expanded (its stints replace the placeholder part)`, await grid(), shown, frames);
        await row(page, 'docs-rewrite').click({ position: { x: 40, y: 10 } });
        await expect(page.getByTestId('turn-run')).toBeVisible();
        await page.waitForTimeout(500);
        const pb = (await page.getByTestId('turn-panel').boundingBox())!;
        await crop(page, `${theme}: turn panel header run line`, { x: pb.x, y: pb.y, width: pb.width, height: 120 }, vp.name === '1440' ? Math.round(pb.width) : 390, frames);
        await context.close();
      }
      await sheet(browser, SHOTS_DIR!, `runs-${vp.name}`, `#2537 runs and resets at ${vp.name}`, frames, vp.name === '1440' ? 2 : 3);
    }
  });
});
