import { test, expect, type Browser, type Page } from '@playwright/test';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, currentTheme, measureContrast, failures, type Theme } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';
import { serveTurns, turn, startMsg } from './helpers/turnsFixture';

/**
 * Issue #2618: search inside the Portfolio turn panel.
 *
 * SAFETY: the Backend runs the mock SDK (it only supplies projects and sessions). GET /api/sessions, the turns, search,
 * history_index and tool call routes are fulfilled in the browser; nothing is ever written.
 *   E2E_SHOTS_DIR  write contact sheets (4 themes x 1440 / 390 / 360), one file per state
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [{ name: '1440', size: { width: 1440, height: 900 } }, { name: '390', size: { width: 390, height: 844 } }, { name: '360', size: { width: 360, height: 740 } }];
const THEME_SET: readonly Theme[] = SHOTS_DIR ? THEMES : ['light'];
const H = 3600_000;
const NAMES = ['sr-live', 'sr-archive'];
const ids: Record<string, string> = {};
const idToName: Record<string, string> = {};
const ARCHIVE = 'a-2618';
const LATEST = 12;
const T = Math.floor(Date.now() / 1000) - 5000;

const calls = [
  { tool_use_id: 'bash', name: 'Bash', summary: 'grep -rn invoice_total /srv/app', status: 'completed', is_error: false, parent_tool_use_id: null, subagent: false, requires_permission: false, permission_granted: null, completed_at: T + 2 },
  { tool_use_id: 'read', name: 'Read', summary: '/srv/app/billing/refund.py', status: 'completed', is_error: false, parent_tool_use_id: null, subagent: false, requires_permission: false, permission_granted: null, completed_at: T + 3 },
];
const detail = (id: string, input: any, text: string) => ({
  schema_version: 1, session_id: 'x', turn: 5, tool_use_id: id, name: id === 'bash' ? 'Bash' : 'Read', status: 'completed', is_error: false, parent_tool_use_id: null, subagent: false,
  created_at: T, started_at: T, completed_at: T + 1.4, requires_permission: false, permission_granted: null, permission: null, input, input_truncated: [],
  result: { blocks: [{ type: 'text', text, truncated: false, total_chars: text.length }], total_chars: text.length, truncated: false }, result_available: true, error: null,
  answered_question: null, open_in_session: { tool_use_id: id }, scan_truncated: false,
});
const DETAIL = detail('bash', { command: 'grep -rn invoice_total /srv/app', description: 'Find callers of the invoice code' }, 'billing/refund.py:41: return invoice_total(amount)\nbilling/adjust.py:12: invoice_total(-x)');

const turns: Record<number, any> = {};
for (let n = 1; n <= LATEST; n++) turns[n] = turn(n, { starting_message: startMsg(n === 3 ? 'Please review the invoice rounding in the billing service and keep the diff small.' : `Please do step ${n} and keep the changes small.`, { message_id: `s${n}` }), final_message: { message_id: `f${n}`, text: n === 9 ? 'All invoice totals now round half up; the nightly export matches the ledger.' : n === 1 ? 'Set up the billing checkout. The invoice table already exists.' : `Finished turn ${n}: all steps done.`, truncated: false, total_chars: 70, timestamp: T + n } });
turns[5].tool_calls = calls; turns[5].tool_calls_total = calls.length;
const hit = (messageId: string, off: number, extra: any = {}) => ({ message_id: messageId, tool_id: null, field: 'content', match_start: 7, match_length: 7, snippet: `…the invoice code in ${messageId}…`, occurrence_index: 0, cursor: `b:${off}`, ...extra });
const HITS = [
  hit('f9', 905), hit('inter7', 725, { snippet: '…checking the invoice rounding rules before the edit…' }),
  hit('x5', 540, { message_id: 'm5', tool_id: 'bash', field: 'tool_input', snippet: 'grep -rn invoice_total /srv/app', cursor: 'b:540' }),
  hit('s3', 301, { snippet: 'Please review the invoice rounding in the billing service…' }), hit('f1', 190),
];
let mode: Record<string, string> = {};

function searchBody(url: URL, archived: boolean) {
  const q = url.searchParams.get('q') || '';
  if (q === 'busy') return { status: 503, json: { detail: 'search_busy' } };
  if (q === 'boom') return { status: 500, json: { detail: 'boom' } };
  if (q === 'zzzz') return { json: { results: [], next_cursor: null, exhausted: true, history_id: 'h-1', scanned_fraction: 1 } };
  const results = archived ? HITS.slice(0, 2) : HITS;
  return { json: { results, next_cursor: null, exhausted: true, history_id: 'h-1', scanned_fraction: 1 } };
}
const index = () => ({ history_id: 'h-1', total_bytes: 99999, turns: Array.from({ length: LATEST }, (_, i) => [`b:${(i + 1) * 100}`, `s${i + 1}`, 100]), compactions: [] });
const scenario = () => ({ latest: LATEST, turns, readThroughTurn: LATEST - 1 });

async function routes(page: Page) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any) => (NAMES.includes(s.name) ? { ...s, state: 'active', is_processing: false, last_activity_at: new Date(Date.now() - 2 * H).toISOString(), last_completion_at: new Date(Date.now() - 3 * H).toISOString(), last_viewed_at: new Date(Date.now() - 4 * H).toISOString() } : s));
    await route.fulfill({ response: res, json: body });
  });
  await page.route(/\/api\/sessions\/[^/]+\/(turns|search|history_index)/, async (route) => {
    const url = new URL(route.request().url());
    const parts = url.pathname.split('/');
    if (!idToName[parts[3]]) return route.continue();
    if (parts[4] === 'search') return route.fulfill(searchBody(url, false));
    if (parts[4] === 'history_index') return route.fulfill({ json: index() });
    if (parts.includes('tool-calls')) return route.fulfill({ json: DETAIL, headers: { 'Cache-Control': 'no-store' } });
    await route.fulfill({ json: serveTurns(scenario(), url.searchParams) });
  });
  await page.route(/\/api\/projects\/[^/]+\/archives\/[^/]+\/[^/]+\/(turns|search|history_index)/, async (route) => {
    const url = new URL(route.request().url());
    const parts = url.pathname.split('/');
    const last = parts.find((p) => ['turns', 'search', 'history_index'].includes(p));
    if (last === 'search') return route.fulfill(searchBody(url, true));
    if (last === 'history_index') return route.fulfill({ json: index() });
    if (parts.includes('tool-calls')) return route.fulfill({ json: DETAIL });
    await route.fulfill({ json: { ...serveTurns(scenario(), url.searchParams), archived: true, archive_id: ARCHIVE } });
  });
  await page.route('**/api/sessions/*/mark-read', (route) => route.fulfill({ json: { success: true } }));
}

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  const pid = await createProject(api, 'Alpha Project');
  for (const n of NAMES) { ids[n] = await createSession(api, pid, n); idToName[ids[n]] = n; }
});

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
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth && (document.querySelector('[data-testid=turn-panel]')!.scrollWidth <= document.querySelector('[data-testid=turn-panel]')!.clientWidth + 1));
async function openPanel(page: Page, name: string, extra = '') {
  await page.evaluate((h) => { location.hash = h; }, `/portfolio?panel=${ids[name]}${extra}`);
  await expect(panel(page)).toBeVisible();
  await expect(panel(page)).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
  await page.waitForTimeout(250);
}
const results = (p: Page) => p.getByTestId('search-result');
async function search(page: Page, q: string) {
  if (!(await page.getByTestId('turn-search-input').count())) await page.getByTestId('turn-search-open').click();
  await page.getByTestId('turn-search-input').fill(q);
}
const sheets: Record<string, Frame[]> = {};
async function snap(page: Page, theme: Theme, vp: string, state: string) {
  expect(await currentTheme(page)).toBe(theme);
  expect(await noHScroll(page)).toBe(true);
  await page.waitForTimeout(150);
  if (SHOTS_DIR) await frame(page, theme, `${theme} ${vp}`, (sheets[state] ??= []));
}
const marks = (p: Page) => p.locator('mark.message-search-highlight');

for (const theme of THEME_SET) {
  for (const vp of VIEWPORTS) {
    test(`search states: ${theme} ${vp.name}`, async ({ browser }) => {
      test.setTimeout(180_000);
      const { context, page } = await open(browser, theme, vp.size);
      await openPanel(page, 'sr-live');
      await expect(page.getByTestId('turn-search')).toHaveCount(0); // no permanent row: the icon is the only trace
      const bodyTop = await page.getByTestId('turn-body').evaluate((el) => el.getBoundingClientRect().top);
      await expect(page.getByTestId('turn-search-open')).toBeVisible();
      await snap(page, theme, vp.name, 'a-search-closed');
      await page.getByTestId('turn-menu').click();
      await expect(page.getByRole('menuitem', { name: 'Search session…' })).toBeVisible();
      await snap(page, theme, vp.name, 'j-icon-and-menu-entry');
      await page.getByRole('menuitem', { name: 'Search session…' }).click();
      await expect(page.getByTestId('turn-search-input')).toBeFocused();
      await snap(page, theme, vp.name, 'a-search-bar');
      await page.getByTestId('turn-search-close').click();
      await expect(page.getByTestId('turn-search')).toHaveCount(0);
      expect(await page.getByTestId('turn-body').evaluate((el) => el.getBoundingClientRect().top)).toBe(bodyTop); // exact previous layout

      await search(page, 'invoice');
      await expect(results(page)).toHaveCount(HITS.length);
      await expect(results(page).first()).toContainText('Turn 9');
      await expect(results(page).nth(3)).toContainText('Turn 3');
      await snap(page, theme, vp.name, 'b-results');

      await results(page).nth(3).click();
      await expect(page.getByTestId('turn-meta')).toContainText('Turn 3');
      await expect(marks(page)).toHaveCount(1);
      await expect(page.getByTestId('search-hitbar')).toContainText('Result 4 of 5');
      await snap(page, theme, vp.name, 'c-hit-highlight');

      await page.getByTestId('search-hit-results').click();
      await results(page).nth(2).click();
      await expect(page.getByTestId('turn-meta')).toContainText('Turn 5');
      await expect(page.locator('#pf-td-bash')).toContainText('invoice_total');
      await expect(marks(page)).toHaveCount(1);
      await snap(page, theme, vp.name, 'd-tool-hit');

      await page.getByTestId('search-hit-results').click();
      await results(page).nth(1).click();
      await expect(page.getByTestId('turn-meta')).toContainText('Turn 7');
      await expect(page.getByTestId('search-hit-notice')).toContainText('Open in session at this match');
      await snap(page, theme, vp.name, 'e-unseen-hit');

      await page.keyboard.press('Escape'); // list is closed already: ends the search
      await expect(page.getByTestId('search-hitbar')).toHaveCount(0);
      await search(page, 'zzzz');
      await expect(page.getByTestId('search-empty')).toBeVisible();
      await snap(page, theme, vp.name, 'f-no-results');
      await search(page, 'busy');
      await expect(page.getByTestId('search-error')).toContainText('busy');
      await snap(page, theme, vp.name, 'g-busy');
      await search(page, 'boom');
      await expect(page.getByTestId('search-error')).toContainText('failed');
      await snap(page, theme, vp.name, 'h-error');

      const rows = await measureContrast(page, theme, [
        { name: 'search button/input', selector: '[data-testid=turn-search-input]' },
        { name: 'error note', selector: '[data-testid=search-error] p' },
      ]);
      expect(failures(rows), JSON.stringify(failures(rows))).toEqual([]);
      await context.close();
    });

    test(`archived run: ${theme} ${vp.name}`, async ({ browser }) => {
      test.setTimeout(120_000);
      const { context, page } = await open(browser, theme, vp.size);
      const sid = ids['sr-archive'];
      await page.route(`**/api/sessions/${sid}/runs*`, (route) => route.fulfill({ status: 404, json: {} }));
      await page.evaluate((h) => { location.hash = h; }, `/portfolio?panel=${sid}&run=${ARCHIVE}&turn=9`);
      await expect(panel(page)).toBeVisible();
      await expect(panel(page)).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
      await search(page, 'invoice');
      await expect(results(page)).toHaveCount(2);
      await results(page).first().click();
      await expect(page.getByTestId('turn-meta')).toContainText('Turn 9');
      await expect(marks(page)).toHaveCount(1);
      await snap(page, theme, vp.name, 'i-archived-run');
      await context.close();
    });
  }
}

test('Open in session at this match lands on the session route with ?msg=; Esc layers; arrow keys in the bar do not step', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  await openPanel(page, 'sr-live');
  await search(page, 'invoice');
  await results(page).nth(1).click();
  await page.getByTestId('search-hit-newer').focus();
  const url = page.url();
  await page.keyboard.press('ArrowLeft');
  expect(page.url()).toBe(url);
  await page.getByTestId('search-hit-results').click();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('search-results')).toHaveCount(0);
  await expect(page.getByTestId('search-hitbar')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('search-hitbar')).toHaveCount(0);
  await expect(panel(page)).toBeVisible();
  await search(page, 'invoice');
  await results(page).nth(1).click();
  await page.getByTestId('search-hit-open').click();
  await expect.poll(() => page.url()).toContain(`/session/${ids['sr-live']}`);
  expect(page.url()).toContain('msg=inter7');
  await context.close();
});

test('contact sheets', async ({ browser }) => {
  test.skip(!SHOTS_DIR, 'E2E_SHOTS_DIR not set');
  for (const [state, frames] of Object.entries(sheets)) await sheet(browser, SHOTS_DIR!, `2618-${state}`, `#2618 ${state}`, frames, 3);
});
