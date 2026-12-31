import { test, expect } from '@playwright/test';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';

/**
 * Issue #2715: the breadcrumb bar exists only in the full session view; "New project" and "Browse deleted sessions"
 * moved to the Portfolio options panel (also when the Portfolio is empty). Real Backend with the mock SDK.
 */
const ids: Record<string, string> = {};
const bar = '.breadcrumb-bar';

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  ids.alpha = await createProject(api, 'Alpha Project');
  ids.beta = await createProject(api, 'Beta Project');
  ids.empty = await createProject(api, 'Empty Project');
  ids.a1 = await createSession(api, ids.alpha, 'pf-a1');
  ids.b1 = await createSession(api, ids.beta, 'pf-b1');
});

for (const vp of [{ name: 'desktop', width: 1440, height: 900 }, { name: 'phone', width: 390, height: 844 }]) {
  test(`T1/T2: the bar is only in the session view and names its project (${vp.name})`, async ({ page }) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    for (const hash of ['/', '/portfolio', `/portfolio?project=${ids.alpha}`, '/followups', '/analytics', '/audit']) {
      await page.goto(`/#${hash}`);
      await expect(page.getByTestId('app-root')).toBeVisible({ timeout: 20_000 });
      await expect(page.locator(bar)).toHaveCount(0);
    }
    await page.goto(`/#/session/${ids.b1}`);
    await expect(page.locator('.project-crumb .crumb-text')).toHaveText('Beta Project', { timeout: 20_000 });
    await page.reload();
    await expect(page.locator('.project-crumb .crumb-text')).toHaveText('Beta Project', { timeout: 20_000 });
    // from the Portfolio of another project, the bar shows the opened session's project
    await page.goto(`/#/portfolio?project=${ids.alpha}`);
    await expect(page.locator(bar)).toHaveCount(0);
    await page.evaluate((h) => { location.hash = h; }, `/session/${ids.a1}`);
    await expect(page.locator('.project-crumb .crumb-text')).toHaveText('Alpha Project');
    await page.goBack();
    await expect(page.locator(bar)).toHaveCount(0);
    await page.goForward();
    await expect(page.locator('.project-crumb .crumb-text')).toHaveText('Alpha Project');
  });
}

test('T3: New project and Browse deleted sessions from the Portfolio options panel', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/#/portfolio');
  await expect(page.getByTestId('portfolio-view')).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('portfolio-options-button').click();
  await expect(page.getByTestId('portfolio-action-browse-deleted')).toHaveCount(0); // all projects: no single project
  await page.getByTestId('portfolio-action-new-project').click();
  await expect(page.locator('#createProjectModal')).toBeVisible();
  await page.locator('#createProjectModal').getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('#createProjectModal')).toBeHidden();
  await page.goto(`/#/portfolio?project=${ids.empty}`);
  // a project without sessions still has the control bar and the options panel
  await page.getByTestId('portfolio-options-button').click();
  await page.getByTestId('portfolio-action-browse-deleted').click();
  await expect(page.locator('#deletedAgentsModal')).toBeVisible();
});
