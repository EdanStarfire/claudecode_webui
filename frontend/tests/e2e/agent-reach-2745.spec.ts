import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, deleteAllProjects } from '../helpers/api';
import { applyThemeOnLoad, currentTheme, type Theme } from './helpers/contrast';

/**
 * Issue #2745: agent reach. Real Backend (mock SDK): the settings, the stored values, the result list and the
 * project setting are all real. Sessions are not started; only their settings matter here.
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

async function makeSession(name: string, project: string, config: Record<string, unknown> = {}): Promise<string> {
  const api = await getApi();
  const res = await api.post('/api/sessions', {
    data: { project_id: projects[project], name, working_directory: '/tmp/e2e', ...config },
  });
  expect(res.ok(), await res.text()).toBe(true);
  const id = (await res.json()).session_id as string;
  ids[`${project}/${name}`] = id;
  return id;
}

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  for (const name of ['Ops', 'Alerts', 'Reviews']) projects[name] = await createProject(api, name);
  await makeSession('Triage', 'Ops', { reach: 'global' });
  await makeSession('Helper', 'Ops');
  await makeSession('Overseer', 'Alerts');
  await makeSession('Overseer', 'Reviews', { reachable_by: 'own_project_tree' });
});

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
const reachUrl = (key: string) => `/settings/session/${ids[key]}/reach`;
const config = async (key: string) => (await (await (await getApi()).get(`/api/sessions/${ids[key]}`)).json()).session?.config ?? {};

test('the session editor shows both settings with one line per option and the prompt-injection warning', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size, reachUrl('Ops/Helper'));
  const radios = page.getByRole('radiogroup');
  await expect(radios).toHaveCount(2, { timeout: 20_000 });
  await expect(page.locator('.settings-section').getByTestId('option-project_tree')).toBeChecked();
  await expect(page.locator('.settings-section').getByTestId('option-anyone')).toBeChecked();
  await expect(page.getByText('Prompt injection:')).toBeVisible();
  await expect(page.getByText('tickets, mail or web pages')).toBeVisible();
  await expect(page.getByText('Equals Project tree for now')).toBeVisible();
  for (const v of ['project_tree', 'project', 'global_tree', 'global', 'selected', 'anyone', 'own_tree', 'own_project_tree', 'nobody']) {
    await expect(page.locator('.settings-section').getByTestId(`option-${v}`)).toBeVisible();
  }
  // Include siblings shows for tree options, not for Project and Global
  const siblings = page.locator('.field-label-text', { hasText: /^Include siblings$/ });
  await expect(siblings).toHaveCount(1);
  await page.locator('.settings-section').getByTestId('option-global').check();
  await expect(siblings).toHaveCount(0);
  await context.close();
});

test('Reach is chosen and stored, Selected has a picker, and the result list follows', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size, reachUrl('Ops/Helper'));
  await expect(page.locator('.settings-section').getByTestId('option-selected')).toBeVisible({ timeout: 20_000 });
  await page.locator('.settings-section').getByTestId('option-selected').check();
  const picker = page.getByTestId('reach-picker');
  await expect(picker).toBeVisible();
  await picker.getByTestId('add-sessions').selectOption(ids['Alerts/Overseer']);
  await picker.getByTestId('add-projects').selectOption(projects['Reviews']);
  await expect(picker).toContainText('alerts/overseer');
  await expect(picker).toContainText('Reviews');
  await page.getByRole('button', { name: 'Save' }).first().click();
  await expect.poll(async () => (await config('Ops/Helper')).reach).toBe('selected');
  expect((await config('Ops/Helper')).reach_selected).toEqual({
    sessions: [ids['Alerts/Overseer']], projects: [projects['Reviews']], global_groups: [],
  });
  const can = page.getByTestId('reach-can-message');
  await expect(can).toContainText('alerts/overseer');
  await expect(can).not.toContainText('reviews/overseer');  // its project is chosen, but that agent allows Own project tree only
  await context.close();
});

test('the result list names who can message the session and who it can message', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size, reachUrl('Ops/Triage'));
  const can = page.getByTestId('reach-can-message');
  await expect(can).toBeVisible({ timeout: 20_000 });
  await expect(can).toContainText('alerts/overseer');
  await expect(can).not.toContainText('reviews/overseer');  // protected: Own project tree only
  await expect(can).toContainText('Helper');
  await expect(page.getByTestId('reach-messaged-by')).toContainText('Can be messaged by');
  await context.close();
});

test('a bad value is refused by the Backend and stored values survive a reload', async ({ browser }) => {
  const api = await getApi();
  const res = await api.patch(`/api/sessions/${ids['Ops/Helper']}`, { data: { config: { reach: 'everything' } } });
  expect(res.status()).toBe(422);
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size, reachUrl('Ops/Helper'));
  await expect(page.locator('.settings-section').getByTestId('option-selected')).toBeChecked({ timeout: 20_000 });
  await context.close();
});

test('keyboard: the options are a radio group that arrow keys move through', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size, reachUrl('Ops/Triage'));
  await expect(page.locator('.settings-section').getByTestId('option-global')).toBeChecked({ timeout: 20_000 });
  await page.locator('.settings-section').getByTestId('option-global').focus();
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('.settings-section').getByTestId('option-selected')).toBeChecked();
  await page.keyboard.press('ArrowUp');
  await expect(page.locator('.settings-section').getByTestId('option-global')).toBeChecked();
  await context.close();
});

test('the project settings carry Reachable by and store it', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size, '/portfolio');
  const row = page.locator(`[data-testid=portfolio-group-row][data-project-id="${projects['Reviews']}"]`);
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.getByTestId('portfolio-menu-button').click();
  await page.getByTestId('portfolio-menu-item-edit-project').click();
  const modal = page.locator('.modal.show');
  const block = modal.getByTestId('project-reachable-by');
  await expect(block).toBeVisible();
  await expect(block.getByTestId('option-anyone')).toBeChecked();
  await block.getByTestId('option-own_tree').check();
  await expect(modal.getByTestId('project-reachable-by-siblings')).toBeVisible();
  await modal.getByRole('button', { name: 'Save Changes' }).click();
  await expect(page.locator('.modal.show')).toHaveCount(0);
  const api = await getApi();
  const project = (await (await api.get('/api/projects')).json()).projects.find((p: any) => p.project_id === projects['Reviews']);
  expect(project.reachable_by).toBe('own_tree');
  await context.close();
  await api.put(`/api/projects/${projects['Reviews']}`, { data: { reachable_by: '' } });
});

test('template and profile editors have the same two settings', async ({ browser }) => {
  const api = await getApi();
  for (const t of (await (await api.get('/api/templates')).json()).templates ?? []) {
    if (t.name === 'Reach template 2745') await api.delete(`/api/templates/${t.template_id}`);
  }
  for (const p of (await (await api.get('/api/profiles')).json()).profiles ?? []) {
    if (p.name === 'Reach profile 2745') await api.delete(`/api/profiles/${p.profile_id}`);
  }
  const tpl = await api.post('/api/templates', { data: { name: 'Reach template 2745', role: 'r', reach: 'project' } });
  expect(tpl.ok(), await tpl.text()).toBe(true);
  const tplId = (await tpl.json()).template_id ?? (await tpl.json()).template?.template_id;
  const prof = await api.post('/api/profiles', { data: { name: 'Reach profile 2745', area: 'reach', config: { reachable_by: 'nobody' } } });
  expect(prof.ok(), await prof.text()).toBe(true);
  const profId = (await prof.json()).profile_id ?? (await prof.json()).profile?.profile_id;
  const t = await open(browser, 'light', VIEWPORTS[0].size, `/settings/template/${tplId}/reach`);
  await expect(t.page.locator('.settings-section').getByTestId('option-project')).toBeChecked({ timeout: 20_000 });
  await expect(t.page.locator('.settings-section').getByTestId('option-nobody')).toBeVisible();
  await t.context.close();
  const p = await open(browser, 'light', VIEWPORTS[0].size, `/settings/profile/${profId}/reach`);
  await expect(p.page.locator('.settings-section').getByTestId('option-nobody')).toBeChecked({ timeout: 20_000 });
  await p.context.close();
  await api.delete(`/api/templates/${tplId}`);
  await api.delete(`/api/profiles/${profId}`);
});

test('360 px: no horizontal scroll and 44 px targets', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', { width: 360, height: 740 }, reachUrl('Ops/Triage'));
  await expect(page.getByTestId('reach-panel')).toBeVisible({ timeout: 20_000 });
  expect(await noHScroll(page)).toBe(true);
  for (const v of ['project_tree', 'selected', 'anyone', 'nobody']) {
    const box = await page.locator('.settings-section').getByTestId(`option-${v}`).locator('xpath=ancestor::label').boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
  }
  await page.locator('.settings-section').getByTestId('option-selected').check();
  const remove = page.getByTestId('add-sessions');
  expect((await remove.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await noHScroll(page)).toBe(true);
  await context.close();
});

for (const theme of THEME_SET) {
  for (const vp of VP_SET) {
    test(`frames: ${theme} ${vp.name}`, async ({ browser }) => {
      // 1. the two settings in the session editor (Selected with its picker)
      const api = await getApi();
      await api.patch(`/api/sessions/${ids['Ops/Triage']}`, {
        data: { config: { reach: 'selected', reach_selected: { sessions: [ids['Alerts/Overseer'], 'gone'], projects: [projects['Reviews']], global_groups: [] }, reachable_by: 'own_tree' } },
      });
      const editor = await open(browser, theme, vp.size, reachUrl('Ops/Triage'));
      await expect(editor.page.getByTestId('reach-picker')).toBeVisible({ timeout: 20_000 });
      await editor.page.waitForTimeout(400);
      await shot(editor.page, theme, vp.name, '01-session-editor-reach');
      await editor.page.locator('.settings-section').getByTestId('option-own_tree').scrollIntoViewIfNeeded();
      await editor.page.waitForTimeout(200);
      await shot(editor.page, theme, vp.name, '02-session-editor-reachable-by');
      // 2. the result list
      await editor.page.getByTestId('reach-panel').scrollIntoViewIfNeeded();
      await editor.page.waitForTimeout(300);
      await shot(editor.page, theme, vp.name, '03-who-can-reach-list');
      await editor.context.close();
      await api.patch(`/api/sessions/${ids['Ops/Triage']}`, { data: { config: { reach: 'global', reachable_by: 'anyone' } } });

      // 3. the project settings
      const proj = await open(browser, theme, vp.size, '/portfolio');
      const row = proj.page.locator(`[data-testid=portfolio-group-row][data-project-id="${projects['Reviews']}"]`);
      await expect(row).toBeVisible({ timeout: 20_000 });
      await row.getByTestId('portfolio-menu-button').click();
      await proj.page.getByTestId('portfolio-menu-item-edit-project').click();
      const modal = proj.page.locator('.modal.show');
      await expect(modal.getByTestId('project-reachable-by')).toBeVisible();
      await modal.getByTestId('project-reachable-by').scrollIntoViewIfNeeded();
      await proj.page.waitForTimeout(500);
      await shot(proj.page, theme, vp.name, '04-project-settings-reachable-by');
      await proj.context.close();
    });
  }
}
