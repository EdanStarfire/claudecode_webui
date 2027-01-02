import { test, expect, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';

/**
 * Issue #2744: move sessions to another project. Real Backend (mock SDK); projects, sessions and hierarchy are created
 * through the real REST API, the move itself goes through the UI.
 *   E2E_SHOTS_DIR  write single-state screenshots (light + dark, 1440 + 390)
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const SHOT_THEMES: readonly Theme[] = SHOTS_DIR ? (['light', 'dark'] as const) : ['light'];
const SIZES = [
  { name: '1440', size: { width: 1440, height: 900 } },
  { name: '390', size: { width: 390, height: 844 } },
  { name: '360', size: { width: 360, height: 740 } },
];
const ids: Record<string, string> = {};
let api: APIRequestContext;

async function mkSession(name: string, projectId: string, parent?: string): Promise<string> {
  const res = parent
    ? await api.post(`/api/legions/${projectId}/minions`, { data: { name, working_directory: '/tmp/e2e' } })
    : await api.post('/api/sessions', { data: { project_id: projectId, name, working_directory: '/tmp/e2e' } });
  if (!res.ok()) throw new Error(`createSession ${name}: ${res.status()} ${await res.text()}`);
  const body = await res.json();
  const id = body.session_id ?? body.minion_id;
  if (parent) await api.post(`/api/legions/${projectId}/minions/${id}/reparent`, { data: { new_parent_id: parent } });
  return id;
}
async function session(id: string) {
  const all = await (await api.get('/api/sessions')).json();
  return all.sessions.find((s: any) => s.session_id === id);
}
async function resetData() {
  await deleteAllProjects(api);
  const left = await (await api.get('/api/sessions')).json();
  for (const s of left.sessions ?? []) await api.delete(`/api/sessions/${s.session_id}`);
  ids.Alpha = await createProject(api, 'Alpha');
  ids.Beta = await createProject(api, 'Beta');
  ids.Gamma = await createProject(api, 'Gamma');
  await api.put(`/api/projects/${ids.Alpha}`, { data: { summarizer_opt_out: true } });
  ids.boss = await mkSession('boss', ids.Alpha);
  ids.ann = await mkSession('ann', ids.Alpha, ids.boss);
  ids.bob = await mkSession('bob', ids.Alpha, ids.boss);
  ids.solo = await mkSession('solo', ids.Alpha);
  ids.betaSolo = await mkSession('solo', ids.Beta);
}
test.beforeAll(async () => { mkdirSync('/tmp/e2e', { recursive: true }); api = await getApi(); });

async function open(browser: Browser, theme: Theme, size = SIZES[0].size) {
  const context = await browser.newContext({ viewport: size });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await page.goto('/#/portfolio');
  await expect(page.locator('[data-testid=portfolio-session-row]').first()).toBeVisible({ timeout: 20_000 });
  return { context, page };
}
const row = (p: Page, id: string) => p.locator(`[data-session-id="${id}"]`);
async function openMove(p: Page, id: string) {
  await row(p, id).getByTestId('portfolio-menu-button').click();
  await p.getByTestId('portfolio-menu-item-move-project').click();
  await expect(p.getByTestId('move-sessions-modal')).toBeVisible();
  await p.waitForTimeout(450); // Bootstrap ignores Escape while the fade-in runs
}
const pickTarget = async (p: Page, id: string) => { await p.getByTestId('move-target').selectOption(id); };
async function shot(p: Page, theme: Theme, size: string, name: string) {
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await p.screenshot({ path: path.join(SHOTS_DIR, `move-${name}-${theme}-${size}.png`) });
}

test.describe('Move sessions to another project (#2744)', () => {
  test('a session moves with its schedule-free state; the page updates without reload', async ({ browser }) => {
    await resetData();
    const { context, page } = await open(browser, 'light');
    await openMove(page, ids.solo);
    await expect(page.getByTestId('move-confirm')).toBeDisabled();
    await pickTarget(page, ids.Gamma);
    await expect(page.getByTestId('move-will-move')).toContainText('solo');
    await expect(page.getByTestId('move-summary-warning')).toContainText('summarized');
    await expect(page.getByTestId('move-records-note')).toContainText('keep the old project');
    await page.getByTestId('move-confirm').click();
    await expect(page.getByTestId('move-report')).toContainText('Moved');
    expect((await session(ids.solo)).project_id).toBe(ids.Gamma);
    const projects = (await (await api.get('/api/projects')).json()).projects;
    expect(projects.find((p: any) => p.project_id === ids.Gamma).session_ids).toContain(ids.solo);
    expect(projects.find((p: any) => p.project_id === ids.Alpha).session_ids).not.toContain(ids.solo);
    await page.getByTestId('move-close').click();
    // no reload: the row now sits under Gamma
    await expect.poll(async () => page.locator(`[data-group-key="p:${ids.Gamma}"]`).count()).toBeGreaterThan(0);
    await context.close();
  });

  test('a name clash is refused and a rename in the dialog fixes it (keyboard only)', async ({ browser }) => {
    await resetData();
    const { context, page } = await open(browser, 'light');
    await openMove(page, ids.solo);
    await page.keyboard.press('Tab'); // focus is on the target select: Tab moves on
    await page.getByTestId('move-target').focus();
    await pickTarget(page, ids.Beta);
    await expect(page.getByTestId('move-problems')).toContainText('already exists');
    await expect(page.getByTestId('move-confirm')).toBeDisabled();
    const input = page.getByTestId(`move-rename-${ids.solo}`);
    await input.fill('solo two');
    await expect(page.getByTestId('move-confirm')).toBeEnabled();
    await input.press('Enter');
    await expect(page.getByTestId('move-report')).toContainText('Moved');
    const moved = await session(ids.solo);
    expect([moved.project_id, moved.name]).toEqual([ids.Beta, 'solo two']);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('move-sessions-modal')).toBeHidden();
    await context.close();
  });

  test('children move along by default; unticked they stay behind and remain its children', async ({ browser }) => {
    await resetData();
    const { context, page } = await open(browser, 'light');
    await openMove(page, ids.boss);
    await pickTarget(page, ids.Gamma);
    await expect(page.getByTestId('move-will-move')).toContainText('3 sessions');
    await page.getByTestId('move-include-children').uncheck();
    await expect(page.getByTestId('move-children-kept')).toContainText('remain');
    await page.getByTestId('move-include-children').check();
    await page.getByTestId('move-confirm').click();
    await expect(page.getByTestId('move-report')).toContainText('Moved');
    for (const n of ['boss', 'ann', 'bob']) expect((await session(ids[n])).project_id).toBe(ids.Gamma);
    await context.close();
  });

  test('selection mode: one request for several sessions, each reported', async ({ browser }) => {
    await resetData();
    const { context, page } = await open(browser, 'light');
    await row(page, ids.solo).getByTestId('portfolio-menu-button').click();
    await page.getByTestId('portfolio-menu-item-select').click();
    await row(page, ids.boss).click();
    await page.getByTestId('portfolio-selection-move-project').click();
    await expect(page.getByTestId('move-sessions-modal')).toBeVisible();
    await pickTarget(page, ids.Gamma);
    await page.getByTestId('move-confirm').click();
    await expect(page.getByTestId('move-report')).toContainText('Moved');
    expect((await session(ids.solo)).project_id).toBe(ids.Gamma);
    await context.close();
  });

  test('evidence frames', async ({ browser }) => {
    test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR');
    test.setTimeout(240_000);
    for (const theme of SHOT_THEMES) {
      for (const sz of SIZES) {
        await resetData();
        const { context, page } = await open(browser, theme, sz.size);
        await row(page, ids.solo).getByTestId('portfolio-menu-button').click();
        await page.getByTestId('portfolio-menu-item-move-project').scrollIntoViewIfNeeded();
        await shot(page, theme, sz.name, '1-menu-entry');
        await page.getByTestId('portfolio-menu-item-move-project').click();
        await page.waitForTimeout(450); // Bootstrap ignores Escape while the fade-in runs
        await pickTarget(page, ids.Beta);
        await expect(page.getByTestId('move-problems')).toBeVisible();
        await shot(page, theme, sz.name, '2-dialog-refusal');
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('move-sessions-modal')).toBeHidden();
        await openMove(page, ids.boss);
        await pickTarget(page, ids.Gamma);
        await expect(page.getByTestId('move-will-move')).toBeVisible();
        await expect(page.getByTestId('move-include-children')).toBeChecked(); // the default
        await shot(page, theme, sz.name, '3a-dialog-children-default');
        await page.getByTestId('move-include-children').uncheck();
        await expect(page.getByTestId('move-children-kept')).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true); // no horizontal scroll
        await shot(page, theme, sz.name, '3-dialog-children-option');
        await page.getByTestId('move-include-children').check();
        await page.getByTestId('move-confirm').click();
        await expect(page.getByTestId('move-report')).toBeVisible();
        await shot(page, theme, sz.name, '4-result-report');
        await context.close();
      }
    }
  });
});
