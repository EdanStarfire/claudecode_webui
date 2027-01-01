import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, currentTheme, type Theme } from './helpers/contrast';
import { RESOURCE_BODIES, SCENARIOS, PERM_CMD, serveTurns, listResources } from './helpers/turnsFixture';

/**
 * Issue #2460 (Portfolio P11): the read-only turn panel.
 *
 * Real Backend (mock SDK) supplies projects and sessions; GET /api/sessions and GET /api/sessions/{id}/turns are
 * fulfilled in the browser (fixtures in helpers/turnsFixture.ts) so every turn state is reachable.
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
const ids: Record<string, string> = {};
const idToName: Record<string, string> = {};
const SCEN_NAMES = Object.keys(SCENARIOS);
const EXTRA = ['error-one', 'slow-one'];

function stateOf(name: string) {
  const sc = SCENARIOS[name];
  const last = sc?.turns[sc.latest];
  const doneTurns = sc ? Object.values(sc.turns).filter((t: any) => t.ended_at) : [];
  const lastDone: any = doneTurns.sort((a: any, b: any) => b.number - a.number)[0];
  const read: any = sc?.turns[sc.readThroughTurn];
  return {
    last, lastDone, read,
    state: last?.status === 'waiting_on_you' ? 'paused' : name === 'flaky-tests' ? 'error' : name === 'research-scout' ? 'terminated' : 'active',
    processing: last?.status === 'running',
  };
}
function overrideSession(s: any) {
  const name = s.name as string;
  if (!SCENARIOS[name]) return name === 'error-one' || name === 'slow-one' ? { ...s, state: 'active', is_processing: false, last_activity_at: new Date(Date.now() - 2 * H).toISOString() } : s;
  const { lastDone, read, state, processing } = stateOf(name);
  return {
    ...s, state, is_processing: processing, last_activity_at: new Date(Date.now() - 2 * H).toISOString(),
    role: name === 'docs-rewrite' ? 'writer' : undefined,
    last_completion_at: lastDone ? new Date(lastDone.ended_at * 1000).toISOString() : undefined,
    read_through_at: read?.ended_at ? new Date((read.ended_at + 1) * 1000).toISOString() : (SCENARIOS[name].readThroughTurn === 0 ? undefined : new Date().toISOString()),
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
    const id = url.pathname.split('/')[3];
    const name = idToName[id];
    if (name === 'error-one') return route.fulfill({ status: 500, json: { detail: 'turns unavailable' } });
    if (name === 'slow-one') return; // never answers: the loading state
    const sc = SCENARIOS[name];
    if (!sc) return route.continue();
    await route.fulfill({ json: serveTurns(sc, url.searchParams) });
  });
  await page.route('**/api/sessions/*/resources?*', async (route) => {
    const sc = SCENARIOS[idToName[new URL(route.request().url()).pathname.split('/')[3]]];
    if (!sc) return route.continue();
    await route.fulfill({ json: listResources(sc) });
  });
  await page.route('**/api/sessions/*/links', async (route) => {
    const sc = SCENARIOS[idToName[new URL(route.request().url()).pathname.split('/')[3]]];
    if (!sc) return route.continue();
    const links = (Object.values(sc.turns) as any[]).flatMap((t) => t.links || []);
    await route.fulfill({ json: { links: links.map((l: any, i: number) => ({ ...l, first_registered_at: l.registered_at || String(i) })) } });
  });
  await page.route('**/api/sessions/*/resources/**', async (route) => {
    const url = route.request().url();
    const rid = new URL(url).pathname.split('/')[5].replace(/-v1$/, '');
    const body = RESOURCE_BODIES[rid];
    if (!body) return route.fulfill({ status: 404, body: 'x' });
    await route.fulfill({ status: 200, contentType: body.type, body: body.body });
  });
}

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  const pid = await createProject(api, 'Alpha Project');
  for (const n of [...SCEN_NAMES, ...EXTRA]) {
    ids[n] = await createSession(api, pid, n);
    idToName[ids[n]] = n;
  }
});

async function open(browser: Browser, theme: Theme, viewport: { width: number; height: number }, extra: (ctx: any) => Promise<void> = async () => {}) {
  const context = await browser.newContext({ viewport });
  await applyThemeOnLoad(context, theme);
  await extra(context);
  const page = await context.newPage();
  await routes(page);
  await page.goto('/#/portfolio');
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[data-testid=portfolio-session-row]')).toHaveCount(SCEN_NAMES.length + EXTRA.length, { timeout: 20_000 });
  return { context, page };
}
const row = (p: Page, name: string) => p.locator('[data-testid=portfolio-session-row]', { has: p.locator(`.pf-name:text-is("${name}")`) });
const panel = (p: Page) => p.getByTestId('turn-panel');
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
async function go(page: Page, hash: string) { await page.evaluate((h) => { location.hash = h; }, hash); }
async function openPanel(page: Page, name: string, turn?: number) {
  await go(page, `/portfolio?panel=${ids[name]}${turn ? `&turn=${turn}` : ''}`);
  await expect(panel(page)).toBeVisible();
  await expect(panel(page)).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
  await page.waitForTimeout(250); // slide-in
}
async function closePanel(page: Page) { await go(page, '/portfolio'); await expect(panel(page)).toHaveCount(0); }
async function shot(page: Page, theme: Theme, vp: string, state: string) {
  expect(await currentTheme(page)).toBe(theme);
  expect(await noHScroll(page)).toBe(true);
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, `${theme}__${vp}__${state}.png`) });
}

for (const theme of THEME_SET) {
  for (const vp of VP_SET) {
    test(`turn panel states: ${theme} ${vp.name}`, async ({ browser }) => {
      test.setTimeout(240_000);
      const { context, page } = await open(browser, theme, vp.size);
      const body = (s: string | RegExp) => expect(panel(page)).toContainText(s);

      // latest done turn: markdown + resources + tools
      await openPanel(page, 'docs-rewrite');
      await body('Docs rewrite: install and quickstart pages are done');
      await body('Page status');
      await body('Resources registered · 2');
      await expect(page.getByTestId('turn-meta')).toContainText('Turn 7 of 7 (latest)');
      await expect(page.locator('[data-testid=turn-markdown] table')).toBeVisible();
      await expect(page.getByTestId('turn-mark-read')).toHaveCount(0); // viewing the latest turn already marked it read
      await shot(page, theme, vp.name, '01-latest-done');
      await page.getByTestId('row-versions-toggle').first().click();
      await expect(page.locator('[data-testid=turn-resources] [data-testid=resource-versions]')).toBeVisible();
      await shot(page, theme, vp.name, '02-resource-versions');
      await page.getByTestId('turn-tools-toggle').click();
      await body('Edit docs/install/index.md');
      // stepping
      await page.getByTestId('turn-older').click();
      await expect(page.getByTestId('turn-meta')).toContainText('Turn 6 of 7');
      await expect(page).toHaveURL(/turn=6/);
      await shot(page, theme, vp.name, '03-stepping');
      await closePanel(page);

      // running
      await openPanel(page, 'migration-run');
      await body('Latest message');
      await expect(page.getByTestId('turn-meta')).toContainText('Processing');
      await expect(page.getByTestId('turn-meta')).toContainText('so far');
      await expect(page.getByTestId('turn-show-more')).toBeVisible();
      await expect(page.getByTestId('turn-counts')).toContainText(/12 tool calls · Bash ×2, Read ×2, Edit/);
      await expect(page.getByTestId('turn-counts')).toContainText('so far');
      await shot(page, theme, vp.name, '04-running');
      await page.getByTestId('turn-show-more').click();
      await body('NOT NULL constraint');
      await closePanel(page);

      // waiting: permission and question, read-only
      await openPanel(page, 'deploy-bot');
      await body('Permission to run Bash');
      await body('migrate.sh --apply --env production');
      await expect(page.getByTestId('turn-allow-once')).toBeVisible(); // #2461: the answer controls (P12)
      await expect(page.getByTestId('turn-mark-read')).toHaveCount(0);
      expect(PERM_CMD.length).toBeGreaterThan(100);
      await expect(page.getByTestId('turn-since')).toContainText('Waiting on you · 1 prompt');
      await expect(page.getByTestId('turn-since')).not.toContainText('up to date');
      await expect(page.getByTestId('turn-since-waiting')).toBeVisible();
      await shot(page, theme, vp.name, '05-waiting-permission');
      await closePanel(page);
      await openPanel(page, 'release-planner');
      await body('Question for you');
      await body('Blue/green switch');
      await expect(page.getByTestId('turn-own-words')).toBeVisible(); // #2461: the answer controls (P12)
      await expect(page.getByTestId('turn-since')).toContainText('Waiting on you · 1 prompt');
      await shot(page, theme, vp.name, '06-waiting-question');
      await closePanel(page);

      // error, interrupted (user / restart)
      await openPanel(page, 'flaky-tests');
      await expect(page.getByTestId('turn-banner')).toContainText('Error:');
      await expect(page.getByTestId('turn-banner')).toContainText('Command timed out');
      await shot(page, theme, vp.name, '07-error');
      await closePanel(page);
      await openPanel(page, 'research-scout');
      await expect(page.getByTestId('turn-banner')).toContainText('Interrupted by user');
      await expect(page.getByTestId('turn-meta')).toContainText('Interrupted by user');
      await shot(page, theme, vp.name, '08-interrupted-user');
      await closePanel(page);
      await openPanel(page, 'cron-runner');
      await expect(page.getByTestId('turn-banner')).toContainText('Interrupted: the process restarted');
      await shot(page, theme, vp.name, '09-interrupted-restart');
      await closePanel(page);

      // continued (+ follow-up runs)
      await openPanel(page, 'schema-designer', 2);
      await expect(page.getByTestId('turn-meta')).toContainText(/Continued in\s*turn 3 ›/);
      await body('Last message before the new message arrived');
      await expect(page.getByTestId('turn-notes')).toContainText('a new message arrived while this turn was running');
      await shot(page, theme, vp.name, '10-continued');
      await closePanel(page);
      await openPanel(page, 'schema-designer');
      await expect(page.getByTestId('turn-notes')).toContainText(/Continued from\s*turn 3 ›/);
      await expect(page.getByTestId('turn-notes')).toContainText('Includes 2 follow-up runs (turns 2–3 were continued into this turn)');
      await shot(page, theme, vp.name, '11-follow-up-runs');
      await closePanel(page);

      // many unread (list, oldest first) + resources, links, tools
      await openPanel(page, 'nightly-report');
      await expect(page.getByTestId('turn-since')).toContainText('6 new · oldest first');
      const nums = await page.locator('[data-testid=turn-since] [data-turn]').evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-turn'))));
      expect(nums).toEqual([4, 5, 6, 7, 8, 9]);
      await body('Resources registered · 4');
      await body('Links registered · 2');
      await shot(page, theme, vp.name, '12-many-unread');
      await page.getByTestId('turn-body').evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await page.getByTestId('row-versions-toggle').first().click();
      await shot(page, theme, vp.name, '13-resources-links');
      await closePanel(page);

      // a running turn without any assistant text
      await openPanel(page, 'no-text');
      await body('The assistant has not written any text yet.');
      await shot(page, theme, vp.name, '24-no-text');
      await closePanel(page);

      // the session stops while the panel is open: small neutral banner, data stays
      await openPanel(page, 'link-checker');
      await expect(page.getByTestId('turn-stopped')).toHaveCount(0);
      await page.evaluate((id) => {
        const pinia = (document.querySelector('#app') as any).__vue_app__.config.globalProperties.$pinia;
        const store = pinia._s.get('session');
        store.sessions.set(id, { ...store.sessions.get(id), state: 'terminated' });
      }, ids['link-checker']);
      await expect(page.getByTestId('turn-stopped')).toContainText('This session was stopped while the panel was open');
      await body('Links 3: step finished');
      await shot(page, theme, vp.name, '25-stopped-while-open');
      await closePanel(page);

      // all read -> up to date
      await openPanel(page, 'link-checker');
      await expect(page.getByTestId('turn-since')).toContainText('up to date');
      await shot(page, theme, vp.name, '14-all-read');
      await closePanel(page);

      // loading / empty / error
      await go(page, `/portfolio?panel=${ids['slow-one']}`);
      await expect(panel(page)).toHaveAttribute('aria-busy', 'true');
      await expect(panel(page)).toContainText('Loading');
      await page.waitForTimeout(250);
      await shot(page, theme, vp.name, '15-loading');
      await closePanel(page);
      await openPanel(page, 'empty-one');
      await expect(page.getByTestId('turn-empty')).toContainText('No turns yet');
      await shot(page, theme, vp.name, '16-empty');
      await closePanel(page);
      await go(page, `/portfolio?panel=${ids['error-one']}`);
      await expect(page.getByTestId('turn-error')).toContainText('Couldn’t load turns', { timeout: 15_000 });
      await expect(page.getByTestId('turn-retry')).toBeVisible();
      await shot(page, theme, vp.name, '17-error');
      await closePanel(page);

      // 200 turns, 40 unread, 240 tool calls (200 shown)
      await openPanel(page, 'many-turns');
      await expect(page.getByTestId('turn-tools')).toContainText('Tool calls · 240');
      await expect(page.getByTestId('turn-since')).toContainText('new · oldest first');
      await shot(page, theme, vp.name, '18-long-fixture');
      await closePanel(page);

      // keyboard: focus lands in the panel, ring visible; Tab loops inside while the panel is modal (issue #2538: the desktop panel
      // (>= 1100 px) is non-blocking and has no trap)
      await openPanel(page, 'docs-rewrite');
      expect(await page.evaluate(() => !!document.activeElement?.closest('[data-testid=turn-panel]'))).toBe(true);
      if (vp.size.width < 1100) {
        for (let i = 0; i < 40; i++) {
          await page.keyboard.press('Tab');
          expect(await page.evaluate(() => !!document.activeElement?.closest('[data-testid=turn-panel]'))).toBe(true);
        }
        await page.keyboard.press('Shift+Tab');
        expect(await page.evaluate(() => !!document.activeElement?.closest('[data-testid=turn-panel]'))).toBe(true);
      }
      await shot(page, theme, vp.name, '19-focus-ring');
      await closePanel(page);

      // row click opens, row highlighted, Esc closes and restores focus (desktop frame shows the row behind)
      await row(page, 'link-checker').click();
      await expect(panel(page)).toBeVisible();
      await expect(row(page, 'link-checker')).toHaveAttribute('data-turn-open', 'true');
      await page.waitForTimeout(250);
      await shot(page, theme, vp.name, '20-row-highlight');
      await page.keyboard.press('Escape');
      await expect(panel(page)).toHaveCount(0);
      expect(await page.evaluate(() => document.activeElement?.getAttribute('data-session-id'))).toBe(ids['link-checker']);
      await shot(page, theme, vp.name, '21-closed-focus-returned');

      // select mode: a row click toggles, never opens
      await row(page, 'link-checker').getByTestId('portfolio-menu-button').click();
      await page.getByTestId('portfolio-menu-item-select').click();
      await row(page, 'docs-rewrite').click();
      await expect(panel(page)).toHaveCount(0);
      await expect(row(page, 'docs-rewrite')).toHaveAttribute('data-selected', 'true');
      await shot(page, theme, vp.name, '22-select-mode-click');
      await context.close();
    });
  }

  test(`compact density and the menu entry: ${theme}`, async ({ browser }) => {
    const { context, page } = await open(browser, theme, VIEWPORTS[0].size, async (ctx) => {
      await ctx.addInitScript(() => localStorage.setItem('webui-portfolio-density', 'compact'));
    });
    await row(page, 'nightly-report').getByTestId('portfolio-menu-button').click();
    await expect(page.getByTestId('portfolio-menu-item-show-turn')).toHaveText('Show last turn');
    await page.getByTestId('portfolio-menu-item-show-turn').click();
    await expect(panel(page)).toBeVisible();
    await expect(page.getByTestId('turn-meta')).toContainText('Turn 9 of 9');
    await page.waitForTimeout(250);
    await shot(page, theme, '1440x900', '23-compact-density');
    await page.getByTestId('turn-close').click();
    await expect(panel(page)).toHaveCount(0);
    await context.close();
  });
}

// Issue #2486: Expand opens the existing full-view resource viewer over the panel.
for (const theme of THEME_SET) {
  for (const vp of VP_SET) {
    test(`resource full view from the turn panel: ${theme} ${vp.name}`, async ({ browser }) => {
      test.setTimeout(240_000);
      const { page } = await open(browser, theme, vp.size);
      await openPanel(page, 'nightly-report');
      const url0 = page.url();
      const buttons = page.getByTestId('row-open');
      await expect(buttons).toHaveCount(4);
      await expect(buttons.first()).toHaveAttribute('aria-label', /^Open .+ in full view$/);
      expect((await buttons.first().boundingBox())!.height).toBeGreaterThanOrEqual(28);
      const kinds = ['md', 'csv', 'image', 'text'];
      for (let i = 0; i < 4; i++) {
        const btn = buttons.nth(i);
        await btn.focus();
        await btn.click();
        const viewer = page.getByTestId('resource-fullview');
        await expect(viewer).toBeVisible();
        await page.waitForTimeout(300);
        // layering: the viewer, not the panel, is what sits at the centre of the screen
        const above = await page.evaluate(() => {
          const el = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
          return !!el?.closest('[data-testid="resource-fullview"]');
        });
        expect(above).toBe(true);
        expect(await page.evaluate(() => !!document.activeElement?.closest('[data-testid="resource-fullview"]'))).toBe(true);
        await shot(page, theme, vp.name, `20-expand-${kinds[i]}`);
        await page.keyboard.press('Escape');
        await expect(viewer).toHaveCount(0);
        await expect(panel(page)).toBeVisible(); // viewer first, panel stays
        await expect(btn).toBeFocused();
        expect(page.url()).toBe(url0);
      }
      await page.keyboard.press('Escape');
      await expect(panel(page)).toHaveCount(0); // the next Esc closes the panel
    });
  }
}

// Issue #2543: a finished turn does not restate its headline in the header (the list entry and the final message carry it);
// running / waiting turns keep it, the accessible description stays, and stepping moves no content.
for (const vp of [VIEWPORTS[0], VIEWPORTS[2]]) {
  test(`header headline only where the body lacks it: ${vp.name}`, async ({ browser }) => {
    const { context, page } = await open(browser, 'light', vp.size);
    const head = page.getByTestId('turn-headline');
    const visibleHeadline = () => head.evaluate((el) => el.getBoundingClientRect().height > 2);
    const headerH = async () => (await page.getByTestId('turn-header').boundingBox())!.height;
    await openPanel(page, 'docs-rewrite');
    expect(await visibleHeadline()).toBe(false);
    await expect(head).toHaveText('Docs rewrite: install and quickstart pages are done');
    await expect(panel(page)).toHaveAttribute('aria-describedby', (await head.getAttribute('id'))!);
    await expect(page.getByTestId('turn-since')).toContainText('Docs rewrite: install and quickstart pages are done');
    await expect(page.getByTestId('turn-markdown')).toContainText('Docs rewrite');
    const done = await headerH();
    await closePanel(page);
    await openPanel(page, 'migration-run');
    expect(await visibleHeadline()).toBe(true);
    expect(await headerH()).toBeGreaterThan(done);
    await closePanel(page);
    await openPanel(page, 'deploy-bot');
    expect(await visibleHeadline()).toBe(true);
    await context.close();
  });
}

// Issue #2544: reading order of a waiting turn (message, then the prompt at the end) and the header's Action needed pill.
for (const vp of [VIEWPORTS[0], VIEWPORTS[2]]) {
  test(`waiting turn: reading order and the Action needed pill: ${vp.name}`, async ({ browser }) => {
    const { context, page } = await open(browser, 'light', vp.size);
    const headerH = async () => (await page.getByTestId('turn-header').boundingBox())!.height;
    await openPanel(page, 'migration-run');
    const running = await headerH();
    await expect(page.getByTestId('turn-action-needed')).toHaveCount(0);
    await closePanel(page);
    await openPanel(page, 'deploy-bot');
    const pill = page.getByTestId('turn-action-needed');
    await expect(pill).toBeVisible();
    await expect(pill).toContainText('Action needed');
    // the pill takes the status word's place; a running turn shows no status word, so its meta row may be empty (no duration / mode): the pill adds at most that one 28 px row
    expect(await headerH()).toBeLessThanOrEqual(running + 28);
    // reading order: the agent's message block comes before the prompt, and the prompt is the last block of the body
    const order = await page.evaluate(() => {
      const body = document.querySelector('[data-testid=turn-body]')!;
      const idx = (id: string) => [...body.children].findIndex((c) => c.matches(`[data-testid=${id}]`));
      return { message: idx('turn-message'), prompt: idx('turn-prompt'), last: body.children.length - 1 };
    });
    expect(order.message).toBeGreaterThanOrEqual(0);
    expect(order.prompt).toBeGreaterThan(order.message);
    expect(order.prompt).toBe(order.last);
    // activating: focus lands on the block heading (never an Allow button) and the block is in view
    await pill.click();
    await expect(page.getByTestId('turn-prompt-heading')).toBeFocused();
    await expect(page.getByTestId('turn-allow-once')).not.toBeFocused();
    const inView = await page.evaluate(() => {
      const b = document.querySelector('[data-testid=turn-body]')!.getBoundingClientRect();
      const h = document.querySelector('[data-testid=turn-prompt-heading]')!.getBoundingClientRect();
      return h.top >= b.top - 1 && h.bottom <= b.bottom + 1;
    });
    expect(inView).toBe(true);
    await closePanel(page);
    await openPanel(page, 'docs-rewrite');
    await expect(page.getByTestId('turn-action-needed')).toHaveCount(0);
    await context.close();
  });
}

test('resource full view: reduced motion, draft and inline preview survive, close button reachable at 360', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 360, height: 740 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  await routes(page);
  await page.goto('/#/portfolio');
  await expect(page.locator('[data-testid=portfolio-session-row]')).toHaveCount(SCEN_NAMES.length + EXTRA.length, { timeout: 20_000 });
  await openPanel(page, 'nightly-report');
  await page.getByTestId('row-versions-toggle').first().click();
  await expect(page.locator('[data-testid=turn-resources] [data-testid=resource-versions]')).toBeVisible();
  await page.getByTestId('row-open').nth(1).click();
  const viewer = page.getByTestId('resource-fullview');
  await expect(viewer).toBeVisible();
  const close = viewer.locator('.close-btn');
  const box = (await close.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(360);
  await close.click();
  await expect(viewer).toHaveCount(0);
  await expect(page.locator('[data-testid=turn-resources] [data-testid=resource-versions]')).toBeVisible();
  await expect(panel(page)).toBeVisible();
  await context.close();
});

// Issue #2514: the "new turn arrived" control lives in the sticky header, so it stays visible while the body is scrolled down.
for (const theme of THEME_SET) {
  for (const vp of VP_SET) {
    test(`new-turn indicator in the sticky header: ${theme} ${vp.name}`, async ({ browser }) => {
      test.setTimeout(120_000);
      const { context, page } = await open(browser, theme, vp.size);
      const sc = SCENARIOS['docs-rewrite'];
      const base = sc.turns[sc.latest];
      const startLatest = sc.latest;
      const arrive = async (n: number) => {
        sc.turns[n] = { ...base, number: n, message_id: `${base.message_id}-new${n}`, headline: `Follow-up turn ${n}` };
        sc.latest = n;
        await page.evaluate((id) => {
          const pinia = (document.querySelector('#app') as any).__vue_app__.config.globalProperties.$pinia;
          const store = pinia._s.get('session');
          const s = store.sessions.get(id);
          store.sessions.set(id, { ...s, last_completion_at: new Date().toISOString(), finished_turn_count: (s.finished_turn_count || 0) + 1, latest_message: 'x' });
        }, ids['docs-rewrite']);
      };
      try {
        await openPanel(page, 'docs-rewrite');
        const bodyEl = page.getByTestId('turn-body');
        await bodyEl.evaluate((el) => { el.scrollTop = el.scrollHeight; });
        expect(await bodyEl.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
        const head = page.getByTestId('turn-header');
        const h0 = (await head.boundingBox())!.height;
        const ctl = page.getByTestId('turn-newer');
        await expect(ctl).not.toHaveAttribute('data-attention', 'true');

        await arrive(startLatest + 1);
        await expect(ctl).toHaveAttribute('data-attention', 'true', { timeout: 10_000 });
        await expect(ctl).toHaveAttribute('title', new RegExp(`1 newer turn available \\(turn ${startLatest + 1}\\)`));
        expect(await bodyEl.evaluate((el) => el.scrollTop)).toBeGreaterThan(0); // the view did not move
        // the signal lives on the Next button and adds nothing to the header; on a phone "(latest)" leaves the meta text, so it may lose a line
        const h1 = (await head.boundingBox())!.height;
        if (vp.size.width >= 600) expect(h1).toBe(h0); else expect(h1).toBeLessThanOrEqual(h0);
        await expect(page.getByTestId('turn-notice')).toHaveCount(0);
        const box = (await ctl.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(vp.size.width);
        for (const id of ['turn-mark-read', 'turn-close', 'turn-newer', 'turn-older']) {
          const el = page.getByTestId(id);
          const b = (await el.count()) ? await el.boundingBox() : null;
          if (b) expect(b.x + b.width).toBeLessThanOrEqual(vp.size.width + 0.5);
        }
        await shot(page, theme, vp.name, '40-new-turn-1');

        await arrive(startLatest + 2); await arrive(startLatest + 3);
        await expect(ctl).toHaveAttribute('title', new RegExp(`3 newer turns available \\(newest: turn ${startLatest + 3}\\)`), { timeout: 10_000 });
        expect((await head.boundingBox())!.height).toBe(h1);
        await shot(page, theme, vp.name, '41-new-turn-3-scrolled');

        // keyboard: reachable in the header's tab order, Enter steps one turn (signal stays), End goes to the newest turn
        await ctl.focus();
        await page.keyboard.press('Enter');
        await expect(page.getByTestId('turn-meta')).toContainText(`Turn ${startLatest + 1} of ${startLatest + 3}`);
        await expect(ctl).toHaveAttribute('data-attention', 'true');
        await page.keyboard.press('End');
        await expect(page.getByTestId('turn-meta')).toContainText(`Turn ${startLatest + 3} of ${startLatest + 3}`);
        await expect(ctl).not.toHaveAttribute('data-attention', 'true');
        expect(await page.evaluate(() => !!document.activeElement?.closest('[data-testid=turn-panel]'))).toBe(true);
        await context.close();
      } finally {
        for (let n = startLatest + 1; n <= sc.latest; n++) delete sc.turns[n];
        sc.latest = startLatest;
      }
    });
  }
}

// Issue #2531: the notes of a turn that continued a running one are the same whether reached live or by a fresh open.
for (const theme of THEME_SET) {
  for (const vp of VP_SET) {
    test(`continued-turn notes live equal fresh open: ${theme} ${vp.name}`, async ({ browser }) => {
      test.setTimeout(120_000);
      const { context, page } = await open(browser, theme, vp.size);
      const sc = SCENARIOS['docs-rewrite'];
      const startLatest = sc.latest;
      const saved = sc.turns[startLatest];
      const n = startLatest + 1;
      try {
        sc.turns[startLatest] = { ...saved, status: 'running', ended_at: null, ended_by: null, final_message: null };
        await openPanel(page, 'docs-rewrite');
        await expect(page.getByTestId('turn-meta')).toContainText(`Turn ${startLatest} of ${startLatest}`);
        // a new message continues the running turn: N becomes continued, N+1 is the latest with a follow-up run
        sc.turns[startLatest] = { ...saved, status: 'continued', continued_in: n, ended_by: 'next_turn', ended_at: null };
        sc.turns[n] = { ...saved, number: n, message_id: `${saved.message_id}-c`, status: 'running', ended_at: null, unprompted_segments: 1, headline: { text: 'Follow-up', rule: 'trigger_text' } };
        sc.latest = n;
        await page.evaluate((id) => {
          const store = (document.querySelector('#app') as any).__vue_app__.config.globalProperties.$pinia._s.get('session');
          const s = store.sessions.get(id);
          store.sessions.set(id, { ...s, is_processing: true, latest_message: 'y', finished_turn_count: (s.finished_turn_count || 0) + 1 });
        }, ids['docs-rewrite']);
        await page.getByTestId('turn-newer').click({ modifiers: ['Shift'], timeout: 10_000 });
        await expect(page.getByTestId('turn-meta')).toContainText(`Turn ${n} of ${n}`);
        const live = page.getByTestId('turn-notes');
        await expect(live).toContainText(new RegExp(`Continued from\\s*turn ${startLatest} ›`));
        await expect(live).toContainText(`turn ${startLatest} was continued into this turn`);
        const norm = (x: string) => x.replace(/\s+/g, ' ').trim();
        const liveText = norm(await live.textContent() || '');
        await shot(page, theme, vp.name, '50-continued-live');
        // previous turn: continued immediately
        await page.getByTestId('turn-older').click();
        await expect(page.getByTestId('turn-notes')).toContainText(new RegExp(`Continued in\\s*turn ${n} ›`));
        await page.getByTestId('turn-newer').click();
        await expect(page.getByTestId('turn-meta')).toContainText(`Turn ${n} of ${n}`);
        // fresh open of the same turn in a new page
        const fresh = await open(browser, theme, vp.size);
        await openPanel(fresh.page, 'docs-rewrite');
        await expect(fresh.page.getByTestId('turn-notes')).toContainText(/Continued from\s*turn/);
        expect(norm(await fresh.page.getByTestId('turn-notes').textContent() || '')).toBe(liveText);
        await shot(fresh.page, theme, vp.name, '51-continued-fresh');
        await fresh.context.close();
        await context.close();
      } finally {
        delete sc.turns[n];
        sc.turns[startLatest] = saved;
        sc.latest = startLatest;
      }
    });
  }
}
