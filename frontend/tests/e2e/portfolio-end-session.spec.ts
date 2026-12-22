import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, startSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';

/**
 * Issue #2471: End Session in the Manage Session modal, opened from the Portfolio, must not leave the
 * Portfolio (real Backend with the mock SDK). Optional E2E_SHOTS_DIR writes one frame per theme at 1440.
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const FIXTURE = 'single_turn';
const DESKTOP = { width: 1440, height: 900 };

let api: Awaited<ReturnType<typeof getApi>>;
let seq = 0;

test.beforeAll(async () => {
  api = await getApi();
  await deleteAllProjects(api);
});

async function seed() {
  const projectId = await createProject(api, `endsess-${++seq}`);
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) { const id = await createSession(api, projectId, FIXTURE); await startSession(api, id); ids.push(id); }
  return { projectId, ids };
}

const sess = (p: Page, id: string) => p.locator(`[data-testid=portfolio-session-row][data-session-id="${id}"]`);
const toasts = (p: Page) => p.locator('[data-testid=portfolio-toast] .pf-toast-text');
const hash = (p: Page) => p.evaluate(() => location.hash);

async function open(browser: Browser, theme: Theme, startHash: string) {
  const context = await browser.newContext({ viewport: DESKTOP });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await page.goto(`/#${startHash}`);
  return { context, page };
}

async function toPortfolio(page: Page, projectId: string) {
  // in-app hash change keeps the stores (the stopped session stays the app's current session)
  await page.evaluate((pid) => { location.hash = `#/portfolio?project=${pid}`; }, projectId);
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
}

async function endFromManage(page: Page, id: string) {
  await sess(page, id).getByTestId('portfolio-menu-button').click();
  await page.getByTestId('portfolio-menu-item-manage').click();
  await page.getByRole('button', { name: /End Session/ }).click();
}

test.describe('Portfolio: End Session from the Manage modal (#2471)', () => {
  test('row menu -> Manage -> End Session keeps URL, filters and selection; row Stopped; toast', async ({ browser }) => {
    const { projectId, ids } = await seed();
    const { context, page } = await open(browser, 'light', `/portfolio?project=${projectId}`);
    await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
    for (const id of ids) await expect(sess(page, id)).toHaveAttribute('data-status', /idle|processing/, { timeout: 20_000 });

    // search filter + selection of another session
    await page.getByTestId('portfolio-options-button').click();
    await page.getByTestId('portfolio-search-input').fill('single');
    await page.keyboard.press('Escape');
    await sess(page, ids[1]).getByTestId('portfolio-menu-button').click();
    await page.getByTestId('portfolio-menu-item-select').click();
    await expect(page.getByTestId('portfolio-selection-count')).toContainText('1 selected');

    const before = await hash(page);
    expect(before).toContain(`/portfolio?project=${projectId}`);
    await endFromManage(page, ids[0]);

    await expect(sess(page, ids[0])).toHaveAttribute('data-status', 'stopped', { timeout: 20_000 });
    await expect(toasts(page).filter({ hasText: 'Ended' })).toHaveCount(1);
    expect(await hash(page)).toBe(before);
    await expect(page.getByTestId('portfolio-selection-count')).toContainText('1 selected');
    await page.getByTestId('portfolio-options-button').click();
    await expect(page.getByTestId('portfolio-search-input')).toHaveValue('single');
    await context.close();
  });

  test('the stopped session is the app\'s current session', async ({ browser }) => {
    const { projectId, ids } = await seed();
    const { context, page } = await open(browser, 'light', `/session/${ids[0]}`);
    await expect(page.locator('.app-shell')).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(1500);
    await toPortfolio(page, projectId);
    const before = await hash(page);
    await endFromManage(page, ids[0]);
    await expect(sess(page, ids[0])).toHaveAttribute('data-status', 'stopped', { timeout: 20_000 });
    await expect(toasts(page).filter({ hasText: 'Ended' })).toHaveCount(1);
    expect(await hash(page)).toBe(before);
    await context.close();
  });

  for (const theme of THEMES) {
    test(`frame after End Session (${theme})`, async ({ browser }) => {
      const { projectId, ids } = await seed();
      const { context, page } = await open(browser, theme, `/portfolio?project=${projectId}`);
      await expect(sess(page, ids[0])).toHaveAttribute('data-status', /idle|processing/, { timeout: 20_000 });
      await endFromManage(page, ids[0]);
      await expect(sess(page, ids[0])).toHaveAttribute('data-status', 'stopped', { timeout: 20_000 });
      await expect(toasts(page).filter({ hasText: 'Ended' })).toHaveCount(1);
      expect(await hash(page)).toContain(`/portfolio?project=${projectId}`);
      if (SHOTS_DIR) {
        mkdirSync(SHOTS_DIR, { recursive: true });
        await page.screenshot({ path: path.join(SHOTS_DIR, `end-session-${theme}-1440.png`) });
      }
      await context.close();
    });
  }
});
