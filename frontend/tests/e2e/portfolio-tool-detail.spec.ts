import { test, expect, type Browser, type Page } from '@playwright/test';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, currentTheme, measureContrast, failures, type Theme } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';
import { serveTurns, turn } from './helpers/turnsFixture';

/**
 * Issue #2563 (PR 3): expandable tool call rows in the turn panel.
 *
 * SAFETY: the Backend runs the mock SDK (it only supplies projects and sessions). GET /api/sessions, the turns routes and the
 * tool call detail routes are fulfilled in the browser (the mock cannot produce these states); nothing is ever written.
 *   E2E_SHOTS_DIR  write contact sheets (4 themes x 1440 / 390), one file per state
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [{ name: '1440', size: { width: 1440, height: 900 } }, { name: '390', size: { width: 390, height: 844 } }];
const THEME_SET: readonly Theme[] = SHOTS_DIR ? THEMES : ['light'];
const H = 3600_000;
const NAMES = ['td-live', 'td-archive'];
const ids: Record<string, string> = {};
const idToName: Record<string, string> = {};
const NOW = () => Math.floor(Date.now() / 1000);
const T = NOW() - 5000;
const ARCHIVE = 'a-2563';

const text = (t: string, extra: any = {}) => ({ blocks: [{ type: 'text', text: t, truncated: false, total_chars: t.length, ...extra }], total_chars: extra.total_chars ?? t.length, truncated: !!extra.truncated });
const base = (id: string, name: string, over: any = {}) => ({
  schema_version: 1, session_id: 'x', turn: 3, tool_use_id: id, name, status: 'completed', is_error: false, parent_tool_use_id: null, subagent: false,
  created_at: T, started_at: T, completed_at: T + 1.4, requires_permission: false, permission_granted: null, permission: null, input: {}, input_truncated: [],
  result: null, result_available: false, error: null, answered_question: null, open_in_session: { tool_use_id: id }, scan_truncated: false, ...over,
});
const LONG_CMD = 'cd /srv/app && ./scripts/migrate.sh --apply --env production --backup "/var/backups/pre-migrate-$(date +%F).sql" --verbose --parallel 4 --timeout 3600';
const BIG_LINES = Array.from({ length: 2500 }, (_, i) => `2026-12-24 10:${String(i % 60).padStart(2, '0')} INFO worker-${i % 7} processed batch ${i} rows=${(i * 37) % 900}`).join('\n');
const DETAILS: Record<string, any> = {
  bash: base('bash', 'Bash', { input: { command: LONG_CMD, description: 'Apply the production migration' }, result: text('Applying 14 migrations...\n001_users ... ok\n002_sessions ... ok\nDone in 1.4 s') }),
  edit: base('edit', 'Edit', { input: { file_path: '/srv/app/config/settings.py', old_string: 'DEBUG = True\nWORKERS = 2\nTIMEOUT = 30', new_string: 'DEBUG = False\nWORKERS = 4\nTIMEOUT = 30' }, result: text('The file /srv/app/config/settings.py has been updated.') }),
  read: base('read', 'Read', { input: { file_path: '/srv/app/README.md', offset: 1, limit: 12 }, result: text('1\t# Billing service\n2\t\n3\tRuns the nightly invoice export.\n4\t\n5\t## Setup\n6\tuv sync && uv run pytest') }),
  big: base('big', 'Bash', { input: { command: 'tail -n 5000 /var/log/worker.log' }, result: text(BIG_LINES.slice(0, 262144), { truncated: true, total_chars: 5_242_880 }) }),
  fail: base('fail', 'Bash', { status: 'failed', is_error: true, completed_at: T + 0.3, input: { command: 'uv run pytest -x backend/tests/test_billing.py' }, error: 'exit code 1: 3 tests failed (test_invoice_total, test_tax_rounding, test_refund)', result: text('exit code 1: 3 tests failed (test_invoice_total, test_tax_rounding, test_refund)') }),
  den: base('den', 'Bash', { status: 'denied', is_error: false, completed_at: T + 0.1, requires_permission: true, permission_granted: false, input: { command: 'rm -rf /var/backups/old' }, permission: { message: 'Allow Bash to run rm -rf /var/backups/old?', decision_reason: 'Destructive command', blocked_path: null } }),
  agent: base('agent', 'Agent', { completed_at: T + 62, input: { subagent_type: 'general-purpose', prompt: 'Find every caller of invoice_total() and report which ones pass a negative amount.' }, result: text('Three callers pass a negative amount: refund.py:44, adjust.py:12, import_legacy.py:90.') }),
  child: base('child', 'Read', { subagent: true, parent_tool_use_id: 'agent', input: { file_path: '/srv/app/billing/refund.py', offset: 40, limit: 10 }, result: text('40\tdef refund(order):\n41\t    amount = -order.total\n42\t    return invoice_total(amount)') }),
  run: base('run', 'Bash', { status: 'running', completed_at: null, input: { command: 'sleep 600' } }),
};
const Q1 = { question: 'Which rollout strategy should I plan?', header: 'Rollout', multiSelect: false, options: [{ label: 'Canary (10% for 1 hour)', description: 'Slowest, safest.' }, { label: 'Blue/green switch', description: 'Instant cutover.' }] };
const apiQ = [{ question: Q1.question, header: Q1.header, multi_select: false, options: Q1.options }];
const answered = { tool_use_id: 'ask', asked_at: T - 100, answered_at: T - 90, outcome: 'answered', reason: null, questions: apiQ, answers: { [Q1.question]: 'Blue/green switch' }, answers_source: 'permission_response', annotations: { [Q1.question]: { notes: 'Outside business hours only.' } }, result_text: null };
const calls = [
  { tool_use_id: 'bash', name: 'Bash', summary: 'cd /srv/app && ./scripts/migrate.sh --apply', status: 'completed', completed_at: T + 1.4 },
  { tool_use_id: 'edit', name: 'Edit', summary: '/srv/app/config/settings.py', status: 'completed', completed_at: T + 2 },
  { tool_use_id: 'read', name: 'Read', summary: '/srv/app/README.md', status: 'completed', completed_at: T + 3 },
  { tool_use_id: 'big', name: 'Bash', summary: 'tail -n 5000 /var/log/worker.log', status: 'completed', completed_at: T + 4 },
  { tool_use_id: 'fail', name: 'Bash', summary: 'uv run pytest -x backend/tests/test_billing.py', status: 'failed', is_error: true, completed_at: T + 5 },
  { tool_use_id: 'den', name: 'Bash', summary: 'rm -rf /var/backups/old', status: 'denied', is_error: false, completed_at: T + 6, requires_permission: true, permission_granted: false },
  { tool_use_id: 'ask', name: 'AskUserQuestion', summary: Q1.question, status: 'completed', completed_at: T + 7 },
  { tool_use_id: 'agent', name: 'Agent', summary: 'Find every caller of invoice_total()', status: 'completed', completed_at: T + 62 },
  { tool_use_id: 'child', name: 'Read', summary: '/srv/app/billing/refund.py', status: 'completed', completed_at: T + 20, parent_tool_use_id: 'agent', subagent: true },
  { tool_use_id: 'run', name: 'Bash', summary: 'sleep 600', status: 'running', completed_at: null },
].map((c) => ({ is_error: false, parent_tool_use_id: null, subagent: false, requires_permission: false, permission_granted: null, ...c }));

let detailHits: string[];
let busyOnce: string | null;
const turnOf = () => turn(3, { final_message: { text: 'Migration applied; tests need a look.', truncated: false, total_chars: 36, timestamp: T + 100 }, tool_calls: calls, tool_calls_total: calls.length, answered_questions: [answered] });
const scenarioOf = () => ({ latest: 3, turns: { 1: turn(1), 2: turn(2), 3: turnOf() }, readThroughTurn: 2 });
function reset() { detailHits = []; busyOnce = null; }

async function routes(page: Page) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any) => (NAMES.includes(s.name)
      ? { ...s, state: 'active', is_processing: false, last_activity_at: new Date(Date.now() - 2 * H).toISOString(), last_completion_at: new Date(Date.now() - 3 * H).toISOString(), last_viewed_at: new Date(Date.now() - 4 * H).toISOString() }
      : s));
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/sessions/*/turns**', async (route) => {
    const url = new URL(route.request().url());
    const parts = url.pathname.split('/');
    if (!idToName[parts[3]]) return route.continue();
    if (parts.includes('tool-calls')) {
      const tid = decodeURIComponent(parts[parts.length - 1]);
      detailHits.push(url.pathname);
      if (busyOnce === tid) { busyOnce = null; return route.fulfill({ status: 503, headers: { 'Retry-After': '1' }, json: { detail: 'turns_busy' } }); }
      const d = DETAILS[tid];
      if (!d) return route.fulfill({ status: 404, json: { detail: { code: 'tool_call_not_found' } } });
      return route.fulfill({ json: d, headers: { 'Cache-Control': 'no-store' } });
    }
    await route.fulfill({ json: serveTurns(scenarioOf(), url.searchParams) });
  });
  await page.route('**/api/projects/*/archives/*/*/turns**', async (route) => {
    const url = new URL(route.request().url());
    const parts = url.pathname.split('/');
    if (parts.includes('tool-calls')) {
      const tid = decodeURIComponent(parts[parts.length - 1]);
      detailHits.push(url.pathname);
      return route.fulfill({ json: { ...DETAILS[tid], archived: true, archive_id: ARCHIVE } });
    }
    await route.fulfill({ json: { ...serveTurns(scenarioOf(), url.searchParams), archived: true, archive_id: ARCHIVE } });
  });
  await page.route('**/api/sessions/*/mark-read', (route) => route.fulfill({ json: { success: true } }));
}

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  const pid = await createProject(api, 'Alpha Project');
  for (const n of NAMES) { ids[n] = await createSession(api, pid, n); idToName[ids[n]] = n; }
});
test.beforeEach(() => reset());

async function open(browser: Browser, theme: Theme, viewport: { width: number; height: number }) {
  const context = await browser.newContext({ viewport });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await routes(page);
  await page.goto('/#/portfolio');
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[data-testid=portfolio-session-row]')).toHaveCount(NAMES.length, { timeout: 20_000 });
  return { context, page };
}
const panel = (p: Page) => p.getByTestId('turn-panel');
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
async function openPanel(page: Page, name: string, extra = '') {
  await page.evaluate((h) => { location.hash = h; }, `/portfolio?panel=${ids[name]}${extra}`);
  await expect(panel(page)).toBeVisible();
  await expect(panel(page)).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
  await page.waitForTimeout(250);
}
const rowOf = (p: Page, tid: string) => p.locator(`[aria-controls="pf-td-${tid}"]`);
const detailOf = (p: Page, tid: string) => p.locator(`#pf-td-${tid}`);
async function openList(page: Page) {
  if ((await page.getByTestId('turn-tools-toggle').getAttribute('aria-expanded')) !== 'true') await page.getByTestId('turn-tools-toggle').click();
}
async function expand(page: Page, tid: string) {
  await openList(page);
  const row = rowOf(page, tid);
  await row.scrollIntoViewIfNeeded();
  if ((await row.getAttribute('aria-expanded')) !== 'true') await row.click();
  await expect(detailOf(page, tid)).toBeVisible();
  await expect(detailOf(page, tid)).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
}
const sheets: Record<string, Frame[]> = {};
async function snap(page: Page, theme: Theme, vp: string, state: string, tid?: string) {
  expect(await currentTheme(page)).toBe(theme);
  expect(await noHScroll(page)).toBe(true);
  if (tid) await detailOf(page, tid).scrollIntoViewIfNeeded();
  if (SHOTS_DIR) await frame(page, theme, `${theme} ${vp}`, (sheets[state] ??= []));
}
async function contrast(page: Page, theme: Theme) {
  const rows = await measureContrast(page, theme, [
    { name: 'head', selector: '[data-testid=tool-detail] .td-head b' },
    { name: 'kv', selector: '[data-testid=tool-detail] .td-kv', optional: true },
    { name: 'pre', selector: '[data-testid=tool-detail] pre code' },
    { name: 'note', selector: '[data-testid=tool-detail] .td-note', optional: true },
    { name: 'link', selector: '[data-testid=tool-detail] .td-link' },
    { name: 'row name', selector: '[data-testid=turn-tool-toggle] b' },
    { name: 'row summary', selector: '[data-testid=turn-tool-toggle] code' },
  ]);
  expect(failures(rows), JSON.stringify(failures(rows))).toEqual([]);
}

for (const theme of THEME_SET) {
  for (const vp of VIEWPORTS) {
    test(`detail states: ${theme} ${vp.name}`, async ({ browser }) => {
      test.setTimeout(180_000);
      const { context, page } = await open(browser, theme, vp.size);
      await openPanel(page, 'td-live');
      await openList(page);
      await expect(page.getByTestId('turn-tool-toggle')).toHaveCount(calls.length);
      expect(detailHits).toHaveLength(0); // nothing is fetched while collapsed
      await snap(page, theme, vp.name, 'a-collapsed-list');

      await expand(page, 'bash');
      await expect(detailOf(page, 'bash')).toContainText('Applying 14 migrations');
      await expect(detailOf(page, 'bash')).toContainText('1.4 s');
      await snap(page, theme, vp.name, 'b-bash', 'bash');
      await contrast(page, theme);

      await expand(page, 'edit');
      await expect(page.getByTestId('tool-detail-diff')).toContainText('Removed: DEBUG = True');
      await expect(page.getByTestId('tool-detail-diff')).toContainText('Added: DEBUG = False');
      await snap(page, theme, vp.name, 'c-edit-diff', 'edit');

      await expand(page, 'read');
      await expect(detailOf(page, 'read')).toContainText('Billing service');
      await snap(page, theme, vp.name, 'd-read', 'read');

      await expand(page, 'big');
      await expect(detailOf(page, 'big').getByTestId('tool-detail-truncated')).toContainText('of 5,242,880 characters');
      await snap(page, theme, vp.name, 'e-truncated', 'big');

      await expand(page, 'fail');
      await expect(detailOf(page, 'fail').getByTestId('tool-detail-error-line')).toContainText('3 tests failed');
      await snap(page, theme, vp.name, 'f-error', 'fail');

      await expand(page, 'den');
      await expect(detailOf(page, 'den').getByTestId('tool-detail-perm')).toHaveText('Permission: denied');
      await snap(page, theme, vp.name, 'g-denied', 'den');

      await expand(page, 'ask');
      await expect(detailOf(page, 'ask').getByTestId('turn-answered')).toContainText('Blue/green switch');
      await snap(page, theme, vp.name, 'h-question', 'ask');

      await expand(page, 'child');
      await expect(detailOf(page, 'child').getByTestId('tool-detail-subagent')).toBeVisible();
      await snap(page, theme, vp.name, 'i-subagent-child', 'child');
      expect(detailHits.some((u) => u.endsWith('/tool-calls/ask'))).toBe(false); // the answered view needs no fetch
      await context.close();
    });
  }
}

test('keyboard, several open, arrow keys do not step, refresh of a changed call, no hscroll on phone', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', VIEWPORTS[1].size);
  await openPanel(page, 'td-live');
  await openList(page);
  const row = rowOf(page, 'bash');
  await row.focus();
  await page.keyboard.press('Enter');
  await expect(row).toHaveAttribute('aria-expanded', 'true');
  await expect(row).toBeFocused();
  await expect(detailOf(page, 'bash')).toContainText('Applying 14 migrations');
  await page.keyboard.press('Space');
  await expect(row).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Enter');
  await expand(page, 'edit');
  await expect(page.locator('[data-testid=tool-detail]')).toHaveCount(2);
  // arrow keys inside the list / detail never step turns
  const url = page.url();
  await detailOf(page, 'bash').locator('pre').first().focus();
  await page.keyboard.press('ArrowLeft');
  await row.focus();
  await page.keyboard.press('ArrowLeft');
  expect(page.url()).toBe(url);
  expect(await noHScroll(page)).toBe(true);
  const w = await detailOf(page, 'bash').evaluate((el) => [el.scrollWidth, el.clientWidth]);
  expect(w[0]).toBeLessThanOrEqual(w[1] + 1);
  await context.close();
});

test('503 turns_busy is retried honouring Retry-After; a missing call reads "not in this history"', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  await openPanel(page, 'td-live');
  busyOnce = 'read';
  await expand(page, 'read');
  await expect(detailOf(page, 'read')).toContainText('Billing service', { timeout: 15_000 });
  expect(detailHits.filter((u) => u.endsWith('/tool-calls/read'))).toHaveLength(2);
  DETAILS.gone = undefined;
  await page.route('**/tool-calls/den', (route) => route.fulfill({ status: 404, json: { detail: { code: 'tool_call_not_found' } } }));
  await expand(page, 'den');
  await expect(page.getByTestId('tool-detail-not-found')).toBeVisible();
  await context.close();
});

test('a running call shows "result not available yet"', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  await openPanel(page, 'td-live');
  await expand(page, 'run');
  await expect(detailOf(page, 'run')).toContainText('Running');
  await expect(page.getByTestId('tool-detail-no-result')).toBeVisible();
  await context.close();
});

test('Open in session at this call lands on the session route with ?msg=<tool_use_id>', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  await openPanel(page, 'td-live');
  await expand(page, 'big');
  await detailOf(page, 'big').getByTestId('tool-detail-open').click();
  await expect.poll(() => page.url()).toContain(`/session/${ids['td-live']}`);
  expect(page.url()).toContain('msg=big');
  await context.close();
});

test('archived run: details come from the archive twin route, read-only', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  const sid = ids['td-archive'];
  await page.route(`**/api/sessions/${sid}/runs*`, (route) => route.fulfill({ status: 404, json: {} }));
  await page.evaluate((h) => { location.hash = h; }, `/portfolio?panel=${sid}&run=${ARCHIVE}&turn=3`);
  await expect(panel(page)).toBeVisible();
  await expect(panel(page)).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
  await expand(page, 'bash');
  await expect(detailOf(page, 'bash')).toContainText('Applying 14 migrations');
  expect(detailHits.some((u) => u.includes(`/archives/${sid}/${ARCHIVE}/turns/3/tool-calls/bash`))).toBe(true);
  expect(detailHits.some((u) => u.startsWith(`/api/sessions/`))).toBe(false);
  await context.close();
});

test('contact sheets', async ({ browser }) => {
  test.skip(!SHOTS_DIR, 'E2E_SHOTS_DIR not set');
  for (const [state, frames] of Object.entries(sheets)) await sheet(browser, SHOTS_DIR!, `2563-${state}`, `#2563 ${state}`, frames, 4);
});
