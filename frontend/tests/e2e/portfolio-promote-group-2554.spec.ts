import { test, expect, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { getApi, createProject, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';

/**
 * Issue #2554: promote a project group to a global group from the Portfolio custom-group row menu. Real Backend (mock SDK);
 * data is created through the REST API, every action goes through the UI.
 *   E2E_SHOTS_DIR  write contact sheets (4 themes x 1440 / 390 / 360)
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const THEME_SET: readonly Theme[] = SHOTS_DIR ? THEMES : ['light'];
const SIZES = [
  { name: '1440', size: { width: 1440, height: 900 } },
  { name: '390', size: { width: 390, height: 844 } },
  { name: '360', size: { width: 360, height: 740 } },
];
const ids: Record<string, string> = {};
let api: APIRequestContext;

async function mkSession(name: string, projectId: string): Promise<string> {
  const res = await api.post('/api/sessions', { data: { project_id: projectId, name, working_directory: '/tmp/e2e' } });
  if (!res.ok()) throw new Error(`createSession ${name}: ${res.status()} ${await res.text()}`);
  return (await res.json()).session_id;
}
async function mkProjectGroup(projectId: string, name: string, sessionIds: string[]): Promise<string> {
  const res = await api.post(`/api/projects/${projectId}/kanban-groups`, { data: { name } });
  const gid = (await res.json()).project.kanban_groups.at(-1).group_id;
  for (const s of sessionIds) await api.put(`/api/projects/${projectId}/sessions/${s}/kanban-group`, { data: { group_id: gid } });
  return gid;
}
async function groups(): Promise<{ group_id: string; name: string; promoted_from: any }[]> {
  return (await (await api.get('/api/global-groups')).json()).groups;
}
async function members(groupId: string): Promise<string[]> {
  const body = await (await api.get('/api/sessions')).json();
  return body.sessions.filter((s: any) => s.global_group_id === groupId).map((s: any) => s.name).sort();
}
async function resetData() {
  await deleteAllProjects(api);
  const left = await (await api.get('/api/sessions')).json();
  for (const s of left.sessions ?? []) await api.delete(`/api/sessions/${s.session_id}`);
  for (const g of await groups()) await api.delete(`/api/global-groups/${g.group_id}`);
  ids.Alpha = await createProject(api, 'Alpha');
  ids.Beta = await createProject(api, 'Beta');
  const a1 = await mkSession('api-migration', ids.Alpha);
  const a2 = await mkSession('alpha-docs', ids.Alpha);
  const b1 = await mkSession('invoice-ui', ids.Beta);
  const b2 = await mkSession('ledger-sync', ids.Beta);
  ids.alphaGroup = await mkProjectGroup(ids.Alpha, 'Billing relaunch', [a1, a2]);
  ids.betaGroup = await mkProjectGroup(ids.Beta, 'Billing relaunch', [b1, b2]);
  // a non-promoted global group holds the name; ledger-sync is already in another global group
  ids.existing = (await (await api.post('/api/global-groups', { data: { name: 'Billing relaunch' } })).json()).group.group_id;
  ids.other = (await (await api.post('/api/global-groups', { data: { name: 'Finance' } })).json()).group.group_id;
  await api.put('/api/global-groups/members', { data: { session_ids: [b2], group_id: ids.other } });
}
test.beforeAll(async () => { api = await getApi(); });

async function open(browser: Browser, theme: Theme, grouping: 'custom' | 'global', size = SIZES[0].size) {
  const context = await browser.newContext({ viewport: size });
  await applyThemeOnLoad(context, theme);
  await context.addInitScript((g) => { try { localStorage.setItem('webui-portfolio-group', g); } catch { /* storage unavailable */ } }, grouping);
  const page = await context.newPage();
  await page.goto('/#/portfolio');
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[data-testid=portfolio-session-row]').first()).toBeVisible({ timeout: 20_000 });
  return { context, page };
}
const projectGroupRow = (p: Page, project: string, group: string) => p.locator(`[data-group-key="cg:${ids[project]}:${ids[group]}"]`);
async function promote(p: Page, project: string, group: string) {
  await projectGroupRow(p, project, group).getByTestId('portfolio-menu-button').click();
  await p.getByTestId('portfolio-menu-item-promote-group').click();
}
const toast = (p: Page, text?: string) => (text ? p.getByTestId('portfolio-toast').filter({ hasText: text }).last() : p.getByTestId('portfolio-toast').last());

test.describe('Portfolio promote a project group (#2554)', () => {
  test('collision dialog: create the suffixed group, merge the other, never overwrite, project data untouched', async ({ browser }) => {
    await resetData();
    const before = JSON.stringify((await (await api.get(`/api/projects/${ids.Beta}`)).json()).project.kanban_group_assignments);
    const { context, page } = await open(browser, 'light', 'custom');

    await promote(page, 'Alpha', 'alphaGroup');
    await expect(page.getByTestId('portfolio-confirm-text')).toContainText('"Billing relaunch" already exists');
    await expect(page.getByTestId('portfolio-confirm-go')).toHaveText('Add to existing group Billing relaunch');
    await expect(page.getByTestId('portfolio-confirm-secondary')).toHaveText("Create 'Billing relaunch (Alpha)'");
    expect(await groups()).toHaveLength(2); // nothing happened yet: never auto-merged
    await page.getByTestId('portfolio-confirm-secondary').click();
    await expect(toast(page, 'Created global group Billing relaunch (Alpha)')).toContainText('2 sessions added');
    const created = (await groups()).find((g) => g.name === 'Billing relaunch (Alpha)')!;
    expect(created.promoted_from).toEqual({ project_id: ids.Alpha, group_id: ids.alphaGroup });
    expect(await members(created.group_id)).toEqual(['alpha-docs', 'api-migration']);

    // idempotent: the group promoted from it is reused, nothing new is added
    await promote(page, 'Alpha', 'alphaGroup');
    await expect(toast(page, 'Promoted to global group')).toContainText('0 sessions added, 2 already in it');
    expect((await groups()).filter((g) => g.name.startsWith('Billing relaunch'))).toHaveLength(2);

    // merge the same-named group of the other project into the existing one; ledger-sync keeps Finance
    await promote(page, 'Beta', 'betaGroup');
    await page.getByTestId('portfolio-confirm-go').click();
    await expect(toast(page, 'Promoted to global group Billing relaunch:')).toContainText('1 session added, 1 skipped');
    expect(await members(ids.existing)).toEqual(['invoice-ui']);
    expect(await members(ids.other)).toEqual(['ledger-sync']);
    expect(JSON.stringify((await (await api.get(`/api/projects/${ids.Beta}`)).json()).project.kanban_group_assignments)).toBe(before);

    // deleting the promoted group restores the prior state
    await api.delete(`/api/global-groups/${created.group_id}`);
    expect(await members(created.group_id)).toEqual([]);
    await context.close();
  });

  test('contact sheets (4 themes x 1440 / 390 / 360)', async ({ browser }) => {
    test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR to capture');
    test.setTimeout(420_000);
    for (const sz of SIZES) {
      for (const theme of THEME_SET) {
        await resetData();
        const frames: Frame[] = [];
        const tag = `${theme} ${sz.name}`;
        const { context, page } = await open(browser, theme, 'custom', sz.size);
        await projectGroupRow(page, 'Alpha', 'alphaGroup').getByTestId('portfolio-menu-button').click();
        await frame(page, theme, `${tag}: custom-group row menu, "Promote to global group…"`, frames);
        await page.getByTestId('portfolio-menu-item-promote-group').click();
        await expect(page.getByTestId('portfolio-confirm-secondary')).toBeVisible();
        await frame(page, theme, `${tag}: name collision dialog`, frames);
        await page.getByTestId('portfolio-confirm-secondary').click();
        await expect(toast(page)).toBeVisible();
        await frame(page, theme, `${tag}: result toast with counts`, frames);
        await promote(page, 'Beta', 'betaGroup');
        await page.getByTestId('portfolio-confirm-go').click();
        await expect(toast(page)).toBeVisible();
        await frame(page, theme, `${tag}: merge toast (1 skipped)`, frames);
        await context.close();
        const g = await open(browser, theme, 'global', sz.size);
        await frame(g.page, theme, `${tag}: result in Global group grouping`, frames);
        await g.context.close();
        await sheet(browser, SHOTS_DIR!, `promote-group-${theme}-${sz.name}`, `#2554 promote a project group, ${tag}`, frames, sz.name === '1440' ? 2 : 3);
      }
    }
  });
});
