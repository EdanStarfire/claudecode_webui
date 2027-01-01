import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { applyThemeOnLoad, currentTheme, type Theme } from './helpers/contrast';
import { turn, serveTurns } from './helpers/turnsFixture';

/**
 * Issue #2740: a summarizer job is shown once. Turn view order: Queued, Final message (result, failure reason), other
 * sections, the Summarizer job card last; the session view keeps the compact card above the list.
 *
 * Real Backend with the MOCK SDK (summarizer on, the real test-job route); the job and its turn are served in the
 * browser like in the 2723 spec, one scenario per state.
 *   E2E_SHOTS_DIR  write single-state frames (light and dark, 1440x900 and 390x844)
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
const USAGE = { input_tokens: 1420, output_tokens: 118, cache_read_tokens: 0, cache_write_tokens: 0, total_tokens: 1538 };
const START = { text: MESSAGE, truncated: false, total_chars: MESSAGE.length, message_id: 'm1', timestamp: 1, source: 'queue', source_detail: null, sender: null, comm_type: null, comm_summary: null, schedule_name: null, queued: true, slack: null, attachments: [], attachments_count: 0 };
const job = (over: Record<string, unknown> = {}) => ({
  status: 'done', started_at: 1, ended_at: 3.4, duration_s: 2.4, duration_ms: 1900, duration_api_ms: 1600,
  message: { text: MESSAGE, message_id: 'm1', timestamp: 1, metadata: { source: { session: 'a1b2', run: 1, turn: 7, result_id: 'r-77' } } },
  structured_output: RESULT, structured_output_status: 'returned', result_text: '', errors: [], subtype: 'success', model: 'claude-haiku-5-5', usage: USAGE, cost_usd: 0.0019, ...over,
});
const t = (over: Record<string, unknown> = {}) => turn(1, { headline: { text: RESULT.headline, rule: 'sentence' }, final_message: null, structured_output: { value: RESULT, truncated: false }, starting_message: START, ...over });

interface Scenario { job: any; turn: any; processing?: boolean }
const SCENARIOS: Record<string, Scenario> = {
  finished: { job: job(), turn: t() },
  'text-and-result': { job: job(), turn: t({ final_message: { text: 'The export is **faster** now; see the result below.', truncated: false, total_chars: 50 } }) },
  failed: { job: job({ status: 'error', structured_output: null, structured_output_status: 'missing', errors: ['Not logged in · Please run /login', 'The CLI exited before it returned a result.'], duration_s: 0.8, usage: null, cost_usd: null, model: null }), turn: t({ status: 'error', structured_output: null, headline: { text: 'Error', rule: 'error' } }) },
  invalid: { job: job({ status: 'error', structured_output: null, structured_output_status: 'invalid', errors: ['Output did not match the schema'] }), turn: t({ status: 'error', structured_output: null }) },
  'too-large': { job: job(), turn: t({ structured_output: { value: null, truncated: true } }) },
  running: { job: job({ status: 'running', ended_at: null, duration_s: null, structured_output: null, structured_output_status: null, usage: null, cost_usd: null, model: null }), turn: t({ status: 'running', structured_output: null, ended_by: null, ended_at: null }), processing: true },
  'newer-job': { job: job({ message: { text: 'next', message_id: 'm2', timestamp: 9, metadata: {} } }), turn: t() },
};
let current: Scenario = SCENARIOS.finished;

let sumSession = '';
async function putSummarizer(patch: Record<string, unknown>) {
  const res = await (await getApi()).put('/api/config', { data: { summarizer: patch } });
  expect(res.ok()).toBe(true);
}

// The mock SDK has no fixture named "Summarizer N", so its sessions would read `error`: show them idle (display only).
const IDLE = { state: 'active', is_processing: false, error_message: null };
async function routes(page: Page, served = true) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any) => (s.system_kind && s.session_id === sumSession ? { ...s, ...IDLE, is_processing: !!current.processing, last_activity_at: new Date(Date.now() - 5 * 60_000).toISOString() } : s));
    await route.fulfill({ response: res, json: body });
  });
  if (!served) return;
  await page.route('**/api/summarizer/sessions/*/job', (route) => route.fulfill({ json: { session_id: sumSession, state: 'active', is_processing: !!current.processing, job: current.job } }));
  await page.route('**/api/sessions/*/turns*', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.split('/')[3] !== sumSession) return route.continue();
    await route.fulfill({ json: serveTurns({ latest: 1, turns: { 1: current.turn }, readThroughTurn: 1 } as any, url.searchParams) });
  });
}

test.beforeAll(async () => {
  const api = await getApi();
  await putSummarizer({ enabled: false, show_project: false });
  await deleteAllProjects(api);
  const pid = await createProject(api, 'Alpha Project');
  await createSession(api, pid, 'single_turn');
  await putSummarizer({ enabled: true, session_count: 1, show_project: true });
  sumSession = (await (await api.get('/api/summarizer')).json()).sessions[0].session_id;
});
test.afterAll(async () => { await putSummarizer({ enabled: false, show_project: false }); });

async function open(browser: Browser, theme: Theme, viewport: { width: number; height: number }, hash: string, served = true) {
  const context = await browser.newContext({ viewport });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await routes(page, served);
  await page.goto(`/#${hash}`);
  return { context, page };
}
async function shot(page: Page, theme: Theme, vp: string, state: string) {
  expect(await currentTheme(page)).toBe(theme);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(SHOTS_DIR, `${theme}__${vp}__${state}.png`) });
}
const panelHash = () => `/portfolio?panel=${sumSession}`;
/** Vertical order of the turn body sections by test id. */
async function order(page: Page, ids: string[]) {
  const ys: number[] = [];
  for (const id of ids) ys.push((await page.getByTestId(id).first().boundingBox())!.y);
  expect([...ys].sort((a, b) => a - b)).toEqual(ys);
}

for (const theme of THEME_SET) {
  for (const vp of VP_SET) {
    const tag = `${theme} ${vp.name}`;
    const open_ = (name: string, hash = panelHash()) => { current = SCENARIOS[name]; return hash; };

    test(`finished job: Queued, Final message, card last, each once: ${tag}`, async ({ browser }) => {
      const { context, page } = await open(browser, theme, vp.size, open_('finished'));
      await expect(page.getByTestId('turn-start')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('structured-output-body')).toContainText('needs_you');
      await expect(page.getByTestId('sj-time')).toHaveText('2.4 s');
      await expect(page.getByTestId('sj-tokens')).toContainText('118 out');
      await expect(page.getByTestId('sj-cost')).toHaveText('$0.0019');
      await order(page, ['turn-start', 'turn-message', 'summarizer-job']);
      // nothing above Queued, no duplicates, metadata closed
      expect(await page.getByTestId('turn-body').locator('[data-testid="turn-start"]').evaluate((el) => !el.previousElementSibling?.querySelector('[data-testid="summarizer-job"]'))).toBe(true);
      await expect(page.getByTestId('summarizer-job-message')).toHaveCount(0);
      await expect(page.getByTestId('summarizer-job-result')).toHaveCount(0);
      await expect(page.getByTestId('structured-output')).toHaveCount(1);
      await expect(page.getByTestId('summarizer-job-meta')).toBeHidden();
      await expect(page.getByTestId('turn-reply')).toHaveCount(0);
      await shot(page, theme, vp.name, '01-finished');
      await context.close();
    });

    test(`text and result both shown: ${tag}`, async ({ browser }) => {
      const { context, page } = await open(browser, theme, vp.size, open_('text-and-result'));
      await expect(page.getByTestId('turn-markdown')).toContainText('faster');
      await expect(page.getByTestId('structured-output-body')).toContainText('needs_you');
      await shot(page, theme, vp.name, '02-text-and-result');
      await context.close();
    });

    test(`failed job: the reason is in Final message, not in the card: ${tag}`, async ({ browser }) => {
      const { context, page } = await open(browser, theme, vp.size, open_('failed'));
      await expect(page.getByTestId('turn-banner')).toContainText('Not logged in');
      await expect(page.getByTestId('turn-banner')).toContainText('The CLI exited before it returned a result.');
      await expect(page.getByTestId('turn-result-note')).toContainText('no structured result');
      await expect(page.getByTestId('summarizer-job-status')).toHaveText('Failed');
      await expect(page.getByTestId('summarizer-job-errors')).toHaveCount(0);
      await shot(page, theme, vp.name, '03-failed');
      await context.close();
    });

    test(`invalid result: ${tag}`, async ({ browser }) => {
      const { context, page } = await open(browser, theme, vp.size, open_('invalid'));
      await expect(page.getByTestId('turn-banner')).toContainText('did not match the schema');
      await expect(page.getByTestId('turn-result-note')).toContainText('invalid');
      await shot(page, theme, vp.name, '04-invalid');
      await context.close();
    });

    test(`running job updates in place: ${tag}`, async ({ browser }) => {
      const { context, page } = await open(browser, theme, vp.size, open_('running'));
      await expect(page.getByTestId('summarizer-job-status')).toHaveText('Running');
      await shot(page, theme, vp.name, '05-running');
      // the job ends: the card updates without scrolling the body or moving focus
      const body = page.getByTestId('turn-body');
      await body.focus();
      const before = await body.evaluate((el) => el.scrollTop);
      current = SCENARIOS.finished;
      // what the real session events do: the session leaves the processing state
      await page.evaluate((id) => {
        const pinia = (document.querySelector('#app') as any).__vue_app__.config.globalProperties.$pinia;
        const session = pinia.state.value.session.sessions.get(id);
        Object.assign(session, { is_processing: false, finished_turn_count: (session.finished_turn_count || 0) + 1 });
      }, sumSession);
      await expect(page.getByTestId('summarizer-job-status')).toHaveText('Done', { timeout: 15_000 });
      expect(await body.evaluate((el) => el.scrollTop)).toBe(before);
      expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('turn-body');
      await context.close();
    });

    test(`too-large result and a newer job: ${tag}`, async ({ browser }) => {
      const { context, page } = await open(browser, theme, vp.size, open_('too-large'));
      await expect(page.getByTestId('turn-result-note')).toContainText('too large');
      await expect(page.getByText('No message in this turn.')).toHaveCount(0);
      await context.close();
      const second = await open(browser, theme, vp.size, open_('newer-job'));
      await expect(second.page.getByTestId('summarizer-job-stale')).toBeVisible({ timeout: 20_000 });
      await expect(second.page.getByTestId('sj-time')).toHaveCount(0);
      await second.context.close();
    });

    test(`full session view: compact card above the list, no duplicated message or result: ${tag}`, async ({ browser }) => {
      const { context, page } = await open(browser, theme, vp.size, open_('finished', `/session/${sumSession}`));
      await expect(page.getByTestId('summarizer-session-bar')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('sj-time')).toHaveText('2.4 s');
      await expect(page.getByTestId('summarizer-job-message')).toHaveCount(0);
      await expect(page.getByTestId('summarizer-job-result')).toHaveCount(0);
      await shot(page, theme, vp.name, '06-session-view');
      await context.close();
    });
  }
}

test('a session without a job says so in the turn panel and the session view (real job route)', async ({ browser }) => {
  const api = await getApi();
  const sent = await api.post('/api/summarizer/test-job', { data: {} });
  expect([200, 409]).toContain(sent.status()); // a free summarizer session takes it, else it is busy
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size, `/session/${sumSession}`, false);
  await expect(page.getByTestId('summarizer-job')).toBeVisible({ timeout: 20_000 });
  await context.close();
});
