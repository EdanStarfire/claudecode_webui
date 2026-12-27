import { test, expect, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { getApi, createProject, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';

/**
 * Issue #2553: the Portfolio global group filter. Real Backend (mock SDK); projects, sessions and groups are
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
  await context.addInitScript(() => { try { localStorage.setItem('webui-portfolio-group', 'project'); } catch { /* storage unavailable */ } });
  await context.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((x: any) => (x.session_id === ids['pricing-research'] ? { ...x, project_id: null } : x));
    await route.fulfill({ response: res, json: body });
  });
  await context.route('**/api/projects', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.projects = body.projects.map((x: any) => ({ ...x, session_ids: (x.session_ids ?? []).filter((i: string) => i !== ids['pricing-research']) }));
    await route.fulfill({ response: res, json: body });
  });
  const page = await context.newPage();
  await page.goto('/#/portfolio');
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[data-testid=portfolio-session-row]').first()).toBeVisible({ timeout: 20_000 });
  return { context, page };
}
const sessionRow = (p: Page, name: string) => p.locator(`[data-session-id="${ids[name]}"]`);
const filterBtn = (p: Page, key: string) => p.getByTestId(`portfolio-global-filter-gg:${key}`);
const shown = (p: Page) => p.locator('[data-testid=portfolio-session-row]').evaluateAll((els) => els.map((e) => e.getAttribute('data-session-id')));
const openPanel = (p: Page) => p.getByTestId('portfolio-options-button').click();

test.describe('Portfolio global group filter (#2553)', () => {
  test('select (OR), summary and badge, deleted selected group ignored, clear', async ({ browser }) => {
    await resetData();
    const { context, page } = await open(browser, 'light');
    await openPanel(page);
    await expect(page.getByTestId('portfolio-options-global-filter')).toBeVisible();
    await filterBtn(page, ids.billing).click();
    await expect(filterBtn(page, ids.billing)).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(async () => (await shown(page)).length).toBe(2);
    await filterBtn(page, 'none').click();
    await expect(page.getByTestId('portfolio-summary-global')).toContainText('Global: Billing relaunch, No global group');
    await expect(page.getByTestId('portfolio-options-badge')).toHaveText('2');

    // a selected group that gets deleted is ignored
    await filterBtn(page, ids.research).click();
    await api.delete(`/api/global-groups/${ids.research}`);
    await expect(filterBtn(page, ids.research)).toHaveCount(0);
    await expect(page.getByTestId('portfolio-options-badge')).toHaveText('2');
    expect((await shown(page)).length).toBeGreaterThan(0);

    await page.getByTestId('portfolio-global-groups-clear').click();
    await expect(page.getByTestId('portfolio-options-badge')).toHaveCount(0);
    await expect.poll(async () => (await shown(page)).length).toBe(NAMES.length);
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
        await frame(page, theme, `${tag}: before filtering (project grouping, global group chips)`, frames);
        await openPanel(page);
        await page.getByTestId('portfolio-options-global-filter').scrollIntoViewIfNeeded();
        await frame(page, theme, `${tag}: Options panel, Global group filter section`, frames);
        await filterBtn(page, ids.billing).click();
        await filterBtn(page, ids.research).click();
        await frame(page, theme, `${tag}: two groups selected (panel)`, frames);
        await openPanel(page);
        await frame(page, theme, `${tag}: filtered list (flat), scope summary "Global: ..." and the badge`, frames);
        await openPanel(page);
        await filterBtn(page, 'none').click();
        await filterBtn(page, ids.onboarding).click();
        await openPanel(page);
        await frame(page, theme, `${tag}: four selected: summary count, badge 4`, frames);
        await api.delete(`/api/global-groups/${ids.research}`);
        await expect(page.getByTestId('portfolio-options-badge')).toHaveText('3');
        await frame(page, theme, `${tag}: a selected group was deleted elsewhere: ignored, list not zeroed`, frames);
        await context.close();
        await sheet(browser, SHOTS_DIR!, `global-groups-filter-${theme}-${sz.name}`, `#2553 global group filter, ${tag}`, frames, sz.name === '1440' ? 2 : 3);
      }
    }
  });
});
