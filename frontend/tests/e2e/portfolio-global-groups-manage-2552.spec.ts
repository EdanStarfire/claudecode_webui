import { test, expect, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { getApi, createProject, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';

/**
 * Issue #2552: manage and assign global groups in the Portfolio. Real Backend (mock SDK); projects, sessions and groups are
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
  await api.put('/api/global-groups/members', { data: { session_ids: [ids['api-migration'], ids['invoice-ui']], group_id: ids.billing } });
}
test.beforeAll(async () => { api = await getApi(); });

async function open(browser: Browser, theme: Theme, size = SIZES[0].size) {
  const context = await browser.newContext({ viewport: size });
  await applyThemeOnLoad(context, theme);
  await context.addInitScript(() => { try { localStorage.setItem('webui-portfolio-group', 'global'); } catch { /* storage unavailable */ } });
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
const groupRow = (p: Page, id: string) => p.locator(`[data-group-key="gg:${id}"]`);
const sessionRow = (p: Page, name: string) => p.locator(`[data-session-id="${ids[name]}"]`);
const menuOf = (p: Page, row: ReturnType<typeof groupRow>) => row.getByTestId('portfolio-menu-button');
const nameField = (p: Page) => p.getByTestId('portfolio-confirm-field-name');
async function esc(p: Page) { await p.keyboard.press('Escape'); }
async function pickMenu(p: Page, btn: ReturnType<Page['locator']>, key: string) {
  await btn.click();
  await p.getByTestId(`portfolio-menu-item-${key}`).click();
}
async function selectRows(p: Page, names: string[]) {
  await pickMenu(p, sessionRow(p, names[0]).getByTestId('portfolio-menu-button'), 'select');
  for (const n of names.slice(1)) await sessionRow(p, n).click();
}
async function members(groupId: string): Promise<string[]> {
  const body = await (await api.get('/api/sessions')).json();
  return body.sessions.filter((s: any) => s.global_group_id === groupId).map((s: any) => s.name).sort();
}

test.describe('Portfolio manage global groups (#2552)', () => {
  test('create (duplicate error), rename, order, move across projects incl. project-less, delete', async ({ browser }) => {
    await resetData();
    const { context, page } = await open(browser, 'light');

    // create: duplicate is an inline error, a new name creates the group at the end
    await page.getByTestId('portfolio-new-global-group').click();
    await nameField(page).fill(' billing RELAUNCH ');
    await expect(page.getByTestId('portfolio-confirm-error')).toContainText('already exists');
    await expect(page.getByTestId('portfolio-confirm-go')).toBeDisabled();
    await nameField(page).fill('Research');
    await page.getByTestId('portfolio-confirm-go').click();
    await expect.poll(async () => (await groups()).map((g) => g.name)).toEqual(['Billing relaunch', 'Onboarding revamp', 'Research']);
    const research = (await groups())[2].group_id;
    await expect(groupRow(page, research)).toBeVisible();

    // rename, then order
    await pickMenu(page, menuOf(page, groupRow(page, ids.onboarding)), 'rename-group');
    await nameField(page).fill('Onboarding v2');
    await page.getByTestId('portfolio-confirm-go').click();
    await expect.poll(async () => (await groups())[1].name).toBe('Onboarding v2');
    await pickMenu(page, menuOf(page, groupRow(page, research)), 'move-up');
    await expect.poll(async () => (await groups()).map((g) => g.name)).toEqual(['Billing relaunch', 'Research', 'Onboarding v2']);

    // move 4 sessions of 3 projects + the project-less one with ONE request
    const puts: string[] = [];
    page.on('request', (r) => { if (r.method() === 'PUT' && r.url().includes('/api/global-groups/members')) puts.push(r.postData() ?? ''); });
    await selectRows(page, ['alpha-docs', 'invoice-ui', 'ledger-sync', 'pricing-research']);
    await page.getByTestId('portfolio-selection-move-global').click();
    await page.getByTestId(`portfolio-menu-item-gmove:${research}`).click();
    await expect(page.getByTestId('portfolio-toast').first()).toContainText('Moved 4 sessions to Research (3 projects and no project)');
    expect(puts).toHaveLength(1);
    await expect.poll(() => members(research)).toEqual(['alpha-docs', 'invoice-ui', 'ledger-sync', 'pricing-research']);

    // delete: confirm text with the counts, members cleared, sessions kept
    await page.getByTestId('portfolio-selection-done').click();
    await pickMenu(page, menuOf(page, groupRow(page, research)), 'delete-group');
    await expect(page.getByTestId('portfolio-confirm-text')).toHaveText("Delete 'Research'? 4 sessions in 3 projects and no project will have no global group. The sessions are not deleted.");
    await page.getByTestId('portfolio-confirm-go').click();
    await expect.poll(async () => (await groups()).map((g) => g.name)).toEqual(['Billing relaunch', 'Onboarding v2']);
    await expect(groupRow(page, 'none')).toBeVisible();
    expect(await members(research)).toEqual([]);
    expect((await (await api.get('/api/sessions')).json()).sessions.length).toBe(NAMES.length);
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
        // 1 group row menu
        await menuOf(page, groupRow(page, ids.billing)).click();
        await frame(page, theme, `${tag}: group row menu (Select all, Rename, Move up/down, Delete)`, frames);
        await esc(page);
        // 2 New global group dialog with the duplicate error
        await page.getByTestId('portfolio-new-global-group').click();
        await nameField(page).fill('billing relaunch');
        await expect(page.getByTestId('portfolio-confirm-error')).toBeVisible();
        await frame(page, theme, `${tag}: New global group dialog, duplicate name error`, frames);
        await esc(page);
        // 3 session row menu, Global group block
        await sessionRow(page, 'pricing-research').getByTestId('portfolio-menu-button').click();
        await page.getByTestId('portfolio-menu-item-gnew').scrollIntoViewIfNeeded();
        await frame(page, theme, `${tag}: session row menu, Global group block (project-less session)`, frames);
        await esc(page);
        // 4 delete confirm
        await pickMenu(page, menuOf(page, groupRow(page, ids.billing)), 'delete-group');
        await frame(page, theme, `${tag}: delete confirm text`, frames);
        await page.getByTestId('portfolio-confirm-cancel').click();
        // 5 Options manager
        await page.getByTestId('portfolio-options-button').click();
        await page.getByTestId('portfolio-options-global-groups').scrollIntoViewIfNeeded();
        await frame(page, theme, `${tag}: Options panel, Global groups manager`, frames);
        await page.getByTestId('portfolio-options-button').click();
        // 6 selection bar menu, then the toast
        await selectRows(page, ['alpha-docs', 'ledger-sync', 'pricing-research']);
        await page.getByTestId('portfolio-selection-move-global').click();
        await frame(page, theme, `${tag}: selection bar, Move to global group menu`, frames);
        await page.getByTestId(`portfolio-menu-item-gmove:${ids.onboarding}`).click();
        await expect(page.getByTestId('portfolio-toast').first()).toBeVisible();
        await frame(page, theme, `${tag}: after the move, toast`, frames);
        await context.close();
        await sheet(browser, SHOTS_DIR!, `global-groups-manage-${theme}-${sz.name}`, `#2552 manage global groups, ${tag}`, frames, sz.name === '1440' ? 2 : 3);
      }
    }
  });
});
