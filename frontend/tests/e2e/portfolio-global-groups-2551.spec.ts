import { test, expect, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { getApi, createProject, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';

/**
 * Issue #2551: Portfolio "Global group" grouping (read-only). Real Backend (mock SDK): projects, sessions and global
 * groups are created through the real REST API.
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

async function mkSession(name: string, projectId: string | null): Promise<string> {
  const res = await api.post('/api/sessions', { data: { ...(projectId ? { project_id: projectId } : {}), name, working_directory: '/tmp/e2e' } });
  if (!res.ok()) throw new Error(`createSession ${name}: ${res.status()} ${await res.text()}`);
  return (await res.json()).session_id;
}
async function mkGroup(name: string): Promise<string> {
  const res = await api.post('/api/global-groups', { data: { name } });
  if (!res.ok()) throw new Error(`createGroup ${name}: ${res.status()} ${await res.text()}`);
  return (await res.json()).group.group_id;
}
const assign = (names: string[], groupId: string | null) =>
  api.put('/api/global-groups/members', { data: { session_ids: names.map((n) => ids[n]), group_id: groupId } });

test.beforeAll(async () => {
  api = await getApi();
  await deleteAllProjects(api);
  const left = await (await api.get('/api/sessions')).json();
  for (const s of left.sessions ?? []) await api.delete(`/api/sessions/${s.session_id}`);
  for (const g of (await (await api.get('/api/global-groups')).json()).groups) await api.delete(`/api/global-groups/${g.group_id}`);
  ids.Alpha = await createProject(api, 'Alpha');
  ids.Beta = await createProject(api, 'Beta');
  ids.Gamma = await createProject(api, 'Gamma');
  ids['api-migration'] = await mkSession('api-migration', ids.Alpha);
  ids['alpha-docs'] = await mkSession('alpha-docs', ids.Alpha);
  ids['invoice-ui'] = await mkSession('invoice-ui', ids.Beta);
  ids['ledger-sync'] = await mkSession('ledger-sync', ids.Gamma);
  // the API cannot create a project-less session (project_id is required): the browser sees this one detached from its project
  ids['pricing-research'] = await mkSession('pricing-research', ids.Alpha);
  ids.billing = await mkGroup('Billing relaunch');
  ids.onboarding = await mkGroup('Onboarding revamp');
  ids.research = await mkGroup('Research');
  await assign(['api-migration', 'invoice-ui', 'ledger-sync', 'pricing-research'], ids.billing);
  await assign(['alpha-docs'], ids.research);
});

async function open(browser: Browser, theme: Theme, size = SIZES[0].size, group = 'global', query = '') {
  const context = await browser.newContext({ viewport: size });
  await applyThemeOnLoad(context, theme);
  await context.addInitScript((g) => { try { if (!localStorage.getItem('e2e-seeded')) { localStorage.setItem('webui-portfolio-group', g); localStorage.setItem('e2e-seeded', '1') } } catch { /* storage unavailable */ } }, group);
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
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`/#/portfolio${query}`);
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[data-testid=portfolio-session-row]').first()).toBeVisible({ timeout: 20_000 });
  return { context, page, errors };
}
const groupRow = (p: Page, id: string) => p.locator(`[data-group-key="gg:${id}"]`);
const sessionRow = (p: Page, name: string) => p.locator(`[data-session-id="${ids[name]}"]`);
const keys = (p: Page) => p.locator('[data-testid=portfolio-group-row]').evaluateAll((els) => els.map((e) => e.getAttribute('data-group-key')));

test.describe('Portfolio global group grouping (#2551)', () => {
  test('buckets, project chips, counts; project-less included; scope switch; collapse survives reload; live delete', async ({ browser }) => {
    const { context, page, errors } = await open(browser, 'light');
    expect(await keys(page)).toEqual([`gg:${ids.billing}`, `gg:${ids.onboarding}`, `gg:${ids.research}`]);
    await expect(groupRow(page, ids.billing).getByTestId('portfolio-group-count')).toHaveText('4');
    await expect(groupRow(page, ids.onboarding).getByTestId('portfolio-group-count')).toHaveText('0');
    await expect(sessionRow(page, 'pricing-research').getByTestId('portfolio-project-chip')).toHaveText('No project');
    await expect(sessionRow(page, 'invoice-ui').getByTestId('portfolio-project-chip')).toHaveText('Beta');

    // single-project scope: only that project's sessions, groups without any hidden, program-wide total in the tooltip
    await page.goto(`/#/portfolio?project=${ids.Alpha}`);
    await expect.poll(() => keys(page)).toEqual([`gg:${ids.billing}`, `gg:${ids.research}`]);
    await expect(groupRow(page, ids.billing).getByTestId('portfolio-group-count')).toHaveAttribute('title', '1 here, 4 in all projects');
    await page.goto('/#/portfolio');

    // collapse persists across a reload
    await groupRow(page, ids.billing).getByTestId('portfolio-caret').click();
    await expect(sessionRow(page, 'invoice-ui')).toHaveCount(0);
    await page.reload();
    await expect(groupRow(page, ids.billing)).toBeVisible({ timeout: 20_000 });
    await expect(sessionRow(page, 'invoice-ui')).toHaveCount(0);
    expect(JSON.parse(await page.evaluate(() => localStorage.getItem('webui-portfolio-collapse')!)).global).toEqual([`gg:${ids.billing}`]);

    // a group deleted from "another tab" (REST) moves its sessions to No global group, live
    const tmp = await mkGroup('Temp');
    await assign(['alpha-docs'], tmp);
    await expect(groupRow(page, tmp)).toBeVisible();
    await api.delete(`/api/global-groups/${tmp}`);
    await expect(groupRow(page, tmp)).toHaveCount(0);
    await expect(groupRow(page, 'none')).toBeVisible();
    await assign(['alpha-docs'], ids.research);
    await expect(groupRow(page, 'none')).toHaveCount(0);
    expect(errors).toEqual([]);
    await context.close();
  });

  test('project and status groupings show the global group chip on a row (desktop only)', async ({ browser }) => {
    for (const grouping of ['project', 'status']) {
      const { context, page } = await open(browser, 'light', SIZES[0].size, grouping);
      await expect(sessionRow(page, 'invoice-ui').getByTestId('portfolio-global-chip')).toHaveText('Billing relaunch');
      await expect(sessionRow(page, 'alpha-docs').getByTestId('portfolio-global-chip')).toHaveText('Research');
      await context.close();
    }
    const { context, page } = await open(browser, 'light', SIZES[1].size, 'project');
    await expect(sessionRow(page, 'invoice-ui').getByTestId('portfolio-global-chip')).toBeHidden();
    await context.close();
  });

  test('contact sheets (4 themes x 1440 / 390 / 360)', async ({ browser }) => {
    test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR to capture');
    test.setTimeout(240_000);
    for (const sz of SIZES) {
      for (const theme of THEME_SET) {
        const frames: Frame[] = [];
        const tag = `${theme} ${sz.name}`;
        {
          const { context, page } = await open(browser, theme, sz.size, 'global');
          await frame(page, theme, `${tag}: Global group, all projects (3 projects + project-less session, project chip per row)`, frames);
          // program-wide tooltip: the native title is not part of a screenshot, so it is drawn next to the count
          await page.goto(`/#/portfolio?project=${ids.Alpha}`);
          await expect(groupRow(page, ids.billing)).toBeVisible();
          const title = await groupRow(page, ids.billing).getByTestId('portfolio-group-count').getAttribute('title');
          await page.evaluate((t) => {
            const el = document.querySelector('[data-testid=portfolio-group-count]')!.getBoundingClientRect();
            const d = document.createElement('div');
            d.textContent = t!;
            d.setAttribute('style', `position:fixed;left:${Math.max(4, el.left)}px;top:${el.bottom + 4}px;z-index:9999;padding:3px 8px;border:1px solid currentColor;border-radius:4px;background:var(--bs-body-bg);color:var(--bs-body-color);font:12px sans-serif`);
            document.body.appendChild(d);
          }, title);
          await frame(page, theme, `${tag}: single-project scope (Alpha), count tooltip "${title}" (title attribute drawn)`, frames);
          await context.close();
        }
        {
          const { context, page } = await open(browser, theme, sz.size, 'global');
          await groupRow(page, ids.billing).getByTestId('portfolio-caret').click();
          await frame(page, theme, `${tag}: collapsed group (persisted)`, frames);
          await context.close();
        }
        for (const g of ['project', 'status']) {
          const { context, page } = await open(browser, theme, sz.size, g);
          await frame(page, theme, `${tag}: ${g} grouping, global group chip on rows`, frames);
          await context.close();
        }
        await sheet(browser, SHOTS_DIR!, `global-groups-${theme}-${sz.name}`, `#2551 Global group grouping, ${tag}`, frames, sz.name === '1440' ? 2 : 3);
      }
    }
  });
});
