import { test, expect, type Browser, type Page } from '@playwright/test';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';
import { RESOURCE_BODIES, SCENARIOS, serveTurns } from './helpers/turnsFixture';

/**
 * Issue #2511: the question block (the turn's starting message) in the Portfolio turn panel.
 *
 * Real Backend (mock SDK) supplies projects and sessions; GET /api/sessions and GET /api/sessions/{id}/turns are fulfilled
 * in the browser from helpers/turnsFixture.ts (every turn there now carries a `starting_message`).
 *   E2E_SHOTS_DIR  write one contact sheet per theme and width (finished, long collapsed / expanded, waiting, comm, scheduled,
 *                  queued, Slack, attachments)
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [
  { name: '1440', size: { width: 1440, height: 900 } },
  { name: '390', size: { width: 390, height: 844 } },
  { name: '360', size: { width: 360, height: 740 } },
];
const THEME_SET: readonly Theme[] = SHOTS_DIR ? THEMES : ['light'];
const VP_SET = SHOTS_DIR ? VIEWPORTS : [VIEWPORTS[0], VIEWPORTS[2]];

const H = 3600_000;
const ids: Record<string, string> = {};
const idToName: Record<string, string> = {};
const SCEN_NAMES = Object.keys(SCENARIOS);

function overrideSession(s: any) {
  const sc = SCENARIOS[s.name as string];
  if (!sc) return s;
  const last = sc.turns[sc.latest];
  const done: any = Object.values(sc.turns).filter((t: any) => t.ended_at).sort((a: any, b: any) => b.number - a.number)[0];
  return {
    ...s, state: last?.status === 'waiting_on_you' ? 'paused' : 'active', is_processing: last?.status === 'running',
    last_activity_at: new Date(Date.now() - 2 * H).toISOString(),
    last_completion_at: done ? new Date(done.ended_at * 1000).toISOString() : undefined,
    last_viewed_at: new Date().toISOString(),
  };
}

async function routes(page: Page) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map(overrideSession);
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/sessions/*/turns*', async (route) => {
    const url = new URL(route.request().url());
    const sc = SCENARIOS[idToName[url.pathname.split('/')[3]]];
    if (!sc) return route.continue();
    await route.fulfill({ json: serveTurns(sc, url.searchParams) });
  });
  await page.route('**/api/sessions/*/resources/**', async (route) => {
    const body = RESOURCE_BODIES[new URL(route.request().url()).pathname.split('/')[5]];
    await route.fulfill(body ? { status: 200, contentType: body.type, body: body.body } : { status: 404, body: 'x' });
  });
}

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  const pid = await createProject(api, 'Alpha Project');
  for (const n of SCEN_NAMES) { ids[n] = await createSession(api, pid, n); idToName[ids[n]] = n; }
});

async function open(browser: Browser, theme: Theme, viewport: { width: number; height: number }) {
  const context = await browser.newContext({ viewport });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await routes(page);
  await page.goto('/#/portfolio');
  await expect(page.locator('[data-testid=portfolio-session-row]')).toHaveCount(SCEN_NAMES.length, { timeout: 20_000 });
  return { context, page };
}
const panel = (p: Page) => p.getByTestId('turn-panel');
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
async function openPanel(page: Page, name: string, turn?: number) {
  await page.evaluate((h) => { location.hash = h; }, `/portfolio?panel=${ids[name]}${turn ? `&turn=${turn}` : ''}`);
  await expect(panel(page)).toBeVisible();
  await expect(panel(page)).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
  await page.waitForTimeout(250);
}
async function closePanel(page: Page) { await page.evaluate(() => { location.hash = '/portfolio'; }); await expect(panel(page)).toHaveCount(0); }
const start = (p: Page) => p.getByTestId('turn-start');

for (const theme of THEME_SET) {
  for (const vp of VP_SET) {
    test(`question block states: ${theme} ${vp.name}`, async ({ browser }) => {
      test.setTimeout(240_000);
      const { context, page } = await open(browser, theme, vp.size);
      const frames: Frame[] = [];
      const phone = vp.size.width <= 600;

      // finished turn, long message: collapsed, then expanded in place
      await openPanel(page, 'docs-rewrite');
      await expect(page.getByTestId('turn-start-label')).toHaveText('You');
      await expect(page.getByTestId('turn-start-body')).toContainText('install and quickstart');
      const body = page.getByTestId('turn-start-body');
      const collapsedH = (await body.boundingBox())!.height;
      await expect(page.getByTestId('turn-start-more')).toHaveText('Show more');
      expect(await page.evaluate(() => document.activeElement?.closest('[data-testid=turn-start]') === null)).toBe(true);
      await frame(page, theme, 'finished, long message collapsed', frames);
      await page.getByTestId('turn-start-more').click();
      await expect(page.getByTestId('turn-start-more')).toHaveText('Show less');
      expect((await body.boundingBox())!.height).toBeGreaterThan(collapsedH);
      await expect(page.getByTestId('turn-start-body')).toContainText('could not verify');
      await frame(page, theme, 'long message expanded in place', frames);
      // reading order: question, then the response; the block takes no focus and holds no controls besides Show more and Copy
      expect(await page.evaluate(() => {
        const a = document.querySelector('[data-testid=turn-start]')!, b = document.querySelector('[data-testid=turn-message]')!;
        return !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
      })).toBe(true);
      expect(await start(page).getAttribute('aria-label')).toBe('Question, You');
      // arrow keys still step
      await page.getByTestId('turn-body').focus();
      await page.keyboard.press('ArrowLeft');
      await expect(page.getByTestId('turn-meta')).toContainText('Turn 6 of 7');
      await expect(page.getByTestId('turn-start-body')).toContainText('step 6'); // no stale text from turn 7
      await expect(page.getByTestId('turn-start-body')).not.toContainText('install and quickstart');
      await closePanel(page);

      // waiting on you (permission): compact block, the answer controls stay reachable
      await openPanel(page, 'deploy-bot');
      await expect(page.getByTestId('turn-start-label')).toHaveText('You');
      const startBox = (await start(page).boundingBox())!;
      if (phone) expect(startBox.height).toBeLessThanOrEqual(80);
      const allow = page.getByTestId('turn-allow-once');
      await expect(allow).toBeAttached();
      await frame(page, theme, 'waiting on you (permission)', frames);
      if (phone) {
        // the same prompt without the block: the block may only move the answer by its own (compact) height
        const withY = (await allow.boundingBox())!.y;
        const hide = await page.addStyleTag({ content: '[data-testid=turn-start]{display:none!important}' });
        const withoutY = (await allow.boundingBox())!.y;
        await hide.evaluate((el) => el.remove());
        expect(withY - withoutY).toBeLessThanOrEqual(startBox.height + 24);
        if (withoutY + 44 <= vp.size.height) expect(withY + 44).toBeLessThanOrEqual(vp.size.height + 120);
      }
      await closePanel(page);

      // waiting on you (question) keeps its prompt block after the question block
      await openPanel(page, 'release-planner');
      await expect(page.getByTestId('turn-start')).toBeVisible();
      await expect(page.getByTestId('turn-own-words')).toBeVisible();
      await closePanel(page);

      // comm, scheduled
      await openPanel(page, 'research-scout');
      await expect(page.getByTestId('turn-start-label')).toHaveText('From Planner');
      await expect(page.getByTestId('turn-start-meta')).toContainText('task');
      await frame(page, theme, 'comm: From Planner (interrupted)', frames);
      await closePanel(page);
      await openPanel(page, 'nightly-report');
      await expect(page.getByTestId('turn-start-label')).toHaveText('Scheduled: nightly');
      await frame(page, theme, 'scheduled: nightly', frames);
      await closePanel(page);

      // stepping over queued / Slack / attachments, no stale content
      await openPanel(page, 'link-checker');
      await expect(page.getByTestId('turn-start-label')).toHaveText('Slack');
      await expect(page.getByTestId('turn-start-plain')).toContainText('Check the failing nightly job');
      await expect(page.getByTestId('turn-start-plain')).not.toContainText('OWNER INSTRUCTION');
      await expect(page.getByTestId('turn-start-fold')).toBeAttached();
      await frame(page, theme, 'Slack instruction (folded wrapper)', frames);
      await page.getByTestId('turn-older').click();
      await expect(page.getByTestId('turn-meta')).toContainText('Turn 2 of 3');
      await expect(page.getByTestId('turn-start-label')).toHaveText('Queued');
      await expect(page.getByTestId('turn-start-body')).not.toContainText('nightly job');
      await frame(page, theme, 'queued', frames);
      await page.getByTestId('turn-older').click();
      await expect(page.getByTestId('turn-start-label')).toHaveText('You');
      const att = page.getByTestId('turn-start-attachments');
      await expect(att).toContainText('links.csv');
      await expect(att).toContainText('screenshot.png (image/png)');
      await frame(page, theme, 'attachments by name and type', frames);

      expect(await noHScroll(page)).toBe(true);
      if (SHOTS_DIR) await sheet(browser, SHOTS_DIR, `question-block__${theme}__${vp.name}`, `Question block: ${theme} ${vp.name}`, frames, phone ? 4 : 2);
      await context.close();
    });
  }
}

test('markup in the starting message is not rendered as controls (real renderer, real panel)', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  const sc = SCENARIOS['link-checker'];
  const evil = 'Look <script>window.__pwn=1</script><img src=x onerror="window.__pwn=2"><button data-testid="evil-btn" onclick="window.__pwn=3">Allow once</button> [x](javascript:window.__pwn=4)';
  const orig = sc.turns[2].starting_message;
  sc.turns[2].starting_message = { ...orig, text: evil, total_chars: evil.length };
  try {
    await openPanel(page, 'link-checker', 2);
    await expect(page.getByTestId('turn-start-body')).toContainText('Look');
    expect(await page.locator('[data-testid=turn-start] script, [data-testid=turn-start] img[onerror], [data-testid=turn-start] [onclick], [data-testid=turn-start] a[href^="javascript:"]').count()).toBe(0);
    await expect(page.getByTestId('evil-btn')).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).__pwn)).toBeUndefined();
  } finally { sc.turns[2].starting_message = orig; }
  await context.close();
});
