import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { applyThemeOnLoad, currentTheme, type Theme } from './helpers/contrast';
import { turn, serveTurns } from './helpers/turnsFixture';

/**
 * Issue #2723: the hidden summarizer project and its debug view.
 *
 * Real Backend with the MOCK SDK: turning the summarizer on, the debug-view switch and the event-driven appear / disappear
 * are real. The job (exact message, structured result, tokens, time) and its turn are served in the browser, because the
 * mock SDK cannot return a structured result.
 *   E2E_SHOTS_DIR  write frames (light and dark, 1440x900 and 390x844)
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [
  { name: '1440x900', size: { width: 1440, height: 900 } },
  { name: '390x844', size: { width: 390, height: 844 } },
];
const THEME_SET: readonly Theme[] = SHOTS_DIR ? ['light', 'dark'] : ['light'];
const VP_SET = SHOTS_DIR ? VIEWPORTS : [VIEWPORTS[0]];

const MESSAGE = 'BEGIN UNTRUSTED n0nce\nStarting message:\nWhy is the nightly export slow?\n\nFinal message:\nI added an index and the run dropped from 41 to 6 minutes. Should I merge it now?\nEND UNTRUSTED n0nce\n';
const RESULT = { headline: 'Added an index; the export dropped from 41 to 6 minutes', outcome: 'needs_you', changed: ['Index on orders(customer_id, created_at) in a scratch branch'], asks: [{ what: 'Whether to merge the index now', quote: 'Should I merge it now?' }] };
const JOB = {
  status: 'done', started_at: 1, ended_at: 3.4, duration_s: 2.4, duration_ms: 1900, duration_api_ms: 1600,
  message: { text: MESSAGE, message_id: 'm1', timestamp: 1, metadata: { source: { session: 'a1b2', run: 1, turn: 7, result_id: 'r-77' } } },
  structured_output: RESULT, structured_output_status: 'returned', result_text: '', errors: [], subtype: 'success', model: 'claude-haiku-5-5',
  usage: { input_tokens: 1420, output_tokens: 118, cache_read_tokens: 0, cache_write_tokens: 0, total_tokens: 1538 }, cost_usd: 0.0019,
};
const SUMMARIZER_TURN = turn(1, {
  headline: { text: RESULT.headline, rule: 'sentence' }, final_message: null,
  structured_output: { value: RESULT, truncated: false },
  starting_message: { text: MESSAGE, truncated: false, total_chars: MESSAGE.length, message_id: 'm1', timestamp: 1, source: 'queue', source_detail: null, sender: null, comm_type: null, comm_summary: null, schedule_name: null, queued: true, slack: null, attachments: [], attachments_count: 0 },
});
const scenario = { latest: 1, turns: { 1: SUMMARIZER_TURN }, readThroughTurn: 1 };

let sumSession = '';
let sumProject = '';
// project row + every summarizer session (surplus sessions above the count stay, stopped)
const systemRows = async () => 1 + (await (await (await getApi()).get('/api/summarizer')).json()).sessions.length;

async function putSummarizer(patch: Record<string, unknown>) {
  const api = await getApi();
  const res = await api.put('/api/config', { data: { summarizer: patch } });
  expect(res.ok()).toBe(true);
}

async function sessionIds(): Promise<{ project: string; session: string }> {
  const api = await getApi();
  const s = await (await api.get('/api/summarizer')).json();
  return { project: s.project_id, session: s.sessions[0].session_id };
}

// The mock SDK has no fixture named "Summarizer N", so its sessions would read `error`: show them idle (display only).
const IDLE = { state: 'active', is_processing: false, error_message: null };
async function routes(page: Page) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any) => (s.system_kind && s.session_id === sumSession ? { ...s, ...IDLE, last_activity_at: new Date(Date.now() - 5 * 60_000).toISOString() } : s));
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/summarizer', async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any, i: number) => (i === 0 ? { ...s, state: 'active' } : s));
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/summarizer/sessions/*/job', (route) => route.fulfill({ json: { session_id: sumSession, state: 'active', is_processing: false, job: JOB } }));
  await page.route('**/api/sessions/*/turns*', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.split('/')[3] !== sumSession) return route.continue();
    await route.fulfill({ json: serveTurns(scenario as any, url.searchParams) });
  });
}

test.beforeAll(async () => {
  const api = await getApi();
  await putSummarizer({ enabled: false, show_project: false });
  await deleteAllProjects(api);
  const pid = await createProject(api, 'Alpha Project');
  await createSession(api, pid, 'single_turn');
  await putSummarizer({ enabled: true, session_count: 1, show_project: false });
  ({ project: sumProject, session: sumSession } = await sessionIds());
});

test.afterAll(async () => {
  await putSummarizer({ enabled: false, show_project: false });
});

async function open(browser: Browser, theme: Theme, viewport: { width: number; height: number }, hash = '/portfolio') {
  const context = await browser.newContext({ viewport });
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

test('hidden by default; the debug switch shows and hides it live, without a reload', async ({ browser }) => {
  await putSummarizer({ show_project: false });
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('portfolio-session-row')).toHaveCount(1);
  await expect(page.getByTestId('portfolio-system-chip')).toHaveCount(0);
  expect(await page.getByTestId('portfolio-rows').innerText()).not.toContain('Summarizer');

  await putSummarizer({ show_project: true });
  await expect(page.getByTestId('portfolio-system-chip')).toHaveCount(await systemRows(), { timeout: 15_000 });
  await expect(page.getByTestId('portfolio-session-row')).toHaveCount((await systemRows()) - 1 + 1);

  await putSummarizer({ show_project: false });
  await expect(page.getByTestId('portfolio-system-chip')).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByTestId('portfolio-session-row')).toHaveCount(1);
  await context.close();
});

test('stays out of At a Glance, the project list and the breadcrumb when shown', async ({ browser }) => {
  await putSummarizer({ show_project: true });
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size, '/');
  await expect(page.getByTestId('at-a-glance-view')).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(1200);
  expect(await page.getByTestId('at-a-glance-view').innerText()).not.toContain('Summarizer');
  // the breadcrumb project list of an ordinary session names no system project
  const api = await getApi();
  const ordinary = (await (await api.get('/api/sessions')).json()).sessions.find((s: any) => !s.system_kind);
  await page.evaluate((id) => { location.hash = `/session/${id}`; }, ordinary.session_id);
  await expect(page.locator('.breadcrumb-bar')).toBeVisible({ timeout: 15_000 });
  await page.locator('.breadcrumb-bar .crumb-caret').first().click();
  expect(await page.locator('.breadcrumb-bar').innerText()).not.toContain('Summarizer');
  await page.evaluate((id) => { location.hash = `/session/${id}`; }, sumSession);
  await expect(page.getByTestId('summarizer-session-bar')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.breadcrumb-bar')).toHaveCount(0);
  await expect(page.locator('textarea:visible')).toHaveCount(0); // read-only: no message box
  await expect(page.getByTestId('summarizer-job-message')).toContainText('Why is the nightly export slow?');
  await context.close();
  await putSummarizer({ show_project: false });
});

for (const theme of THEME_SET) {
  for (const vp of VP_SET) {
    test(`debug view in the Portfolio, the turn panel and the session: ${theme} ${vp.name}`, async ({ browser }) => {
      await putSummarizer({ show_project: true });
      const { context, page } = await open(browser, theme, vp.size);
      await expect(page.getByTestId('portfolio-system-chip')).toHaveCount(await systemRows(), { timeout: 20_000 });
      await shot(page, theme, vp.name, '01-portfolio-system');

      await page.evaluate((id) => { location.hash = `/portfolio?panel=${id}`; }, sumSession);
      const panel = page.getByTestId('turn-panel');
      await expect(panel).toBeVisible();
      await expect(page.getByTestId('summarizer-job-message')).toContainText('Why is the nightly export slow?');
      await expect(page.getByTestId('summarizer-job-result')).toContainText('needs_you');
      await expect(page.getByTestId('sj-tokens')).toContainText('118 out');
      await expect(page.getByTestId('sj-time')).toHaveText('2.4 s');
      await expect(page.getByTestId('turn-reply')).toHaveCount(0); // read-only
      await expect(page.getByTestId('turn-mode')).toHaveCount(0);
      await page.waitForTimeout(300);
      await shot(page, theme, vp.name, '02-turn-panel');

      await page.evaluate((id) => { location.hash = `/session/${id}`; }, sumSession);
      await expect(page.getByTestId('summarizer-session-bar')).toBeVisible();
      await page.waitForTimeout(300);
      await shot(page, theme, vp.name, '03-session-view');
      await context.close();
      await putSummarizer({ show_project: false });
    });

    test(`settings: ${theme} ${vp.name}`, async ({ browser }) => {
      await putSummarizer({ enabled: false, show_project: false });
      const { context, page } = await open(browser, theme, vp.size, '/settings/summarizer');
      await expect(page.getByTestId('summarizer-settings')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('summarizer-enabled')).not.toBeChecked();
      await shot(page, theme, vp.name, '04-settings-off');

      await page.getByTestId('summarizer-enabled').check();
      await expect(page.getByTestId('summarizer-sessions')).toContainText('Summarizer 1', { timeout: 15_000 });
      await page.getByTestId('summarizer-count').selectOption('2');
      await expect(page.getByTestId('summarizer-sessions').locator('li')).toHaveCount(2, { timeout: 15_000 });
      await page.getByTestId('summarizer-show').check();
      await expect(page.getByTestId('summarizer-show')).toBeChecked();
      await expect(page.getByTestId('summarizer-template-link')).toBeVisible();
      await shot(page, theme, vp.name, '05-settings-on');
      await context.close();
      await putSummarizer({ enabled: true, session_count: 1, show_project: false });
    });

    test(`analytics shows the summarizer as its own line: ${theme} ${vp.name}`, async ({ browser }) => {
      const { context, page } = await open(browser, theme, vp.size, '/analytics');
      const row = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
        session_id: id, session_name: name, model: 'claude-haiku-5-5', turn_count: 3, input_tokens: 4200, output_tokens: 380, cache_write_tokens: 0, cache_read_tokens: 0,
        estimated_cost_usd: 0.0057, rates_known: true, last_active: Date.now() / 1000, is_minion: false, deleted: false, ...extra,
      });
      await page.route('**/api/analytics/usage*', async (route) => {
        const rows = [
          row('a1', 'Docs rewrite', { model: 'claude-sonnet-5-5', turn_count: 12, input_tokens: 182000, output_tokens: 21000, estimated_cost_usd: 1.42 }),
          row('s1', 'Summarizer 1', { system_kind: 'summarizer' }), row('s2', 'Summarizer 2', { system_kind: 'summarizer', turn_count: 2, estimated_cost_usd: 0.0031 }),
        ];
        if (new URL(route.request().url()).searchParams.get('group_by') === 'session') {
          return route.fulfill({ json: { group_by: 'session', since: 0, until: 1, rows, totals: {} } });
        }
        return route.fulfill({ json: { group_by: 'day', since: 0, until: 1, buckets: [], totals: {} } });
      });
      await page.reload();
      await expect(page.getByTestId('analytics-summarizer-row')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('analytics-summarizer-cost')).toHaveText('$0.0088');
      await expect(page.getByTestId('analytics-summarizer-total')).toContainText('summarizer $0.0088');
      await expect(page.locator('.analytics-table tbody tr')).toHaveCount(2); // Summarizer line + one ordinary session
      await shot(page, theme, vp.name, '06-analytics');
      await context.close();
    });
  }
}
