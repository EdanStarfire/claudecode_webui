import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { applyThemeOnLoad, currentTheme, type Theme } from './helpers/contrast';
import { SCENARIOS, serveTurns } from './helpers/turnsFixture';

/**
 * Issue #2731: the summary comparison page hosts the turn panel, lists Unmarked rows and marks single asks.
 *
 * Real Backend (mock SDK) supplies the session; the stored jobs, totals and marks are served in the browser by a small
 * in-memory twin of the endpoints (the SQL rules are covered by backend/tests/test_issue_2731_marks.py).
 *   E2E_SHOTS_DIR  write single-state frames (light and dark, 1440x900, 390x844 and 360x780)
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [
  { name: '1440x900', size: { width: 1440, height: 900 } },
  { name: '390x844', size: { width: 390, height: 844 } },
  { name: '360x780', size: { width: 360, height: 780 } },
];
const THEME_SET: readonly Theme[] = SHOTS_DIR ? ['light', 'dark'] : ['light'];
const VP_SET = SHOTS_DIR ? VIEWPORTS : [VIEWPORTS[0]];
const NOW = Date.now() / 1000;
const SCENARIO = SCENARIOS['docs-rewrite'];
const PAGE = 25;

type Row = Record<string, any>;
let sessionId = '';
let db: Row[] = [];
let jobRequests = 0;
let putBodies: any[] = [];

function makeRow(i: number, over: Row = {}): Row {
  return {
    job_id: `j${i}`, session_id: sessionId, session_name: 'Docs rewrite', result_id: `r${i}`, run: 1, turn: 2 + (i % 3), ts: NOW - i * 60, status: 'done', reason: null,
    rule: 'sentence', rule_headline: `Row ${i}: the rule-based headline of this turn.`, headline: `Row ${i}: rewrote the install guide`, outcome: 'finished',
    changed: ['docs/install.md'], asks: [], ask_marks: null, agent_followup: false, dropped_asks: 0, duration_s: 2.4, cost_usd: 0.0019, mark: null, link: true, debug: false, ...over,
  };
}
const ASKS = [{ what: 'Merge the index now', quote: 'Should I merge the index now?' }, { what: 'Check the replica first', quote: 'Or check the replica first?' }];
const withAsks = (i: number, over: Row = {}) => makeRow(i, { outcome: 'needs_you', asks: ASKS, ask_marks: [null, null], ...over });

function stats() {
  const done = db.filter((r) => r.status === 'done');
  const marked = done.filter((r) => r.mark);
  const asks = done.flatMap((r) => (r.asks || []).map((_: any, k: number) => ({ mark: r.ask_marks?.[k] ?? null, fu: r.agent_followup })));
  const right = asks.filter((a) => a.mark === 'right');
  const wrong = asks.filter((a) => a.mark === 'wrong');
  return {
    days: 14, since: NOW - 14 * 86400, totals: { jobs: done.length + db.filter((r) => r.status === 'failed').length, done: done.length, failed: db.filter((r) => r.status === 'failed').length, skipped: 0, cost_usd: 0.0812 },
    by_reason: [], per_day: [], median_duration_s: 2.6, unmarked: done.filter((r) => !r.mark).length, marked: marked.length,
    good: marked.filter((r) => r.mark === 'good').length, bad: marked.filter((r) => r.mark === 'bad').length, good_share: marked.length ? marked.filter((r) => r.mark === 'good').length / marked.length : null,
    asks: { total: asks.length, marked: right.length + wrong.length, right: right.length, wrong: wrong.length, right_share: right.length + wrong.length ? right.length / (right.length + wrong.length) : null, right_without_followup: right.filter((a) => !a.fu).length },
  };
}

async function routes(page: Page) {
  jobRequests = 0;
  putBodies = [];
  await page.route('**/api/summarizer/jobs**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === 'PUT') {
      const body = JSON.parse(req.postData() || '{}');
      const parts = url.pathname.split('/'); // /api/summarizer/jobs/{id}[/asks/{i}]/mark
      const row = db.find((r) => r.job_id === parts[4]);
      putBodies.push({ path: url.pathname, ...body });
      if (parts[5] === 'asks') row!.ask_marks = row!.ask_marks.map((m: any, k: number) => (k === Number(parts[6]) ? body.mark : m));
      else row!.mark = body.mark;
      return route.fulfill({ json: { success: true } });
    }
    jobRequests++;
    const before = url.searchParams.get('before');
    const unmarked = url.searchParams.get('unmarked') === 'true';
    const status = url.searchParams.get('status');
    const list = db.filter((r) => (!before || r.ts < Number(before)) && (!unmarked || (r.status === 'done' && !r.mark)) && (!status || r.status === status)).slice(0, PAGE);
    return route.fulfill({ json: { jobs: list.map((r) => ({ ...r })) } });
  });
  await page.route('**/api/summarizer/stats*', (route) => route.fulfill({ json: stats() }));
  await page.route('**/api/sessions/*/turns*', (route) => route.fulfill({ json: serveTurns(SCENARIO, new URL(route.request().url()).searchParams) }));
}

async function open(browser: Browser, theme: Theme, viewport: { width: number; height: number }, hash = '/settings/summarizer-comparison', extra: Record<string, unknown> = {}) {
  const context = await browser.newContext({ viewport, ...extra });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await routes(page);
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
const rows = (page: Page) => page.getByTestId('summarizer-row');
const rowById = (page: Page, id: string) => page.locator(`[data-testid=summarizer-row][data-job-id="${id}"]`);

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  const pid = await createProject(api, 'Alpha Project');
  sessionId = await createSession(api, pid, 'single_turn');
});

test('scenario 1: open and close a turn after three loaded pages keeps the row in view and loads nothing again', async ({ browser }) => {
  db = Array.from({ length: 75 }, (_, i) => makeRow(i));
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  await expect(rows(page)).toHaveCount(25, { timeout: 20_000 });
  await page.getByTestId('summarizer-more').click();
  await expect(rows(page)).toHaveCount(50);
  await page.getByTestId('summarizer-more').click();
  await expect(rows(page)).toHaveCount(75);
  const target = rowById(page, 'j60');
  await target.scrollIntoViewIfNeeded();
  const scroller = page.locator('.section-body');
  const topBefore = await scroller.evaluate((el) => el.scrollTop);
  const requests = jobRequests;
  await target.getByTestId('row-open-turn').click();
  await expect(page).toHaveURL(new RegExp(`panel=${sessionId}.*turn=\\d|turn=\\d.*panel=${sessionId}`));
  await expect(page.getByTestId('turn-panel')).toBeVisible({ timeout: 15_000 });
  await expect(rows(page)).toHaveCount(75); // the page stays loaded behind the panel
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('turn-panel')).toHaveCount(0);
  await expect(page).not.toHaveURL(/panel=/);
  expect(Math.abs((await scroller.evaluate((el) => el.scrollTop)) - topBefore)).toBeLessThan(2);
  await expect(rows(page)).toHaveCount(75);
  expect(jobRequests).toBe(requests); // no rows were loaded again
  await expect(target.getByTestId('row-open-turn')).toBeFocused();
  const box = await target.boundingBox();
  expect(box!.y + box!.height).toBeGreaterThan(0);
  expect(box!.y).toBeLessThan(900);
  // Back closes the panel too, and a reload with the panel open reopens it
  await target.getByTestId('row-open-turn').click();
  await expect(page.getByTestId('turn-panel')).toBeVisible({ timeout: 15_000 });
  await page.goBack();
  await expect(page.getByTestId('turn-panel')).toHaveCount(0);
  await target.getByTestId('row-open-turn').click();
  await expect(page.getByTestId('turn-panel')).toBeVisible({ timeout: 15_000 });
  await page.reload();
  await expect(page.getByTestId('turn-panel')).toBeVisible({ timeout: 20_000 });
  await context.close();
});

test('scenario 2: 60 finished, 20 marked, 5 failed: Unmarked lists 40 and the count says 40', async ({ browser }) => {
  db = [
    ...Array.from({ length: 60 }, (_, i) => makeRow(i, { mark: i % 3 === 0 ? 'good' : null })),
    ...Array.from({ length: 5 }, (_, i) => makeRow(100 + i, { status: 'failed', reason: 'timeout', headline: null, outcome: null, changed: null, asks: null, ts: NOW - (100 + i) * 60 })),
  ];
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  await expect(page.getByTestId('summarizer-unmarked-count')).toContainText('40 unmarked', { timeout: 20_000 });
  await page.getByTestId('summarizer-filter').selectOption('unmarked');
  await expect(rows(page)).toHaveCount(25);
  await page.getByTestId('summarizer-more').click();
  await expect(rows(page)).toHaveCount(40);
  await expect(page.getByTestId('summarizer-more')).toHaveCount(0);
  for (const status of await page.getByTestId('row-status').allTextContents()) expect(status).toContain('Done');
  await context.close();
});

test('scenario 3: with Unmarked active a row marked Good and then Bad stays in place and ends as Bad', async ({ browser }) => {
  db = Array.from({ length: 6 }, (_, i) => makeRow(i));
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  await expect(rows(page)).toHaveCount(6, { timeout: 20_000 });
  await page.getByTestId('summarizer-filter').selectOption('unmarked');
  await expect(rows(page)).toHaveCount(6);
  const row = rowById(page, 'j2');
  const gap = async () => (await row.boundingBox())!.y - (await rowById(page, 'j1').boundingBox())!.y; // scrolling aside, the order and spacing hold
  const spacing = await gap();
  await row.getByTestId('mark-good').click();
  await expect(row.getByTestId('mark-good')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('summarizer-unmarked-count')).toContainText('5 unmarked');
  await row.getByTestId('mark-bad').click();
  await expect(row.getByTestId('mark-bad')).toHaveAttribute('aria-pressed', 'true');
  await expect(row.getByTestId('mark-good')).toHaveAttribute('aria-pressed', 'false');
  await expect(rows(page)).toHaveCount(6);
  expect(await gap()).toBe(spacing);
  expect(await rows(page).nth(2).getAttribute('data-job-id')).toBe('j2');
  await page.getByTestId('summarizer-refresh').click(); // a refresh drops it from the list
  await expect(rows(page)).toHaveCount(5);
  await context.close();
});

test('scenario 4: two asks marked Right and Wrong survive a reload and the row stays unmarked', async ({ browser }) => {
  db = [withAsks(0, { agent_followup: true }), makeRow(1)];
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  const row = rowById(page, 'j0');
  await expect(row).toBeVisible({ timeout: 20_000 });
  await expect(rowById(page, 'j1').getByTestId('ask-right')).toHaveCount(0); // asks only on rows that have them
  await expect(row.getByTestId('ask-followup')).toHaveCount(2);
  await row.getByTestId('ask-right').nth(0).click();
  await row.getByTestId('ask-wrong').nth(1).click();
  await expect(row.getByTestId('ask-right').nth(0)).toHaveAttribute('aria-pressed', 'true');
  await expect(row.getByTestId('ask-wrong').nth(1)).toHaveAttribute('aria-pressed', 'true');
  expect(putBodies.map((b) => b.mark)).toEqual(['right', 'wrong']);
  await expect(page.getByTestId('total-asks')).toContainText('50 %');
  await expect(page.getByTestId('total-asks-nofollowup')).toContainText('0 Right without');
  await page.reload();
  const again = rowById(page, 'j0');
  await expect(again.getByTestId('ask-right').nth(0)).toHaveAttribute('aria-pressed', 'true');
  await expect(again.getByTestId('ask-wrong').nth(1)).toHaveAttribute('aria-pressed', 'true');
  await expect(again.getByTestId('mark-good')).toHaveAttribute('aria-pressed', 'false');
  await expect(again.getByTestId('mark-bad')).toHaveAttribute('aria-pressed', 'false');
  await context.close();
});

test('rows of an earlier run or a deleted session keep their text instead of the button', async ({ browser }) => {
  db = [makeRow(0, { link: false }), makeRow(1, { link: false, session_name: null })];
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  await expect(rows(page)).toHaveCount(2, { timeout: 20_000 });
  await expect(page.getByTestId('row-open-turn')).toHaveCount(0);
  await expect(page.getByTestId('row-no-turn').nth(0)).toHaveText('Turn is from an earlier run');
  await expect(page.getByTestId('row-no-turn').nth(1)).toHaveText('Session deleted');
  await context.close();
});

// Issue #2735: on a coarse pointer the text of every button in the row's action line is centered in its 44 px button
async function expectCentered(page: Page, testId: string) {
  const metrics = await rows(page).nth(0).getByTestId(testId).first().evaluate((el) => {
    const r = el.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(el);
    const t = range.getBoundingClientRect();
    return { h: r.height, dx: Math.abs((t.left + t.width / 2) - (r.left + r.width / 2)), dy: Math.abs((t.top + t.height / 2) - (r.top + r.height / 2)) };
  });
  expect(metrics.h).toBeGreaterThanOrEqual(43.5);
  expect(metrics.dx).toBeLessThanOrEqual(2);
  expect(metrics.dy).toBeLessThanOrEqual(2);
}

for (const width of [390, 360]) for (const theme of ['light', 'dark'] as Theme[]) {
  test(`${theme} ${width} px touch: no horizontal scroll, 44 px targets and centered button text (#2735)`, async ({ browser }) => {
    db = [withAsks(0, { agent_followup: true, debug: true })];
    const { context, page } = await open(browser, theme, { width, height: 780 }, '/settings/summarizer-comparison', { hasTouch: true, isMobile: true });
    await expect(rows(page)).toHaveCount(1, { timeout: 20_000 });
    expect(await noHScroll(page)).toBe(true);
    for (const id of ['ask-right', 'ask-wrong', 'mark-good', 'mark-bad', 'row-open-turn', 'row-debug']) await expectCentered(page, id);
    await context.close();
  });
}

for (const theme of THEME_SET) {
  for (const vp of VP_SET) {
    test(`frames: ${theme} ${vp.name}`, async ({ browser }) => {
      db = [
        withAsks(0, { agent_followup: true, ask_marks: ['right', null], debug: true }), withAsks(1, { mark: 'good', ask_marks: ['wrong', 'right'] }), makeRow(2), makeRow(3),
        ...Array.from({ length: 36 }, (_, i) => makeRow(10 + i, { mark: i % 2 ? 'good' : null })),
      ];
      const first = await open(browser, theme, vp.size, '/settings/summarizer-comparison', vp.size.width < 600 ? { hasTouch: true, isMobile: true } : {});
      await expect(rows(first.page).first()).toBeVisible({ timeout: 20_000 });
      await first.page.getByTestId('summarizer-filter').selectOption('unmarked');
      await expect(rows(first.page).first()).toBeVisible();
      await first.page.getByTestId('summarizer-unmarked-count').scrollIntoViewIfNeeded();
      await first.page.waitForTimeout(300);
      await shot(first.page, theme, vp.name, '01-unmarked-filter-and-count');
      await rowById(first.page, 'j0').getByTestId('ask-right').first().scrollIntoViewIfNeeded();
      await first.page.waitForTimeout(300);
      await shot(first.page, theme, vp.name, '02-ask-right-wrong-buttons');
      await first.page.getByTestId('total-asks').scrollIntoViewIfNeeded();
      await first.page.waitForTimeout(300);
      await shot(first.page, theme, vp.name, '03-totals');
      await rowById(first.page, 'j0').getByTestId('row-open-turn').scrollIntoViewIfNeeded();
      await first.page.waitForTimeout(300);
      await shot(first.page, theme, vp.name, '04-row-buttons');
      await rowById(first.page, 'j2').getByTestId('row-open-turn').click();
      await expect(first.page.getByTestId('turn-panel')).toBeVisible({ timeout: 15_000 });
      await first.page.waitForTimeout(600);
      await shot(first.page, theme, vp.name, '05-turn-panel-over-the-page');
      await first.context.close();
    });
  }
}
