import { test, expect, type Browser, type Page } from '@playwright/test';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';

/**
 * Issue #2673 (follow-up history H4): the Completed section, visible snoozed items and the reply tags of Unread rows.
 *
 * A real Backend (mock SDK) supplies projects and sessions; the follow-up, attention, history and turns reads are supplied in the
 * browser so every close kind and every reply result is reachable.
 *   E2E_SHOTS_DIR  write one contact sheet per theme x width
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const WIDTHS = [1440, 390, 360];
const THEME_SET: readonly Theme[] = SHOTS_DIR ? THEMES : ['light'];
const WIDTH_SET = SHOTS_DIR ? WIDTHS : [1440, 360];
const NAMES = ['billing-api', 'docs-site', 'infra-runners'];
const ids: Record<string, string> = {};
const MIN = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

let seq = 0;
const fu = (name: string, what: string, extra: any = {}) => ({
  followup_id: `fu-${++seq}`, session_id: ids[name], direction: 'you', who: null, what, why: null, due: null, status: 'open', source: 'agent',
  closed_by: null, close_reason: null, close_sent: false, created_at: ago(2 * 86_400_000), updated_at: ago(MIN), closed_at: null, agent_updated: false,
  reply: null, undelivered_reply: null, revision: 2, agent_note: null, closed_how: null, closed_after_reply: false, last_reply: null,
  session_deleted: false, ...extra,
});
const closedRow = (name: string, what: string, extra: any = {}) => ({
  ...fu(name, what, { status: 'done' }), session_name: name, project_name: 'Alpha Project', sent_to_session: false, ...extra,
});
const last = (turn: number, outcome: string | null, mark_done = false) => ({ reply_id: 'r1', turn, run: 1, mark_done, outcome });

function fixture() {
  seq = 0;
  const closed = [
    closedRow('billing-api', 'Confirm the refund rule with finance', { closed_by: 'agent', closed_how: 'agent', closed_after_reply: true, close_reason: 'Finance confirmed 14 days in the thread.', closed_at: ago(20 * MIN), last_reply: last(2, 'agent_done') }),
    closedRow('billing-api', 'Rotate the staging API key', { closed_by: 'agent', closed_how: 'agent', close_reason: 'Rotated and verified.', closed_at: ago(5 * 60 * MIN) }),
    closedRow('docs-site', 'Approve the invoice template', { closed_by: 'owner', closed_how: 'owner', close_reason: 'Looks right to me.', closed_at: ago(9 * 60 * MIN) }),
    closedRow('infra-runners', 'Decide on the tax rounding', { closed_by: 'owner', closed_how: 'reply', close_reason: 'Round half up.', closed_at: ago(20 * 60 * MIN) }),
    closedRow('docs-site', 'Archive old exports', { status: 'ignored', closed_by: 'owner', closed_how: 'owner', close_reason: 'Not needed this quarter.', closed_at: ago(26 * 60 * MIN) }),
    closedRow('infra-runners', 'Check the retry budget', { closed_by: 'agent', closed_how: 'agent', closed_at: ago(30 * 60 * MIN) }),
    closedRow('billing-api', '<b>Review</b> the webhook log', { closed_by: 'owner', closed_how: 'owner', closed_at: ago(48 * 60 * MIN) }),
  ];
  const open = [
    fu('billing-api', 'Open item for context', { source: 'owner' }),
    fu('billing-api', 'Ask legal about data retention', { status: 'snoozed', source: 'owner', due: inDays(4) }),
    fu('docs-site', 'Follow up with the vendor', { status: 'snoozed', direction: 'others', who: 'Dana', due: inDays(6) }),
    fu('docs-site', 'Publish the migration guide', { agent_updated: true, agent_note: { text: 'Started; waiting on a review.', at: ago(5 * MIN) }, last_reply: last(2, 'agent_update') }),
    fu('infra-runners', 'Resize the build runners', { last_reply: last(2, 'no_update') }),
  ];
  return { closed, open };
}

type Ctl = { closed: any[]; open: any[] };
const SESSION_STATE = (id: string) => ({ is_processing: false, finished_turn_count: 2, read_up_to: 1, run_number: 1, last_completion_at: ago(30 * MIN), last_activity_at: ago(30 * MIN), ...(id ? {} : {}) });
async function routes(page: Page, ctl: Ctl) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any) => ({ ...s, ...SESSION_STATE(s.session_id) }));
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/attention', (route) => route.fulfill({
    json: {
      schema_version: 1, generated_at: new Date().toISOString(),
      sessions: NAMES.map((n) => ({ session_id: ids[n], project_id: null, state: 'idle', prompts: [], error: null,
        unread: { finished_turns: 2, read_up_to: 1, headline: { text: `${n}: finished the requested work`, rule: 'heading' }, headline_missing: false, finished_at: ago(30 * MIN), latest_turn: 2, trigger: 'followup_reply' } })),
    },
  }));
  await page.route('**/api/followups?*', (route) => route.fulfill({ json: { followups: ctl.open, today: inDays(0), utc_offset_minutes: -new Date().getTimezoneOffset() } }));
  await page.route('**/api/followups', (route) => route.fulfill({ json: { followups: ctl.open, today: inDays(0), utc_offset_minutes: -new Date().getTimezoneOffset() } }));
  await page.route('**/api/followups/closed*', (route) => route.fulfill({ json: { followups: ctl.closed, total: ctl.closed.length, days: 3, keep_days: 3 } }));
  await page.route('**/api/sessions/*/followups/*/history', (route) => route.fulfill({
    json: { history: [
      { at: ago(2 * 60 * MIN), actor: 'owner', from: 'open', to: 'replied', reason: null, turn: 2, run: 1, reply: { reply_id: 'r1', text: 'Use the 14 day rule and close it if finance agrees.', mark_done: false } },
      { at: ago(20 * MIN), actor: 'agent', from: 'replied', to: 'done', reason: 'Finance confirmed 14 days in the thread.', turn: 2, run: 1, after_reply: 'r1' },
    ] },
  }));
  await page.route('**/api/sessions/*/turns*', (route) => route.fulfill({ json: { turns: [{ number: 2, trigger: 'followup_reply', status: 'done' }] } }));
}

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  const pid = await createProject(api, 'Alpha Project');
  for (const n of NAMES) ids[n] = await createSession(api, pid, n);
});

async function open(browser: Browser, theme: Theme, width: number, ctl: Ctl) {
  const context = await browser.newContext({ viewport: { width, height: width >= 860 ? 900 : 844 } });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await routes(page, ctl);
  await page.goto('/#/at-a-glance');
  await expect(page.getByTestId('at-a-glance-view')).toBeVisible({ timeout: 20_000 });
  return { context, page };
}
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
const toTop = async (page: Page, testId: string) => {
  await page.getByTestId(testId).evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await page.waitForTimeout(150);
};

for (const theme of THEME_SET) {
  for (const width of WIDTH_SET) {
    test(`completed, snoozed and reply tags: ${theme} ${width}`, async ({ browser }) => {
      test.setTimeout(120_000);
      const ctl: Ctl = fixture();
      const { context, page } = await open(browser, theme, width, ctl);
      const frames: Frame[] = [];
      const completed = page.getByTestId('aag-section-completed');
      // Issue #2698: collapsed on arrival, last section with one column
      await expect(completed.getByTestId('aag-count')).toHaveText('7', { timeout: 15_000 });
      await expect(completed.getByTestId('aag-fold')).toHaveAttribute('aria-expanded', 'false');
      await expect(completed.getByTestId('aag-done-what').first()).toBeHidden();
      if (width <= 860) {
        const order = await page.locator('[data-testid^="aag-section-"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')));
        expect(order[order.length - 1]).toBe('aag-section-completed');
      }
      expect(await completed.getByTestId('aag-fold').evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
      await toTop(page, 'aag-section-completed');
      expect(await noHScroll(page)).toBe(true);
      await frame(page, theme, `0 Completed collapsed · ${theme} ${width}`, frames);
      await completed.getByTestId('aag-fold').click();
      await expect(completed.getByTestId('aag-fold')).toHaveAttribute('aria-expanded', 'true');
      await expect(completed.getByTestId('aag-done-what')).toHaveCount(5, { timeout: 15_000 });
      expect(await completed.getByTestId('aag-done-how').allTextContents()).toEqual([
        'Agent acted on your reply and closed it', 'Agent closed it', 'You closed it', 'You replied and closed it', 'You ignored it',
      ]);
      await expect(completed.getByTestId('aag-done-reason').first()).toContainText('from the agent');
      await expect(completed.locator('b')).toHaveCount(0);
      await toTop(page, 'aag-section-completed');
      expect(await noHScroll(page)).toBe(true);
      await frame(page, theme, `1 Completed, five shown · ${theme} ${width}`, frames);

      await completed.getByTestId('aag-completed-more').click();
      await expect(completed.getByTestId('aag-done-what')).toHaveCount(7);
      await completed.getByTestId('aag-done-what').nth(6).scrollIntoViewIfNeeded();
      await frame(page, theme, `2 Show 2 more · ${theme} ${width}`, frames);

      await toTop(page, 'aag-section-completed');
      await completed.getByTestId('aag-done-history-toggle').first().click();
      await expect(completed.getByTestId('aag-done-history-entry')).toHaveCount(2);
      expect(await noHScroll(page)).toBe(true);
      await frame(page, theme, `3 History expanded · ${theme} ${width}`, frames);

      const snoozed = page.getByTestId('aag-section-next-actions').getByTestId('aag-snoozed');
      await expect(snoozed.getByText('Bring back now')).toHaveCount(1);
      await toTop(page, 'aag-section-next-actions');
      await snoozed.scrollIntoViewIfNeeded();
      await frame(page, theme, `4 Snoozed, dimmed, Bring back now · ${theme} ${width}`, frames);

      const unread = page.getByTestId('aag-section-unread');
      await expect(unread.getByTestId('aag-reply-tag')).toHaveCount(3, { timeout: 15_000 });
      expect(await unread.getByTestId('aag-reply-result').allTextContents()).toEqual(expect.arrayContaining([
        expect.stringContaining('closed it'), expect.stringContaining('updated it'), expect.stringContaining('No update'),
      ]));
      await toTop(page, 'aag-section-unread');
      expect(await noHScroll(page)).toBe(true);
      await frame(page, theme, `5 Unread reply tags (closed / updated / no update) · ${theme} ${width}`, frames);
      await context.close();

      ctl.closed = [];
      const second = await open(browser, theme, width, ctl);
      await second.page.getByTestId('aag-section-completed').getByTestId('aag-fold').click();
      await expect(second.page.getByTestId('aag-section-completed').getByTestId('aag-empty')).toBeVisible({ timeout: 15_000 });
      await toTop(second.page, 'aag-section-completed');
      await frame(second.page, theme, `6 Completed, empty · ${theme} ${width}`, frames);
      await second.context.close();

      if (SHOTS_DIR) await sheet(browser, SHOTS_DIR, `${theme}__${width}`, `At a Glance H4 · ${theme} · ${width}px`, frames, width > 800 ? 2 : 3);
    });
  }
}

// Issue #2698 T4: crossing the 860 px boundary keeps the opened Completed section and a half-written reply, and re-orders the blocks
// without remounting them (the same DOM nodes survive).
test('resize across 860 px keeps Completed open, the typed reply and the DOM nodes (#2698)', async ({ browser }) => {
  test.setTimeout(90_000);
  const { context, page } = await open(browser, 'light', 1440, fixture());
  const completed = page.getByTestId('aag-section-completed');
  await expect(completed.getByTestId('aag-count')).toHaveText('7', { timeout: 15_000 });
  await completed.getByTestId('aag-fold').click();
  const next = page.getByTestId('aag-section-next-actions');
  await next.getByTestId('aag-fu-respond').first().click();
  const reply = next.getByTestId('aag-fu-reply-text');
  await reply.fill('half written reply');
  await page.evaluate(() => {
    (window as any).__aagNodes = ['completed', 'next-actions'].map((k) => document.querySelector(`[data-testid="aag-section-${k}"]`));
  });
  const order = () => page.locator('[data-testid^="aag-section-"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')!.slice(12)));
  for (const [w, last] of [[860, 'completed'], [861, 'schedule-health'], [390, 'completed']] as const) {
    await page.setViewportSize({ width: w, height: 900 });
    await expect.poll(async () => (await order()).at(-1)).toBe(last);
    await expect(completed.getByTestId('aag-fold')).toHaveAttribute('aria-expanded', 'true');
    await expect(reply).toHaveValue('half written reply');
    expect(await page.evaluate(() => (window as any).__aagNodes.every((n: Element, i: number) =>
      n === document.querySelector(`[data-testid="aag-section-${['completed', 'next-actions'][i]}"]`) && n.isConnected))).toBe(true);
  }
  expect(await noHScroll(page)).toBe(true);
  await context.close();
});
