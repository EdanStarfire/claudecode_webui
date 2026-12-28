import { test, expect, type Browser, type Page } from '@playwright/test';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';
import { SCENARIOS, serveTurns } from './helpers/turnsFixture';
import { frame, sheet, type Frame } from './helpers/contactSheet';

/**
 * Issue #2633 (At a Glance AG4): full Blocking cards and Unread headlines.
 *
 * Real Backend (mock SDK) supplies projects and sessions; GET /api/sessions, GET /api/attention, the turns and the live
 * `attention_changed` event are supplied in the browser, so every state is reachable.
 *   E2E_SHOTS_DIR  write one contact sheet per theme x width
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const WIDTHS = [1440, 860, 390, 360];
const THEME_SET: readonly Theme[] = SHOTS_DIR ? THEMES : ['light'];
const WIDTH_SET = SHOTS_DIR ? WIDTHS : [1440, 360];
const NAMES = ['deploy-bot', 'release-planner', 'no-text', 'flaky-tests', 'research-scout', 'docs-rewrite', 'nightly-report', 'schema-designer', 'cron-runner'];
const ids: Record<string, string> = {};
const idToName: Record<string, string> = {};
const MIN = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

const prompt = (request_id: string, kind: string, tool: string, summary: string, raised_at: string) => ({ request_id, kind, tool, summary, raised_at });
function attentionFor(name: string): any {
  const base = { session_id: ids[name], project_id: null, prompts: [], error: null, unread: null };
  switch (name) {
    case 'deploy-bot': return { ...base, state: 'paused', prompts: [
      prompt('p1', 'permission', 'Bash', 'Wants to run Bash: cd /srv/app && ./migrate.sh --apply --env production', ago(130 * MIN)),
      prompt('p2', 'permission', 'Edit', 'Wants to edit config/production.yml', ago(25 * MIN))] };
    case 'release-planner': return { ...base, state: 'paused', prompts: [prompt('q1', 'question', 'AskUserQuestion', 'Which rollout strategy should I plan for 2026.12?', ago(300 * MIN))] };
    case 'no-text': return { ...base, state: 'paused', prompts: [prompt('r1', 'relay', 'send_message', 'Wants to post in #release: the nightly job is green again', ago(8 * MIN))] };
    case 'flaky-tests': return { ...base, state: 'error', error: { message: 'Command timed out after 600 s: pytest tests/integration/test_sessions_resume.py --count 50', at: ago(180 * MIN), at_known: true, resume_at: new Date(Date.now() + 90 * MIN).toISOString() } };
    case 'research-scout': return { ...base, state: 'error', error: { message: null, at: null, at_known: false, resume_at: null } };
    case 'docs-rewrite': return { ...base, state: 'idle', unread: { finished_turns: 7, read_up_to: 6, headline: { text: 'Docs rewrite: install and quickstart pages are done', rule: 'heading' }, headline_missing: false, finished_at: ago(40 * MIN) } };
    case 'nightly-report': return { ...base, state: 'idle', unread: { finished_turns: 9, read_up_to: 3, headline: { text: '<b>Nightly report</b> for Dec 22: two endpoints regressed, see the attached chart and the long list of slow endpoints that follows so that the line wraps past three lines of text in a narrow column, which shows the clamp', rule: 'heading' }, headline_missing: false, finished_at: ago(70 * MIN) } };
    case 'schema-designer': return { ...base, state: 'idle', unread: { finished_turns: 4, read_up_to: 1, headline: null, headline_missing: true, finished_at: null } };
    case 'cron-runner': return { ...base, state: 'idle', unread: { finished_turn_count: 2, finished_turns: 2, read_up_to: 1, headline: { text: 'Interrupted: the process restarted mid-turn', rule: 'fallback' }, headline_missing: false, finished_at: ago(200 * MIN) } };
  }
  return null;
}
const SESSION_STATE: Record<string, any> = {
  'deploy-bot': { state: 'paused' }, 'release-planner': { state: 'paused' }, 'no-text': { state: 'paused' },
  'flaky-tests': { state: 'error', error_message: 'Command timed out after 600 s: pytest tests/integration/test_sessions_resume.py --count 50' },
  'research-scout': { state: 'error' },
  'docs-rewrite': { finished_turn_count: 7, read_up_to: 6, last_completion_at: ago(40 * MIN) },
  'nightly-report': { finished_turn_count: 9, read_up_to: 3, last_completion_at: ago(70 * MIN) },
  'schema-designer': { finished_turn_count: 4, read_up_to: 1, last_completion_at: ago(95 * MIN) },
  'cron-runner': { finished_turn_count: 2, read_up_to: 1, last_completion_at: ago(200 * MIN) },
};

type Ctl = { attention: 'ok' | 'fail'; pending: any[]; wake: (() => void) | null; answered: Set<string> };
async function routes(page: Page, ctl: Ctl) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any) => ({
      ...s, is_processing: false, last_activity_at: ago(2 * 60 * MIN), finished_turn_count: 1, read_up_to: 1, last_completion_at: ago(5 * 60 * MIN), ...(SESSION_STATE[idToName[s.session_id]] ?? {}),
      ...(ctl.answered.has(s.session_id) ? { state: 'active' } : {}),
    }));
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/attention', async (route) => {
    if (ctl.attention === 'fail') return route.fulfill({ status: 500, json: { detail: 'attention unavailable' } });
    const sessions = NAMES.map((n) => (ctl.answered.has(ids[n]) ? null : attentionFor(n))).filter(Boolean);
    await route.fulfill({ json: { schema_version: 1, generated_at: new Date().toISOString(), sessions } });
  });
  await page.route('**/api/sessions/*/turns*', async (route) => {
    const url = new URL(route.request().url());
    const sc = SCENARIOS[idToName[url.pathname.split('/')[3]]];
    if (!sc) return route.fulfill({ status: 404, json: { detail: 'none' } });
    await route.fulfill({ json: serveTurns(sc, url.searchParams) });
  });
  // a live event the Backend would send: delivered through the real poll loop, replacing the pending long poll
  await page.route('**/api/poll', async (route) => {
    const since = JSON.parse(route.request().postData() || '{}')?.ui?.since ?? 0;
    const real = route.fetch().catch(() => null);
    const woken = new Promise<'wake'>((res) => { ctl.wake = () => res('wake'); });
    const first = await Promise.race([real, woken]);
    if (first === 'wake' || ctl.pending.length) {
      const events = ctl.pending.splice(0);
      return route.fulfill({ json: { backend_status: 'ok', ui: { events, next_cursor: since, evicted: false } } }).catch(() => undefined);
    }
    if (!first) return route.abort().catch(() => undefined);
    return route.fulfill({ response: first }).catch(() => undefined);
  });
}
async function push(ctl: Ctl, event: any) { ctl.pending.push(event); ctl.wake?.(); }

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  const pid = await createProject(api, 'Alpha Project');
  for (const n of NAMES) { ids[n] = await createSession(api, pid, n); idToName[ids[n]] = n; }
});

async function open(browser: Browser, theme: Theme, width: number, ctl: Ctl) {
  const context = await browser.newContext({ viewport: { width, height: width >= 860 ? 900 : 844 } });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await routes(page, ctl);
  await page.goto('/#/at-a-glance');
  await expect(page.getByTestId('at-a-glance-view')).toBeVisible({ timeout: 20_000 });
  return { context, page };
}
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

for (const theme of THEME_SET) {
  for (const width of WIDTH_SET) {
    test(`blocking cards and headlines: ${theme} ${width}`, async ({ browser }) => {
      test.setTimeout(120_000);
      const ctl: Ctl = { attention: 'ok', pending: [], wake: null, answered: new Set() };
      const { context, page } = await open(browser, theme, width, ctl);
      const frames: Frame[] = [];
      const blocking = page.getByTestId('aag-section-blocking');
      const unread = page.getByTestId('aag-section-unread');

      // cards: three sessions with prompts (4 cards), oldest first, then errors (known time first)
      await expect(blocking.getByTestId('aag-kind')).toHaveCount(4, { timeout: 15_000 });
      await expect(blocking.getByTestId('aag-count')).toHaveText('5'); // sessions: deploy-bot, release-planner, no-text, flaky-tests, research-scout
      expect(await blocking.getByTestId('aag-kind').allTextContents()).toEqual(['Question', 'Permission · Bash', 'Permission · Edit', 'Slack · send_message']);
      // the shared clock ticks once a minute, so a label may read one minute short
      const waits = await blocking.getByTestId('aag-wait').allTextContents();
      expect(waits.map((w) => w.replace(/\d+/, 'N'))).toEqual(['Waiting Nh', 'Waiting Nh', 'Waiting Nm', 'Waiting Nm', 'Nh ago']);
      expect(waits[0]).toMatch(/Waiting [45]h/);
      await expect(blocking.getByTestId('aag-resume')).toContainText('Resumes');
      await expect(blocking.getByTestId('aag-restart')).toHaveCount(2);
      // headlines: text is plain; a missing headline shows neutral text
      await expect(unread.getByTestId('aag-headline')).toHaveCount(4);
      await expect(unread.getByTestId('aag-headline').filter({ hasText: 'Summary not available yet' })).toHaveCount(1);
      await expect(unread.locator('b')).toHaveCount(0);
      expect(await noHScroll(page)).toBe(true);
      await frame(page, theme, `1 cards and headlines · ${theme} ${width}`, frames);

      // whole card opens the panel at the waiting turn (deploy-bot's waiting turn is 6, the latest)
      await blocking.locator('[data-aag-row]', { hasText: 'deploy-bot' }).first().getByRole('button').first().click();
      await expect(page.getByTestId('turn-panel')).toBeVisible();
      await expect(page.getByTestId('turn-meta')).toContainText('Turn 6', { timeout: 10_000 });
      await page.waitForTimeout(300);
      await frame(page, theme, `2 panel opened from the card · ${theme} ${width}`, frames);
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('turn-panel')).toHaveCount(0);

      // answered elsewhere: the card for that prompt leaves, the other keeps its time, the count stays 5 sessions
      await push(ctl, { type: 'attention_changed', data: { session_id: ids['deploy-bot'], reason: 'prompt_answered', attention: { ...attentionFor('deploy-bot'), prompts: [attentionFor('deploy-bot').prompts[1]] } } });
      await expect(blocking.getByTestId('aag-kind')).toHaveCount(3);
      await expect(blocking.getByTestId('aag-count')).toHaveText('5');
      await push(ctl, { type: 'attention_changed', data: { session_id: ids['release-planner'], reason: 'prompt_answered', attention: null } });
      ctl.answered.add(ids['release-planner']);
      await expect(blocking.getByTestId('aag-kind')).toHaveCount(2, { timeout: 10_000 });
      await frame(page, theme, `3 after prompts answered elsewhere · ${theme} ${width}`, frames);
      await context.close();

      // the attention request fails: lists stay, details are unavailable, retry works
      ctl.attention = 'fail';
      const second = await open(browser, theme, width, ctl);
      const p2 = second.page;
      await expect(p2.getByTestId('aag-attention-failed').first()).toBeVisible({ timeout: 15_000 });
      await expect(p2.getByTestId('aag-section-blocking').getByTestId('aag-row')).not.toHaveCount(0);
      await frame(p2, theme, `4 attention request failed · ${theme} ${width}`, frames);
      ctl.attention = 'ok';
      await p2.getByTestId('aag-attention-retry').first().click();
      await expect(p2.getByTestId('aag-attention-failed')).toHaveCount(0, { timeout: 10_000 });
      await second.context.close();

      if (SHOTS_DIR) await sheet(browser, SHOTS_DIR, `${theme}__${width}`, `At a Glance AG4 · ${theme} · ${width}px`, frames, width > 800 ? 2 : 4);
    });
  }
}
