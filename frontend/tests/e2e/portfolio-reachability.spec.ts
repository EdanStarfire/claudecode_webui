import { test, expect, type Page } from '@playwright/test';
import { getApi, createProject, createSession, startSession, deleteAllProjects, deleteAllGlobalGroups } from '../helpers/api';
import { applyThemeOnLoad } from './helpers/contrast';

/**
 * Issue #2487 (Portfolio P14, PR-6): spec section 3 reachability. Every control of the project overview page
 * has a home on the Portfolio page; this asserts the mapped control exists AND is operable, on desktop and at
 * 360 px. The table in portfolio_proposal/portfolio-p14-acceptance-report.md names the row each test covers
 * (R1..R14). Controls the Portfolio does not have are listed there as gaps with issue numbers, not asserted here.
 * State: the real Backend (mock SDK); GET /api/sessions is rewritten in the browser for the parent link, role,
 * unread state and last message (same pattern as portfolio-view-options.spec.ts).
 */
const SIZES = [
  { name: 'desktop 1440', size: { width: 1440, height: 900 }, phone: false },
  { name: 'phone 360', size: { width: 360, height: 740 }, phone: true },
];
const H = 3600_000;
const iso = (agoMs: number) => new Date(Date.now() - agoMs).toISOString();
const MESSAGE = 'Reachability check: the last message of the lead';
const ids: Record<string, string> = {};
let api: Awaited<ReturnType<typeof getApi>>;

const OVERRIDES: Record<string, (s: any) => any> = {
  'lead-planner': (s) => ({ ...s, state: 'active', is_processing: false, role: 'planner', latest_message: MESSAGE, last_activity_at: iso(2 * H), finished_turn_count: 1, read_up_to: 1, last_completion_at: iso(2 * H), last_viewed_at: iso(H) }),
  'kid-running': (s) => ({ ...s, parent_overseer_id: ids.lead, state: 'active', is_processing: true }),
  'solo-unread': (s) => ({ ...s, state: 'active', is_processing: false, last_completion_at: iso(H), last_viewed_at: iso(5 * H), last_activity_at: iso(H), finished_turn_count: 2, read_up_to: 1 }),
  'solo-stopped': (s) => ({ ...s, state: 'terminated', last_activity_at: iso(30 * H) }),
};

test.beforeAll(async () => {
  api = await getApi();
  await deleteAllProjects(api);
  await deleteAllGlobalGroups(api);
  ids.project = await createProject(api, 'Reach Project');
  ids.lead = await createSession(api, ids.project, 'lead-planner');
  ids.kid = await createSession(api, ids.project, 'kid-running');
  ids.unread = await createSession(api, ids.project, 'solo-unread');
  ids.stopped = await createSession(api, ids.project, 'solo-stopped');
  ids.live = await createSession(api, ids.project, 'single_turn');
  await startSession(api, ids.live);
  ids.group = (await (await api.post('/api/global-groups', { data: { name: 'Next' } })).json()).group.group_id;
  await api.put('/api/global-groups/members', { data: { session_ids: [ids.lead], group_id: ids.group } });
});

async function open(browser: any, size: { width: number; height: number }) {
  const context = await browser.newContext({ viewport: size });
  await applyThemeOnLoad(context, 'light');
  const page: Page = await context.newPage();
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any) => (OVERRIDES[s.name] ? OVERRIDES[s.name](s) : s));
    await route.fulfill({ response: res, json: body });
  });
  await page.goto(`/#/portfolio?project=${ids.project}`);
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  // issue #2612: phones (< 768 px) have no state chips in the bar
  if (size.width < 768) await expect(page.getByTestId('portfolio-bar-all')).toBeVisible({ timeout: 20_000 });
  else await expect(page.getByTestId('portfolio-count-processing')).toBeVisible({ timeout: 20_000 });
  return { context, page };
}

const sess = (p: Page, id: string) => p.locator(`[data-testid=portfolio-session-row][data-session-id="${id}"]`);
const sessionRows = (p: Page) => p.locator('[data-testid=portfolio-session-row]');
const menuBtn = (row: ReturnType<typeof sess>) => row.getByTestId('portfolio-menu-button');
const item = (p: Page, key: string) => p.getByTestId(`portfolio-menu-item-${key}`);
const projRow = (p: Page) => p.locator(`[data-testid=portfolio-group-row][data-project-id="${ids.project}"]`);
const openPanel = async (p: Page) => {
  if ((await p.getByTestId('portfolio-options-button').getAttribute('aria-expanded')) !== 'true') await p.getByTestId('portfolio-options-button').click();
  await expect(p.getByTestId('portfolio-options-panel')).toBeVisible();
};
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

// issue #2612: the compact phone panel has selects (group, sort) and segment buttons (density) instead of radios, and no Clear all
const pickView = async (p: Page, name: string, key: string) => {
  const sel = p.getByTestId(`portfolio-view-${name}-select`);
  if (await sel.count()) { await sel.selectOption(key); return; }
  const el = p.getByTestId(`portfolio-view-${name}-${key}`);
  if (await el.evaluate((n) => n.tagName === 'BUTTON')) await el.click(); else await el.check({ force: true });
};
const clearAll = async (p: Page) => {
  if (await p.getByTestId('portfolio-clear-all').count()) await p.getByTestId('portfolio-clear-all').click();
  else { if (await p.getByTestId('portfolio-status-clear').count()) await p.getByTestId('portfolio-status-clear').click(); if (await p.getByTestId('portfolio-search-clear').count()) await p.getByTestId('portfolio-search-clear').click(); }
};

for (const vp of SIZES) {
  const phone = vp.size.width < 768;
  test.describe(`Portfolio reachability of the overview controls (${vp.name})`, () => {
    test('R1 status counts and R7 status filters: bar counts filter and restore, the panel lists all six plus All', async ({ browser }) => {
      const { context, page } = await open(browser, vp.size);
      if (phone) {
        // issue #2612: no chip per state in the bar; the panel pill selects, the bar's chip clears
        await expect(page.getByTestId('portfolio-status-counts')).toHaveCount(0);
        await openPanel(page);
        await page.getByTestId('portfolio-status-unread').click();
        await page.getByTestId('portfolio-options-button').click();
        await expect(page.getByTestId('portfolio-bar-status-chip')).toBeVisible();
      } else {
        for (const k of ['processing', 'paused', 'error', 'unread', 'idle', 'quiet', 'stopped']) await expect(page.getByTestId(`portfolio-count-${k}`)).toBeVisible();
        await page.getByTestId('portfolio-count-unread').click();
      }
      await expect(sessionRows(page)).toHaveCount(1);
      await expect(sess(page, ids.unread)).toBeVisible();
      if (phone) await page.getByTestId('portfolio-bar-status-chip').click();
      else await page.getByTestId('portfolio-count-unread').click();
      await expect(sessionRows(page)).toHaveCount(5);
      await openPanel(page);
      if (!phone) await expect(page.getByTestId('portfolio-status-all')).toBeVisible();
      for (const k of ['processing', 'paused', 'error', 'unread', 'quiet', 'stopped']) await expect(page.getByTestId(`portfolio-status-${k}`)).toBeVisible();
      await page.getByTestId('portfolio-status-stopped').click();
      await expect(sessionRows(page)).toHaveCount(1);
      await expect(sess(page, ids.stopped)).toBeVisible();
      await clearAll(page);
      await expect(sessionRows(page)).toHaveCount(5);
      expect(await noHScroll(page)).toBe(true);
      await context.close();
    });

    test('R2 hierarchy, R3 flat and R4 density: carets nest and collapse, Collapse all / search go flat, Compact shrinks rows', async ({ browser }) => {
      const { context, page } = await open(browser, vp.size);
      await expect(sess(page, ids.kid)).toBeVisible();
      await expect(sess(page, ids.lead).getByTestId('portfolio-caret')).toBeVisible();
      await sess(page, ids.lead).getByTestId('portfolio-caret').click();
      await expect(sess(page, ids.kid)).toHaveCount(0);
      await sess(page, ids.lead).getByTestId('portfolio-caret').click();
      await expect(sess(page, ids.kid)).toBeVisible();
      // Collapse all / Expand all
      await openPanel(page);
      await page.getByTestId('portfolio-collapse-all').click();
      await expect(sessionRows(page)).toHaveCount(0);
      await page.getByTestId('portfolio-expand-all').click();
      await expect(sessionRows(page)).toHaveCount(5);
      // search makes the list flat: no carets
      await page.getByTestId('portfolio-search-input').fill('kid');
      await expect(sessionRows(page)).toHaveCount(1);
      await expect(sessionRows(page).getByTestId('portfolio-caret')).toHaveCount(0);
      await clearAll(page);
      // density
      const h = async () => (await sess(page, ids.unread).boundingBox())!.height;
      const normal = await h();
      await pickView(page, 'density', 'compact');
      await expect.poll(h).toBeLessThan(normal);
      await pickView(page, 'density', 'normal');
      await expect.poll(h).toBe(normal);
      await context.close();
    });

    test('R5 sort and R6 group: the four sorts and four groupings are selectable and change the list', async ({ browser }) => {
      const { context, page } = await open(browser, vp.size);
      await openPanel(page);
      if (phone) {
        // issue #2612: Group and Sort are selects on phones; every option is in the list
        const sortOpts = await page.getByTestId('portfolio-view-sort-select').locator('option').evaluateAll((o) => o.map((x) => (x as HTMLOptionElement).value));
        expect(sortOpts).toEqual(expect.arrayContaining(['created', 'name', 'activity', 'quiet']));
        const groupOpts = await page.getByTestId('portfolio-view-group-select').locator('option').evaluateAll((o) => o.map((x) => (x as HTMLOptionElement).value));
        expect(groupOpts).toEqual(expect.arrayContaining(['project', 'status', 'global', 'none']));
      } else {
        for (const k of ['created', 'name', 'activity', 'quiet']) await expect(page.getByTestId(`portfolio-view-sort-${k}`)).toBeVisible();
        for (const k of ['project', 'status', 'global', 'none']) await expect(page.getByTestId(`portfolio-view-group-${k}`)).toBeVisible();
      }
      await pickView(page, 'sort', 'name');
      if (!phone) await expect(page.getByTestId('portfolio-view-sort-name')).toBeChecked();
      await pickView(page, 'group', 'global');
      await expect(page.locator('[data-testid=portfolio-group-row] .pf-group-name')).toContainText([/Next/, /No global group/]);
      await pickView(page, 'group', 'status');
      await expect(page.locator('[data-testid=portfolio-group-row] .pf-group-name').first()).toBeVisible();
      await pickView(page, 'group', 'none');
      await expect(page.locator('[data-testid=portfolio-group-row]')).toHaveCount(0);
      await pickView(page, 'group', 'project');
      await expect(projRow(page)).toBeVisible();
      await context.close();
    });

    test('R7 search by name and role: the box filters and Clear restores', async ({ browser }) => {
      const { context, page } = await open(browser, vp.size);
      await openPanel(page);
      await page.getByTestId('portfolio-search-input').fill('planner');
      await expect(sessionRows(page)).toHaveCount(1);
      await expect(sess(page, ids.lead)).toBeVisible();
      await page.getByTestId('portfolio-search-clear').click();
      await expect(sessionRows(page)).toHaveCount(5);
      await context.close();
    });

    test('R7 filter by global group: the panel lists the groups plus No global group, filters and Clear restores', async ({ browser }) => {
      const { context, page } = await open(browser, vp.size);
      await openPanel(page);
      await expect(page.getByTestId('portfolio-options-global-filter')).toBeVisible();
      await expect(page.getByTestId('portfolio-options-groups')).toHaveCount(0); // project groups are retired
      await page.getByTestId(`portfolio-global-filter-gg:${ids.group}`).click();
      await expect(sessionRows(page)).toHaveCount(1);
      await expect(sess(page, ids.lead)).toBeVisible();
      await page.getByTestId('portfolio-global-filter-gg:none').click();
      await expect(sessionRows(page)).toHaveCount(5);
      await page.getByTestId(`portfolio-global-filter-gg:${ids.group}`).click();
      await expect(sessionRows(page)).toHaveCount(4);
      await page.getByTestId('portfolio-global-groups-clear').click();
      await expect(sessionRows(page)).toHaveCount(5);
      expect(await noHScroll(page)).toBe(true);
      await context.close();
    });

    test('R8 select via the status dot replaced by Select mode: row menu, panel action and project menu all enter it', async ({ browser }) => {
      const { context, page } = await open(browser, vp.size);
      await menuBtn(sess(page, ids.unread)).click();
      await item(page, 'select').click();
      await expect(page.getByTestId('portfolio-selection-bar')).toBeVisible();
      await expect(page.getByTestId('portfolio-row-check').first()).toBeVisible();
      await page.getByTestId('portfolio-selection-done').click();
      await expect(page.getByTestId('portfolio-selection-bar')).toBeHidden();
      await openPanel(page);
      await page.getByTestId('portfolio-action-select').click();
      await expect(page.getByTestId('portfolio-selection-bar')).toBeVisible();
      await page.getByTestId('portfolio-selection-done').click();
      await menuBtn(projRow(page)).click();
      await item(page, 'select-all').click();
      await expect(page.getByTestId('portfolio-selection-bar')).toBeVisible();
      await expect(page.getByTestId('portfolio-selection-count')).toContainText('5 selected');
      await page.getByTestId('portfolio-selection-done').click();
      await context.close();
    });

    test('R9 Stop All and Resume Sessions: project menu and panel carry both, each opens a confirmation that Cancel dismisses', async ({ browser }) => {
      const { context, page } = await open(browser, vp.size);
      await menuBtn(projRow(page)).click();
      await expect(item(page, 'resume')).toBeVisible();
      await expect(item(page, 'stop-all')).toBeEnabled();
      await item(page, 'stop-all').click();
      await expect(page.getByTestId('portfolio-confirm')).toBeVisible();
      await page.getByTestId('portfolio-confirm-cancel').click();
      await expect(page.getByTestId('portfolio-confirm')).toHaveCount(0);
      await openPanel(page);
      await expect(page.getByTestId('portfolio-action-resume')).toBeVisible();
      await expect(page.getByTestId('portfolio-action-stop-all')).toBeVisible();
      // nothing is stopped by the owner here, so Resume is disabled with its reason; the batch fields are
      // exercised for real in portfolio-actions.spec.ts ("Resume in batches")
      await expect(page.getByTestId('portfolio-action-resume')).toBeDisabled();
      await expect(page.getByTestId('portfolio-action-resume')).toHaveAttribute('title', 'Nothing to resume');
      await page.getByTestId('portfolio-action-stop-all').click();
      await expect(page.getByTestId('portfolio-confirm')).toBeVisible();
      await page.getByTestId('portfolio-confirm-cancel').click();
      await context.close();
    });

    test('R10 Edit project and Add Minion: project menu and panel open the project editor / the new session form', async ({ browser }) => {
      const { context, page } = await open(browser, vp.size);
      await menuBtn(projRow(page)).click();
      await expect(item(page, 'edit-project')).toBeVisible();
      await item(page, 'edit-project').click();
      await expect(page.locator('.modal.show')).toBeVisible();
      await page.locator('.modal.show').getByRole('button', { name: 'Cancel' }).click();
      await expect(page.locator('.modal.show')).toHaveCount(0);
      await openPanel(page);
      await expect(page.getByTestId('portfolio-action-edit-project')).toBeVisible();
      await page.getByTestId('portfolio-action-new-session').click();
      await expect(page).toHaveURL(/settings\/session\/__new__\/general\?project_id=/);
      await context.close();
    });

    test('R11 session menu: every overview item has an entry; Edit and Manage open, Show last turn opens the panel', async ({ browser }) => {
      const { context, page } = await open(browser, vp.size);
      await menuBtn(sess(page, ids.stopped)).click();
      for (const k of ['open', 'show-turn', 'select', 'start', 'edit', 'manage', 'new-from-config', 'gmove:' + ids.group]) await expect(item(page, k)).toBeVisible();
      await page.keyboard.press('Escape');
      await menuBtn(sess(page, ids.unread)).click();
      await expect(item(page, 'mark-read')).toBeVisible();
      await page.keyboard.press('Escape');
      await menuBtn(sess(page, ids.lead)).click();
      await expect(item(page, 'mark-unread')).toBeVisible();
      await expect(item(page, 'stop')).toBeVisible();
      await expect(item(page, 'select-subtree')).toBeVisible();
      await item(page, 'show-turn').click();
      await expect(page.getByTestId('turn-panel')).toBeVisible();
      await page.getByTestId('turn-close').click();
      await menuBtn(sess(page, ids.stopped)).click();
      await item(page, 'edit').click();
      await expect(page).toHaveURL(new RegExp(`settings/session/${ids.stopped}/general`));
      await context.close();
    });

    test('R12 Manage dialog: the same dialog as the overview (Reset, Move to new parent, Delete; history / archive deletes when present)', async ({ browser }) => {
      const { context, page } = await open(browser, vp.size);
      await menuBtn(sess(page, ids.stopped)).click();
      await item(page, 'manage').click();
      const modal = page.locator('.modal.show');
      await expect(modal).toBeVisible();
      for (const t of [/Reset Session/, /Move to new parent/, /Delete Session/]) await expect(modal).toContainText(t);
      // Knowledge Management (Delete History / Delete Archives) appears only when the session has history / archives (same rule as the overview)
      await modal.getByRole('button', { name: 'Cancel' }).click();
      await expect(page.locator('.modal.show')).toHaveCount(0);
      await context.close();
    });

    test('R13 last-message snippet: the row carries the last message as its tooltip', async ({ browser }) => {
      const { context, page } = await open(browser, vp.size);
      await expect(sess(page, ids.lead)).toHaveAttribute('title', MESSAGE);
      await context.close();
    });

    test('R14 configuration card: the project path sits on the group row (desktop); phones reach it through Edit project', async ({ browser }) => {
      const { context, page } = await open(browser, vp.size);
      if (!vp.phone) {
        await expect(projRow(page).locator('.pf-group-cwd')).toBeVisible();
        await expect(projRow(page).locator('.pf-group-cwd')).not.toBeEmpty();
      } else {
        await expect(projRow(page).locator('.pf-group-cwd')).toBeHidden();
      }
      await menuBtn(projRow(page)).click();
      await item(page, 'edit-project').click();
      await expect(page.locator('.modal.show')).toBeVisible();
      await context.close();
    });
  });
}
