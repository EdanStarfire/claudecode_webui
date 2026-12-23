import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import {
  THEMES,
  applyThemeOnLoad,
  currentTheme,
  failures,
  formatReport,
  measureContrast,
  type ContrastRow,
  type ContrastTarget,
  type Theme,
} from './helpers/contrast';

/**
 * Issue #2429 (Portfolio P2): rows, hierarchy, status dots, last-activity labels.
 *
 * Real Backend (mock SDK) supplies projects and sessions; GET /api/sessions is rewritten in the
 * browser so states the mock cannot reach (paused, error, unread, old activity, parent links, a
 * project-less session) are present. Optional environment:
 *   E2E_SHOTS_DIR    write the frames (4 themes x 1440x900 / 390x844 / 360x740, 3 states each)
 *   E2E_REPORT_FILE  write the markdown contrast report there
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const REPORT_FILE = process.env.E2E_REPORT_FILE;
const VIEWPORTS = [
  { name: '1440x900', size: { width: 1440, height: 900 } },
  { name: '390x844', size: { width: 390, height: 844 } },
  { name: '360x740', size: { width: 360, height: 740 } },
];
const DESKTOP = VIEWPORTS[0].size;
const PHONE_360 = VIEWPORTS[2].size;

const H = 3600_000;
const iso = (agoMs: number) => new Date(Date.now() - agoMs).toISOString();
const ids: Record<string, string> = {};

// name -> overrides applied on top of the real session payload
const OVERRIDES: Record<string, (s: any) => any> = {
  'lead-planner': (s) => ({ ...s, state: 'active', is_processing: false, role: 'planner', last_activity_at: iso(2 * H), latest_message: 'Reviewing the plan' }),
  'kid-paused': (s) => ({ ...s, parent_overseer_id: ids.lead, state: 'paused', last_activity_at: iso(3 * H) }),
  'kid-error': (s) => ({ ...s, parent_overseer_id: ids.lead, state: 'error', last_activity_at: iso(5 * H) }),
  'kid-running': (s) => ({ ...s, parent_overseer_id: ids.lead, state: 'active', is_processing: true }),
  'solo-unread': (s) => ({ ...s, state: 'active', is_processing: false, last_completion_at: iso(H), last_viewed_at: iso(5 * H), last_activity_at: iso(H), finished_turn_count: 2, read_up_to: 1 }),
  'solo-quiet': (s) => ({ ...s, state: 'active', is_processing: false, last_activity_at: iso(7 * 24 * H), latest_message_time: iso(7 * 24 * H) }),
  'solo-stopped': (s) => ({ ...s, state: 'terminated', last_activity_at: iso(30 * H) }),
  'beta-idle': (s) => ({ ...s, state: 'active', is_processing: false, last_activity_at: iso(20 * 60_000) }),
};
const LOOSE = { session_id: 'loose-session-id', name: 'orphan-loose', project_id: null, state: 'active', is_processing: false, order: 99, last_activity_at: new Date(Date.now() - 4 * H).toISOString() };

async function rewriteSessions(page: Page) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = [...body.sessions.map((s: any) => (OVERRIDES[s.name] ? OVERRIDES[s.name](s) : s)), LOOSE];
    await route.fulfill({ response: res, json: body });
  });
}

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  ids.alpha = await createProject(api, 'Alpha Project');
  ids.beta = await createProject(api, 'Beta Project');
  ids.lead = await createSession(api, ids.alpha, 'lead-planner');
  for (const n of ['kid-paused', 'kid-error', 'kid-running', 'solo-unread', 'solo-quiet', 'solo-stopped']) {
    await createSession(api, ids.alpha, n);
  }
  await createSession(api, ids.beta, 'beta-idle');
});

async function open(browser: Browser, theme: Theme, viewport: { width: number; height: number }, hash = '/portfolio') {
  const context = await browser.newContext({ viewport });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await rewriteSessions(page);
  await page.goto(`/#${hash}`);
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('portfolio-footer')).toHaveText(/Portfolio · 9 sessions/, { timeout: 20_000 });
  return { context, page };
}

const row = (p: Page, name: string) => p.locator('[data-testid=portfolio-session-row]', { has: p.locator(`.pf-name:text-is("${name}")`) });
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

async function assertStates(page: Page) {
  await expect(row(page, 'lead-planner')).toContainText('3 children');
  await expect(row(page, 'lead-planner')).toContainText('— planner');
  await expect(row(page, 'lead-planner')).toContainText(/2h ago/);
  await expect(row(page, 'kid-paused')).toContainText(/paused · \d+h/);
  await expect(row(page, 'kid-error')).toContainText(/error · \d+h/);
  await expect(row(page, 'kid-running')).toContainText('processing');
  await expect(row(page, 'solo-unread')).toContainText(/unread · \d+[mh]/);
  await expect(row(page, 'solo-quiet')).toContainText('quiet 7d');
  await expect(row(page, 'solo-stopped')).toContainText(/stopped · 1d/);
  await expect(page.locator('[data-testid=portfolio-group-row]', { hasText: 'No project' })).toBeVisible();
  const alpha = page.locator('[data-testid=portfolio-group-row]', { hasText: 'Alpha Project' });
  await expect(alpha.getByTestId('portfolio-sum-error')).toHaveText(/1/);
  await expect(alpha.getByTestId('portfolio-sum-paused')).toHaveText(/1/);
  await expect(alpha.getByTestId('portfolio-sum-processing')).toHaveText(/1/);
  // the summary fits its cell (no clipping)
  const cell = (await alpha.locator('.pf-cell-activity').boundingBox())!;
  const last = (await alpha.getByTestId('portfolio-sum-processing').boundingBox())!;
  const first = (await alpha.getByTestId('portfolio-sum-error').boundingBox())!;
  expect(first.x).toBeGreaterThanOrEqual(cell.x - 0.5);
  expect(last.x + last.width).toBeLessThanOrEqual(cell.x + cell.width + 0.5);
}

async function shot(page: Page, theme: Theme, vp: string, state: string) {
  expect(await currentTheme(page)).toBe(theme);
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, `${theme}__${vp}__${state}.png`) });
}

test.describe('Portfolio rows (#2429)', () => {
  test('states, hierarchy, labels, collapse and row click', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    await assertStates(page);
    // hierarchy: children are one level deeper than the lead
    const lvl = (n: string) => row(page, n).getAttribute('aria-level');
    expect(Number(await lvl('kid-paused'))).toBe(Number(await lvl('lead-planner')) + 1);
    // collapse the lead through its caret: children disappear, row does not open the session
    await row(page, 'lead-planner').getByRole('button', { name: 'Collapse lead-planner' }).click();
    await expect(row(page, 'lead-planner')).toHaveAttribute('aria-expanded', 'false');
    await expect(row(page, 'kid-paused')).toHaveCount(0);
    await expect(page).toHaveURL(/#\/portfolio$/);
    // group collapse
    await page.getByRole('button', { name: 'Collapse Beta Project' }).click();
    await expect(row(page, 'beta-idle')).toHaveCount(0);
    await page.getByRole('button', { name: 'Expand Beta Project' }).click();
    await expect(row(page, 'beta-idle')).toBeVisible();
    // live footer == visible rows with everything expanded
    await row(page, 'lead-planner').getByRole('button', { name: 'Expand lead-planner' }).click();
    await expect(page.locator('[data-testid=portfolio-session-row]')).toHaveCount(9);
    // tooltip
    await expect(row(page, 'lead-planner')).toHaveAttribute('title', 'Reviewing the plan');
    // row click opens the session
    // a row click opens the turn panel (P11); the session itself stays in the menu / panel header
    await row(page, 'solo-quiet').click();
    await expect(page).toHaveURL(/#\/portfolio\?panel=/);
    await context.close();
  });

  test('keyboard: arrows move between rows, Enter opens the turn panel, focus ring visible', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    const lead = row(page, 'lead-planner');
    await lead.focus();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('[data-testid=portfolio-session-row]:focus .pf-name')).toBeVisible();
    await page.keyboard.press('ArrowUp');
    await expect(lead).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(lead).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('ArrowRight');
    await expect(lead).toHaveAttribute('aria-expanded', 'true');
    expect(await lead.evaluate((el) => getComputedStyle(el, '::after').borderTopStyle)).toBe('solid');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/#\/portfolio\?panel=/);
    await context.close();
  });

  test('live: a session created in the backend appears without reload (no extra polling)', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    await page.evaluate(() => ((window as any).__alive = 1));
    const api = await getApi();
    const sid = await createSession(api, ids.beta, 'beta-new');
    await expect(row(page, 'beta-new')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('portfolio-footer')).toHaveText(/Portfolio · 10 sessions/);
    await api.delete(`/api/sessions/${sid}`);
    await expect(row(page, 'beta-new')).toHaveCount(0, { timeout: 15_000 });
    expect(await page.evaluate(() => (window as any).__alive)).toBe(1);
    await context.close();
  });

  test('360 and 390: no horizontal page scroll, name column and last activity both visible', async ({ browser }) => {
    for (const vp of [PHONE_360, VIEWPORTS[1].size]) {
      const { context, page } = await open(browser, 'sensitive-dark', vp);
      expect(await noHScroll(page), `${vp.width}`).toBe(true);
      const r = (await row(page, 'kid-error').boundingBox())!;
      const label = (await row(page, 'kid-error').getByTestId('portfolio-label').boundingBox())!;
      expect(label.x + label.width).toBeLessThanOrEqual(vp.width + 0.5);
      // #2436: the row is as wide as name + 600 px track + activity and scrolls inside the grid; the grid itself fits.
      expect(r.width).toBeGreaterThanOrEqual(600);
      expect((await page.getByTestId('portfolio-rows').boundingBox())!.width).toBeLessThanOrEqual(vp.width + 0.5);
      await context.close();
    }
  });

  test('contrast of row text in all four themes (report; labels and names must pass 4.5:1)', async ({ browser }) => {
    test.setTimeout(120_000);
    const TARGETS: ContrastTarget[] = [
      { name: 'Session name', selector: '[data-session-id] .pf-name' },
      { name: 'Group name', selector: '.pf-group-name' },
      { name: 'Label (bold, paused)', selector: '[data-status=paused] .pf-label' },
      { name: 'Label (bold, error)', selector: '[data-status=error] .pf-label' },
      { name: 'Label (idle)', selector: '[data-status=idle] .pf-label:not(.pf-bold)' },
      { name: 'Role / children', selector: '.pf-role' },
      { name: 'Group cwd (muted)', selector: '.pf-group-cwd', reportOnly: true },
      { name: 'Stopped name (muted)', selector: '.pf-muted-row .pf-name', reportOnly: true },
      { name: 'Column header', selector: '.pf-header-row .pf-cell-name' },
    ];
    const rows: ContrastRow[] = [];
    for (const theme of THEMES) {
      const { context, page } = await open(browser, theme, DESKTOP);
      rows.push(...(await measureContrast(page, theme, TARGETS)));
      await context.close();
    }
    const report = formatReport(rows, 'Portfolio rows contrast (WCAG 2.x, text >= 4.5:1)');
    if (REPORT_FILE) {
      mkdirSync(path.dirname(REPORT_FILE), { recursive: true });
      writeFileSync(REPORT_FILE, report);
    }
    console.log(report);
    expect(failures(rows).map((r) => `${r.theme}/${r.name}: ${r.ratio}`)).toEqual([]);
  });

  test('screenshot frames: 4 themes x 3 widths x 3 states (visible text asserted first)', async ({ browser }) => {
    test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR to capture');
    test.setTimeout(300_000);
    for (const theme of THEMES) {
      for (const vp of VIEWPORTS) {
        const { context, page } = await open(browser, theme, vp.size);
        expect(await page.evaluate(() => document.documentElement.getAttribute('data-bs-theme'))).toBe(theme);
        expect(await noHScroll(page), `${theme} ${vp.name}`).toBe(true);
        // frame 1: everything expanded
        await assertStates(page);
        await shot(page, theme, vp.name, '1-expanded');
        // frame 2: lead and Beta collapsed
        await row(page, 'lead-planner').getByRole('button', { name: 'Collapse lead-planner' }).click();
        await page.getByRole('button', { name: 'Collapse Beta Project' }).click();
        await expect(row(page, 'lead-planner')).toHaveAttribute('aria-expanded', 'false');
        await expect(row(page, 'kid-error')).toHaveCount(0);
        await expect(row(page, 'beta-idle')).toHaveCount(0);
        await expect(row(page, 'lead-planner')).toContainText('3 children');
        await shot(page, theme, vp.name, '2-collapsed');
        // frame 3: keyboard focus ring on a row (expanded again)
        await row(page, 'lead-planner').getByRole('button', { name: 'Expand lead-planner' }).click();
        await page.getByRole('button', { name: 'Expand Beta Project' }).click();
        await expect(row(page, 'kid-paused')).toBeVisible();
        await row(page, 'kid-error').focus();
        await page.keyboard.press('ArrowDown');
        // sibling order is a model order (created, id tie-break), so assert the NEXT row in the grid, not a fixed name
        await expect(row(page, 'kid-error').locator('xpath=following-sibling::*[@data-pf-row][1]')).toBeFocused();
        await shot(page, theme, vp.name, '3-focus');
        await context.close();
      }
    }
  });
});
