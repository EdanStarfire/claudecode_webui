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
  { name: '768x1024', size: { width: 768, height: 1024 } },
  { name: '390x844', size: { width: 390, height: 844 } },
  { name: '360x740', size: { width: 360, height: 740 } },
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

test('the Portfolio keeps the session a top-level row with a Parent chip that opens the parent, and the parent names its children', async ({ browser }) => {
  await seed();
  await setParent('Alerts/Overseer', 'Ops/Triage');
  await setParent('Reviews/Overseer', 'Ops/Triage');
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size, '/portfolio');
  const child = rowOf(page, ids['Alerts/Overseer']);
  const chip = child.getByTestId('portfolio-cross-parent');
  await expect(chip).toHaveAttribute('aria-label', /Parent: ops\/triage/, { timeout: 20_000 });
  const parent = rowOf(page, ids['Ops/Triage']);
  const kids = parent.getByTestId('portfolio-cross-children');
  await expect(kids).toHaveAttribute('aria-label', /2 in other projects: .*alerts\/overseer.*reviews\/overseer/);
  await chip.click();
  await expect(page.getByTestId('turn-panel')).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`panel=${ids['Ops/Triage']}`));
  await context.close();
});

test('narrow Session column: icon only with a tooltip on hover and on keyboard focus, never a truncated label', async ({ browser }) => {
  await seed();
  await setParent('Alerts/Overseer', 'Ops/Triage');
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size, '/portfolio');
  const chip = rowOf(page, ids['Alerts/Overseer']).getByTestId('portfolio-cross-parent');
  await expect(chip).toBeVisible({ timeout: 20_000 });
  await expect(chip.locator('.pf-chip-icon')).toBeVisible();
  await expect(chip.locator('.pf-chip-text')).toBeHidden();
  await chip.hover();
  await expect(page.getByTestId('portfolio-name-tip-name')).toHaveText('Parent: ops/triage');
  await page.mouse.move(700, 600);
  await expect(page.getByTestId('portfolio-name-tip')).toBeHidden();
  await chip.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByTestId('portfolio-name-tip-name')).toHaveText('Parent: ops/triage');
  // the chip does not overlap the row menu
  const menu = rowOf(page, ids['Alerts/Overseer']).getByTestId('portfolio-menu-button');
  const [a, b] = [await chip.boundingBox(), await menu.boundingBox()];
  expect(a!.x + a!.width).toBeLessThanOrEqual(b!.x + 0.5);
  await context.close();
});

test('wide Session column: the full label shows untruncated', async ({ browser }) => {
  await seed();
  await setParent('Alerts/Overseer', 'Ops/Triage');
  const context = await browser.newContext({ viewport: VIEWPORTS[0].size });
  await context.addInitScript(() => localStorage.setItem('webui-portfolio-name-w-desktop', '560'));
  const page = await context.newPage();
  await page.goto('/#/portfolio');
  const chip = rowOf(page, ids['Alerts/Overseer']).getByTestId('portfolio-cross-parent');
  await expect(chip.locator('.pf-chip-text')).toBeVisible({ timeout: 20_000 });
  await expect(chip.locator('.pf-chip-text')).toHaveText('Parent: ops/triage');
  expect(await chip.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await expect(chip.locator('.pf-chip-icon')).toBeHidden();
  await context.close();
});

test('touch: the chip is a 44 px target that opens the parent and does not overlap the row menu', async ({ browser }) => {
  await seed();
  await setParent('Alerts/Overseer', 'Ops/Triage');
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  await page.goto('/#/portfolio');
  const row = rowOf(page, ids['Alerts/Overseer']);
  const chip = row.getByTestId('portfolio-cross-parent');
  await expect(chip).toBeVisible({ timeout: 20_000 });
  await expect(chip.locator('.pf-chip-text')).toBeHidden();
  const target = await chip.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const pseudo = getComputedStyle(el, '::before');
    const top = parseFloat(pseudo.top) || 0, bottom = parseFloat(pseudo.bottom) || 0;
    return { h: r.height - top - bottom, w: r.width };
  });
  expect(target.h).toBeGreaterThanOrEqual(44);
  const [a, b] = [await chip.boundingBox(), await row.getByTestId('portfolio-menu-button').boundingBox()];
  expect(a!.x + a!.width).toBeLessThanOrEqual(b!.x + 0.5);
  await chip.tap();
  await expect(page.getByTestId('turn-panel')).toBeVisible();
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

test('360 px: the Portfolio row label does not scroll sideways', async ({ browser }) => {
  await seed();
  await setParent('Alerts/Overseer', 'Ops/Triage');
  const { context, page } = await open(browser, 'light', { width: 360, height: 740 }, '/portfolio');
  await expect(rowOf(page, ids['Alerts/Overseer']).getByTestId('portfolio-cross-parent')).toBeVisible({ timeout: 20_000 });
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
      // the tooltip of the icon-only chip (hover; a keyboard focus shows the same tip)
      await rowOf(pf.page, ids['Alerts/Overseer']).getByTestId('portfolio-cross-parent').hover();
      await expect(pf.page.getByTestId('portfolio-name-tip')).toBeVisible();
      await pf.page.waitForTimeout(200);
      await shot(pf.page, theme, vp.name, '05-chip-tooltip');
      await pf.page.mouse.move(5, 5);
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
    });
  }
}
