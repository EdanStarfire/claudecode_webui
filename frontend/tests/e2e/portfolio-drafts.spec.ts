import { test, expect, type Page } from '@playwright/test';
import { getApi, createProject, createSession, startSession, deleteAllProjects } from '../helpers/api';
import { SCENARIOS, serveTurns, turn } from './helpers/turnsFixture';
import { THEMES, applyThemeOnLoad } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';

/**
 * Issue #2520: drafts shared by the Portfolio turn panel and the session view (one in-memory draft store).
 * Real mock-SDK sessions; GET /api/sessions (state) and GET /api/sessions/{id}/turns are fulfilled in the browser, and every
 * permission POST is intercepted, so nothing is answered on a server. Covers T1 (message round trip), T2 (navigation matrix),
 * T6 (two sessions) and T7 (reload); the prompt drafts (T3-T5) are in the second describe block.
 */
const ROLES: Record<string, { fixture: string }> = {
  'one': { fixture: 'single_turn' },
  'two': { fixture: 'multi_turn' },
  'perm': { fixture: 'single_turn' }, // paused on a permission prompt (panel: turns API, session: patched history)
  'ask': { fixture: 'single_turn' },  // paused on an AskUserQuestion
};
const PROMPT_ROLES = ['perm', 'ask'];
const ids: Record<string, string> = {};
const idToRole: Record<string, string> = {};
const H = 3600_000;

async function routes(page: Page) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any) => {
      const role = idToRole[s.session_id];
      if (!role) return s;
      return { ...s, state: PROMPT_ROLES.includes(role) ? 'paused' : 'active', is_processing: false, name: role, last_activity_at: new Date(Date.now() - 2 * H).toISOString(),
        last_viewed_at: new Date().toISOString(), last_completion_at: new Date(Date.now() - 3 * H).toISOString() };
    });
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/sessions/*/turns*', async (route) => {
    const url = new URL(route.request().url());
    const role = idToRole[url.pathname.split('/')[3]];
    if (!role) return route.continue();
    await route.fulfill({ json: serveTurns(PROMPT_ROLES.includes(role) ? promptScenario(role) : SCENARIOS['docs-rewrite'], url.searchParams) });
  });
  // the session view: the real history plus one pending prompt tool call (the mock SDK auto-resolves prompts)
  await page.route('**/api/sessions/*/messages?window=tail*', async (route) => {
    const role = idToRole[new URL(route.request().url()).pathname.split('/')[3]];
    if (!PROMPT_ROLES.includes(role)) return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    const records: any[] = body.messages || [];
    const lastAssistant = [...records].reverse().find((r) => r.type === 'assistant');
    const call = PENDING_CALL[role];
    body.messages = [...records, {
      type: 'tool_call', timestamp: Date.now() / 1000, session_id: ids[role], message_id: `tc-${role}`, content: null,
      display: { state: 'awaiting_permission', visible: true, collapsed: false, style: 'warning', linked_permission_id: null },
      status: 'awaiting_permission', created_at: Date.now() / 1000, requires_permission: true, turn_id: lastAssistant?.message_id, ...call,
    }];
    await route.fulfill({ response: res, json: body });
  });
  // every answer is intercepted: nothing reaches a server
  await page.route('**/api/sessions/*/permission/*', async (route) => {
    posts.push({ url: new URL(route.request().url()).pathname, body: route.request().postDataJSON() });
    await route.fulfill({ status: answerStatus, json: answerStatus === 200 ? { success: true } : { detail: 'not pending' } });
  });
  await page.route('**/api/sessions/*/mark-read', (route) => route.fulfill({ json: { success: true } }));
}

const posts: Array<{ url: string; body: any }> = [];
let answerStatus = 200;
const QS = [
  { question: 'Which rollout strategy?', header: 'Rollout', multiSelect: false, options: [{ label: 'Canary', description: 'Slow' }, { label: 'Blue/green', description: 'Instant' }] },
  { question: 'Which areas?', header: 'Areas', multiSelect: true, options: [{ label: 'API' }, { label: 'UI' }] },
];
const SUGG = [{ type: 'addRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'Bash', ruleContent: 'migrate.sh:*' }, { toolName: 'Read', ruleContent: '' }] }];
const PENDING_CALL: Record<string, any> = {
  perm: { tool_use_id: 'toolu_draft_p', name: 'Bash', input: { command: './migrate.sh --apply' }, request_id: 'req-p', permission: { message: 'Allow Bash?', suggestions: SUGG, risk_level: 'medium' } },
  ask: { tool_use_id: 'toolu_draft_q', name: 'AskUserQuestion', input: { questions: QS }, request_id: 'req-q', permission: { message: 'Question', suggestions: [] } },
};
const PENDING_PROMPT: Record<string, any> = {
  perm: { kind: 'permission', request_id: 'req-p', tool: 'Bash', input: { command: './migrate.sh --apply' }, suggestions: SUGG, answerable: true },
  ask: { kind: 'question', request_id: 'req-q', tool: 'AskUserQuestion', input: { questions: QS }, answerable: true,
    questions: QS.map((x) => ({ question: x.question, header: x.header, multi_select: x.multiSelect, options: x.options })) },
};
function promptScenario(role: string) {
  const latest = 3;
  const turns: Record<number, any> = {};
  for (let n = 1; n <= latest; n++) turns[n] = turn(n, n === latest ? { headline: { text: 'Needs your decision', rule: 'question' }, status: 'waiting_on_you', ended_at: null, duration_s: null, ended_by: null, pending_prompts: [PENDING_PROMPT[role]] } : {});
  return { latest, turns, readThroughTurn: latest - 1 };
}

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  const pid = await createProject(api, 'Alpha Project');
  for (const [role, r] of Object.entries(ROLES)) {
    ids[role] = await createSession(api, pid, r.fixture);
    idToRole[ids[role]] = role;
    await startSession(api, ids[role]);
  }
});

const panel = (p: Page) => p.getByTestId('turn-panel');
const bar = (p: Page) => p.getByTestId('turn-reply-bar');
const input = (p: Page) => p.getByTestId('turn-reply-input');
const box = (p: Page) => p.getByTestId('message-textarea');
async function go(page: Page, hash: string) { await page.evaluate((h) => { location.hash = h; }, hash); }
async function openPanel(page: Page, role: string) {
  await go(page, `/portfolio?panel=${ids[role]}`);
  await expect(panel(page)).toBeVisible();
  await expect(panel(page)).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
  await expect(bar(page)).toBeVisible();
}
async function start(page: Page) {
  await routes(page);
  await page.goto('/#/portfolio');
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[data-testid=portfolio-session-row]')).toHaveCount(Object.keys(ROLES).length, { timeout: 20_000 });
}
async function toSession(page: Page, role: string) {
  await go(page, `/session/${ids[role]}`);
  await expect(box(page)).toBeVisible({ timeout: 15_000 });
}

test.describe('message draft (T1, T2, T6, T7)', () => {
  test('panel <-> session round trip, navigation matrix, two sessions and reload', async ({ page }) => {
    test.setTimeout(120_000);
    await start(page);

    // T1 + UC1: type in the panel, the session box is prefilled
    await openPanel(page, 'one');
    await bar(page).click();
    await input(page).fill('steer from the panel');
    await toSession(page, 'one');
    await expect(box(page)).toHaveValue('steer from the panel');

    // edit in the session, back in the panel the draft shows (UC2) with the indicator
    await box(page).fill('steer from the panel, edited in the session');
    await openPanel(page, 'one');
    await expect(page.getByTestId('turn-reply-draft')).toBeVisible();
    await expect(bar(page)).toContainText('edited in the session');
    await bar(page).click();
    await expect(input(page)).toHaveValue('steer from the panel, edited in the session');

    // T2: Esc closes the panel, the draft stays
    await input(page).press('Escape'); // collapses the composer
    await page.keyboard.press('Escape'); // closes the panel
    await expect(panel(page)).toHaveCount(0);
    await openPanel(page, 'one');
    await expect(bar(page)).toContainText('edited in the session');

    // T2: Portfolio -> Settings -> back
    await go(page, `/settings/session/${ids['one']}`);
    await expect(page.getByTestId('portfolio-rows')).toHaveCount(0);
    await go(page, '/portfolio');
    await openPanel(page, 'one');
    await expect(bar(page)).toContainText('edited in the session');

    // T6: another session has its own (empty) draft; switching back keeps the first
    await openPanel(page, 'two');
    await expect(page.getByTestId('turn-reply-draft')).toHaveCount(0);
    await bar(page).click();
    await input(page).fill('only for two');
    await openPanel(page, 'one');
    await bar(page).click();
    await expect(input(page)).toHaveValue('steer from the panel, edited in the session');
    await toSession(page, 'two');
    await expect(box(page)).toHaveValue('only for two');

    // T1: sending from the panel clears it in the session too
    await openPanel(page, 'one');
    await bar(page).click();
    await input(page).press('Control+Enter');
    await expect(input(page)).toHaveCount(0);
    await toSession(page, 'one');
    await expect(box(page)).toHaveValue('');

    // T7: a reload clears everything
    await expect(async () => {
      await page.reload();
      await expect(box(page)).toBeVisible({ timeout: 15_000 });
    }).toPass({ timeout: 30_000 });
    await expect(box(page)).toHaveValue('');
    await toSession(page, 'two');
    await expect(box(page)).toHaveValue('');
  });
});

const note = (p: Page) => p.getByTestId('turn-deny-note');
const guidance = (p: Page) => p.locator('.guidance-textarea');

test.describe('prompt drafts (T3, T4, T5)', () => {
  test.beforeEach(() => { answerStatus = 200; });
  test('T5 resolved elsewhere: the panel keeps the text read-only, the draft is gone everywhere else', async ({ page }) => {
    test.setTimeout(120_000);
    posts.length = 0;
    answerStatus = 404; // the prompt was answered in another tab: the server no longer knows the request
    await start(page);
    await go(page, `/portfolio?panel=${ids['perm']}`);
    await expect(note(page)).toBeVisible({ timeout: 15_000 });
    await note(page).fill('do not run this in production');
    await page.getByTestId('turn-deny').click();
    await expect(page.getByTestId('turn-answer-status')).toContainText(/Answered elsewhere|no longer pending/);
    await expect(page.getByTestId('turn-kept-draft')).toContainText('do not run this in production');
    answerStatus = 200;
    await toSession(page, 'perm');
    await expect(page.getByTestId('permission-deny-button')).toBeVisible({ timeout: 15_000 });
    await expect(guidance(page)).toHaveCount(0); // no stale prefill: the guidance box starts collapsed and empty
    await page.getByText('Add guidance...').click();
    await expect(guidance(page)).toHaveValue('');
  });

  test('permission note and suggestions: panel <-> session, submit clears', async ({ page }) => {
    test.setTimeout(120_000);
    posts.length = 0;
    await start(page);
    await go(page, `/portfolio?panel=${ids['perm']}`);
    await expect(note(page)).toBeVisible({ timeout: 15_000 });
    await note(page).fill('use the dry-run flag first');

    // session: the guidance is prefilled with the panel's note
    await toSession(page, 'perm');
    await expect(page.getByTestId('permission-deny-button')).toBeVisible({ timeout: 15_000 });
    await expect(guidance(page)).toHaveValue('use the dry-run flag first');
    // session-only suggestion choice, edited note
    await page.locator('input[type=checkbox][id^="sg-"]').nth(1).uncheck();
    await guidance(page).fill('use the dry-run flag first, then apply');

    // back in the panel: the edited note shows; a trip through Settings keeps both
    await go(page, `/settings/session/${ids['perm']}`);
    await go(page, `/portfolio?panel=${ids['perm']}`);
    await expect(note(page)).toHaveValue('use the dry-run flag first, then apply');
    await toSession(page, 'perm');
    await expect(page.locator('input[type=checkbox][id^="sg-"]').nth(1)).not.toBeChecked();
    await expect(page.locator('input[type=checkbox][id^="sg-"]').nth(0)).toBeChecked();

    // answering in the session consumes the draft (nothing is sent to a server: the POST is fulfilled by the test)
    await page.getByTestId('permission-deny-button').click();
    await expect.poll(() => posts.length).toBe(1);
    await go(page, `/portfolio?panel=${ids['perm']}`);
    await expect(note(page)).toBeVisible({ timeout: 15_000 });
    await expect(note(page)).toHaveValue('');
  });

  test('question: selections, own words and notes shared both ways, submit clears', async ({ page }) => {
    test.setTimeout(120_000);
    posts.length = 0;
    await start(page);
    await go(page, `/portfolio?panel=${ids['ask']}`);
    await expect(page.getByTestId('turn-own-words').first()).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('turn-own-words').first().fill('canary but only in the EU');
    await page.getByTestId('turn-option').nth(3).click(); // multi-select question: "UI" (no one-click send)
    await page.getByTestId('turn-note-toggle').first().click();
    await page.getByTestId('turn-note').first().fill('EU first');

    await toSession(page, 'ask');
    await expect(page.locator('#q0-other')).toBeChecked({ timeout: 15_000 });
    await expect(page.locator('.other-input input').first()).toHaveValue('canary but only in the EU');
    await expect(page.locator('#q1-opt1')).toBeChecked();
    await expect(page.getByTestId('question-note').first()).toHaveValue('EU first');

    // session -> panel: pick a preset in the session, add the second option
    await page.locator('#q0-opt1').check();
    await page.locator('#q1-opt0').check();
    await go(page, `/portfolio?panel=${ids['ask']}`);
    await expect(page.getByTestId('turn-option').nth(1)).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('turn-option').nth(2)).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('turn-note').first()).toHaveValue('EU first');

    // submit from the session: the draft is gone everywhere
    await toSession(page, 'ask');
    await page.getByRole('button', { name: 'Submit Answers' }).click();
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0].body.updated_input.answers).toEqual({ 'Which rollout strategy?': 'Blue/green', 'Which areas?': 'UI, API' });
    await go(page, `/portfolio?panel=${ids['ask']}`);
    await expect(page.getByTestId('turn-own-words').first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('turn-own-words').first()).toHaveValue('');
    await expect(page.getByTestId('turn-option').nth(1)).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByTestId('turn-note')).toHaveCount(0);
  });
});

// Visual evidence (E2E_SHOTS_DIR): per theme one sheet, rows 1440 / 390 / 360, columns: panel reply bar with a draft,
// session message box prefilled from the panel, question card with the panel's selections.
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 360, height: 740 }];
for (const theme of THEMES) {
  test(`frames: ${theme}`, async ({ browser }) => {
    test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR to capture frames');
    test.setTimeout(240_000);
    const frames: Frame[] = [];
    for (const vp of VIEWPORTS) {
      const context = await browser.newContext({ viewport: vp });
      await applyThemeOnLoad(context, theme);
      const page = await context.newPage();
      await start(page);
      await openPanel(page, 'one');
      if (vp.width > 800) await bar(page).click();
      await (vp.width > 800 ? input(page) : bar(page)).first().waitFor();
      if (vp.width <= 800) await bar(page).click();
      await input(page).fill('Also update the changelog, then re-run the checks.');
      await page.keyboard.press('Escape'); // collapse: shows the Draft badge on the bar
      await frame(page, theme, `${theme} ${vp.width}: panel reply bar with a draft (collapsed)`, frames);
      // phone: closing and reopening the panel opens the bar expanded because a draft exists
      await go(page, '/portfolio');
      await openPanel(page, 'one').catch(() => {});
      await frame(page, theme, `${theme} ${vp.width}: panel reopened (expanded on a phone)`, frames);
      await toSession(page, 'one');
      await expect(box(page)).toHaveValue('Also update the changelog, then re-run the checks.');
      await frame(page, theme, `${theme} ${vp.width}: session message box prefilled`, frames);
      await go(page, `/portfolio?panel=${ids['ask']}`);
      await expect(page.getByTestId('turn-own-words').first()).toBeVisible({ timeout: 15_000 });
      await page.getByTestId('turn-option').nth(1).click();
      await page.getByTestId('turn-option').nth(3).click();
      await toSession(page, 'ask');
      await expect(page.locator('#q0-opt1')).toBeChecked({ timeout: 15_000 });
      await frame(page, theme, `${theme} ${vp.width}: question card with the panel's selections`, frames);
      await context.close();
    }
    await sheet(browser, SHOTS_DIR!, `drafts-${theme}`, `Issue #2520 drafts: ${theme}`, frames, 4);
  });
}
