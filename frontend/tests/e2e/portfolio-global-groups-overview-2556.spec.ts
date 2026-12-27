import { test, expect, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { getApi, createProject, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';

/**
 * Issue #2556: the project overview "Global" grouping mode. Real Backend (mock SDK); projects, sessions and groups are
 * created through the real REST API, every action below goes through the UI.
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
const NAMES = ['api-migration', 'alpha-docs', 'invoice-ui', 'ledger-sync', 'pricing-research'];

async function mkSession(name: string, projectId: string): Promise<string> {
  const res = await api.post('/api/sessions', { data: { project_id: projectId, name, working_directory: '/tmp/e2e' } });
  if (!res.ok()) throw new Error(`createSession ${name}: ${res.status()} ${await res.text()}`);
  return (await res.json()).session_id;
}
async function mkGroup(name: string): Promise<string> {
  const res = await api.post('/api/global-groups', { data: { name } });
  if (!res.ok()) throw new Error(`createGroup ${name}: ${res.status()} ${await res.text()}`);
  return (await res.json()).group.group_id;
}
async function groups(): Promise<{ group_id: string; name: string }[]> {
  return (await (await api.get('/api/global-groups')).json()).groups;
}
async function resetData() {
  await deleteAllProjects(api);
  const left = await (await api.get('/api/sessions')).json();
  for (const s of left.sessions ?? []) await api.delete(`/api/sessions/${s.session_id}`);
  for (const g of await groups()) await api.delete(`/api/global-groups/${g.group_id}`);
  ids.Alpha = await createProject(api, 'Alpha');
  ids.Beta = await createProject(api, 'Beta');
  ids.Gamma = await createProject(api, 'Gamma');
  ids['api-migration'] = await mkSession('api-migration', ids.Alpha);
  ids['alpha-docs'] = await mkSession('alpha-docs', ids.Alpha);
  ids['invoice-ui'] = await mkSession('invoice-ui', ids.Beta);
  ids['ledger-sync'] = await mkSession('ledger-sync', ids.Gamma);
  // the API cannot create a project-less session: the browser sees this one detached from its project
  ids['pricing-research'] = await mkSession('pricing-research', ids.Alpha);
  ids.billing = await mkGroup('Billing relaunch');
  ids.onboarding = await mkGroup('Onboarding revamp');
  ids.research = await mkGroup('Research');
  await api.put('/api/global-groups/members', { data: { session_ids: [ids['api-migration'], ids['invoice-ui']], group_id: ids.billing } });
  await api.put('/api/global-groups/members', { data: { session_ids: [ids['alpha-docs']], group_id: ids.research } });
}
test.beforeAll(async () => { api = await getApi(); });

async function open(browser: Browser, theme: Theme, size = SIZES[0].size) {
  const context = await browser.newContext({ viewport: size });
  await applyThemeOnLoad(context, theme);
  await context.addInitScript(() => { try { localStorage.setItem('webui-sidebar-projectViewMode', JSON.stringify('flat')); localStorage.setItem('webui-sidebar-flatGroupMode', JSON.stringify('global')); localStorage.setItem('webui-view-mode', 'overview'); } catch { /* storage unavailable */ } });
  const page = await context.newPage();
  await page.goto(`/#/project/${ids.Alpha}`);
  await expect(page.getByTestId('global-grouped-list')).toBeVisible({ timeout: 20_000 });
  return { context, page };
}
const bucket = (p: Page, key: string) => p.locator(`[data-global-group="gg:${key}"]`);
const rowMenu = (p: Page, name: string) => p.locator(`[data-session-id="${ids[name]}"], .minion-tree-node:has-text("${name}")`).first().getByRole('button', { name: 'Session actions' });

test.describe('Project overview Global mode (#2556)', () => {
  test('buckets of this project, filter, move, create-and-move, deleted group', async ({ browser }) => {
    await resetData();
    const { context, page } = await open(browser, 'light');
    await expect(bucket(page, ids.billing)).toContainText('api-migration');
    await expect(bucket(page, ids.billing)).not.toContainText('invoice-ui'); // other project
    await expect(bucket(page, ids.research)).toContainText('alpha-docs');
    await expect(bucket(page, 'none')).toContainText('pricing-research');
    await expect(bucket(page, ids.billing).locator('.badge')).toHaveAttribute('title', '1 here, 2 in all projects');

    // filter select (this project's groups only)
    await page.getByLabel('Filter by global group').selectOption([`gg:${ids.research}`]);
    await expect(bucket(page, ids.research)).toBeVisible();
    await expect(bucket(page, ids.billing)).toHaveCount(0);
    await page.getByRole('button', { name: 'Clear filters' }).click();

    // move through the session menu
    await rowMenu(page, 'pricing-research').click();
    await page.getByTestId(`global-move-${ids.billing}`).click();
    await expect(bucket(page, ids.billing)).toContainText('pricing-research');
    await expect(bucket(page, 'none')).toHaveCount(0);

    // create and move (duplicate is an inline error)
    await rowMenu(page, 'alpha-docs').click();
    await page.getByTestId('global-move-new').click();
    await page.getByTestId('global-new-name').fill('billing RELAUNCH');
    await expect(page.getByTestId('global-new-error')).toContainText('already exists');
    await page.getByTestId('global-new-name').fill('Fresh');
    await page.getByTestId('global-new-create').click();
    await expect(page.locator('[data-global-group]').filter({ hasText: 'alpha-docs' })).toContainText('Fresh');

    // delete a group elsewhere: its sessions fall back to No global group
    await api.delete(`/api/global-groups/${ids.billing}`);
    await expect(bucket(page, 'none')).toContainText('api-migration');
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
        const { context, page } = await open(browser, theme, sz.size);
        await page.getByTestId('global-grouped-list').scrollIntoViewIfNeeded();
        await frame(page, theme, `${tag}: overview, Global mode (buckets + counts, this project only)`, frames);
        await page.getByLabel('Filter by global group').scrollIntoViewIfNeeded();
        await frame(page, theme, `${tag}: grouping buttons and the Global group filter select`, frames);
        await page.getByLabel('Filter by global group').selectOption([`gg:${ids.billing}`]);
        await page.getByTestId('global-grouped-list').scrollIntoViewIfNeeded();
        await frame(page, theme, `${tag}: filter by Billing relaunch`, frames);
        await page.getByRole('button', { name: 'Clear filters' }).click();
        await rowMenu(page, 'alpha-docs').click();
        await page.getByTestId('global-move-new').scrollIntoViewIfNeeded();
        await frame(page, theme, `${tag}: session actions menu, Global group items`, frames);
        await page.getByTestId('global-move-new').click();
        await page.getByTestId('global-new-name').fill('billing relaunch');
        await frame(page, theme, `${tag}: New global group… inline form, duplicate error`, frames);
        await page.keyboard.press('Escape');
        await context.close();
        await sheet(browser, SHOTS_DIR!, `global-groups-overview-${theme}-${sz.name}`, `#2556 overview Global mode, ${tag}`, frames, sz.name === '1440' ? 2 : 3);
      }
    }
  });
});
