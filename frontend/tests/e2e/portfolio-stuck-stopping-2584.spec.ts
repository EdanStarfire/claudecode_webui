import { test, expect, type Browser, type Page } from '@playwright/test';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';

/**
 * Issue #2584: a session TERMINATING for 30 s or more is "stuck stopping": the row menu enables Start and adds
 * Force stop, the Manage modal shows "Stuck stopping" and a Force stop button; a Start refused with 409 "still
 * stopping" surfaces its text in a toast. Sessions are real (never started); their list payload is rewritten to
 * `terminating` with a controlled `state_changed_at`. E2E_SHOTS_DIR writes one sheet per theme x width.
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [
  { name: '1440', size: { width: 1440, height: 900 } },
  { name: '390', size: { width: 390, height: 844 } },
];
let api: Awaited<ReturnType<typeof getApi>>;

test.beforeAll(async () => {
  api = await getApi();
  await deleteAllProjects(api);
});

async function seed() {
  const projectId = await createProject(api, `stuck-${Date.now()}`);
  const fresh = await createSession(api, projectId, 'single_turn');
  const stuck = await createSession(api, projectId, 'single_turn');
  return { projectId, fresh, stuck };
}

async function open(browser: Browser, theme: Theme, viewport: { width: number; height: number }, s: Awaited<ReturnType<typeof seed>>) {
  const context = await browser.newContext({ viewport });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((x: any) => {
      if (x.session_id === s.fresh) return { ...x, state: 'terminating', state_changed_at: ago(5_000), updated_at: ago(5_000) };
      if (x.session_id === s.stuck) return { ...x, state: 'terminating', state_changed_at: ago(120_000), updated_at: ago(1_000) };
      return x;
    });
    await route.fulfill({ response: res, json: body });
  });
  await page.goto(`/#/portfolio?project=${s.projectId}`);
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  return { context, page };
}

const row = (p: Page, id: string) => p.locator(`[data-testid=portfolio-session-row][data-session-id="${id}"]`);
const menuBtn = (r: ReturnType<typeof row>) => r.getByTestId('portfolio-menu-button');
const closeModal = async (p: Page) => {
  await p.locator('#manageSessionModal .btn-close').click();
  await expect(p.locator('#manageSessionModal')).toBeHidden();
};
const item = (p: Page, key: string) => p.getByTestId(`portfolio-menu-item-${key}`);

test.describe('Stuck stopping (#2584)', () => {
  test('row menu: a fresh terminating session keeps Start disabled, a stuck one offers Start and Force stop', async ({ browser }) => {
    const s = await seed();
    const { context, page } = await open(browser, 'light', VIEWPORTS[0].size, s);
    await menuBtn(row(page, s.fresh)).click();
    await expect(item(page, 'start')).toBeDisabled();
    await expect(item(page, 'force-stop')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await menuBtn(row(page, s.stuck)).click();
    await expect(item(page, 'start')).toBeEnabled();
    await expect(item(page, 'force-stop')).toBeVisible();
    await context.close();
  });

  test('Force stop calls terminate; a 409 "still stopping" on Start shows its text', async ({ browser }) => {
    const s = await seed();
    const { context, page } = await open(browser, 'light', VIEWPORTS[0].size, s);
    await page.route(`**/api/sessions/${s.stuck}/start`, (route) => route.fulfill({ status: 409, json: { detail: 'Session is still stopping; retry in a few seconds' } }));
    await menuBtn(row(page, s.stuck)).click();
    await item(page, 'start').click();
    await expect(page.locator('.pf-toast-text', { hasText: /still stopping/ })).toBeVisible();
    const terminate = page.waitForRequest((r) => r.url().includes(`/api/sessions/${s.stuck}/terminate`) && r.method() === 'POST');
    await menuBtn(row(page, s.stuck)).click();
    await item(page, 'force-stop').click();
    await terminate;
    await expect(page.locator('.pf-toast-text', { hasText: /Force stopped/ })).toBeVisible();
    await context.close();
  });

  test('Manage modal: Stuck stopping notice and Force stop; a fresh one shows Stopping… only', async ({ browser }) => {
    const s = await seed();
    const { context, page } = await open(browser, 'light', VIEWPORTS[0].size, s);
    await menuBtn(row(page, s.fresh)).click();
    await item(page, 'manage').click();
    await expect(page.getByTestId('stopping-notice')).toContainText('Stopping…');
    await expect(page.getByTestId('force-stop')).toHaveCount(0);
    await closeModal(page);
    await menuBtn(row(page, s.stuck)).click();
    await item(page, 'manage').click();
    await expect(page.getByTestId('stopping-notice')).toContainText('Stuck stopping');
    await expect(page.getByTestId('force-stop')).toBeVisible();
    await context.close();
  });

  test('contact sheets: 4 themes x 1440 / 390', async ({ browser }) => {
    test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR to capture');
    test.setTimeout(600_000);
    for (const theme of THEMES) {
      for (const vp of VIEWPORTS) {
        const frames: Frame[] = [];
        const s = await seed();
        const { context, page } = await open(browser, theme, vp.size, s);
        await expect(row(page, s.stuck)).toBeVisible();
        await frame(page, theme, 'Portfolio: two terminating sessions', frames);
        await menuBtn(row(page, s.fresh)).click();
        await expect(item(page, 'start')).toBeDisabled();
        await frame(page, theme, 'row menu: terminating < 30 s (Start disabled)', frames);
        await page.keyboard.press('Escape');
        await menuBtn(row(page, s.stuck)).click();
        await expect(item(page, 'force-stop')).toBeVisible();
        await frame(page, theme, 'row menu: stuck stopping (Start + Force stop)', frames);
        await item(page, 'manage').click();
        await expect(page.getByTestId('force-stop')).toBeVisible();
        await expect(page.locator('#manageSessionModal')).toHaveCSS('opacity', '1'); // fade-in finished
        await frame(page, theme, 'Manage modal: Stuck stopping + Force stop', frames);
        await closeModal(page);
        await page.route(`**/api/sessions/${s.stuck}/start`, (route) => route.fulfill({ status: 409, json: { detail: 'Session is still stopping; retry in a few seconds' } }));
        await menuBtn(row(page, s.stuck)).click();
        await item(page, 'start').click();
        await expect(page.locator('.pf-toast-text', { hasText: /still stopping/ })).toBeVisible();
        await frame(page, theme, 'toast: 409 still stopping', frames);
        await sheet(browser, SHOTS_DIR!, `stuck-stopping__${theme}__${vp.name}`, `#2584 ${theme} @ ${vp.name}px`, frames, vp.size.width > 800 ? 3 : 5);
        await context.close();
      }
    }
  });
});
