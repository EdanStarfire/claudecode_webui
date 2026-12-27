import { test, expect, type Browser, type Page } from '@playwright/test';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';
import { serveTurns, turn } from './helpers/turnsFixture';

/**
 * Issue #2599: a request left open when a comm starts a later turn stays answerable on its own turn.
 *
 * SAFETY: mock-SDK Backend only supplies the session; GET /api/sessions and GET .../turns are fulfilled in the browser and every
 * POST to .../permission/* and .../messages is intercepted, so nothing reaches a real session.
 *   E2E_SHOTS_DIR  write contact sheets (4 themes x 1440x900 / 390x844 / 360x740): pointer on the later turn, prompt on its turn, reply bar with its note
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
let sid = '';
let open: boolean;
let posts: Array<{ url: string; body: any }>;

const prompt = { kind: 'permission', request_id: 'p1', tool: 'Bash', input: { command: './scripts/migrate.sh --apply' }, suggestions: [], decision_reason: 'The migration must run before the restart.', answerable: true };
const scenario = () => ({
  latest: 3, readThroughTurn: 1, waitingOn: open ? 2 : null,
  turns: {
    1: turn(1),
    2: open
      ? turn(2, { status: 'waiting_on_you', ended_at: null, duration_s: null, ended_by: null, headline: { text: 'Wants to run Bash: ./scripts/migrate.sh --apply', rule: 'permission' }, pending_prompts: [prompt] })
      : turn(2, { status: 'continued', ended_by: 'next_turn', continued_in: 3 }),
    3: open
      ? turn(3, { trigger: 'comm', trigger_detail: 'Builder-BE', status: 'waiting_on_you', ended_at: null, duration_s: null, ended_by: null, waiting_on_turn: 2, final_message: null, headline: { text: 'Waiting on you in turn 2', rule: 'waiting_elsewhere' } })
      : turn(3, { trigger: 'comm', trigger_detail: 'Builder-BE', status: 'running', ended_at: null, duration_s: null, ended_by: null, final_message: null }),
  },
});

async function routes(page: Page) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any) => (s.session_id === sid
      ? { ...s, state: open ? 'paused' : 'active', is_processing: !open, last_activity_at: new Date(Date.now() - 2 * H).toISOString(), last_completion_at: new Date(Date.now() - 3 * H).toISOString(), last_viewed_at: new Date(Date.now() - 4 * H).toISOString() }
      : s));
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/sessions/*/turns*', (route) => route.fulfill({ json: serveTurns(scenario(), new URL(route.request().url()).searchParams) }));
  await page.route('**/api/sessions/*/permission/*', async (route) => {
    posts.push({ url: new URL(route.request().url()).pathname, body: route.request().postDataJSON() });
    open = false;
    await route.fulfill({ json: { success: true } });
  });
  await page.route('**/api/sessions/*/messages', (route) => (route.request().method() === 'POST' ? route.fulfill({ json: { success: true } }) : route.continue()));
  await page.route('**/api/sessions/*/mark-read', (route) => route.fulfill({ json: { success: true } }));
}

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  sid = await createSession(api, await createProject(api, 'Alpha Project'), 'wait-2599');
});
test.beforeEach(() => { open = true; posts = []; });

async function openPanel(browser: Browser, theme: Theme, viewport: { width: number; height: number }) {
  const context = await browser.newContext({ viewport });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await routes(page);
  await page.goto(`/#/portfolio?panel=${sid}`);
  await expect(page.getByTestId('turn-panel')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('turn-panel')).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
  return { context, page };
}

for (const theme of THEME_SET) {
  for (const vp of VP_SET) {
    test(`waiting turn pointer, prompt and reply bar: ${theme} ${vp.name}`, async ({ browser }) => {
      test.setTimeout(120_000);
      const { context, page } = await openPanel(browser, theme, vp.size);
      const frames: Frame[] = [];

      // the later (latest) turn: pointer to the waiting turn, no answer controls, both reply actions with the note
      await expect(page.getByTestId('turn-panel')).toContainText('Turn 3');
      await expect(page.locator('[data-note=waiting]')).toContainText('Waiting on you in turn 2');
      await expect(page.getByTestId('turn-allow-once')).toHaveCount(0);
      await expect(page.getByTestId('turn-reply-waiting-note')).toContainText('Waiting on a request');
      await frame(page, theme, `Turn 3 (comm): pointer "Waiting on you in turn 2"`, frames);
      await page.getByTestId('turn-reply-bar').click();
      await expect(page.getByTestId('turn-reply-send')).toHaveText('Send now');
      await expect(page.getByTestId('turn-reply-later')).toHaveText('Send when idle');
      await frame(page, theme, 'Reply bar: Send now + Send when idle, with the note', frames);
      await page.keyboard.press('Escape');

      // the link goes to the turn; the prompt is there and answerable
      await page.locator('[data-note=waiting] button').click();
      await expect(page.getByTestId('turn-allow-once')).toBeVisible();
      await expect(page.getByTestId('turn-prompt')).toContainText('Permission to run Bash');
      await frame(page, theme, 'Turn 2: the prompt stays on its own turn, answerable', frames);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

      if (SHOTS_DIR) await sheet(browser, SHOTS_DIR, `waiting-2599__${theme}__${vp.name}`, `#2599 ${theme} ${vp.name}`, frames, vp.size.width > 800 ? 3 : 3);

      // answering reaches the existing endpoint from the earlier turn
      await page.getByTestId('turn-allow-once').click();
      await expect.poll(() => posts.length).toBe(1);
      expect(posts[0].url).toMatch(/\/permission\/p1$/);
      await context.close();
    });
  }
}
