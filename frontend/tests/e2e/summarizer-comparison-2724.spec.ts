import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { applyThemeOnLoad, currentTheme, type Theme } from './helpers/contrast';

/**
 * Issue #2724: the summary comparison page, the opt-out settings and the daily-limit notice.
 *
 * Real Backend (mock SDK): the settings, the project opt-out and the daily limit are real. The stored jobs, totals and
 * kept debug data are served in the browser, because a real summary needs a model.
 *   E2E_SHOTS_DIR  write single-state frames (light and dark, 1440x900 and 390x844)
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [
  { name: '1440x900', size: { width: 1440, height: 900 } },
  { name: '390x844', size: { width: 390, height: 844 } },
];
const THEME_SET: readonly Theme[] = SHOTS_DIR ? ['light', 'dark'] : ['light'];
const VP_SET = SHOTS_DIR ? VIEWPORTS : [VIEWPORTS[0]];

const NOW = Date.now() / 1000;
const QUESTION = 'Do you want me to merge the index now, or should I first check the replica?';
const ROWS: any[] = [
  { job_id: 'j1', session_id: 'a1', session_name: 'Nightly export', result_id: 'r1', run: 1, turn: 7, ts: NOW - 300, status: 'done', reason: null, rule: 'sentence',
    rule_headline: 'I profiled the nightly export.', headline: 'Added an index; the export dropped from 41 to 6 minutes', outcome: 'needs_you',
    changed: ['Index on orders(customer_id, created_at) in a scratch branch'], asks: [{ what: 'Merge the index now or check the replica first', quote: QUESTION }],
    dropped_asks: 0, duration_s: 2.4, cost_usd: 0.0019, mark: 'good', link: true, debug: true },
  { job_id: 'j2', session_id: 'a2', session_name: 'Docs rewrite', result_id: 'r2', run: 1, turn: 3, ts: NOW - 1200, status: 'done', reason: null, rule: 'heading',
    rule_headline: 'Docs rewrite', headline: 'Rewrote the install and upgrade guides', outcome: 'finished', changed: ['docs/install.md', 'docs/upgrade.md'], asks: [],
    dropped_asks: 1, duration_s: 3.1, cost_usd: 0.0023, mark: 'bad', link: true, debug: true },
  { job_id: 'j3', session_id: 'a3', session_name: 'Release prep', result_id: 'r3', run: 2, turn: 5, ts: NOW - 2400, status: 'done', reason: null, rule: 'sentence',
    rule_headline: 'The release branch is ready.', headline: 'Release branch prepared; changelog drafted', outcome: 'partial', changed: ['CHANGELOG.md'], asks: [],
    dropped_asks: 0, duration_s: 1.8, cost_usd: 0.0017, mark: null, link: false, debug: false },
  { job_id: 'j4', session_id: 'a4', session_name: null, result_id: 'r4', run: 1, turn: 2, ts: NOW - 3600, status: 'failed', reason: 'timeout', rule: 'sentence',
    rule_headline: 'Migration finished without errors.', headline: null, outcome: null, changed: null, asks: null, dropped_asks: 0, duration_s: 120.0, cost_usd: null,
    mark: null, link: false, debug: false },
];
const STATS = {
  days: 14, since: NOW - 14 * 86400,
  totals: { jobs: 41, done: 38, failed: 3, skipped: 2, cost_usd: 0.0812 },
  by_reason: [{ status: 'failed', reason: 'timeout', count: 2 }, { status: 'failed', reason: 'invalid_output', count: 1 }, { status: 'skipped', reason: 'daily_limit', count: 2 }],
  per_day: [
    { day: '2026-12-29', jobs: 14, failed: 1, skipped: 0, cost_usd: 0.0268 },
    { day: '2026-12-30', jobs: 18, failed: 2, skipped: 2, cost_usd: 0.0351 },
    { day: '2026-12-31', jobs: 9, failed: 0, skipped: 0, cost_usd: 0.0193 },
  ],
  median_duration_s: 2.6, unmarked: 26, asks: { total: 6, marked: 4, right: 3, wrong: 1, right_share: 0.75, right_without_followup: 2 }, marked: 12, good: 10, bad: 2, good_share: 10 / 12,
};
const INPUT = `BEGIN UNTRUSTED 3f9a0c1d7b2e4a58\nStarting message:\nLook at why the nightly export job is slow and tell me what to change.\n\nFinal message:\nI profiled the nightly export. Most of the time goes into one query that scans the whole orders table once per customer. I added an index in a scratch branch and the run dropped from 41 to 6 minutes.\n\n${QUESTION}\n\nTool calls:\n- Bash: python profile_export.py\n- Edit: migrations/0042_orders_index.sql\nEND UNTRUSTED 3f9a0c1d7b2e4a58\n`;
const RAW = JSON.stringify({ reason: null, status: 'done', structured_output: { headline: ROWS[0].headline, outcome: 'needs_you', changed: ROWS[0].changed, asks: ROWS[0].asks }, usage: { input_tokens: 1420, output_tokens: 118 }, cost_usd: 0.0019, model: 'claude-haiku-5-5' }, null, 2);

let marks: Record<string, string | null> = {};
let markBodies: any[] = [];

async function routes(page: Page) {
  marks = {};
  markBodies = [];
  await page.route('**/api/summarizer/jobs**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === 'PUT' && url.pathname.endsWith('/mark')) {
      const id = url.pathname.split('/')[4];
      const body = JSON.parse(req.postData() || '{}');
      markBodies.push({ id, ...body });
      marks[id] = body.mark;
      return route.fulfill({ json: { success: true, job_id: id, mark: body.mark } });
    }
    if (url.pathname.endsWith('/debug')) return route.fulfill({ json: { job_id: 'j1', ts: NOW, input: INPUT, raw_output: RAW } });
    return route.fulfill({ json: { jobs: ROWS.map((r) => (r.job_id in marks ? { ...r, mark: marks[r.job_id] } : r)) } });
  });
  await page.route('**/api/summarizer/stats*', (route) => route.fulfill({ json: STATS }));
}

async function open(browser: Browser, theme: Theme, viewport: { width: number; height: number }, hash: string, extra: Record<string, unknown> = {}) {
  const context = await browser.newContext({ viewport, ...extra });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await routes(page);
  await page.goto(`/#${hash}`);
  return { context, page };
}
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
async function shot(page: Page, theme: Theme, vp: string, state: string) {
  expect(await currentTheme(page)).toBe(theme);
  expect(await noHScroll(page)).toBe(true);
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, `${theme}__${vp}__${state}.png`) });
}
// The mock SDK has no fixture named "Summarizer N": show a running, idle session and a fixed status (display only).
async function serveStatus(page: Page, patch: Record<string, unknown> = {}) {
  await page.route('**/api/summarizer', async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    const sessions = [{ session_id: 'sum-1', name: 'Summarizer 1', state: 'active', is_processing: false, active: true }];
    await route.fulfill({ response: res, json: { ...body, enabled: true, session_count: 1, sessions, jobs_today: 212, limit_reached: false, daily_limit: 500, template_id: body.template_id ?? 'tpl', ...patch } });
  });
}

async function putSummarizer(patch: Record<string, unknown>) {
  const api = await getApi();
  const res = await api.put('/api/config', { data: { summarizer: patch } });
  expect(res.ok()).toBe(true);
}

let projectId = '';
test.beforeAll(async () => {
  const api = await getApi();
  await putSummarizer({ daily_limit: 500 });
  await deleteAllProjects(api);
  projectId = await createProject(api, 'Alpha Project');
  await createSession(api, projectId, 'single_turn');
});
test.afterAll(async () => {
  await putSummarizer({ daily_limit: 500 });
});

test('the comparison page lists jobs, totals, marks Good and Bad and opens the kept input and output', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size, '/settings/summarizer-comparison');
  await expect(page.getByTestId('summarizer-comparison')).toBeVisible({ timeout: 20_000 });
  const rows = page.getByTestId('summarizer-row');
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(0).getByTestId('row-rule')).toContainText('I profiled the nightly export.');
  await expect(rows.nth(0).getByTestId('row-summary')).toContainText('Added an index');
  await expect(rows.nth(0).getByTestId('row-summary')).toContainText('Auto-generated');
  await expect(rows.nth(3).getByTestId('row-status')).toContainText('Timed out');
  await expect(rows.nth(3).getByTestId('row-summary')).toContainText('No summary text is kept');
  await expect(page.getByTestId('total-good')).toContainText('83 %');
  await expect(page.getByTestId('total-failed')).toContainText('2 × Timed out');
  // Open turn is a button (the turn panel opens over this page, issue #2731) and only where the turn can be opened
  await expect(rows.nth(0).getByTestId('row-open-turn')).toBeVisible();
  await expect(rows.nth(2).getByTestId('row-no-turn')).toBeVisible();
  // marks: Good on row 3, stored through the API; pressing again clears it
  await rows.nth(2).getByTestId('mark-good').click();
  await expect(rows.nth(2).getByTestId('mark-good')).toHaveAttribute('aria-pressed', 'true');
  expect(markBodies.at(-1)).toEqual({ id: 'j3', mark: 'good' });
  await rows.nth(2).getByTestId('mark-good').click();
  await expect(rows.nth(2).getByTestId('mark-good')).toHaveAttribute('aria-pressed', 'false');
  expect(markBodies.at(-1)).toEqual({ id: 'j3', mark: null });
  await expect(rows.nth(3).getByTestId('mark-good')).toBeDisabled();
  // kept debug data opens for the kept rows only
  await expect(rows.nth(2).getByTestId('row-debug')).toHaveCount(0);
  await rows.nth(0).getByTestId('row-debug').click();
  await expect(page.getByTestId('debug-input')).toContainText('BEGIN UNTRUSTED 3f9a0c1d7b2e4a58');
  await expect(page.getByTestId('debug-output')).toContainText('"structured_output"');
  await context.close();
});

test('360 px: no horizontal scroll and 44 px targets on a coarse pointer', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', { width: 360, height: 780 }, '/settings/summarizer-comparison', { hasTouch: true, isMobile: true });
  await expect(page.getByTestId('summarizer-row')).toHaveCount(4, { timeout: 20_000 });
  await page.getByTestId('summarizer-row').nth(0).getByTestId('row-debug').click();
  await expect(page.getByTestId('debug-input')).toBeVisible();
  expect(await noHScroll(page)).toBe(true);
  for (const id of ['mark-good', 'mark-bad', 'row-debug']) {
    const box = await page.getByTestId('summarizer-row').nth(0).getByTestId(id).boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(43.5);
  }
  await context.close();
});

test('settings: the privacy text sits next to the switch and the daily limit applies at once', async ({ browser }) => {
  await putSummarizer({ daily_limit: 500 });
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size, '/settings/summarizer');
  await expect(page.getByTestId('summarizer-settings')).toBeVisible({ timeout: 20_000 });
  const switchBox = page.locator('.form-check', { has: page.getByTestId('summarizer-enabled') });
  await expect(switchBox.getByTestId('summarizer-privacy')).toContainText('One summarizer sees text from every project that has not opted out');
  await expect(page.getByTestId('summarizer-limit-notice')).toHaveCount(0);
  await page.getByTestId('summarizer-limit').fill('3');
  await page.getByTestId('summarizer-limit').blur();
  await expect.poll(async () => (await (await (await getApi()).get('/api/summarizer')).json()).daily_limit).toBe(3);
  await page.getByTestId('summarizer-limit').fill('0');
  await page.getByTestId('summarizer-limit').blur();
  await expect(page.getByRole('alert')).toContainText('whole number from 1 to 100000');
  await context.close();
  await putSummarizer({ daily_limit: 500 });
});

test('the project editor opts a project out, and the choice is stored', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size, '/portfolio');
  const row = page.locator(`[data-testid=portfolio-group-row][data-project-id="${projectId}"]`);
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.getByTestId('portfolio-menu-button').click();
  await page.getByTestId('portfolio-menu-item-edit-project').click();
  const modal = page.locator('.modal.show');
  await expect(modal).toBeVisible();
  const toggle = modal.getByTestId('project-summarizer-opt-out');
  await expect(toggle).not.toBeChecked();
  await expect(modal).toContainText('one summarizer sees the text of finished turns from every project that has not opted out');
  await toggle.check();
  await modal.getByRole('button', { name: 'Save Changes' }).click();
  await expect(page.locator('.modal.show')).toHaveCount(0);
  const api = await getApi();
  const project = (await (await api.get('/api/projects')).json()).projects.find((p: any) => p.project_id === projectId);
  expect(project.summarizer_opt_out).toBe(true);
  await context.close();
  await api.put(`/api/projects/${projectId}`, { data: { summarizer_opt_out: false } });
});

for (const theme of THEME_SET) {
  for (const vp of VP_SET) {
    test(`frames: ${theme} ${vp.name}`, async ({ browser }) => {
      // 1. rows with Good and Bad, totals on top
      const first = await open(browser, theme, vp.size, '/settings/summarizer-comparison');
      await expect(first.page.getByTestId('summarizer-row')).toHaveCount(4, { timeout: 20_000 });
      await expect(first.page.getByTestId('total-good')).toBeVisible();
      await first.page.waitForTimeout(300);
      await shot(first.page, theme, vp.name, '01-comparison-rows');
      // 2. an opened job: exact input and raw output
      await first.page.getByTestId('summarizer-row').nth(0).getByTestId('row-debug').click();
      await expect(first.page.getByTestId('debug-output')).toBeVisible();
      await first.page.getByTestId('row-debug-panel').scrollIntoViewIfNeeded();
      await first.page.waitForTimeout(300);
      await shot(first.page, theme, vp.name, '02-comparison-opened-job');
      await first.context.close();

      // 3. the opt-out settings: the privacy text next to the switch, the limit
      const settings = await open(browser, theme, vp.size, '/settings/summarizer');
      await serveStatus(settings.page);
      await settings.page.reload();
      await expect(settings.page.getByTestId('summarizer-privacy')).toBeVisible({ timeout: 20_000 });
      await settings.page.waitForTimeout(300);
      await shot(settings.page, theme, vp.name, '03-settings-privacy-and-limit');
      await settings.context.close();

      // 4. the project editor's opt-out switch
      const proj = await open(browser, theme, vp.size, '/portfolio');
      const row = proj.page.locator(`[data-testid=portfolio-group-row][data-project-id="${projectId}"]`);
      await expect(row).toBeVisible({ timeout: 20_000 });
      await row.getByTestId('portfolio-menu-button').click();
      await proj.page.getByTestId('portfolio-menu-item-edit-project').click();
      const modal = proj.page.locator('.modal.show');
      await expect(modal.getByTestId('project-summarizer-opt-out')).toBeVisible();
      await modal.getByTestId('project-summarizer-opt-out').scrollIntoViewIfNeeded();
      await proj.page.waitForTimeout(500);
      await shot(proj.page, theme, vp.name, '04-project-opt-out');
      await proj.context.close();

      // 5. the daily-limit notice
      const limit = await open(browser, theme, vp.size, '/settings/summarizer');
      await serveStatus(limit.page, { jobs_today: 500, limit_reached: true });
      await limit.page.reload();
      await expect(limit.page.getByTestId('summarizer-limit-notice')).toBeVisible({ timeout: 20_000 });
      await limit.page.waitForTimeout(300);
      await shot(limit.page, theme, vp.name, '05-daily-limit-notice');
      await limit.context.close();
    });
  }
}
