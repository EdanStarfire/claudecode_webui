import { test, expect, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, startSession, deleteAllProjects } from '../helpers/api';
import { applyThemeOnLoad, type Theme } from './helpers/contrast';

/**
 * Issue #2472: Mark unread must stick while the session is current and subscribed, and a turn that
 * completes while the session is only subscribed (not displayed) becomes and stays unread.
 * Real Backend (mock SDK). The owner's race was "next poll starts ~100 ms after Mark unread", which
 * happens at once here; SETTLE_MS covers several poll cycles. E2E_SHOTS_DIR writes a contact sheet.
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const SETTLE_MS = 8_000;
let api: Awaited<ReturnType<typeof getApi>>;

test.beforeAll(async () => {
  api = await getApi();
  await deleteAllProjects(api);
});

const row = (p: Page, id: string) => p.locator(`[data-testid=portfolio-session-row][data-session-id="${id}"]`);

async function seed() {
  const projectId = await createProject(api, `unread2472-${Date.now()}`);
  const sid = await createSession(api, projectId, 'single_turn');
  await startSession(api, sid);
  return { projectId, sid };
}
const turn = (sid: string) =>
  expect.poll(async () => (await api.post(`/api/sessions/${sid}/messages`, { data: { message: 'hello' } })).status(), { timeout: 20_000 }).toBe(200);
const serverState = async (sid: string) => (await (await api.get(`/api/sessions/${sid}`)).json());

/** Open the session (displayed -> viewed), then go to the Portfolio with it still current/subscribed. */
async function openThenPortfolio(browser: any, theme: Theme, projectId: string, sid: string, opts: { turnFirst?: boolean } = { turnFirst: true }) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await page.goto(`/#/session/${sid}`);
  await expect(page.locator('.header-indicator.connected')).toBeVisible({ timeout: 20_000 });
  if (opts.turnFirst) {
  await turn(sid);
  await expect.poll(async () => { const s = await serverState(sid); const d = s.session ?? s; return !!d.last_completion_at && !!d.read_through_at && d.read_through_at >= d.last_completion_at; }, { timeout: 30_000 }).toBe(true);
  }
  await page.goto(`/#/portfolio?project=${projectId}`);
  await expect(row(page, sid)).toBeVisible({ timeout: 20_000 });
  await expect(row(page, sid)).not.toHaveAttribute('aria-label', /unread/);
  return { context, page };
}

async function shot(page: Page, theme: Theme, label: string) {
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, `unread2472__${label}__${theme}__1440.png`) });
}

for (const theme of ['light', 'dark'] as Theme[]) {
  test.describe(`Mark unread sticks (#2472, ${theme})`, () => {
    test('row menu: stays unread across polls and a reload, while the session is current', async ({ browser }) => {
      const { projectId, sid } = await seed();
      const { context, page } = await openThenPortfolio(browser, theme, projectId, sid);
      await row(page, sid).getByTestId('portfolio-menu-button').click();
      await page.getByTestId('portfolio-menu-item-mark-unread').click();
      await expect(row(page, sid)).toHaveAttribute('aria-label', /unread/);
      await page.waitForTimeout(SETTLE_MS);
      await expect(row(page, sid)).toHaveAttribute('aria-label', /unread/);
      await shot(page, theme, 'row-menu-after');
      await page.reload();
      await expect(row(page, sid)).toHaveAttribute('aria-label', /unread/, { timeout: 20_000 });
      const d = await serverState(sid);
      expect((d.session ?? d).read_through_at).toBeNull();
      await context.close();
    });

    test('Manage Session modal: same, with the session as the current session', async ({ browser }) => {
      const { projectId, sid } = await seed();
      const { context, page } = await openThenPortfolio(browser, theme, projectId, sid);
      await row(page, sid).getByTestId('portfolio-menu-button').click();
      await page.getByTestId('portfolio-menu-item-manage').click();
      await page.getByRole('button', { name: /Mark Unread/ }).click();
      await expect(row(page, sid)).toHaveAttribute('aria-label', /unread/, { timeout: 10_000 });
      await page.waitForTimeout(SETTLE_MS);
      await expect(row(page, sid)).toHaveAttribute('aria-label', /unread/);
      await page.reload();
      await expect(row(page, sid)).toHaveAttribute('aria-label', /unread/, { timeout: 20_000 });
      await context.close();
    });
  });
}

// The mock SDK stamps fixture-time (1970) completions, which the client's optimistic local viewed
// timestamp (set on opening) would mask in the row, so AC7 / regression assert the SERVER state:
// read_through_at is the record the poll used to overwrite.
const viewedState = async (sid: string) => { const d = await serverState(sid); const s = d.session ?? d; return { completed: !!s.last_completion_at, viewed: s.read_through_at as string | null }; };

test('AC7: a turn that completes while the session is only subscribed is not marked viewed', async ({ browser }) => {
  const { projectId, sid } = await seed();
  const { context } = await openThenPortfolio(browser, 'light', projectId, sid, { turnFirst: false });
  await turn(sid);
  await expect.poll(async () => (await viewedState(sid)).completed, { timeout: 30_000 }).toBe(true);
  await new Promise((r) => setTimeout(r, SETTLE_MS));
  expect((await viewedState(sid)).viewed).toBeNull();
  await context.close();
});

test('regression: opening the session still marks it viewed', async ({ browser }) => {
  const { projectId, sid } = await seed();
  const { context, page } = await openThenPortfolio(browser, 'light', projectId, sid, { turnFirst: false });
  await turn(sid);
  await expect.poll(async () => (await viewedState(sid)).completed, { timeout: 30_000 }).toBe(true);
  expect((await viewedState(sid)).viewed).toBeNull();
  await page.goto(`/#/session/${sid}`);
  await expect.poll(async () => (await viewedState(sid)).viewed, { timeout: 15_000 }).not.toBeNull();
  await context.close();
});
