import { test, expect, type Browser, type Page } from '@playwright/test';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';
import { sheet, type Frame } from './helpers/contactSheet';
import { SCENARIOS, serveTurns } from './helpers/turnsFixture';

/**
 * Issue #2548: previous (archived) runs in the Portfolio turn panel.
 *
 * Real Backend (mock SDK) supplies projects and sessions; the run list, the archive turns route, the live turns
 * route and the stints endpoint are answered in the browser (the live scenario is `docs-rewrite`; its runs: 3 and 1 have
 * archives, 2 does not).
 *   E2E_SHOTS_DIR  write contact sheets (4 themes x 1440 / 390: collapsed disclosure, expanded list with a run without
 *                  archive, an archived run, the timeline segment -> panel path)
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

const ids: Record<string, string> = {};
const archiveHits: string[] = [];
const T = () => nowS();
// boundaries (owner resets): run 1 ends 21 d ago, run 2 ends 14 d ago, run 3 ends 7 d ago; the current run is 4
const B = [21, 14, 7];
const RUNS = () => ({
  session_id: ids.live, run: 4, run_count: 3, truncated: false,
  runs: [
    { number: 3, started_at: T() - 14 * D, ended_at: T() - 7 * D, archive_id: 'A3', available: true, reason: null, turns: 9 },
    { number: 2, started_at: T() - 21 * D, ended_at: T() - 14 * D, archive_id: null, available: false, reason: 'no_archive', turns: null },
    { number: 1, started_at: T() - 30 * D, ended_at: T() - 21 * D, archive_id: 'A1', available: true, reason: null, turns: 4 },
  ],
});
const ARCHIVES: Record<string, string> = { A3: 'nightly-report', A1: 'flaky-tests' };

function stintsBody(since: number, until: number) {
  const t = T();
  const resets = B.map((d, i) => ({ at: t - d * D, kind: 'reset', source: 'owner', boundary: true, run: i + 2 })).filter((r) => r.at >= since && r.at <= until);
  const stints = [
    { type: 'processing', start: t - 25 * D, end: t - 25 * D + 3 * H }, { type: 'paused', start: t - 17 * D, end: t - 17 * D + 2 * H },
    { type: 'processing', start: t - 10 * D, end: t - 10 * D + 4 * H }, { type: 'processing', start: t - 3 * D, end: t - 3 * D + 2 * H },
  ];
  return {
    server_time: t, since, until, runs: 'current', limits: { max_window_days: 90, max_sessions: 1000, max_rows: 200000, max_stints: 20000 },
    sessions: [{
      session_id: ids.live, project_id: ids.project, created_at: t - 31 * D, first_seen_at: t - 30 * D, has_lifecycle_rows: true, last_activity_at: t, current_state: 'active', current_is_processing: false,
      stints: stints.filter((s) => s.start >= t - B[2] * D && s.start < until), resets, reset_count: 3, run: 4, run_started_at: t - 7 * D, resets_truncated: false,
    }],
  };
}

async function routes(page: Page, mode: { archive404?: boolean } = {}) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any) => (s.session_id === ids.live ? { ...s, state: 'active', is_processing: false, last_activity_at: new Date(Date.now() - 2 * H * 1000).toISOString() } : s));
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/portfolio/stints**', async (route) => {
    const u = new URL(route.request().url());
    await route.fulfill({ json: stintsBody(Number(u.searchParams.get('since')), Number(u.searchParams.get('until'))) });
  });
  await page.route('**/api/portfolio/sessions/*/runs', async (route) => {
    const id = new URL(route.request().url()).pathname.split('/')[4];
    if (id !== ids.live) return route.fulfill({ json: { session_id: id, run: 1, runs: [], run_count: 0, truncated: false } });
    await route.fulfill({ json: RUNS() });
  });
  await page.route('**/api/projects/*/archives/*/*/turns*', async (route) => {
    const url = new URL(route.request().url());
    archiveHits.push(url.pathname);
    if (mode.archive404) return route.fulfill({ status: 404, json: { detail: 'Archive not found' } });
    const aid = url.pathname.split('/')[6];
    const sc = SCENARIOS[ARCHIVES[aid]];
    // like the real route: archived turns carry no resources (the archive session view has them)
    const page = serveTurns(sc, url.searchParams);
    await route.fulfill({ json: { ...page, turns: page.turns.map((t: any) => ({ ...t, resources: [] })), archived: true, archive_id: aid } });
  });
  await page.route('**/api/sessions/*/turns*', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.split('/')[3] !== ids.live) return route.continue();
    await route.fulfill({ json: serveTurns(SCENARIOS['docs-rewrite'], url.searchParams) });
  });
}

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  ids.project = await createProject(api, 'Runs Panel Project');
  ids.live = await createSession(api, ids.project, 'docs-rewrite');
  ids.plain = await createSession(api, ids.project, 'plain-session');
});

async function open(browser: Browser, theme: Theme, size = VIEWPORTS[0].size, mode = {}) {
  const context = await browser.newContext({ viewport: size });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  archiveHits.length = 0;
  await routes(page, mode);
  await page.goto('/#/portfolio');
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator(`[data-session-id="${ids.live}"]`)).toBeVisible({ timeout: 20_000 });
  return { context, page, errors };
}
const row = (p: Page, id: string) => p.locator(`[data-session-id="${id}"]`);
async function openPanel(page: Page, id = ids.live) {
  await row(page, id).click({ position: { x: 40, y: 10 } });
  await expect(page.getByTestId('turn-panel')).toBeVisible();
  await expect(page.getByTestId('turn-name')).toBeVisible();
}
async function expandRuns(page: Page) {
  const toggle = page.getByTestId('turn-runs-toggle');
  await toggle.scrollIntoViewIfNeeded();
  await toggle.click();
  await expect(page.getByTestId('turn-runs-list')).toBeVisible();
}

test.describe('Previous runs in the turn panel (#2548)', () => {
  test('collapsed disclosure, expanded list newest first, a run without archive is disabled with its reason, no archive read yet', async ({ browser }) => {
    const { context, page, errors } = await open(browser, 'light');
    await openPanel(page);
    const toggle = page.getByTestId('turn-runs-toggle');
    await expect(toggle).toContainText('Previous runs · 3');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expandRuns(page);
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const rows = page.locator('[data-testid=turn-runs] [data-run]');
    expect(await rows.evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.run))).toEqual(['3', '2', '1']);
    await expect(rows.nth(0)).toContainText('9 turns');
    const off = page.locator('[data-testid=turn-runs] [data-run="2"]');
    await expect(off.getByTestId('turn-run-unavailable')).toHaveText('No archive kept');
    await expect(off.getByTestId('turn-run-open')).toBeDisabled();
    expect(archiveHits).toEqual([]); // no archive content until Open
    // keyboard: the disclosure is a button
    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('turn-runs-list')).toBeHidden();
    expect(errors).toEqual([]);
    await context.close();
  });

  test('a session that never reset has no disclosure', async ({ browser }) => {
    const { context, page } = await open(browser, 'light');
    await row(page, ids.plain).click({ position: { x: 40, y: 10 } });
    await expect(page.getByTestId('turn-panel')).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page.getByTestId('turn-runs')).toHaveCount(0);
    await context.close();
  });

  test('Open: banner, read-only, URL state, stepping, Back to current run; reload and Back round trip', async ({ browser }) => {
    const { context, page, errors } = await open(browser, 'light');
    await openPanel(page);
    await expandRuns(page);
    await page.locator('[data-testid=turn-runs] [data-run="3"]').getByTestId('turn-run-open').click();
    const banner = page.getByTestId('turn-run-banner');
    await expect(banner).toBeVisible();
    await expect(page.getByTestId('turn-run-banner-text')).toHaveText(/^Run 3 · archived · \w{3} \d+(, \d{4})? to \w{3} \d+(, \d{4})?$/);
    await expect(page).toHaveURL(/panel=.*&run=A3|run=A3.*panel=/);
    await expect(page.getByTestId('turn-meta')).toContainText('Turn 9 of 9 (latest) in this run');
    for (const gone of ['turn-reply', 'turn-mark-read', 'turn-mode', 'turn-menu', 'turn-runs']) await expect(page.getByTestId(gone)).toHaveCount(0);
    await expect(page.getByTestId('turn-open-session')).toHaveAttribute('aria-label', 'View in archive at this turn');
    // stepping works and records the turn in the URL
    await page.getByTestId('turn-older').click();
    await expect(page.getByTestId('turn-meta')).toContainText('Turn 8 of 9');
    await expect(page).toHaveURL(/turn=8/);
    // reload keeps the run and the turn
    await page.reload();
    await expect(page.getByTestId('turn-run-banner')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('turn-meta')).toContainText('Turn 8 of 9');
    await expect(page.getByTestId('turn-run-banner-text')).toHaveText(/^Run 3 · archived/);
    // Esc: back to the current run, then close
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('turn-run-banner')).toHaveCount(0);
    await expect(page.getByTestId('turn-panel')).toBeVisible();
    await expect(page.getByTestId('turn-meta')).toContainText('of 7 (latest)');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('turn-panel')).toHaveCount(0);
    expect(errors).toEqual([]);
    await context.close();
  });

  test('Back (browser) from an archived run returns to the current run', async ({ browser }) => {
    const { context, page } = await open(browser, 'light');
    await openPanel(page);
    await expandRuns(page);
    await page.locator('[data-testid=turn-runs] [data-run="1"]').getByTestId('turn-run-open').click();
    await expect(page.getByTestId('turn-run-banner')).toBeVisible();
    await page.goBack();
    await expect(page.getByTestId('turn-run-banner')).toHaveCount(0);
    await expect(page.getByTestId('turn-panel')).toBeVisible();
    await context.close();
  });

  test('a missing archive is an inline message with a way back', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', VIEWPORTS[0].size, { archive404: true });
    await openPanel(page);
    await expandRuns(page);
    await page.locator('[data-testid=turn-runs] [data-run="3"]').getByTestId('turn-run-open').click();
    await expect(page.getByTestId('turn-archive-missing')).toContainText('no longer exists');
    await page.getByTestId('turn-archive-missing').getByRole('button').click();
    await expect(page.getByTestId('turn-run-banner')).toHaveCount(0);
    await context.close();
  });

  test('timeline: Shift+click on an earlier-run segment opens that run in the panel; a plain click still expands it on the timeline', async ({ browser }) => {
    const { context, page } = await open(browser, 'light');
    await page.getByTestId('portfolio-range-6w').click();
    const seg = row(page, ids.live).locator('[data-testid=portfolio-run-segment][data-run="3"]');
    await expect(seg).toBeVisible();
    await seg.click({ modifiers: ['Shift'] });
    await expect(page.getByTestId('turn-run-banner')).toBeVisible();
    await expect(page.getByTestId('turn-run-banner-text')).toHaveText(/^Run 3 · archived/);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('turn-panel')).toHaveCount(0);
    // run 2 has no archive: a toast says why and nothing opens
    await row(page, ids.live).locator('[data-testid=portfolio-run-segment][data-run="2"]').click({ modifiers: ['Shift'] });
    await expect(page.getByText(/Run 2: No archive kept/)).toBeVisible();
    await expect(page.getByTestId('turn-panel')).toHaveCount(0);
    // plain click: timeline expansion as before
    await seg.click();
    await expect(row(page, ids.live).getByTestId('portfolio-run-expanded')).toHaveCount(1);
    await context.close();
  });

  test('contact sheets: 4 themes x 1440 / 390', async ({ browser }) => {
    test.skip(!SHOTS_DIR, 'E2E_SHOTS_DIR not set');
    test.setTimeout(420_000);
    for (const vp of VIEWPORTS) {
      const frames: Frame[] = [];
      const shown = vp.name === '1440' ? 760 : 390;
      for (const theme of THEME_SET) {
        const { context, page } = await open(browser, theme, vp.size);
        await openPanel(page);
        const panelBox = async () => (await page.getByTestId('turn-panel').boundingBox())!;
        const shotPanel = async (label: string) => {
          const b = await panelBox();
          frames.push({ label: `${theme}: ${label}`, w: Math.round(Math.min(b.width, vp.size.width)), buf: await page.screenshot({ clip: { x: b.x, y: b.y, width: Math.min(b.width, vp.size.width), height: Math.min(b.height, vp.size.height) } }) });
        };
        const toggle = page.getByTestId('turn-runs-toggle');
        await toggle.scrollIntoViewIfNeeded();
        await page.waitForTimeout(300);
        await shotPanel('current run, "Previous runs · 3" collapsed below the turn');
        await toggle.click();
        await page.getByTestId('turn-runs-list').scrollIntoViewIfNeeded();
        await page.waitForTimeout(300);
        await shotPanel('expanded: runs newest first, run 2 "No archive kept" with Open disabled');
        await page.locator('[data-testid=turn-runs] [data-run="3"]').getByTestId('turn-run-open').click();
        await expect(page.getByTestId('turn-run-banner')).toBeVisible();
        await page.waitForTimeout(500);
        await shotPanel('Run 3 opened: archived banner, read-only header, its own turns');
        await page.getByTestId('turn-run-back').click();
        await page.keyboard.press('Escape');
        if (vp.name === '1440') {
          // the timeline path: Shift+click a segment, the panel beside the timeline shows that run
          await page.getByTestId('portfolio-range-6w').click();
          await row(page, ids.live).locator('[data-testid=portfolio-run-segment][data-run="1"]').click({ modifiers: ['Shift'] });
          await expect(page.getByTestId('turn-run-banner')).toBeVisible();
          await page.waitForTimeout(600);
          frames.push({ label: `${theme}: timeline segment of Run 1 (Shift+click) -> opened in the panel`, w: 1100, buf: await page.screenshot({ clip: { x: 0, y: 0, width: vp.size.width, height: Math.min(560, vp.size.height) } }) });
        } else {
          await page.getByTestId('portfolio-options-button').click();
          await page.getByTestId('portfolio-range-6w').click();
          await page.keyboard.press('Escape');
          // (the phone shows the newest ~2 weeks of the track: Run 3 is the visible earlier run)
          await row(page, ids.live).locator('[data-testid=portfolio-run-segment][data-run="3"]').click({ modifiers: ['Shift'] });
          await expect(page.getByTestId('turn-run-banner')).toBeVisible();
          await page.waitForTimeout(600);
          await shotPanel('timeline segment (Shift+click) opened Run 3 in the full-width panel');
        }
        await context.close();
      }
      await sheet(browser, SHOTS_DIR!, `turn-runs-${vp.name}`, `#2548 previous runs in the turn panel at ${vp.name}`, frames, vp.name === '1440' ? 3 : 4);
    }
  });
});
