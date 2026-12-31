import { test, expect, type Browser, type Page } from '@playwright/test';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';

/**
 * Issue #2703: edit a follow-up in place on At a Glance. A real Backend (mock SDK) supplies projects and sessions; the follow-up
 * reads and the PATCH are supplied in the browser so a conflict and every list position are reachable.
 *   E2E_SHOTS_DIR  write one contact sheet per theme x width
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const WIDTHS = [1440, 390, 360];
const THEME_SET: readonly Theme[] = SHOTS_DIR ? THEMES : ['light'];
const WIDTH_SET = SHOTS_DIR ? WIDTHS : [1440, 360];
const ids: Record<string, string> = {};
const MIN = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

const fu = (id: string, what: string, extra: any = {}) => ({
  followup_id: id, session_id: ids.billing, direction: 'you', who: null, what, why: null, due: null, status: 'open', source: 'agent',
  closed_by: null, close_reason: null, close_sent: false, created_at: ago(2 * 86_400_000), updated_at: ago(MIN), closed_at: null, agent_updated: false,
  reply: null, undelivered_reply: null, revision: 1, agent_note: null, closed_how: null, closed_after_reply: false, last_reply: null,
  session_deleted: false, ...extra,
});
const fixture = () => [
  fu('a', 'Approve the refund wording sent to legal', { why: 'The agent needs sign-off before it notifies customers.', due: inDays(0) }),
  fu('b', 'Reply from Dana on the invoice export, which is still missing the tax column', { direction: 'others', who: 'Dana', due: inDays(8) }),
  fu('c', 'Ask legal about data retention for exports', { status: 'snoozed', due: inDays(4), source: 'owner' }),
];

type Ctl = { open: any[]; conflict: boolean };
async function routes(page: Page, ctl: Ctl) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any) => ({ ...s, is_processing: false, finished_turn_count: 1, read_up_to: 1, run_number: 1 }));
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/attention', (route) => route.fulfill({ json: { schema_version: 1, generated_at: new Date().toISOString(), sessions: [] } }));
  const fleet = (route: any) => route.fulfill({ json: { followups: ctl.open, today: inDays(0), utc_offset_minutes: -new Date().getTimezoneOffset() } });
  await page.route('**/api/followups?*', fleet);
  await page.route('**/api/followups', fleet);
  await page.route('**/api/followups/closed*', (route) => route.fulfill({ json: { followups: [], total: 0, days: 3, keep_days: 3 } }));
  await page.route('**/api/sessions/*/followups/*', async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    const id = route.request().url().split('/').pop()!;
    const body = route.request().postDataJSON();
    const item = ctl.open.find((f) => f.followup_id === id)!;
    if (ctl.conflict) {
      const current = { ...item, what: 'Changed by the agent meanwhile', revision: item.revision + 1, agent_updated: true };
      ctl.open = ctl.open.map((f) => (f.followup_id === id ? current : f));
      return route.fulfill({ status: 409, json: { detail: { code: 'revision_conflict', message: 'changed', current } } });
    }
    const { expected_revision: _r, ...changes } = body;
    const next = { ...item, ...changes, revision: item.revision + 1 };
    if (next.status === 'snoozed' && !next.due) next.status = 'open';
    ctl.open = ctl.open.map((f) => (f.followup_id === id ? next : f));
    await route.fulfill({ json: { success: true, followup: next, changed: true } });
  });
}

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  const pid = await createProject(api, 'Alpha Project');
  ids.billing = await createSession(api, pid, 'billing-api');
});

async function open(browser: Browser, theme: Theme, width: number, ctl: Ctl) {
  const context = await browser.newContext({ viewport: { width, height: width >= 860 ? 900 : 844 }, hasTouch: width < 860 });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await routes(page, ctl);
  await page.goto('/#/at-a-glance');
  await expect(page.getByTestId('at-a-glance-view')).toBeVisible({ timeout: 20_000 });
  return { context, page };
}
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
const rowOf = (page: Page, text: string) => page.locator('[data-aag-row]').filter({ hasText: text });
const toRow = async (page: Page, text: string) => {
  await rowOf(page, text).first().evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await page.waitForTimeout(150);
};

for (const theme of THEME_SET) {
  for (const width of WIDTH_SET) {
    test(`edit a follow-up: ${theme} ${width}`, async ({ browser }) => {
      test.setTimeout(120_000);
      const ctl: Ctl = { open: fixture(), conflict: false };
      const { context, page } = await open(browser, theme, width, ctl);
      const frames: Frame[] = [];
      const row = rowOf(page, 'Approve the refund wording');
      const edit = row.getByTestId('aag-fu-edit');
      await expect(edit).toBeVisible({ timeout: 15_000 });
      await expect(edit).toHaveAttribute('title', 'Edit');
      if (width < 860) expect((await edit.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await toRow(page, 'Approve the refund wording');
      expect(await noHScroll(page)).toBe(true);
      await frame(page, theme, `1 Edit button on the row · ${theme} ${width}`, frames);

      await edit.click();
      await row.getByTestId('aag-fu-what-input').fill('');
      await row.getByTestId('aag-fu-dir-others').check();
      await row.getByTestId('aag-fu-due-clear').click();
      await row.getByTestId('aag-fu-edit-submit').click();
      await expect(row.getByTestId('aag-fu-field-error')).toHaveCount(3);
      await toRow(page, 'Approve the refund wording');
      await row.getByTestId('aag-fu-edit-submit').scrollIntoViewIfNeeded();
      expect(await noHScroll(page)).toBe(true);
      await frame(page, theme, `2 Open form with errors at the fields · ${theme} ${width}`, frames);

      await row.getByTestId('aag-fu-what-input').fill('Approve the refund wording (edited)');
      await row.getByTestId('aag-fu-who-input').fill('Legal');
      await row.getByTestId('aag-fu-due-input').fill(inDays(7));
      ctl.conflict = true;
      await row.getByTestId('aag-fu-edit-submit').click();
      await expect(rowOf(page, 'Changed by the agent meanwhile').getByTestId('aag-fu-error')).toContainText('changed elsewhere');
      const conflicted = rowOf(page, 'Changed by the agent meanwhile');
      await expect(conflicted.getByTestId('aag-fu-what-input')).toHaveValue('Approve the refund wording (edited)');
      await toRow(page, 'Changed by the agent meanwhile');
      await conflicted.getByTestId('aag-fu-error').scrollIntoViewIfNeeded();
      expect(await noHScroll(page)).toBe(true);
      await frame(page, theme, `3 Conflict message, text kept · ${theme} ${width}`, frames);
      await conflicted.getByTestId('aag-fu-cancel').click();
      await expect(page.getByTestId('aag-fu-editor-edit')).toHaveCount(0);

      ctl.conflict = false;
      const snoozed = rowOf(page, 'Ask legal about data retention');
      await snoozed.getByTestId('aag-fu-edit').click();
      await snoozed.getByTestId('aag-fu-due-clear').click();
      await expect(snoozed.getByTestId('aag-fu-edit-clears-snooze')).toBeVisible();
      await toRow(page, 'Ask legal about data retention');
      await snoozed.getByTestId('aag-fu-edit-submit').scrollIntoViewIfNeeded();
      expect(await noHScroll(page)).toBe(true);
      await frame(page, theme, `4 Snoozed: clearing the date returns it to open · ${theme} ${width}`, frames);

      await snoozed.getByTestId('aag-fu-edit-submit').click();
      await expect(page.getByTestId('aag-snoozed')).toHaveCount(0);
      await expect(page.getByTestId('aag-section-next-actions').getByText('Ask legal about data retention')).toBeVisible();
      await context.close();
      if (SHOTS_DIR) await sheet(browser, SHOTS_DIR, `${theme}__${width}`, `At a Glance edit follow-up · ${theme} · ${width}px`, frames, width > 800 ? 2 : 4);
    });
  }
}
