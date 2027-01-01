import { test, expect, type Browser, type Page } from '@playwright/test';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';

/**
 * Issue #2487 (Portfolio P14, AC9): degraded-state coverage. No state may crash the page, scroll it
 * horizontally or leave a blank screen: no projects, no sessions in scope, no match, 413 / 503 / network
 * failures (with Retry), partial data, a history rebuild running, an old Backend without the newer fields
 * (no `history`, `history_rebuild`, `limits`, no turns API) and an old/new mismatch where the sessions payload
 * has no `finished_turn_count` / `read_up_to` (nothing may read as unread). With E2E_SHOTS_DIR set, one
 * contact sheet per theme is written (`degraded__<theme>.png`: 1440 and 390 frames of every state).
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const D = 86400;
const H = 3600;
const ids: Record<string, string> = {};
const NAMES = ['dg-running', 'dg-paused', 'dg-error', 'dg-unread', 'dg-idle', 'dg-stopped'];
const iso = (agoS: number) => new Date(Date.now() - agoS * 1000).toISOString();

type Opts = {
  sessions?: 'real' | 'none' | 'old';
  projects?: 'real' | 'none';
  stints?: 'ok' | '413' | '503' | 'abort' | 'partial' | 'old' | 'rebuild';
  turns?: '404' | '500';
};

function sessionRows(rows: any[], old: boolean) {
  return rows.map((s: any) => {
    const n = s.name as string;
    const base = { ...s, last_activity_at: iso(2 * H) };
    const o: any = {
      'dg-running': { state: 'active', is_processing: true },
      'dg-paused': { state: 'paused' },
      'dg-error': { state: 'error' },
      'dg-unread': { state: 'active', is_processing: false, last_completion_at: iso(H), read_through_at: iso(5 * H), finished_turn_count: 3, read_up_to: 1 },
      'dg-idle': { state: 'active', is_processing: false, finished_turn_count: 1, read_up_to: 1 },
      'dg-stopped': { state: 'terminated' },
    }[n] ?? {};
    const out = { ...base, ...o };
    if (old) { delete out.finished_turn_count; delete out.read_up_to; out.last_completion_at = iso(H); out.read_through_at = iso(5 * H); }
    return out;
  });
}

function stintsBody(since: number, until: number, kind: NonNullable<Opts['stints']>) {
  const t = Date.now() / 1000;
  const types = ['processing', 'paused', 'error'];
  const list = kind === 'partial' ? NAMES.slice(0, 3) : NAMES; // partial: three sessions have no entry at all
  const sessions = list.map((n, i) => {
    const stints = [{ type: types[i % 3], start: t - (i + 2) * H, end: t - (i + 1) * H }, { type: 'processing', start: t - 20 * 60, end: null as any }];
    const s: any = {
      session_id: ids[n], project_id: ids.alpha, created_at: t - 10 * D, first_seen_at: t - 10 * D, has_lifecycle_rows: kind !== 'partial' || i !== 1,
      last_activity_at: t, current_state: 'active', current_is_processing: false,
      history: { coverage: kind === 'partial' ? (['partial', 'unrebuildable', 'pending'][i] ?? 'complete') : kind === 'rebuild' ? 'rebuilding' : 'complete', covered_from: t - 6 * D },
      stints: stints.filter((x) => (x.end ?? t) >= since && x.start <= until),
    };
    if (kind === 'old') delete s.history;
    return s;
  });
  const body: any = { server_time: t, since, until, limits: { max_window_days: 90, max_sessions: 1000, max_rows: 100000, max_stints: 20000 }, sessions };
  if (kind === 'rebuild') body.history_rebuild = { state: 'running', sessions_total: 40, sessions_done: 7, sessions_unrebuildable: 1, generation: 3 };
  if (kind === 'old') delete body.limits;
  return body;
}

async function open(browser: Browser, theme: Theme, vp: { width: number; height: number }, o: Opts = {}, hash = '/portfolio') {
  const context = await browser.newContext({ viewport: vp });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|net::ERR/.test(m.text())) errors.push(m.text()); });
  const state = { mode: o.stints ?? 'ok', requests: 0 };
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = o.sessions === 'none' ? [] : sessionRows(body.sessions, o.sessions === 'old');
    await route.fulfill({ response: res, json: body });
  });
  if (o.projects === 'none') {
    await page.route('**/api/projects', async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      const res = await route.fetch();
      const body = await res.json();
      for (const k of Object.keys(body)) if (Array.isArray(body[k])) body[k] = [];
      await route.fulfill({ response: res, json: body });
    });
  }
  await page.route('**/api/portfolio/stints**', async (route) => {
    state.requests++;
    const m = state.mode;
    if (m === 'abort') return route.abort('connectionrefused');
    if (m === '503') return route.fulfill({ status: 503, json: { detail: { code: 'audit_unavailable', message: 'Audit subsystem not available' } } });
    if (m === '413') return route.fulfill({ status: 413, json: { detail: { code: 'response_too_large', limit: 'sessions', max: 1000, actual: 1500, hint: 'narrow the scope' } } });
    const u = new URL(route.request().url());
    await route.fulfill({ json: stintsBody(Number(u.searchParams.get('since')), Number(u.searchParams.get('until')), m as any) });
  });
  await page.route('**/api/portfolio/history-rebuild**', (route) => route.fulfill({ json: { history_rebuild: { state: 'running', sessions_total: 40, sessions_done: 8, sessions_unrebuildable: 1, generation: 3 } } }));
  if (o.turns) await page.route('**/api/sessions/*/turns*', (route) => route.fulfill({ status: Number(o.turns), json: { detail: o.turns === '404' ? 'Not Found' : 'unavailable' } }));
  await page.goto(`/#${hash}`);
  return { context, page, errors, state };
}

const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
const sessRows = (p: Page) => p.locator('[data-testid=portfolio-session-row]');
const placeholder = (p: Page) => p.locator('.pf-placeholder');
const rowsReady = async (p: Page, n = NAMES.length) => {
  await expect(p.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await expect(sessRows(p)).toHaveCount(n, { timeout: 20_000 });
};
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
const PHONE_360 = { width: 360, height: 740 };

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  ids.alpha = await createProject(api, 'Alpha Project');
  for (const n of NAMES) ids[n] = await createSession(api, ids.alpha, n);
});

test.describe('Portfolio degraded states (#2487)', () => {
  test('no projects: a plain explanation, no rows, no errors', async ({ browser }) => {
    const { context, page, errors } = await open(browser, 'light', PHONE_360, { projects: 'none', sessions: 'none' });
    await expect(placeholder(page)).toContainText('No projects yet');
    await expect(page.getByTestId('portfolio-rows')).toHaveCount(0);
    expect(await noHScroll(page)).toBe(true);
    expect(errors).toEqual([]);
    await context.close();
  });

  test('no sessions in scope: the placeholder names the scope', async ({ browser }) => {
    const all = await open(browser, 'light', DESKTOP, { sessions: 'none' });
    await expect(placeholder(all.page)).toContainText('No sessions in all projects yet.');
    expect(all.errors).toEqual([]);
    await all.context.close();
    const one = await open(browser, 'light', DESKTOP, { sessions: 'none' }, `/portfolio?project=${ids.alpha}`);
    await expect(placeholder(one.page)).toContainText('No sessions in Alpha Project yet.');
    await one.context.close();
  });

  test('no match: empty state with Clear; the status filter at zero too', async ({ browser }) => {
    const { context, page, errors } = await open(browser, 'light', PHONE);
    await rowsReady(page);
    await page.getByTestId('portfolio-options-button').click();
    await page.getByTestId('portfolio-search-input').fill('zzz-no-such-session');
    await page.getByTestId('portfolio-options-button').click();
    await expect(page.getByTestId('portfolio-empty')).toContainText('No sessions match');
    expect(await noHScroll(page)).toBe(true);
    await page.getByTestId('portfolio-empty-clear').click();
    await rowsReady(page);
    expect(errors).toEqual([]);
    await context.close();
  });

  test('503: rows stay, a notice with Retry shows, Retry recovers', async ({ browser }) => {
    const { context, page, errors, state } = await open(browser, 'light', DESKTOP, { stints: '503' });
    await rowsReady(page);
    await expect(page.getByTestId('portfolio-stints-notice')).toContainText('Timeline data unavailable (audit not available).');
    state.mode = 'ok';
    await page.getByTestId('portfolio-stints-retry').click();
    await expect(page.getByTestId('portfolio-stints-notice')).toHaveCount(0);
    await expect(page.locator(`[data-session-id="${ids['dg-running']}"] [data-stint]`).first()).toBeVisible();
    expect(errors).toEqual([]);
    await context.close();
  });

  test('network failure: the same notice and a working Retry; the page itself keeps working', async ({ browser }) => {
    const { context, page, errors, state } = await open(browser, 'light', PHONE, { stints: 'abort' });
    await rowsReady(page);
    await expect(page.getByTestId('portfolio-stints-notice')).toContainText('Timeline data unavailable');
    expect(await noHScroll(page)).toBe(true);
    await page.getByTestId('portfolio-options-button').click(); // controls still respond (issue #2612: phones have no state chips in the bar)
    await expect(page.getByTestId('portfolio-options-panel')).toBeVisible();
    await page.getByTestId('portfolio-options-button').click();
    state.mode = 'ok';
    await page.getByTestId('portfolio-stints-retry').click();
    await expect(page.getByTestId('portfolio-stints-notice')).toHaveCount(0);
    // the failed fetch is logged once by the API client (expected); nothing else may be
    expect(errors.filter((e) => !/^API request failed: TypeError: Failed to fetch/.test(e))).toEqual([]);
    await context.close();
  });

  test('413 (too many sessions): a notice naming the fix, no retry loop, rows stay', async ({ browser }) => {
    const { context, page, errors, state } = await open(browser, 'light', DESKTOP, { stints: '413' });
    await rowsReady(page);
    await expect(page.getByTestId('portfolio-stints-notice')).toContainText('Too many sessions in this scope');
    await expect(page.getByTestId('portfolio-stints-retry')).toHaveCount(0);
    const n = state.requests;
    await page.waitForTimeout(1500);
    expect(state.requests).toBe(n);
    expect(errors).toEqual([]);
    await context.close();
  });

  test('partial data: sessions without a stints entry and every coverage value render without errors', async ({ browser }) => {
    const { context, page, errors } = await open(browser, 'light', DESKTOP, { stints: 'partial' });
    await rowsReady(page);
    await expect(page.locator(`[data-session-id="${ids['dg-running']}"] [data-stint]`).first()).toBeVisible();
    for (const n of ['dg-error', 'dg-unread', 'dg-idle']) await expect(page.locator(`[data-session-id="${ids[n]}"]`)).toBeVisible();
    expect(await noHScroll(page)).toBe(true);
    expect(errors).toEqual([]);
    await context.close();
  });

  test('history rebuild running: the indicator shows with rows and the 413/503-free grid intact', async ({ browser }) => {
    const { context, page, errors } = await open(browser, 'light', PHONE_360, { stints: 'rebuild' });
    await rowsReady(page);
    await expect(page.getByTestId('portfolio-history-rebuild')).toHaveText(/Rebuilding history… 7 of 40/);
    expect(await noHScroll(page)).toBe(true);
    expect(errors).toEqual([]);
    await context.close();
  });

  test('old Backend: no history, no history_rebuild, no limits', async ({ browser }) => {
    const { context, page, errors } = await open(browser, 'light', DESKTOP, { stints: 'old' });
    await rowsReady(page);
    await expect(page.locator(`[data-session-id="${ids['dg-running']}"] [data-stint]`).first()).toBeVisible();
    await expect(page.getByTestId('portfolio-history-rebuild')).toHaveCount(0);
    await expect(page.getByTestId('portfolio-stints-notice')).toHaveCount(0);
    expect(await noHScroll(page)).toBe(true);
    expect(errors).toEqual([]);
    await context.close();
  });

  test('turn panel: a failing turns API shows the error state with Retry; a missing route (404, old Backend) shows the same state, not a silent close', async ({ browser }) => {
    const bad = await open(browser, 'light', DESKTOP, { turns: '500' });
    await rowsReady(bad.page);
    await bad.page.evaluate((h) => { location.hash = h; }, `/portfolio?panel=${ids['dg-idle']}`);
    await expect(bad.page.getByTestId('turn-error')).toBeVisible({ timeout: 10_000 });
    await expect(bad.page.getByTestId('turn-retry')).toBeVisible();
    expect(bad.errors).toEqual([]);
    await bad.context.close();
    // a route 404 from an old Backend (detail "Not Found", no turns route) is not "session gone": error state + Retry
    const old = await open(browser, 'light', DESKTOP, { turns: '404' });
    await rowsReady(old.page);
    await old.page.evaluate((h) => { location.hash = h; }, `/portfolio?panel=${ids['dg-idle']}`);
    await expect(old.page.getByTestId('turn-error')).toBeVisible({ timeout: 10_000 });
    await expect(old.page.getByTestId('turn-retry')).toBeVisible();
    await expect(sessRows(old.page)).toHaveCount(NAMES.length);
    expect(old.errors).toEqual([]);
    await old.context.close();
  });

  test('old/new mismatch: sessions without finished_turn_count / read_up_to show nothing unread and nothing crashes', async ({ browser }) => {
    const { context, page, errors } = await open(browser, 'light', DESKTOP, { sessions: 'old' });
    await rowsReady(page);
    await expect(page.locator('[data-testid=portfolio-session-row][aria-label*=", unread,"]')).toHaveCount(0);
    await expect(page.getByTestId('portfolio-status-counts')).not.toContainText(/Unread, [1-9]/);
    await expect(page.getByTestId('portfolio-sum-error').first()).toBeAttached();
    // Mark read / Mark unread must not be offered for a row without counters, and the menu still opens
    await sessRows(page).first().getByTestId('portfolio-menu-button').click();
    await expect(page.getByTestId('portfolio-menu')).toBeVisible();
    await expect(page.getByTestId('portfolio-menu-item-mark-read')).toHaveCount(0);
    expect(errors).toEqual([]);
    await context.close();
  });

  test.describe('evidence sheets', () => {
    test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR to capture');
    for (const theme of THEMES) {
      test(`contact sheet ${theme}`, async ({ browser }) => {
        test.setTimeout(240_000);
        const frames: Frame[] = [];
        const cases: [string, Opts, { width: number; height: number }, string, (p: Page) => Promise<void>][] = [
          ['no projects', { projects: 'none', sessions: 'none' }, DESKTOP, '/portfolio', async (p) => { await expect(placeholder(p)).toBeVisible(); }],
          ['no sessions in scope', { sessions: 'none' }, PHONE, `/portfolio?project=${ids.alpha}`, async (p) => { await expect(placeholder(p)).toContainText('No sessions in'); }],
          ['503', { stints: '503' }, DESKTOP, '/portfolio', async (p) => { await expect(p.getByTestId('portfolio-stints-notice')).toBeVisible(); }],
          ['network failure', { stints: 'abort' }, PHONE, '/portfolio', async (p) => { await expect(p.getByTestId('portfolio-stints-notice')).toBeVisible(); }],
          ['413', { stints: '413' }, DESKTOP, '/portfolio', async (p) => { await expect(p.getByTestId('portfolio-stints-notice')).toBeVisible(); }],
          ['partial data', { stints: 'partial' }, DESKTOP, '/portfolio', async (p) => { await rowsReady(p); }],
          ['history rebuild', { stints: 'rebuild' }, PHONE, '/portfolio', async (p) => { await expect(p.getByTestId('portfolio-history-rebuild')).toBeVisible(); }],
          ['old backend', { stints: 'old', sessions: 'old' }, DESKTOP, '/portfolio', async (p) => { await rowsReady(p); }],
          ['turns API failing: panel', { turns: '500' }, PHONE, `/portfolio?panel=${ids['dg-idle']}`, async (p) => { await expect(p.getByTestId('turn-error')).toBeVisible(); }],
          ['turns route 404: panel', { turns: '404' }, PHONE, `/portfolio?panel=${ids['dg-idle']}`, async (p) => { await expect(p.getByTestId('turn-error')).toBeVisible(); }],
        ];
        for (const [label, o, vp, hash, ready] of cases) {
          const { context, page } = await open(browser, theme, vp, o, hash);
          await ready(page);
          await page.waitForTimeout(300);
          expect(await noHScroll(page)).toBe(true);
          await frame(page, theme, `${label} @${vp.width}`, frames, vp.width > 800 ? 420 : 520);
          await context.close();
        }
        await sheet(browser, SHOTS_DIR!, `degraded__${theme}`, `#2487 degraded states (${theme})`, frames, 3);
      });
    }
  });
});
