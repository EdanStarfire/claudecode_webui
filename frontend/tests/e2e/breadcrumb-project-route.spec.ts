import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { THEMES, applyThemeOnLoad } from './helpers/contrast';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';

/**
 * Issue #2572: opening a project-scoped Portfolio makes that project the browsing project (the crumb and the session dropdown follow the route).
 * Real Backend with the mock SDK; fixture-named sessions as in portfolio-shell.spec.ts.
 */
const ids: Record<string, string> = {};

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  ids.alpha = await createProject(api, 'Alpha Project');
  ids.beta = await createProject(api, 'Beta Project');
  await createSession(api, ids.alpha, 'pf-a1');
  ids.b1 = await createSession(api, ids.beta, 'pf-b1');
});

test('browsing Beta, opening Alpha\'s Portfolio: the crumb says Alpha and the session dropdown lists Alpha\'s sessions', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/#/session/${ids.b1}`);
  const crumb = page.locator('.project-crumb .crumb-text');
  await expect(crumb).toHaveText('Beta Project', { timeout: 20_000 });
  await page.evaluate((h) => { location.hash = h; }, `/portfolio?project=${ids.alpha}`);
  await expect(crumb).toHaveText('Alpha Project');
  await page.getByLabel('Switch session').click();
  const dd = page.locator('.bc-session-dropdown');
  await expect(dd).toContainText('Sessions in Alpha Project');
  await expect(dd).toContainText('pf-a1');
  await expect(dd).not.toContainText('pf-b1');
  await page.mouse.click(700, 600); // an outside click must not snap the crumb back to the session's project
  await expect(crumb).toHaveText('Alpha Project');
});

// Sheet frames (4 themes x 1440 / 390): only when E2E_SHOTS_DIR is set
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
for (const theme of THEMES) {
  for (const vp of [{ name: '1440', width: 1440, height: 900 }, { name: '390', width: 390, height: 844 }]) {
    test(`frame: ${theme} ${vp.name}`, async ({ browser }) => {
      test.skip(!SHOTS_DIR, 'E2E_SHOTS_DIR not set');
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
      await applyThemeOnLoad(context, theme);
      const page = await context.newPage();
      await page.goto(`/#/session/${ids.b1}`);
      await expect(page.locator('.project-crumb .crumb-text')).toHaveText('Beta Project', { timeout: 20_000 });
      await page.evaluate((h) => { location.hash = h; }, `/portfolio?project=${ids.alpha}`);
      await expect(page.locator('.project-crumb .crumb-text')).toHaveText('Alpha Project');
      mkdirSync(SHOTS_DIR!, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS_DIR!, `${theme}__${vp.name}.png`), clip: { x: 0, y: 0, width: vp.width, height: 140 } });
      await context.close();
    });
  }
}
