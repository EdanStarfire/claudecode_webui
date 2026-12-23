import { test, expect } from '@playwright/test';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { SCENARIOS, serveTurns } from './helpers/turnsFixture';

/**
 * Issue #2487 (Portfolio P14, PR-1): Retry-After is honoured by the stints and turn stores.
 * Real Backend (mock SDK) supplies sessions; the stints / turns endpoints are intercepted: the first
 * request(s) answer 503 + Retry-After, later ones succeed. Asserts the retry waits the server value.
 */
const ids: Record<string, string> = {};

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  const pid = await createProject(api, 'Alpha Project');
  ids.docs = await createSession(api, pid, 'docs-rewrite');
});

test('stints: one automatic retry after Retry-After, no failure notice', async ({ page }) => {
  const log: { at: number; status: number; since: number }[] = [];
  let failNext = false;
  await page.route('**/api/portfolio/stints**', async (route) => {
    const u = new URL(route.request().url());
    const since = Number(u.searchParams.get('since'));
    const until = Number(u.searchParams.get('until'));
    const fail = failNext;
    failNext = false;
    log.push({ at: Date.now(), status: fail ? 503 : 200, since });
    if (fail) return route.fulfill({ status: 503, headers: { 'Retry-After': '2' }, json: { detail: { code: 'audit_unavailable' } } });
    const t = Date.now() / 1000;
    await route.fulfill({
      json: {
        server_time: t, since, until, sessions: [{
          session_id: ids.docs, created_at: t - 40 * 86400, first_seen_at: t - 40 * 86400, has_lifecycle_rows: true,
          stints: [{ type: 'processing', start: t - 7200, end: t - 3600 }],
        }],
      },
    });
  });
  await page.goto('/#/portfolio');
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator(`[data-session-id="${ids.docs}"] [data-stint]`).first()).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(1500); // let the initial loads settle
  const before = log.length;
  failNext = true; // the next (older-window) request answers 503 + Retry-After: 2
  await page.getByTestId('portfolio-range-6w').click();
  await expect.poll(() => log.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(before + 2);
  const [first, second] = log.slice(before);
  expect(first.status).toBe(503);
  expect(second.since).toBe(first.since); // the very same range is retried
  expect(second.at - first.at).toBeGreaterThanOrEqual(1900);
  await expect(page.getByTestId('portfolio-stints-notice')).toHaveCount(0);
});

test('turn panel: 503 index_building with Retry-After waits the server value', async ({ page }) => {
  const calls: number[] = [];
  await page.route('**/api/sessions/*/turns*', async (route) => {
    const url = new URL(route.request().url());
    const sc = SCENARIOS['docs-rewrite'];
    if (calls.length < 2) { // open() issues two parallel pages
      calls.push(Date.now());
      return route.fulfill({ status: 503, headers: { 'Retry-After': '3' }, json: { detail: { code: 'index_building' } } });
    }
    calls.push(Date.now());
    await route.fulfill({ json: serveTurns(sc, url.searchParams) });
  });
  await page.goto('/#/portfolio');
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await page.evaluate((id) => { location.hash = `/portfolio?panel=${id}`; }, ids.docs);
  const panel = page.getByTestId('turn-panel');
  await expect(panel).toBeVisible();
  await expect(panel).not.toHaveAttribute('aria-busy', 'true', { timeout: 15_000 });
  await expect(page.getByTestId('turn-meta')).toBeVisible();
  expect(calls.length).toBeGreaterThanOrEqual(3);
  expect(calls[2] - calls[0]).toBeGreaterThanOrEqual(2900);
  expect(calls[2] - calls[0]).toBeLessThan(5000); // not the 2 s x attempt fallback chain
});
