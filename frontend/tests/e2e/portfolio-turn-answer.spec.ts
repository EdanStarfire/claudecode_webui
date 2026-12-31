import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, currentTheme, type Theme } from './helpers/contrast';
import { serveTurns, turn } from './helpers/turnsFixture';

/**
 * Issue #2461 (Portfolio P12, PR-A): answering permissions and questions from the turn panel.
 *
 * SAFETY: no real Claude backend and no real permission can be answered here. The Backend runs the mock SDK (it only
 * supplies projects and sessions); GET /api/sessions and GET /api/sessions/{id}/turns are fulfilled in the browser,
 * and EVERY POST /api/sessions/*\/permission/* is intercepted and fulfilled by the test (status chosen per case), so
 * nothing is ever resolved on a server.
 *   E2E_SHOTS_DIR  write frames (4 themes x 1440x900 / 390x844 / 360x740, one frame per state)
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [
  { name: '1440x900', size: { width: 1440, height: 900 } },
  { name: '390x844', size: { width: 390, height: 844 } },
  { name: '360x740', size: { width: 360, height: 740 } },
];
const THEME_SET: readonly Theme[] = SHOTS_DIR ? THEMES : ['light'];
const VP_SET = SHOTS_DIR ? VIEWPORTS : [VIEWPORTS[0], VIEWPORTS[2]];
const H = 3600_000;
const NAMES = ['ans-perm', 'ans-sugg', 'ans-big', 'ans-multi', 'ans-q', 'ans-relay', 'ans-stale'];
const ids: Record<string, string> = {};
const idToName: Record<string, string> = {};

type World = Record<string, { latest: number; over: Record<string, any>; state: string; processing?: boolean }>;
let world: World;
let posts: Array<{ url: string; body: any }>;
let answerReply: { status: number; json?: any } | ((n: number) => { status: number; json?: any });
let postCount: number;

const CMD = Array.from({ length: 40 }, (_, i) => `step ${i + 1}: ./scripts/migrate.sh --apply --table t${i}`).join('\n');
const perm = (rid: string, over: any = {}) => ({ kind: 'permission', request_id: rid, tool: 'Bash', input: { command: CMD }, suggestions: [], decision_reason: 'The migration must run before the restart.', answerable: true, ...over });
const SUGG = [
  { type: 'addRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'Bash', ruleContent: 'migrate.sh:*' }, { toolName: 'Read', ruleContent: '' }] },
  { type: 'addDirectories', directories: ['/srv/app'], destination: 'session' },
];
const QS = [{ question: 'Which rollout strategy should I plan?', header: 'Rollout', multiSelect: false, options: [
  { label: 'Canary (10% for 1 hour)', description: 'Slowest, safest.' },
  { label: 'Blue/green switch', description: 'Instant cutover and rollback.' },
  { label: 'Rolling, one node at a time', description: 'Cheapest.' }] }];
const waiting = (prompts: any[]) => ({ status: 'waiting_on_you', ended_at: null, duration_s: null, ended_by: null, pending_prompts: prompts });

function reset() {
  world = {
    'ans-perm': { latest: 3, over: waiting([perm('p1')]), state: 'paused' },
    'ans-sugg': { latest: 3, over: waiting([perm('p1', { suggestions: SUGG })]), state: 'paused' },
    'ans-big': { latest: 3, over: waiting([perm('p1', { input: null, input_truncated: true, suggestions: SUGG })]), state: 'paused' },
    'ans-multi': { latest: 3, over: waiting([perm('p1', { input: { command: 'echo first' } }), perm('p2', { input: { command: 'echo second' } })]), state: 'paused' },
    'ans-q': { latest: 3, over: waiting([{ kind: 'question', request_id: 'q1', tool: 'AskUserQuestion', input: { questions: QS }, answerable: true,
      questions: QS.map((x) => ({ question: x.question, header: x.header, multi_select: x.multiSelect, options: x.options })) }]), state: 'paused' },
    'ans-relay': { latest: 3, over: waiting([{ kind: 'relay', request_id: 'r1', tool: 'mcp__relay_slack__post', relay_prompt: { text: 'Post "deploy done" to #ops?' }, answerable: true }]), state: 'paused' },
    'ans-stale': { latest: 3, over: waiting([perm('p1', { answerable: false })]), state: 'paused' },
  };
  posts = []; postCount = 0; answerReply = { status: 200, json: { success: true } };
}
const scenarioOf = (name: string) => {
  const w = world[name];
  const turns: Record<number, any> = {};
  for (let n = 1; n <= w.latest; n++) turns[n] = turn(n, n === w.latest ? { headline: { text: 'Needs your decision', rule: 'question' }, ...w.over } : {});
  return { latest: w.latest, turns, readThroughTurn: w.latest - 1 };
};
const settle = (name: string) => { world[name].over = { status: 'running', ended_at: null, duration_s: null, pending_prompts: [] }; world[name].state = 'active'; };

async function routes(page: Page) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any) => {
      const w = world[s.name];
      if (!w) return s;
      return { ...s, state: w.state, is_processing: !!w.processing, last_activity_at: new Date(Date.now() - 2 * H).toISOString(),
        last_completion_at: new Date(Date.now() - 3 * H).toISOString(), last_viewed_at: new Date(Date.now() - 4 * H).toISOString() };
    });
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/sessions/*/turns*', async (route) => {
    const url = new URL(route.request().url());
    const name = idToName[url.pathname.split('/')[3]];
    if (!world[name]) return route.continue();
    await route.fulfill({ json: serveTurns(scenarioOf(name), url.searchParams) });
  });
  // every answer is intercepted: nothing reaches a server
  await page.route('**/api/sessions/*/permission/*', async (route) => {
    postCount++;
    posts.push({ url: new URL(route.request().url()).pathname, body: route.request().postDataJSON() });
    const r = typeof answerReply === 'function' ? answerReply(postCount) : answerReply;
    await route.fulfill({ status: r.status, json: r.json ?? {} });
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
const row = (p: Page, name: string) => p.locator('[data-testid=portfolio-session-row]', { has: p.locator(`.pf-name:text-is("${name}")`) });
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
async function openPanel(page: Page, name: string) {
  await page.evaluate((h) => { location.hash = h; }, `/portfolio?panel=${ids[name]}`);
  await expect(panel(page)).toBeVisible();
  await expect(panel(page)).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
  await page.waitForTimeout(250);
}
async function shot(page: Page, theme: Theme, vp: string, state: string) {
  expect(await currentTheme(page)).toBe(theme);
  expect(await noHScroll(page)).toBe(true);
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, `${theme}__${vp}__${state}.png`) });
}
const answerEl = (p: Page) => p.getByTestId('turn-answer');

for (const theme of THEME_SET) {
  for (const vp of VP_SET) {
    test(`answer states: ${theme} ${vp.name}`, async ({ browser }) => {
      test.setTimeout(240_000);
      const { context, page } = await open(browser, theme, vp.size);

      // permission, command fully scrollable, nothing focused on Allow
      await openPanel(page, 'ans-perm');
      await expect(page.getByTestId('turn-prompt')).toContainText('Permission to run Bash');
      await expect(page.getByTestId('turn-allow-once')).toBeVisible();
      await expect(page.getByTestId('turn-deny')).toBeVisible();
      expect(await page.evaluate(() => (document.activeElement as HTMLElement)?.dataset?.testid)).not.toBe('turn-allow-once');
      const pre = page.locator('[data-testid=turn-prompt] pre');
      await pre.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await expect(pre).toContainText('t39');
      const sizes = await page.evaluate(() => ['turn-allow-once', 'turn-deny'].map((t) => { const r = document.querySelector(`[data-testid=${t}]`)!.getBoundingClientRect(); return [r.width, r.height]; }));
      for (const [w, h] of sizes) { expect(w).toBeGreaterThanOrEqual(44); expect(h).toBeGreaterThanOrEqual(44); }
      await shot(page, theme, vp.name, '01-waiting-permission');

      // grant list
      await openPanel(page, 'ans-sugg');
      await expect(page.getByTestId('turn-grant')).toContainText('Allow Bash(migrate.sh:*)');
      await expect(page.getByTestId('turn-grant')).toContainText('Add directory /srv/app');
      await expect(page.getByTestId('turn-allow-session')).toBeVisible();
      await shot(page, theme, vp.name, '02-grant-list');

      // too large
      await openPanel(page, 'ans-big');
      await expect(answerEl(page)).toContainText('Input too large to review here');
      await expect(page.getByTestId('turn-allow-once')).toHaveCount(0);
      await expect(page.getByTestId('turn-allow-session')).toHaveCount(0);
      await expect(page.getByTestId('turn-deny')).toBeVisible();
      await shot(page, theme, vp.name, '03-too-large');

      // question
      await openPanel(page, 'ans-q');
      await expect(page.getByTestId('turn-prompt')).toContainText('Question for you');
      await expect(page.getByTestId('turn-option')).toHaveCount(3);
      await expect(page.getByTestId('turn-send-answer')).toBeDisabled();
      await shot(page, theme, vp.name, '04-question');

      // issue #2710: marking an option sends nothing and enables Send answer; another option moves the mark
      await page.getByTestId('turn-option').nth(0).click();
      await expect(page.getByTestId('turn-send-answer')).toBeEnabled();
      await shot(page, theme, vp.name, '04a-question-marked');
      await page.getByTestId('turn-option').nth(1).click();
      await expect(page.getByTestId('turn-option').nth(0)).toHaveAttribute('aria-pressed', 'false');
      await expect(page.getByTestId('turn-option').nth(1)).toHaveAttribute('aria-pressed', 'true');
      expect(posts).toHaveLength(0);
      await shot(page, theme, vp.name, '04c-question-changed');

      // issue #2483: note collapsed -> expanded with text; an option click only marks it
      await expect(page.getByTestId('turn-note')).toHaveCount(0);
      await page.getByTestId('turn-note-toggle').click();
      await page.getByTestId('turn-note').fill('Blue/green, but keep the old endpoint for now');
      await page.getByTestId('turn-option').nth(1).click();
      await expect(page.getByTestId('turn-send-answer')).toBeEnabled();
      expect(posts).toHaveLength(0);
      await shot(page, theme, vp.name, '04b-question-note');

      // multi prompt
      await openPanel(page, 'ans-multi');
      await expect(page.getByTestId('turn-prompt-pos').first()).toContainText('1 of 2');
      await expect(page.getByTestId('turn-prompt').nth(1)).toContainText('Answer the earlier request first');
      await shot(page, theme, vp.name, '05-multi-prompt');

      // relay (read-only)
      await openPanel(page, 'ans-relay');
      await expect(page.getByTestId('turn-answer-in-session')).toBeVisible();
      await expect(page.getByTestId('turn-allow-once')).toHaveCount(0);
      await shot(page, theme, vp.name, '06-relay-read-only');

      // stale
      await openPanel(page, 'ans-stale');
      await expect(answerEl(page)).toContainText('No longer waiting');
      await expect(page.getByTestId('turn-allow-once')).toHaveCount(0);
      await shot(page, theme, vp.name, '07-stale');

      // 404: answered elsewhere
      answerReply = { status: 404, json: { detail: 'No pending permission with that ID' } };
      settle('ans-perm');
      world['ans-perm'].over = waiting([perm('p1')]); world['ans-perm'].state = 'paused';
      await openPanel(page, 'ans-perm');
      world['ans-perm'].over = { status: 'running', ended_at: null, duration_s: null, pending_prompts: [] };
      await page.getByTestId('turn-allow-once').click();
      await expect(page.getByTestId('turn-answer-status')).toContainText('Answered elsewhere or no longer pending');
      await expect(page.getByTestId('turn-allow-once')).toHaveCount(0);
      await shot(page, theme, vp.name, '08-answered-elsewhere');

      // 500: inline error, note kept
      reset();
      answerReply = { status: 500, json: { detail: 'server exploded' } };
      await openPanel(page, 'ans-sugg');
      await page.getByTestId('turn-deny-note').fill('please use rg');
      await page.getByTestId('turn-deny').click();
      await expect(answerEl(page)).toHaveAttribute('data-phase', 'error');
      await expect(answerEl(page)).toContainText('server exploded');
      await expect(page.getByTestId('turn-deny-note')).toHaveValue('please use rg');
      await expect(page.getByTestId('turn-deny')).toBeEnabled();
      await shot(page, theme, vp.name, '09-error-inline');

      // #2484: a successful answer leaves the panel open showing the prompt as answered
      reset();
      await openPanel(page, 'ans-perm');
      settle('ans-perm');
      await page.getByTestId('turn-allow-once').click();
      await expect(page.getByTestId('turn-answer-sent')).toContainText('Answer sent');
      await expect(page.getByTestId('turn-allow-once')).toHaveCount(0);
      await expect(panel(page)).toBeVisible();
      await shot(page, theme, vp.name, '10-answered-stays-open');

      await context.close();
    });
  }
}

test('payloads and post-answer behaviour', async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);

  // Allow once: exact body, then the row shows processing and the panel stays open showing the answer (#2484)
  await openPanel(page, 'ans-perm');
  settle('ans-perm');
  await page.getByTestId('turn-allow-once').click();
  await expect(page.getByTestId('turn-answer-sent')).toContainText('Answer sent');
  await expect(panel(page)).toBeVisible();
  await expect(page.getByTestId('turn-allow-once')).toHaveCount(0);
  await expect(page.getByTestId('turn-answer')).toHaveCount(0); // a permission answer leaves no read-only box
  expect(posts).toEqual([{ url: `/api/sessions/${ids['ans-perm']}/permission/p1`, body: { decision: 'allow', apply_suggestions: false } }]);
  await expect(row(page, 'ans-perm')).toHaveAttribute('data-status', 'processing');

  // Allow for this session: the listed grant is the applied set
  posts.length = 0;
  await openPanel(page, 'ans-sugg');
  const listed = await page.locator('[data-testid=turn-grant] li').allTextContents();
  settle('ans-sugg');
  await page.getByTestId('turn-allow-session').click();
  await expect(page.getByTestId('turn-answer-sent')).toContainText('Answer sent');
  await expect(panel(page)).toBeVisible();
  expect(posts[0].body.apply_suggestions).toBe(true);
  expect(posts[0].body.selected_suggestions).toEqual(SUGG);
  expect(listed).toEqual(['Allow Bash(migrate.sh:*)', 'Allow Read', 'Add directory /srv/app']);

  // Deny + note (also available when the input is too large to allow)
  posts.length = 0;
  await openPanel(page, 'ans-big');
  await page.getByTestId('turn-deny-note').fill('  not now  ');
  settle('ans-big');
  await page.getByTestId('turn-deny').click();
  await expect(page.getByTestId('turn-answer-sent')).toContainText('Answer sent');
  await expect(panel(page)).toBeVisible();
  expect(posts[0].body).toEqual({ decision: 'deny', apply_suggestions: false, clarification_message: 'not now' });
  await context.close();
});

test('question answers, double click, multi prompt hand-over', async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);

  await openPanel(page, 'ans-q');
  settle('ans-q');
  await page.getByTestId('turn-option').nth(1).click();
  expect(posts).toHaveLength(0);
  await expect(page.getByTestId('turn-option').nth(1)).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('turn-send-answer').click();
  await expect(page.getByTestId('turn-answered')).toContainText('You answered');
  await expect(page.getByTestId('turn-question-answer')).toHaveCount(0);
  await expect(panel(page)).toBeVisible();
  expect(posts).toEqual([{ url: `/api/sessions/${ids['ans-q']}/permission/q1`, body: { decision: 'allow', updated_input: { questions: QS, answers: { [QS[0].question]: 'Blue/green switch' } } } }]);

  // double click: one request only
  posts.length = 0;
  await openPanel(page, 'ans-perm');
  settle('ans-perm');
  const allow = page.getByTestId('turn-allow-once');
  await allow.dblclick();
  await expect(page.getByTestId('turn-answer-sent')).toContainText('Answer sent');
  await expect(panel(page)).toBeVisible();
  expect(posts).toHaveLength(1);

  // multi prompt: answering the first leaves the panel open on the second
  posts.length = 0;
  await openPanel(page, 'ans-multi');
  world['ans-multi'].over = waiting([perm('p2', { input: { command: 'echo second' } })]);
  await page.getByTestId('turn-allow-once').first().click();
  await expect(page.getByTestId('turn-prompt')).toHaveCount(1);
  await expect(page.getByTestId('turn-prompt')).toContainText('echo second');
  await expect(page.getByTestId('turn-prompt-heading')).toBeFocused();
  await expect(panel(page)).toBeVisible();
  settle('ans-multi');
  await page.getByTestId('turn-allow-once').click();
  await expect(page.getByTestId('turn-answer-sent')).toContainText('Answer sent');
  await expect(panel(page)).toBeVisible();
  expect(posts.map((p) => p.url.split('/').pop())).toEqual(['p1', 'p2']);

  // 409 is not an error either
  posts.length = 0;
  answerReply = { status: 409, json: { detail: 'Permission already resolved' } };
  await openPanel(page, 'ans-big');
  await page.getByTestId('turn-deny').click();
  await expect(page.getByTestId('turn-answer-status')).toContainText('Answered elsewhere or no longer pending');
  await context.close();
});

test('issue #2483: a note rides along as annotations; an option click alone never sends (issue #2710)', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  await openPanel(page, 'ans-q');
  await page.getByTestId('turn-note-toggle').click();
  await page.getByTestId('turn-note').fill('but keep the old endpoint');
  await page.getByTestId('turn-option').nth(1).click();
  expect(posts).toHaveLength(0);
  await page.getByTestId('turn-send-answer').click();
  await expect.poll(() => posts.length).toBe(1);
  expect(posts[0].body).toEqual({ decision: 'allow', updated_input: { questions: QS,
    answers: { [QS[0].question]: 'Blue/green switch' }, annotations: { [QS[0].question]: { notes: 'but keep the old endpoint' } } } });
  await context.close();
});

test('keyboard: Enter and arrows never answer; Esc closes without answering', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  await openPanel(page, 'ans-perm');
  await page.keyboard.press('ArrowRight'); // steps turns, never answers
  await page.getByTestId('turn-deny-note').focus();
  await page.keyboard.type('hello');
  await page.keyboard.press('Enter');
  expect(posts).toHaveLength(0);
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  expect(posts).toHaveLength(0);
  await context.close();
});
