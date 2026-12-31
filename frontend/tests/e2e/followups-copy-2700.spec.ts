import { test, expect, type Browser, type Page } from '@playwright/test';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';

/**
 * Issue #2700: the copy icon of the Follow-ups report. Report and lists are intercepted; the clipboard is replaced in the
 * page (records writes, can refuse).
 *   E2E_SHOTS_DIR  one contact sheet per theme and width: idle, busy, check mark, refused (error note, text kept open)
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [
  { name: '1440', size: { width: 1440, height: 900 } },
  { name: '390', size: { width: 390, height: 844 } },
  { name: '360', size: { width: 360, height: 740 } },
];
const THEME_SET: readonly Theme[] = SHOTS_DIR ? THEMES : ['light'];
const VP_SET = SHOTS_DIR ? VIEWPORTS : [VIEWPORTS[2]];

const totals = { completed: { total: 1, by_owner: 1, by_agent: 0, by_system: 0 }, ignored: 0, new: 2, median_close_seconds: 3600, followup_responses: 3, prompts_answered: 1, turns_started: 4, agent_asked_first: 0.5 };
const days = Array.from({ length: 7 }, (_, i) => ({ date: `2026-12-${24 + i}`, completed: 0, new: i === 6 ? 2 : 0, turn_started: i, followup_response: 1, prompt_answered: 0 }));
const item = (o: any = {}) => ({ followup_id: 'f1', session_id: 's1', session_name: 'Alpha session', project_id: 'p1', project_name: 'Alpha', session_deleted: false, what: 'Ship the docs', who: null, direction: 'you', status: 'done', source: 'agent', created_at: '2026-12-25T10:00:00+00:00', closed_at: '2026-12-28T10:00:00+00:00', closed_by: 'owner', close_reason: 'Verified', action_count: 2, last_action_at: '2026-12-28T10:00:00+00:00', ...o });
const REPORT = (d: number) => ({
  days: d, data_complete_from: 1, period: { start: '2026-12-24', end: '2026-12-30', start_ts: 1798070400, end_ts: 1798675200, starts_before_data: false },
  previous_period: { available: true }, totals, previous_totals: totals, per_day: days, per_session: [], per_session_other: null,
  completed_with_actions: { total: 1, items: [item()] }, open_with_actions: { total: 0, items: [] }, open_without_action: 0,
});

async function open(browser: Browser, theme: Theme, viewport: { width: number; height: number }, state: { delay: number; failLists: boolean }) {
  const context = await browser.newContext({ viewport, hasTouch: viewport.width < 600 });
  await applyThemeOnLoad(context, theme);
  await context.addInitScript(() => {
    (window as any).__clip = [];
    (window as any).__deny = false;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t: string) => { if ((window as any).__deny) throw new Error('denied'); (window as any).__clip.push(t); } } });
  });
  const page = await context.newPage();
  await page.route('**/api/followups/report*', (route) => route.fulfill({ json: REPORT(Number(new URL(route.request().url()).searchParams.get('days') || 7)) }));
  await page.route('**/api/followups/actions*', async (route) => {
    await new Promise((r) => setTimeout(r, state.delay));
    if (state.failLists) return route.fulfill({ status: 500, json: { detail: 'x' } });
    const done = new URL(route.request().url()).searchParams.get('status') === 'done';
    await route.fulfill({ json: { followups: done ? [item()] : [], total: done ? 1 : 0 } });
  });
  await page.goto('/#/followups?view=report&days=7');
  await expect(page.getByTestId('fh-copy')).toBeVisible({ timeout: 20_000 });
  return { context, page };
}
const clip = (p: Page) => p.evaluate(() => (window as any).__clip as string[]);

for (const theme of THEME_SET) {
  for (const vp of VP_SET) {
    test(`follow-ups copy icon: ${theme} ${vp.name}`, async ({ browser }) => {
      test.setTimeout(120_000);
      const state = { delay: 0, failLists: false };
      const { context, page } = await open(browser, theme, vp.size, state);
      const frames: Frame[] = [];
      const btn = page.getByTestId('fh-copy');
      const h2 = page.locator('#fh-completed-h');
      await expect(btn).toHaveAttribute('aria-label', 'Copy report as text');
      expect((await btn.innerText()).trim()).toBe('');
      // same line as the heading
      const hb = (await h2.boundingBox())!;
      const bb = (await btn.boundingBox())!;
      expect(bb.y + bb.height / 2).toBeGreaterThan(hb.y);
      expect(bb.y + bb.height / 2).toBeLessThan(hb.y + hb.height);
      if (vp.size.width < 600) expect(await btn.evaluate((e) => [getComputedStyle(e, '::before').width, getComputedStyle(e, '::before').height])).toEqual(['44px', '44px']);
      await frame(page, theme, 'idle', frames);
      // busy: slow lists
      state.delay = 1500;
      await btn.click();
      await expect(btn).toBeDisabled();
      await expect(btn).toHaveAttribute('aria-busy', 'true');
      const busyBox = (await btn.boundingBox())!;
      expect([busyBox.width, busyBox.height]).toEqual([bb.width, bb.height]);
      await frame(page, theme, 'busy (disabled, same size)', frames);
      await expect(btn).toHaveAttribute('title', 'Copied!', { timeout: 10_000 });
      expect((await clip(page)).at(-1)).toMatch(/^Follow-ups, Dec 24/);
      await expect(page.getByTestId('fh-copy-live')).toHaveText('Copied the report as text.');
      await frame(page, theme, 'copied (check mark, tooltip Copied!)', frames);
      await expect(btn).toHaveAttribute('title', 'Copy report as text', { timeout: 4000 });
      // refused clipboard: error note, text kept open
      state.delay = 0;
      await page.evaluate(() => { (window as any).__deny = true; });
      await btn.click();
      await expect(page.getByTestId('copy-icon-note')).toContainText('Could not copy');
      await expect(page.getByTestId('fh-copied')).toHaveAttribute('open', '');
      await frame(page, theme, 'clipboard refused (note, text to select open)', frames);
      await expect(page.getByTestId('copy-icon-note')).toHaveCount(0, { timeout: 7000 });
      await expect(page.getByTestId('fh-copied')).toHaveAttribute('open', '');
      // lists cannot be read
      state.failLists = true;
      await btn.click();
      await expect(page.getByTestId('copy-icon-note')).toContainText('Could not read the lists');
      await frame(page, theme, 'lists unreadable (error)', frames);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      if (SHOTS_DIR) await sheet(browser, SHOTS_DIR, `followups-copy__${theme}__${vp.name}`, `Follow-ups copy icon: ${theme} ${vp.name}`, frames, vp.size.width <= 600 ? 3 : 2);
      await context.close();
    });
  }
}
