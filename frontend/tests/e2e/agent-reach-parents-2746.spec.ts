import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, deleteAllProjects } from '../helpers/api';
import { applyThemeOnLoad, currentTheme, type Theme } from './helpers/contrast';

/**
 * Issue #2746: parents in other projects. Real Backend (mock SDK); sessions are not started.
 *   E2E_SHOTS_DIR  write single-state frames (light and dark, 1440x900 and 390x844)
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [
  { name: '1440x900', size: { width: 1440, height: 900 } },
  { name: '390x844', size: { width: 390, height: 844 } },
];
const THEME_SET: readonly Theme[] = SHOTS_DIR ? ['light', 'dark'] : ['light'];
const VP_SET = SHOTS_DIR ? VIEWPORTS : [VIEWPORTS[0]];

const ids: Record<string, string> = {};
const projects: Record<string, string> = {};

async function makeSession(name: string, project: string): Promise<string> {
  const api = await getApi();
  const res = await api.post('/api/sessions', { data: { project_id: projects[project], name, working_directory: '/tmp/e2e' } });
  expect(res.ok(), await res.text()).toBe(true);
  const id = (await res.json()).session_id as string;
  ids[`${project}/${name}`] = id;
  return id;
}
async function setParent(child: string, parent: string | null) {
  const api = await getApi();
  const project = (await (await api.get(`/api/sessions/${ids[child]}`)).json()).session.project_id;
  const res = await api.post(`/api/legions/${project}/minions/${ids[child]}/reparent`, { data: { new_parent_id: parent ? ids[parent] : null } });
  expect(res.ok(), await res.text()).toBe(true);
}
const session = async (key: string) => (await (await (await getApi()).get(`/api/sessions/${ids[key]}`)).json()).session;

async function seed() {
  const api = await getApi();
  await deleteAllProjects(api);
  for (const name of ['Ops', 'Alerts', 'Reviews']) projects[name] = await createProject(api, name);
  await makeSession('Triage', 'Ops');
  await makeSession('Overseer', 'Alerts');
  await makeSession('Overseer', 'Reviews');
  await makeSession('Ticket 1', 'Alerts');
  await makeSession('Ticket 2', 'Alerts');
  await setParent('Alerts/Ticket 1', 'Alerts/Overseer');
  await setParent('Alerts/Ticket 2', 'Alerts/Overseer');
}
test.beforeAll(seed);

async function open(browser: Browser, theme: Theme, viewport: { width: number; height: number }, hash: string) {
  const context = await browser.newContext({ viewport });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await page.goto(`/#${hash}`);
  return { context, page };
}
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
async function shot(page: Page, theme: Theme, vp: string, state: string) {
  expect(await currentTheme(page)).toBe(theme);
  expect(await noHScroll(page)).toBe(true);
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, `${theme}__${vp}__${state}.png`) });
}
const rowOf = (page: Page, id: string) => page.locator(`[data-testid=portfolio-session-row][data-session-id="${id}"], [data-session-id="${id}"]`).first();

async function openManage(page: Page, key: string) {
  const row = rowOf(page, ids[key]);
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.getByTestId('portfolio-menu-button').click();
  await page.getByTestId('portfolio-menu-item-manage').click();
  const modal = page.locator('.modal.show');
  await expect(modal).toBeVisible();
  return modal;
}

test('the owner sets, changes and clears a parent in another project through the picker', async ({ browser }) => {
  await seed();
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size, '/portfolio');
  let modal = await openManage(page, 'Alerts/Overseer');
  await modal.getByText('Move to new parent…').click();
  const picker = modal.getByTestId('parent-picker');
  await expect(picker).toBeVisible();
  // every project is listed, the own one first; refused entries stay visible with their reason
  await expect(picker.getByTestId(`parent-project-${projects['Ops']}`)).toBeVisible();
  await expect(picker.getByTestId(`parent-project-${projects['Reviews']}`)).toBeVisible();
  await expect(picker.getByTestId(`parent-option-${ids['Alerts/Ticket 1']}`)).toHaveAttribute('aria-disabled', 'true');
  await expect(picker.getByTestId(`parent-option-${ids['Alerts/Ticket 1']}`)).toContainText('close a loop');
  await picker.getByTestId(`parent-option-${ids['Ops/Triage']}`).click();
  await modal.getByRole("button", { name: "Confirm Move" }).last().click();
  await expect.poll(async () => (await session('Alerts/Overseer')).parent_overseer_id).toBe(ids['Ops/Triage']);
  await expect(page.locator('.modal.show')).toHaveCount(0);
  // clear it again
  modal = await openManage(page, 'Alerts/Overseer');
  await modal.getByText('Move to new parent…').click();
  await modal.getByTestId('parent-option-none').click();
  await modal.getByRole("button", { name: "Confirm Move" }).last().click();
  await expect.poll(async () => (await session('Alerts/Overseer')).parent_overseer_id).toBeNull();
  await context.close();
});

test('the Portfolio keeps the session a top-level row with a Parent label that opens the parent, and the parent names its children', async ({ browser }) => {
  await seed();
  await setParent('Alerts/Overseer', 'Ops/Triage');
  await setParent('Reviews/Overseer', 'Ops/Triage');
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size, '/portfolio');
  const child = rowOf(page, ids['Alerts/Overseer']);
  await expect(child.getByTestId('portfolio-cross-parent')).toContainText('Parent: ops/triage', { timeout: 20_000 });
  const parent = rowOf(page, ids['Ops/Triage']);
  await expect(parent.getByTestId('portfolio-cross-children')).toContainText('2 in other projects');
  await expect(parent.getByTestId('portfolio-cross-children')).toContainText('alerts/overseer');
  await child.getByTestId('portfolio-cross-parent').click();
  await expect(page.getByTestId('turn-panel')).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`panel=${ids['Ops/Triage']}`));
  await context.close();
});

test('the delete dialog names the children of other projects and deleting the parent keeps them', async ({ browser }) => {
  await seed();
  await setParent('Alerts/Overseer', 'Ops/Triage');
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size, '/portfolio');
  const modal = await openManage(page, 'Ops/Triage');
  await modal.getByText('Delete Session').first().click();
  const note = modal.getByTestId('cross-project-children');
  await expect(note).toBeVisible();
  await expect(note).toContainText('Overseer');
  await expect(note).toContainText('Alerts');
  await expect(note).toContainText('top-level');
  await context.close();
  const api = await getApi();
  expect((await api.delete(`/api/sessions/${ids['Ops/Triage']}`)).ok()).toBe(true);
  expect((await session('Alerts/Overseer')).parent_overseer_id).toBeNull();
  expect((await session('Alerts/Ticket 1')).parent_overseer_id).toBe(ids['Alerts/Overseer']);  // own-project children untouched
});

test('the guide explains the setup and creates the example templates only on request', async ({ browser }) => {
  const api = await getApi();
  for (const t of (await (await api.get('/api/templates')).json()).templates ?? []) {
    if (String(t.name).endsWith('(example)')) await api.delete(`/api/templates/${t.template_id}`);
  }
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size, '/settings/reach-guide');
  await expect(page.getByTestId('reach-guide')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('reach-guide-table')).toContainText('Global tree');
  expect(((await (await api.get('/api/templates')).json()).templates as any[]).some((t) => String(t.name).endsWith('(example)'))).toBe(false);
  await page.getByTestId('reach-guide-create').click();
  await expect(page.getByTestId('reach-guide-result')).toContainText('Triage (example)');
  await page.getByTestId('reach-guide-create').click();
  await expect(page.getByTestId('reach-guide-result')).toContainText('Already there');
  await context.close();
  for (const t of (await (await api.get('/api/templates')).json()).templates ?? []) {
    if (String(t.name).endsWith('(example)')) await api.delete(`/api/templates/${t.template_id}`);
  }
});

test('360 px: the Portfolio row label and the guide do not scroll sideways', async ({ browser }) => {
  await seed();
  await setParent('Alerts/Overseer', 'Ops/Triage');
  const { context, page } = await open(browser, 'light', { width: 360, height: 740 }, '/portfolio');
  await expect(rowOf(page, ids['Alerts/Overseer']).getByTestId('portfolio-cross-parent')).toBeVisible({ timeout: 20_000 });
  expect(await noHScroll(page)).toBe(true);
  await page.goto('/#/settings/reach-guide');
  await expect(page.getByTestId('reach-guide')).toBeVisible();
  expect(await noHScroll(page)).toBe(true);
  await context.close();
});

for (const theme of THEME_SET) {
  for (const vp of VP_SET) {
    test(`frames: ${theme} ${vp.name}`, async ({ browser }) => {
      await seed();
      await setParent('Alerts/Overseer', 'Ops/Triage');
      await setParent('Reviews/Overseer', 'Ops/Triage');
      // 1. the Portfolio: the label on the child, the parent's cross-project children
      const pf = await open(browser, theme, vp.size, '/portfolio');
      await expect(rowOf(pf.page, ids['Alerts/Overseer']).getByTestId('portfolio-cross-parent')).toBeVisible({ timeout: 20_000 });
      await pf.page.waitForTimeout(400);
      await shot(pf.page, theme, vp.name, '01-portfolio-parent-label-and-children');
      // 2. the parent picker
      const m = await openManage(pf.page, 'Reviews/Overseer');
      await m.getByText('Move to new parent…').click();
      await expect(m.getByTestId('parent-picker')).toBeVisible();
      await pf.page.waitForTimeout(300);
      await shot(pf.page, theme, vp.name, '02-parent-picker');
      await pf.page.locator('.modal.show .btn-close').click();
      await expect(pf.page.locator('.modal.show')).toHaveCount(0);
      // 3. the delete dialog naming the children in other projects
      const d = await openManage(pf.page, 'Ops/Triage');
      await d.getByText('Delete Session').first().click();
      await expect(d.getByTestId('cross-project-children')).toBeVisible();
      await pf.page.waitForTimeout(300);
      await shot(pf.page, theme, vp.name, '03-delete-dialog-cross-project-children');
      await pf.context.close();
      // 4. the help page
      const g = await open(browser, theme, vp.size, '/settings/reach-guide');
      await expect(g.page.getByTestId('reach-guide')).toBeVisible({ timeout: 20_000 });
      await g.page.waitForTimeout(300);
      await shot(g.page, theme, vp.name, '04-help-page');
      await g.context.close();
    });
  }
}
