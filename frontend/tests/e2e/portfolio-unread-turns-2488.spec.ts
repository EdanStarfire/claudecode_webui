import { test, expect, type Page } from '@playwright/test';
import { getApi, createProject, createSession, startSession, deleteAllProjects } from '../helpers/api';

/**
 * Issue #2488: unread is the turn counter (finished_turn_count > read_up_to), not a clock.
 * Real Backend with the mock SDK. Scenario 1: a turn completes while another route is shown ->
 * unread; opening the session reports {turn: N} -> read. Scenario 2: Mark unread while the session
 * is displayed sticks (server read_up_to = count - 1 across polls), and the row is unread afterwards.
 */
let api: Awaited<ReturnType<typeof getApi>>;
const SETTLE_MS = 6_000;

test.beforeAll(async () => {
  api = await getApi();
  await deleteAllProjects(api);
});

const row = (p: Page, id: string) => p.locator(`[data-testid=portfolio-session-row][data-session-id="${id}"]`);
const state = async (sid: string) => { const d = await (await api.get(`/api/sessions/${sid}`)).json(); const s = d.session ?? d; return { count: s.finished_turn_count as number, read: s.read_up_to as number, unread: s.unread as boolean }; };
const turn = (sid: string) =>
  expect.poll(async () => (await api.post(`/api/sessions/${sid}/messages`, { data: { message: 'hello' } })).status(), { timeout: 20_000 }).toBe(200);

async function seed() {
  const projectId = await createProject(api, `unread2488-${Date.now()}`);
  const sid = await createSession(api, projectId, 'single_turn');
  await startSession(api, sid);
  return { projectId, sid };
}

test('a turn completing while another route is shown is unread; opening the session reads it', async ({ browser }) => {
  const { projectId, sid } = await seed();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(`/#/portfolio?project=${projectId}`);
  await expect(row(page, sid)).toBeVisible({ timeout: 20_000 });
  await expect(row(page, sid)).not.toHaveAttribute('aria-label', /unread/);

  await turn(sid);
  await expect.poll(async () => (await state(sid)).count, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
  await expect(row(page, sid)).toHaveAttribute('aria-label', /unread/, { timeout: 20_000 });
  const before = await state(sid);
  expect(before.unread).toBe(true);
  expect(before.read).toBeLessThan(before.count);

  await page.goto(`/#/session/${sid}`);
  await expect.poll(async () => { const s = await state(sid); return s.read === s.count && !s.unread; }, { timeout: 20_000 }).toBe(true);
  await page.goto(`/#/portfolio?project=${projectId}`);
  await expect(row(page, sid)).toBeVisible({ timeout: 20_000 });
  await expect(row(page, sid)).not.toHaveAttribute('aria-label', /unread/);
  await context.close();
});

test('Mark unread while the session is displayed sticks', async ({ browser }) => {
  const { projectId, sid } = await seed();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(`/#/session/${sid}`);
  await expect(page.locator('.header-indicator.connected')).toBeVisible({ timeout: 20_000 });
  await turn(sid);
  await expect.poll(async () => { const s = await state(sid); return s.count >= 1 && s.read === s.count; }, { timeout: 30_000 }).toBe(true);

  const { count } = await state(sid);
  expect((await page.request.post(`/api/sessions/${sid}/mark-unread`)).ok()).toBe(true);
  await page.waitForTimeout(SETTLE_MS); // several poll cycles, still displayed: nothing re-marks it
  const after = await state(sid);
  expect(after).toMatchObject({ count, read: count - 1, unread: true });

  await page.goto(`/#/portfolio?project=${projectId}`);
  await expect(row(page, sid)).toHaveAttribute('aria-label', /unread/, { timeout: 20_000 });
  await context.close();
});
