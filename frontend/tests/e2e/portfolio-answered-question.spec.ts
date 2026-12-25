import { test, expect, type Browser, type Page } from '@playwright/test';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, currentTheme, measureContrast, failures, type Theme } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';
import { serveTurns, turn } from './helpers/turnsFixture';

/**
 * Issue #2568: the answered AskUserQuestion view of the turn panel.
 *
 * SAFETY: the Backend runs the mock SDK (it only supplies projects and sessions). GET /api/sessions and
 * GET /api/sessions/{id}/turns are fulfilled in the browser and EVERY POST /api/sessions/*\/permission/* is intercepted:
 * nothing is ever resolved on a server. The persisted `answered_questions` entry is built from the intercepted POST body
 * exactly as the Backend folds it (permission_response source), so submit -> reload compares the real renderings.
 *   E2E_SHOTS_DIR  write contact sheets (4 themes x 1440 / 390), one file per state
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [{ name: '1440', size: { width: 1440, height: 900 } }, { name: '390', size: { width: 390, height: 844 } }];
const THEME_SET: readonly Theme[] = SHOTS_DIR ? THEMES : ['light'];
const H = 3600_000;
const NAMES = ['aq-submit', 'aq-multi', 'aq-denied', 'aq-old', 'aq-else', 'aq-archive'];
const ids: Record<string, string> = {};
const idToName: Record<string, string> = {};
const NOW = () => Math.floor(Date.now() / 1000);

const Q1 = { question: 'Which rollout strategy should I plan for 2026.12?', header: 'Rollout', multiSelect: false, options: [
  { label: 'Canary (10% for 1 hour)', description: 'Slowest, safest. Needs the metrics dashboard to be watched.' },
  { label: 'Blue/green switch', description: 'Instant cutover and instant rollback, but doubles infrastructure cost for the window.' },
  { label: 'Rolling, one node at a time', description: 'Cheapest. Mixed versions run side by side.' }] };
const Q2 = { question: 'Which checks must pass before the cutover?', header: 'Checks', multiSelect: true, options: [
  { label: 'Unit tests', description: 'Fast.' }, { label: 'End-to-end, staging', description: 'Slow, flaky.' }, { label: 'Load test', description: 'Needs a quiet cluster.' }] };
const apiQs = (qs: any[]) => qs.map((x) => ({ question: x.question, header: x.header, multi_select: !!x.multiSelect, options: x.options }));
const ASKED = NOW() - 7000;

type W = { latest: number; over: Record<number, any>; state: string };
let world: Record<string, W>;
let posts: Array<{ url: string; body: any }>;
const entry = (tid: string, qs: any[], answers: any, over: any = {}) => ({
  tool_use_id: tid, asked_at: ASKED, answered_at: ASKED + 20, outcome: 'answered', reason: null, questions: apiQs(qs), answers,
  answers_source: 'permission_response', annotations: null, result_text: null, ...over,
});
const ANSWERS_MULTI = { [Q1.question]: 'Blue/green switch', [Q2.question]: 'Unit tests, Load test, and one more thing: ask ops first, then run it' };
const NOTES_MULTI = { [Q1.question]: { notes: 'Only outside business hours, and keep the old endpoint alive for a week.' } };
const fromBody = (body: any, tid: string, qs: any[]) => entry(tid, qs, body.updated_input.answers, { annotations: body.updated_input.annotations ?? null });
const final = (ts: number) => ({ text: 'The plan is ready; I will start after your answer.', truncated: false, total_chars: 50, timestamp: ts });
const calls = (extra: any[] = []) => [{ tool_use_id: 'tuR', name: 'Read', summary: 'plan.md', status: 'completed', is_error: false }, ...extra];
const askCall = { tool_use_id: 'tuQ', name: 'AskUserQuestion', summary: 'Which rollout strategy should I plan for 2026.12?', status: 'completed', is_error: false };

function reset() {
  const waitingQ = { status: 'waiting_on_you', ended_at: null, duration_s: null, ended_by: null, final_message: final(ASKED - 30), tool_calls: calls(), tool_calls_total: 1,
    headline: { text: 'Needs your decision', rule: 'question' }, answered_questions: [],
    pending_prompts: [{ kind: 'question', request_id: 'q1', tool_use_id: 'tuQ', requested_at: ASKED, tool: 'AskUserQuestion', answerable: true, input: { questions: [Q1, Q2] }, questions: apiQs([Q1, Q2]) }] };
  world = {
    'aq-submit': { latest: 3, over: { 3: waitingQ }, state: 'paused' },
    'aq-multi': { latest: 3, over: { 3: { final_message: final(ASKED + 600), tool_calls: calls([askCall]), tool_calls_total: 2, answered_questions: [entry('tuQ', [Q1, Q2], ANSWERS_MULTI, { annotations: NOTES_MULTI })] } }, state: 'active' },
    'aq-denied': { latest: 3, over: { 3: { final_message: final(ASKED + 600), tool_calls: calls([askCall]), tool_calls_total: 2, answered_questions: [
      entry('tuQ', [Q1, Q2], { [Q1.question]: 'Canary (10% for 1 hour)' }, { annotations: { [Q2.question]: { notes: 'Not sure yet.' } } }),
      entry('tuD', [Q1], null, { outcome: 'denied', reason: 'User denied permission', answers_source: null, asked_at: ASKED + 300 })] } }, state: 'active' },
    'aq-old': { latest: 4, over: { 2: { final_message: final(ASKED + 600), answered_questions: [entry('tuQ', [Q1, Q2], ANSWERS_MULTI, { annotations: NOTES_MULTI })] } }, state: 'active' },
    'aq-else': { latest: 3, over: { 3: waitingQ }, state: 'paused' },
    'aq-archive': { latest: 3, over: { 3: { final_message: final(ASKED + 600), answered_questions: [entry('tuQ', [Q1, Q2], ANSWERS_MULTI, { annotations: NOTES_MULTI })] } }, state: 'active' },
  };
  posts = [];
}
const scenarioOf = (name: string) => {
  const w = world[name];
  const turns: Record<number, any> = {};
  for (let n = 1; n <= w.latest; n++) turns[n] = turn(n, w.over[n] ?? {});
  return { latest: w.latest, turns, readThroughTurn: w.latest - 1 };
};

async function routes(page: Page) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any) => {
      const w = world[s.name];
      if (!w) return s;
      return { ...s, state: w.state, is_processing: false, last_activity_at: new Date(Date.now() - 2 * H).toISOString(),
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
  await page.route('**/api/sessions/*/permission/*', async (route) => {
    const name = idToName[new URL(route.request().url()).pathname.split('/')[3]];
    const body = route.request().postDataJSON();
    posts.push({ url: new URL(route.request().url()).pathname, body });
    // the Backend has not folded the answer yet when the first refetch arrives: the panel's own optimistic view stands in
    world[name].over[3] = { ...world[name].over[3], status: 'running', ended_at: null, pending_prompts: [] };
    world[name].state = 'active';
    await route.fulfill({ json: { success: true } });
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
async function openPanel(page: Page, name: string, turnNo?: number) {
  await page.evaluate((h) => { location.hash = h; }, `/portfolio?panel=${ids[name]}${turnNo ? `&turn=${turnNo}` : ''}`);
  await expect(panel(page)).toBeVisible();
  await expect(panel(page)).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
  await page.waitForTimeout(250);
}
const answered = (p: Page) => p.getByTestId('turn-answered');
const selected = (p: Page) => p.locator('[data-testid=turn-answered-option][data-selected=true]');
const sheets: Record<string, Frame[]> = {};
async function snap(page: Page, theme: Theme, vp: string, state: string) {
  expect(await currentTheme(page)).toBe(theme);
  expect(await noHScroll(page)).toBe(true);
  await answered(page).first().scrollIntoViewIfNeeded();
  if (SHOTS_DIR) await frame(page, theme, `${theme} ${vp}`, (sheets[state] ??= []));
}
async function contrast(page: Page, theme: Theme) {
  const rows = await measureContrast(page, theme, [
    { name: 'heading', selector: '[data-testid=turn-answered] h4' },
    { name: 'question', selector: '.pf-aq-qt' },
    { name: 'selected label', selector: '[data-testid=turn-answered-option][data-selected=true] b' },
    { name: 'description', selector: '.pf-aq-desc' },
    { name: 'own words', selector: '.pf-aq-text' },
    { name: 'skipped', selector: '.pf-aq-skip', optional: true },
  ]);
  expect(failures(rows), JSON.stringify(failures(rows))).toEqual([]);
}

for (const theme of THEME_SET) {
  for (const vp of VIEWPORTS) {
    test(`T1 submit, then reload shows the same block: ${theme} ${vp.name}`, async ({ browser }) => {
      test.setTimeout(120_000);
      const { context, page } = await open(browser, theme, vp.size);
      await openPanel(page, 'aq-submit');
      await expect(page.getByTestId('turn-question-answer')).toBeVisible();
      // question 1: option + note; question 2: one option and own words
      await page.getByTestId('turn-option').nth(1).click();
      await page.getByTestId('turn-note-toggle').first().click();
      await page.getByTestId('turn-note').fill(NOTES_MULTI[Q1.question].notes);
      await page.getByTestId('turn-option').nth(3).click(); // Unit tests
      await page.getByTestId('turn-own-words').nth(1).fill('Also ask ops first, then run it');
      await page.getByTestId('turn-send-answer').click();
      await expect(answered(page)).toBeVisible();
      await expect(page.getByTestId('turn-prompt')).toHaveCount(0);
      await expect(page.getByTestId('turn-question-answer')).toHaveCount(0);
      await expect(page.getByTestId('turn-answer-sent')).toContainText('Answer sent');
      const first = await answered(page).innerText();
      const marks = await selected(page).count();
      expect(first).toContain('You answered');
      expect(first).toContain('Only outside business hours');
      expect(first).toContain('ask ops first, then run it');
      expect(marks).toBe(2);
      await expect(answered(page)).not.toContainText('Canary');
      await snap(page, theme, vp.name, 'a-after-submit');
      await contrast(page, theme);
      // the Backend now has the answer persisted (folded from the intercepted body)
      expect(posts).toHaveLength(1);
      world['aq-submit'].over[3] = { ...world['aq-submit'].over[3], answered_questions: [fromBody(posts[0].body, 'tuQ', [Q1, Q2])] };
      await page.reload();
      await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
      await openPanel(page, 'aq-submit');
      await expect(answered(page)).toBeVisible();
      expect(await answered(page).innerText()).toBe(first);
      expect(await selected(page).count()).toBe(marks);
      await snap(page, theme, vp.name, 'b-after-reload');
      await context.close();
    });

    test(`T2 multi-select with own words and notes, skipped, denied, old turn, archived run: ${theme} ${vp.name}`, async ({ browser }) => {
      test.setTimeout(120_000);
      const { context, page } = await open(browser, theme, vp.size);
      await openPanel(page, 'aq-multi');
      await expect(selected(page)).toHaveCount(3);
      await expect(page.getByTestId('turn-answered-own')).toContainText('ask ops first');
      await expect(page.getByTestId('turn-answered-note')).toContainText('keep the old endpoint alive');
      await snap(page, theme, vp.name, 'c-multi-own-notes');
      await contrast(page, theme);
      // the tool list entry carries the answered chip and opens the same view
      await page.getByTestId('turn-tools-toggle').click();
      await expect(page.getByTestId('turn-tool-answered')).toBeVisible();
      await page.getByTestId('turn-tool-answered-toggle').click();
      await expect(answered(page)).toHaveCount(2);

      await openPanel(page, 'aq-denied');
      await expect(answered(page)).toHaveCount(2);
      await expect(page.getByTestId('turn-answered-skipped')).toBeVisible();
      await expect(page.getByTestId('turn-answered-reason')).toContainText('User denied permission');
      await snap(page, theme, vp.name, 'd-skipped-denied');
      await contrast(page, theme);

      // older turn: step back to turn 2
      await openPanel(page, 'aq-old');
      await expect(answered(page)).toHaveCount(0);
      await openPanel(page, 'aq-old', 2);
      await expect(answered(page)).toBeVisible();
      await snap(page, theme, vp.name, 'e-old-turn');
      await context.close();
    });
  }
}

test('T4 answered elsewhere: the panel shows the persisted answers on its next refresh', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  await openPanel(page, 'aq-else');
  await expect(page.getByTestId('turn-question-answer')).toBeVisible();
  world['aq-else'].state = 'active';
  world['aq-else'].over[3] = { ...world['aq-else'].over[3], status: 'running', ended_at: null, pending_prompts: [], answered_questions: [entry('tuQ', [Q1, Q2], ANSWERS_MULTI, { annotations: NOTES_MULTI })] };
  await page.evaluate((h) => { location.hash = h; }, '/portfolio'); // close, reopen: a fresh fetch
  await openPanel(page, 'aq-else');
  await expect(answered(page)).toBeVisible();
  await expect(page.getByTestId('turn-question-answer')).toHaveCount(0);
  await context.close();
});

test('T3 archived run: the same view, read-only', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  const sid = ids['aq-archive'];
  const archive = 'a-2568';
  await page.route(`**/api/sessions/${sid}/runs*`, (route) => route.fulfill({ status: 404, json: {} }));
  await page.route(`**/api/projects/*/archives/${sid}/${archive}/turns*`, (route) =>
    route.fulfill({ json: { ...serveTurns(scenarioOf('aq-archive'), new URL(route.request().url()).searchParams), archived: true, archive_id: archive } }));
  await page.evaluate((h) => { location.hash = h; }, `/portfolio?panel=${sid}&run=${archive}&turn=3`);
  await expect(panel(page)).toBeVisible();
  await expect(answered(page)).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('turn-send-answer')).toHaveCount(0);
  await context.close();
});

test('contact sheets', async ({ browser }) => {
  test.skip(!SHOTS_DIR, 'E2E_SHOTS_DIR not set');
  for (const [state, frames] of Object.entries(sheets)) await sheet(browser, SHOTS_DIR!, `2568-${state}`, `#2568 ${state}`, frames, 4);
});
