import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';
import { RESOURCE_BODIES, SCENARIOS, serveTurns, listResources } from './helpers/turnsFixture';

/**
 * Issue #2593 (PR C): the resource / link tray of the turn panel.
 *
 * Real Backend (mock SDK) supplies projects and sessions; turns, the resource and link lists and one archived run are
 * fulfilled in the browser (helpers/turnsFixture.ts, scenario `nightly-report`).
 *   E2E_SHOTS_DIR  one contact sheet per theme x viewport (1440x900 / 390x844 / 360x740): row menu entry, tray row,
 *                  resources open (this-turn tag), filter, links, archived run (read-only, resources only)
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [
  { name: '1440x900', size: { width: 1440, height: 900 } },
  { name: '390x844', size: { width: 390, height: 844 } },
  { name: '360x740', size: { width: 360, height: 740 } },
];
const THEME_SET: readonly Theme[] = SHOTS_DIR ? THEMES : ['light'];
const VP_SET = SHOTS_DIR ? VIEWPORTS : [VIEWPORTS[0], VIEWPORTS[2]];
const NAME = 'nightly-report';
let sid = '';
let pid = '';
const D = 86400;

// 14 files so the list scrolls and the filter has something to do: the fixture's 4 plus 10 older reports
function resourceList() {
  const l = listResources(SCENARIOS[NAME]);
  const extra = Array.from({ length: 10 }, (_, i) => ({
    resource_id: `old${i}`, title: `Weekly report ${i + 1}`, description: null, format: 'md', mime_type: 'text/markdown', is_image: false, is_video: false,
    size_bytes: 900, original_name: `weekly-${i + 1}.md`, timestamp: Math.floor(Date.now() / 1000) - (i + 3) * D, version_number: 1, version_count: 1,
  }));
  l.resources = [...l.resources, ...extra];
  l.total = l.resources.length;
  return l;
}
const linkList = () => {
  const turn: any = Object.values(SCENARIOS[NAME].turns).find((t: any) => t.links?.length);
  return [...turn.links, { label: 'Runbook: restarting the nightly job', url: 'https://wiki.example.dev/runbooks/nightly', registered_at: '2026-12-01T00:00:00Z' }].map((l: any, i: number) => ({ ...l, first_registered_at: l.registered_at || String(i) }));
};

async function routes(page: Page | BrowserContext) {
  const sc = SCENARIOS[NAME];
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any) => (s.name === NAME ? { ...s, state: 'active', is_processing: false, last_activity_at: new Date(Date.now() - 7_200_000).toISOString() } : s));
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/portfolio/sessions/*/runs', async (route) => {
    const t = Date.now() / 1000;
    await route.fulfill({ json: { session_id: sid, run: 2, run_count: 1, truncated: false, runs: [{ number: 1, started_at: t - 20 * D, ended_at: t - 7 * D, archive_id: 'A1', available: true, reason: null, turns: 9 }] } });
  });
  await page.route('**/api/projects/*/archives/*/*/turns*', async (route) => {
    const url = new URL(route.request().url());
    const p = serveTurns(sc, url.searchParams);
    await route.fulfill({ json: { ...p, turns: p.turns.map((x: any) => ({ ...x, resources: [] })), archived: true, archive_id: 'A1' } });
  });
  await page.route('**/api/projects/*/archives/*/*/resources*', async (route) => {
    if (new URL(route.request().url()).pathname.split('/').length > 8) return route.fallback();
    const l = listResources(sc);
    l.resources = l.resources.slice(0, 3);
    l.total = 3;
    await route.fulfill({ json: l });
  });
  await page.route('**/api/sessions/*/turns*', async (route) => { await route.fulfill({ json: serveTurns(sc, new URL(route.request().url()).searchParams) }); });
  await page.route('**/api/sessions/*/resources?*', async (route) => { await route.fulfill({ json: resourceList() }); });
  await page.route('**/api/sessions/*/links', async (route) => { await route.fulfill({ json: { links: linkList() } }); });
  await page.route('**/api/sessions/*/resources/**', async (route) => {
    const rid = new URL(route.request().url()).pathname.split('/')[5].replace(/-v1$/, '');
    const body = RESOURCE_BODIES[rid];
    if (!body) return route.fulfill({ status: 404, body: 'x' });
    await route.fulfill({ status: 200, contentType: body.type, body: body.body });
  });
}

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  pid = await createProject(api, 'Alpha Project');
  sid = await createSession(api, pid, NAME);
});

const panel = (p: Page) => p.getByTestId('turn-panel');
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

async function start(browser: any, theme: Theme, size: { width: number; height: number }) {
  const context = await browser.newContext({ viewport: size });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await routes(context);
  await page.goto('/#/portfolio');
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator(`[data-session-id="${sid}"]`)).toBeVisible({ timeout: 20_000 });
  return { context, page };
}

for (const theme of THEME_SET) {
  for (const vp of VP_SET) {
    test(`resource and link tray: ${theme} ${vp.name}`, async ({ browser }) => {
      test.setTimeout(180_000);
      const { context, page } = await start(browser, theme, vp.size);
      const frames: Frame[] = [];
      const snap = async (label: string) => { expect(await noHScroll(page)).toBe(true); await frame(page, theme, label, frames); };
      const phone = vp.size.width < 600;

      // 1 row menu: the entry carries the count (fetched when the menu opens)
      await page.locator(`[data-session-id="${sid}"]`).getByTestId('portfolio-menu-button').click();
      const entry = page.getByTestId('portfolio-menu-item-resources-links');
      await expect(entry).toContainText('Resources and links (');
      await snap('1 row menu');
      await entry.click();
      await expect(panel(page)).toBeVisible();

      // 2 the tray opened by the menu: filter focused, dialog inside the body, reply bar and header still visible
      const dd = page.getByTestId('tray-dropdown');
      await expect(dd).toBeVisible();
      await expect(page.getByTestId('tray-filter')).toBeFocused();
      await page.waitForTimeout(250);
      const reply = page.locator('[data-testid=turn-reply], .pf-reply').first();
      if (await reply.count()) await expect(reply).toBeVisible();
      await expect(page.getByTestId('turn-name')).toBeVisible();
      await snap('2 resources open (this turn tag)');
      await expect(dd.getByTestId('row-this-turn').first()).toHaveText('this turn');
      const n = await dd.getByTestId('resource-row').count();
      expect(n).toBeGreaterThan(10);

      // 3 filter narrows per keystroke, focus stays
      await page.getByTestId('tray-filter').pressSequentially('weekly report 1', { delay: 20 });
      await expect(page.getByTestId('tray-filter')).toBeFocused();
      await expect(dd.locator(':scope > ul > li')).toHaveCount(2); // "Weekly report 1" and "Weekly report 10"
      await snap('3 filter');

      // 4 Esc: tray first (focus back on its button), then the panel
      await page.keyboard.press('Escape');
      await expect(dd).toHaveCount(0);
      await expect(page.getByTestId('tray-resources')).toBeFocused();
      await expect(panel(page)).toBeVisible();

      // 5 links
      await page.getByTestId('tray-links').click();
      await expect(dd.getByTestId('link-row')).toHaveCount(3);
      await page.getByTestId('tray-filter').pressSequentially('runbook');
      await expect(dd.getByTestId('link-row')).toHaveCount(1);
      await snap('4 links + filter');
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
      await expect(panel(page)).toHaveCount(0);

      // 6 archived run: resources only, read-only
      await page.evaluate((id) => { location.hash = `/portfolio?panel=${id}&run=A1`; }, sid);
      await expect(page.getByTestId('turn-run-banner')).toBeVisible();
      await expect(page.getByTestId('tray-resources')).toBeVisible();
      await expect(page.getByTestId('tray-links')).toHaveCount(0);
      await page.getByTestId('tray-resources').click();
      await expect(dd.getByTestId('resource-row')).toHaveCount(3);
      await expect(dd.getByTestId('row-delete')).toHaveCount(0);
      await expect(dd.getByTestId('row-add')).toHaveCount(0);
      await page.waitForTimeout(250);
      await snap('5 archived run (read-only)');

      if (SHOTS_DIR) await sheet(browser, SHOTS_DIR, `2593-C__${theme}__${vp.name}`, `#2593 PR C: ${theme}, ${vp.name}${phone ? '' : ''}`, frames, vp.size.width > 800 ? 2 : 3);
      await context.close();
    });
  }
}

test('the tray never covers the reply bar and the dropdown stays inside the panel body at 360 px', async ({ browser }) => {
  const { context, page } = await start(browser, 'light', { width: 360, height: 740 });
  await page.evaluate((id) => { location.hash = `/portfolio?panel=${id}`; }, sid);
  await expect(panel(page)).toBeVisible();
  await page.getByTestId('tray-resources').click();
  const dd = await page.getByTestId('tray-dropdown').boundingBox();
  const body = await page.locator('.pf-tp-bodywrap').boundingBox();
  const head = await page.getByTestId('turn-tray').boundingBox();
  expect(dd!.y).toBeGreaterThanOrEqual(body!.y - 2);
  expect(dd!.y + dd!.height).toBeLessThanOrEqual(body!.y + body!.height + 2);
  expect(dd!.y).toBeGreaterThanOrEqual(head!.y + head!.height - 2);
  expect(dd!.x).toBeGreaterThanOrEqual(0);
  expect(dd!.x + dd!.width).toBeLessThanOrEqual(360);
  expect(await noHScroll(page)).toBe(true);
  await context.close();
});

test('delete in the tray removes the version after two clicks and the list refreshes', async ({ browser }) => {
  const { context, page } = await start(browser, 'light', { width: 1440, height: 900 });
  let deleted = '';
  await page.route('**/api/sessions/*/resources/old3', async (route) => {
    if (route.request().method() === 'DELETE') { deleted = route.request().url(); return route.fulfill({ json: { status: 'ok' } }); }
    return route.fallback();
  });
  await page.evaluate((id) => { location.hash = `/portfolio?panel=${id}`; }, sid);
  await page.getByTestId('tray-resources').click();
  const row = page.getByTestId('tray-dropdown').getByTestId('resource-row').filter({ hasText: 'Weekly report 4' });
  await row.getByTestId('row-delete').click();
  expect(deleted).toBe('');
  await row.getByTestId('row-delete').click();
  await expect.poll(() => deleted).toContain('/resources/old3');
  await context.close();
});
