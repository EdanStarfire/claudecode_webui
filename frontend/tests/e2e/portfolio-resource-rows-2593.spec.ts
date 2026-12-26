import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';
import { RESOURCE_BODIES, SCENARIOS, serveTurns, listResources } from './helpers/turnsFixture';

/**
 * Issue #2593 (PR B): shared resource / link rows in the turn panel, version list, two-click delete, viewer
 * "Viewing vX of N", version diff popup and its pop-out.
 *
 * Real Backend (mock SDK) supplies projects and sessions; turns, the resource list and the link list are fulfilled in the
 * browser from helpers/turnsFixture.ts.
 *   E2E_SHOTS_DIR  write one contact sheet per theme x viewport (1440x900 / 390x844 / 360x740)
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
const deleted: string[] = [];

async function routes(page: Page | BrowserContext) {
  const sc = SCENARIOS[NAME];
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any) => (s.name === NAME ? { ...s, state: 'active', is_processing: false, last_activity_at: new Date(Date.now() - 7_200_000).toISOString() } : s));
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/sessions/*/turns*', async (route) => {
    await route.fulfill({ json: serveTurns(sc, new URL(route.request().url()).searchParams) });
  });
  await page.route('**/api/sessions/*/resources?*', async (route) => {
    const l = listResources(sc);
    l.resources = l.resources.filter((r: any) => !deleted.includes(r.resource_id));
    await route.fulfill({ json: l });
  });
  await page.route('**/api/sessions/*/links', async (route) => {
    if (route.request().method() === 'DELETE') { deleted.push(`link:${new URL(route.request().url()).searchParams.get('label')}`); return route.fulfill({ json: { status: 'ok' } }); }
    const turn: any = Object.values(sc.turns).find((t: any) => t.links?.length);
    await route.fulfill({ json: { links: turn.links.map((l: any, i: number) => ({ ...l, first_registered_at: l.registered_at || String(i) })) } });
  });
  await page.route('**/api/sessions/*/resources/**', async (route) => {
    const rid = new URL(route.request().url()).pathname.split('/')[5];
    const base = rid.replace(/-v1$/, '');
    const body = RESOURCE_BODIES[base];
    if (!body) return route.fulfill({ status: 404, body: 'x' });
    const text = rid.endsWith('-v1') && body.type.startsWith('text/') ? body.body.split('\n').slice(0, -1).concat('older line').join('\n') : body.body;
    await route.fulfill({ status: 200, contentType: body.type, body: text });
  });
}

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  const pid = await createProject(api, 'Alpha Project');
  sid = await createSession(api, pid, NAME);
});

const panel = (p: Page) => p.getByTestId('turn-panel');
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

for (const theme of THEME_SET) {
  for (const vp of VP_SET) {
    test(`resource and link rows: ${theme} ${vp.name}`, async ({ browser }) => {
      test.setTimeout(180_000);
      deleted.length = 0;
      const context = await browser.newContext({ viewport: vp.size });
      await applyThemeOnLoad(context, theme);
      const page = await context.newPage();
      await routes(context);
      await page.goto('/#/portfolio');
      await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
      await page.evaluate((id) => { location.hash = `/portfolio?panel=${id}`; }, sid);
      await expect(panel(page)).toBeVisible();
      await expect(panel(page)).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
      await page.waitForTimeout(300);
      const frames: Frame[] = [];
      const snap = async (label: string) => { expect(await noHScroll(page)).toBe(true); await frame(page, theme, label, frames); };

      // 1 rows: icons only, names, tags
      const res = page.getByTestId('turn-resources');
      await expect(res.getByTestId('resource-row')).toHaveCount(4);
      await res.scrollIntoViewIfNeeded();
      await page.getByTestId('turn-body').evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await expect(res.getByTestId('row-popout').first()).toHaveAttribute('aria-label', /^Open .+ in a new tab$/);
      for (const b of await res.locator('.pf-rrow-btns button, .pf-rrow-btns a').all()) {
        expect(((await b.getAttribute('title')) || '').length).toBeGreaterThan(3);
        if (vp.size.width > 600) expect((await b.boundingBox())!.width).toBeGreaterThanOrEqual(28);
      }
      await snap('1 rows');

      // 2 versions expanded (newest first, per-version actions, diff only on the older one)
      await res.getByTestId('row-versions-toggle').first().click();
      const versions = res.getByTestId('resource-versions').first();
      await expect(versions.getByTestId('resource-row')).toHaveCount(2);
      await expect(versions.getByTestId('row-diff')).toHaveCount(1);
      await snap('2 versions');

      // 3 two-click delete armed (nothing is deleted until the second click; Esc cancels)
      const del = res.getByTestId('row-delete').first();
      await del.click();
      await expect(del).toContainText('Delete?');
      await snap('3 delete armed');
      await page.keyboard.press('Escape');
      await expect(del).not.toContainText('Delete?');
      await expect(panel(page)).toBeVisible();

      // 4 viewer on the older version: "Viewing v1 of 2" + Back to latest; Esc order viewer -> panel
      await versions.getByTestId('row-open').last().click();
      await expect(page.getByTestId('viewer-version')).toContainText('Viewing v1 of 2');
      await page.waitForTimeout(300);
      await snap('4 viewer v1 of 2');
      await page.getByTestId('viewer-back-latest').click();
      await expect(page.getByTestId('viewer-version')).toContainText('Viewing v2 of 2');
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('resource-fullview')).toHaveCount(0);
      await expect(panel(page)).toBeVisible();

      // 5 diff popup of the older version against the latest: counts, both times, Esc closes only the popup
      await versions.getByTestId('row-diff').click();
      const popup = page.locator('.diff-full-view-overlay');
      await expect(popup).toBeVisible();
      await expect(popup.getByTestId('diff-stamps')).toContainText('→');
      await expect(popup.locator('.diff-meta')).toContainText('+');
      await page.waitForTimeout(300);
      await snap('5 diff popup');
      if (theme === 'light' && vp.name === '1440x900') {
        const [tab] = await Promise.all([context.waitForEvent('page'), popup.getByTestId('diff-popout').click()]);
        await tab.waitForLoadState();
        await expect(tab.getByTestId('diff-stats')).toBeVisible();
        await expect(tab.getByTestId('diff-stamps')).toContainText('→');
        await tab.close();
      }
      await page.keyboard.press('Escape');
      await expect(popup).toHaveCount(0);
      await expect(panel(page)).toBeVisible();

      // 6 links block: shared rows, copy + delete icons
      const links = page.getByTestId('turn-links');
      await expect(links.getByTestId('link-row')).toHaveCount(2);
      await links.scrollIntoViewIfNeeded();
      await page.getByTestId('turn-body').evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await snap('6 links');

      if (SHOTS_DIR) await sheet(browser, SHOTS_DIR, `2593-B__${theme}__${vp.name}`, `#2593 PR B: ${theme}, ${vp.name}`, frames, vp.size.width > 800 ? 2 : 3);
      await context.close();
    });
  }
}

test('delete: two clicks remove the version through the API and the row disappears', async ({ browser }) => {
  deleted.length = 0;
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await routes(context);
  let called = '';
  await page.route('**/api/sessions/*/resources/r3', async (route) => {
    if (route.request().method() === 'DELETE') { called = route.request().url(); deleted.push('r3'); return route.fulfill({ json: { status: 'ok' } }); }
    return route.fallback();
  });
  await page.goto('/#/portfolio');
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await page.evaluate((id) => { location.hash = `/portfolio?panel=${id}`; }, sid);
  await expect(panel(page).getByTestId('resource-row')).toHaveCount(4);
  const row = panel(page).getByTestId('resource-row').filter({ hasText: 'Latency over 7 days' });
  await row.getByTestId('row-delete').click();
  expect(called).toBe('');
  await row.getByTestId('row-delete').click();
  await expect(panel(page).getByTestId('resource-row')).toHaveCount(3);
  expect(called).toContain('/resources/r3');
  await context.close();
});
