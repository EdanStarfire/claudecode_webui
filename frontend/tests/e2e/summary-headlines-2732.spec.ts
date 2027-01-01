import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';
import { SCENARIOS, serveTurns } from './helpers/turnsFixture';

/**
 * Issue #2732: summary headlines on At a Glance (Unread), the turn panel (Since you last looked / recent turns, the summary block)
 * and the Summarizer settings (switch + shadow-mode figures).
 *
 * Real Backend (mock SDK) supplies projects, sessions and the config endpoint; the attention data, the turns pages and the live
 * events are supplied in the browser so every state is reachable (no real summarizer model is involved).
 *   E2E_SHOTS_DIR  write single-state screenshots per theme x width
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const WIDTHS = [1440, 768, 390, 360];
const THEME_SET: readonly Theme[] = SHOTS_DIR ? (['light', 'dark'] as Theme[]).filter((t) => THEMES.includes(t)) : ['light'];
const WIDTH_SET = SHOTS_DIR ? WIDTHS : [1440, 360];
const NAMES = ['docs-rewrite', 'nightly-report'];
const ids: Record<string, string> = {};
const idToName: Record<string, string> = {};
const MIN = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const MARKUP = '**Nightly** <b>report</b>: two endpoints regressed [details](http://example.test/x)';
const DOCS_SUMMARY = 'Docs rewrite: install and quickstart merged into two pages; troubleshooting still open';

type Ctl = { summary: boolean; pending: any[]; wake: (() => void) | null; latest?: { text: string; changed: string[] } };
const LONG_HEADLINE = 'Docs rewrite: the install and quickstart pages are merged into three pages with redirects; troubleshooting is still open'; // 120 chars
const FOUR_CHANGES = ['Merged the install guides into one page', 'Quickstart is now a 5-minute path', 'Added redirects for the old URLs', 'Troubleshooting page left open'];
const unreadOf = (name: string, ctl: Ctl) => {
  if (name === 'docs-rewrite') return { finished_turns: 7, read_up_to: 6, headline: { text: 'Docs rewrite: install and quickstart pages are done', rule: 'heading' }, summary: ctl.summary ? { text: DOCS_SUMMARY } : null, headline_missing: false, finished_at: ago(40 * MIN) };
  return { finished_turns: 9, read_up_to: 3, headline: { text: 'The nightly report for Dec 22 has two regressed endpoints, and a long list of slow endpoints follows in the next paragraphs of the report', rule: 'sentence' }, summary: ctl.summary ? { text: MARKUP } : null, headline_missing: false, finished_at: ago(70 * MIN) };
};
const attentionFor = (name: string, ctl: Ctl) => ({ session_id: ids[name], project_id: null, state: 'idle', prompts: [], error: null, unread: unreadOf(name, ctl) });
const SESSION_STATE: Record<string, any> = {
  'docs-rewrite': { finished_turn_count: 7, read_up_to: 6, last_completion_at: ago(40 * MIN) },
  'nightly-report': { finished_turn_count: 9, read_up_to: 3, last_completion_at: ago(70 * MIN) },
};

async function routes(page: Page, ctl: Ctl) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any) => ({ ...s, is_processing: false, state: 'active', last_activity_at: ago(120 * MIN), ...(SESSION_STATE[idToName[s.session_id]] ?? {}) }));
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/attention', (route) => route.fulfill({ json: { schema_version: 1, generated_at: new Date().toISOString(), sessions: NAMES.map((n) => attentionFor(n, ctl)) } }));
  await page.route('**/api/sessions/*/turns*', async (route) => {
    const url = new URL(route.request().url());
    const sc = SCENARIOS[idToName[url.pathname.split('/')[3]]];
    if (!sc) return route.fulfill({ status: 404, json: { detail: 'none' } });
    const body = serveTurns(sc, url.searchParams);
    if (ctl.summary) {
      for (const t of body.turns) {
        if (t.status !== 'done' || !t.headline || t.headline.rule === 'error') continue;
        if (t.number === sc.latest || t.number === sc.latest - 1) {
          t.headline = { ...t.headline, summary: t.number === sc.latest && ctl.latest ? ctl.latest : { text: t.number === sc.latest ? DOCS_SUMMARY : `${MARKUP}`, changed: ['Merged the install guides into one page', 'Quickstart is now a 5-minute path', 'Added redirects for the old URLs'] } };
        }
      }
    }
    await route.fulfill({ json: body });
  });
  await page.route('**/api/poll', async (route) => {
    const since = JSON.parse(route.request().postData() || '{}')?.ui?.since ?? 0;
    const real = route.fetch().catch(() => null);
    const woken = new Promise<'wake'>((res) => { ctl.wake = () => res('wake'); });
    const first = await Promise.race([real, woken]);
    if (first === 'wake' || ctl.pending.length) {
      const events = ctl.pending.splice(0);
      return route.fulfill({ json: { backend_status: 'ok', ui: { events, next_cursor: since, evicted: false } } }).catch(() => undefined);
    }
    if (!first) return route.abort().catch(() => undefined);
    return route.fulfill({ response: first }).catch(() => undefined);
  });
}
async function push(ctl: Ctl, event: any) { ctl.pending.push(event); ctl.wake?.(); }

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  const pid = await createProject(api, 'Alpha Project');
  for (const n of NAMES) { ids[n] = await createSession(api, pid, n); idToName[ids[n]] = n; }
});

async function open(browser: Browser, theme: Theme, width: number, ctl: Ctl, hash: string) {
  const context = await browser.newContext({ viewport: { width, height: width >= 860 ? 900 : 844 } });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await routes(page, ctl);
  await page.goto(hash);
  return { context, page };
}
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
async function shot(page: Page, theme: Theme, width: number, name: string) {
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, `2732-${name}-${theme}-${width}.png`) });
}

for (const theme of THEME_SET) {
  for (const width of WIDTH_SET) {
    test(`unread row: rule headline first, summary replaces it in place: ${theme} ${width}`, async ({ browser }) => {
      test.setTimeout(120_000);
      const ctl: Ctl = { summary: false, pending: [], wake: null };
      const { context, page } = await open(browser, theme, width, ctl, '/#/at-a-glance');
      const unread = page.getByTestId('aag-section-unread');
      await expect(unread.getByTestId('aag-headline')).toHaveCount(2, { timeout: 20_000 });
      await expect(page.getByTestId('auto-generated-mark')).toHaveCount(0);
      const rule = await unread.getByTestId('aag-headline').allTextContents();
      expect(rule.join(' ')).toContain('Docs rewrite: install and quickstart pages are done');
      await shot(page, theme, width, 'unread-before');

      // focus a control on the first row, then the summary arrives: same row, same order, focus kept
      const firstRow = unread.locator('[data-aag-row]').first();
      const rowText = await firstRow.getAttribute('data-aag-row');
      const markRead = firstRow.getByTestId('aag-mark-read');
      await markRead.focus();
      ctl.summary = true;
      for (const n of NAMES) await push(ctl, { type: 'attention_changed', data: { session_id: ids[n], reason: 'summary_changed', attention: attentionFor(n, ctl) } });
      await expect(page.getByTestId('auto-generated-mark')).toHaveCount(2, { timeout: 10_000 });
      expect(await unread.locator('[data-aag-row]').first().getAttribute('data-aag-row')).toBe(rowText);
      await expect(markRead).toBeFocused();
      const texts = await unread.getByTestId('aag-headline').allTextContents();
      expect(texts.join(' ')).toContain(MARKUP); // plain text: the markup is shown as written
      await expect(unread.locator('b, a[href*="example.test"]')).toHaveCount(0);
      expect(await noHScroll(page)).toBe(true);
      await shot(page, theme, width, 'unread-after');

      const mark = unread.getByTestId('auto-generated-mark').first();
      await expect(mark).toHaveAttribute('aria-label', /Auto-generated summary\. Rule-based headline: /);
      await expect(mark.locator('.agm-dot')).toBeVisible();
      await expect(mark.locator('.agm-word')).toBeHidden(); // issue #2747: icon only at every width
      await mark.hover();
      if (width > 800) await expect(page.getByTestId('auto-generated-tip')).toContainText('Rule-based headline:');
      else { await mark.focus(); await expect(page.getByTestId('auto-generated-tip')).toContainText('Rule-based headline:'); }
      expect(await noHScroll(page)).toBe(true);
      await shot(page, theme, width, 'tooltip');
      await context.close();
    });

    test(`turn panel: recent turns and what changed: ${theme} ${width}`, async ({ browser }) => {
      test.setTimeout(120_000);
      const ctl: Ctl = { summary: true, pending: [], wake: null };
      const { context, page } = await open(browser, theme, width, ctl, '/#/at-a-glance');
      const unread = page.getByTestId('aag-section-unread');
      await expect(unread.getByTestId('aag-headline')).toHaveCount(2, { timeout: 20_000 });
      await unread.locator('[data-aag-row]', { hasText: 'docs-rewrite' }).first().getByTestId('aag-open').click();
      await expect(page.getByTestId('turn-panel')).toBeVisible();
      const since = page.getByTestId('turn-since');
      await expect(since).toBeVisible({ timeout: 15_000 });
      await expect(since.getByTestId('auto-generated-mark').first()).toBeVisible();
      await expect(since.locator('b, a')).toHaveCount(0);
      expect(await noHScroll(page)).toBe(true);
      await shot(page, theme, width, 'since');

      const block = page.getByTestId('turn-summary');
      await expect(block).toBeVisible();
      await expect(block.getByTestId('turn-summary-headline')).toHaveText(DOCS_SUMMARY);
      if (width < 768) {
        await expect(block.locator('li').first()).toBeHidden(); // collapsed on a narrow screen
        await block.getByTestId('turn-summary-toggle').click();
      }
      await expect(block.locator('li')).toHaveCount(3);
      await expect(block.getByTestId('auto-generated-mark')).toBeVisible();
      await expect(page.getByTestId('turn-message')).toBeVisible(); // the final message stays
      await block.scrollIntoViewIfNeeded();
      expect(await noHScroll(page)).toBe(true);
      await shot(page, theme, width, 'summary-open');

      // a summary withdrawn (marked Bad) restores the rule headline in place
      const row7 = since.locator('[data-turn="7"] .pf-hl');
      await expect(row7).toContainText(DOCS_SUMMARY);
      await push(ctl, { type: 'summary_headline', data: { session_id: ids['docs-rewrite'], run: 1, turn: 7, rule_headline: 'Docs rewrite: install and quickstart pages are done', summary: null } });
      await expect(row7).toHaveText('Docs rewrite: install and quickstart pages are done');
      await expect(row7.getByTestId('auto-generated-mark')).toHaveCount(0);
      await context.close();
    });

    test(`turn panel: summary block states: ${theme} ${width}`, async ({ browser }) => {
      test.setTimeout(120_000);
      const ctl: Ctl = { summary: true, pending: [], wake: null, latest: { text: LONG_HEADLINE, changed: FOUR_CHANGES } };
      const { context, page } = await open(browser, theme, width, ctl, '/#/at-a-glance');
      const unread = page.getByTestId('aag-section-unread');
      await expect(unread.getByTestId('aag-headline')).toHaveCount(2, { timeout: 20_000 });
      await unread.locator('[data-aag-row]', { hasText: 'docs-rewrite' }).first().getByTestId('aag-open').click();
      const panel = page.getByTestId('turn-panel');
      const block = page.getByTestId('turn-summary');
      await expect(block).toBeVisible({ timeout: 15_000 });
      expect(LONG_HEADLINE).toHaveLength(120);

      // 1. long headline fully visible; four changes behind "Show 4 changes" on a narrow screen, open on a wide one
      const headline = block.getByTestId('turn-summary-headline');
      await expect(headline).toHaveText(LONG_HEADLINE);
      await expect.poll(() => headline.evaluate((el) => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= window.innerWidth)).toBe(true); // polled: the panel slides in
      // the description of the panel is the summary headline, and it is that one element (not a second, hidden copy)
      const describedBy = await panel.getAttribute('aria-describedby');
      expect(await page.locator(`#${describedBy}`).textContent()).toBe(LONG_HEADLINE);
      if (width < 768) {
        const toggle = block.getByTestId('turn-summary-toggle');
        await expect(toggle).toHaveText('Show 4 changes');
        await expect(toggle).toHaveAttribute('aria-expanded', 'false');
        await expect(block.locator('li').first()).toBeHidden();
        const box = await toggle.boundingBox();
        if (await page.evaluate(() => matchMedia('(pointer: coarse)').matches)) expect(box!.height).toBeGreaterThanOrEqual(44);
        expect(await noHScroll(page)).toBe(true);
        await block.scrollIntoViewIfNeeded();
        await shot(page, theme, width, 'summary-collapsed');
        await toggle.click();
        await expect(toggle).toHaveText('Hide changes');
      } else {
        await expect(block.getByTestId('turn-summary-toggle')).toHaveCount(0);
      }
      await expect(block.locator('li')).toHaveCount(4);
      expect(await noHScroll(page)).toBe(true);

      // 2. no changes: the headline alone, no toggle
      ctl.latest = { text: DOCS_SUMMARY, changed: [] };
      await push(ctl, { type: 'summary_headline', data: { session_id: ids['docs-rewrite'], run: 1, turn: 7, rule_headline: 'Docs rewrite: install and quickstart pages are done', summary: ctl.latest } });
      await expect(headline).toHaveText(DOCS_SUMMARY);
      await expect(block.getByTestId('turn-summary-toggle')).toHaveCount(0);
      await expect(block.locator('li')).toHaveCount(0);
      expect(await noHScroll(page)).toBe(true);
      await block.scrollIntoViewIfNeeded();
      await shot(page, theme, width, 'summary-headline-only');

      // 3. setting turned off while open: the block goes, the rest of the panel stays, focus stays where it was
      const bodyText = await page.getByTestId('turn-message').textContent();
      const next = panel.getByTestId('turn-body');
      await next.focus();
      ctl.summary = false;
      await push(ctl, { type: 'summary_headlines_changed', data: { enabled: false } });
      await expect(block).toHaveCount(0, { timeout: 10_000 });
      await expect(page.getByTestId('turn-message')).toHaveText(bodyText!);
      await expect(panel).toBeVisible();
      expect(await panel.getAttribute('aria-describedby')).toMatch(/headline/);
      await expect(next).toBeFocused();
      await context.close();
    });

    for (const host of ['at-a-glance', 'followups', 'portfolio']) {
      test(`turn panel opened from ${host}: icon only in the list, "✦ Auto" in the Summary block: ${theme} ${width}`, async ({ browser }) => {
        test.setTimeout(120_000);
        const ctl: Ctl = { summary: true, pending: [], wake: null };
        const { context, page } = await open(browser, theme, width, ctl, `/#/${host}?panel=${ids['docs-rewrite']}`);
        const since = page.getByTestId('turn-since');
        await expect(since).toBeVisible({ timeout: 20_000 });
        const marks = since.getByTestId('auto-generated-mark');
        await expect(marks.first()).toBeVisible();
        await expect(marks.first().locator('.agm-word')).toBeHidden();
        await expect(marks.first()).toHaveAttribute('aria-label', /Auto-generated summary\. Rule-based headline: /);
        // no empty gap: the headline text starts right after the icon
        const gap = await since.locator('.pf-hl').filter({ has: page.getByTestId('auto-generated-mark') }).first().evaluate((hl) => {
          const m = hl.querySelector('[data-testid="auto-generated-mark"]')!.getBoundingClientRect();
          return hl.getBoundingClientRect().right - m.right;
        });
        expect(gap).toBeGreaterThan(20);
        const block = page.getByTestId('turn-summary');
        await expect(block).toBeVisible();
        if (width < 768) await block.getByTestId('turn-summary-toggle').click();
        await expect(block.getByTestId('auto-generated-mark')).toContainText('Auto');
        await expect(block.locator('.agm-word')).toBeVisible();
        expect(await noHScroll(page)).toBe(true);
        await shot(page, theme, width, `since-${host}`);
        await context.close();
      });
    }

    test(`unread row on a touch device: 44 px target that leaves the row controls alone: ${theme} ${width}`, async ({ browser }) => {
      test.skip(width >= 768, 'touch devices are narrow here');
      test.setTimeout(120_000);
      const ctl: Ctl = { summary: true, pending: [], wake: null };
      const context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: true, isMobile: true });
      await applyThemeOnLoad(context, theme);
      const page = await context.newPage();
      await routes(page, ctl);
      await page.goto('/#/at-a-glance');
      const unread = page.getByTestId('aag-section-unread');
      await expect(unread.getByTestId('auto-generated-mark')).toHaveCount(2, { timeout: 20_000 });
      expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
      const mark = unread.getByTestId('auto-generated-mark').first();
      await mark.scrollIntoViewIfNeeded();
      // probe a grid around the mark: the points that resolve to the mark are its hit area
      const res = await mark.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        const controls = [...document.querySelectorAll('[data-testid="aag-section-unread"] button, [data-testid="aag-section-unread"] a')].map((b) => b.getBoundingClientRect());
        let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9, stolen = 0;
        for (let dx = -40; dx <= 40; dx += 1) for (let dy = -40; dy <= 40; dy += 1) {
          const x = cx + dx, y = cy + dy;
          if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
          const hit = document.elementFromPoint(x, y);
          const onMark = !!hit && (hit === el || el.contains(hit));
          const inControl = controls.some((c) => x >= c.left && x <= c.right && y >= c.top && y <= c.bottom);
          if (onMark) {
            if (inControl) stolen++;
            minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
          }
        }
        return { w: maxX - minX + 1, h: maxY - minY + 1, stolen, markW: r.width, cx, cy, left: minX, top: minY };
      });
      expect(res.markW).toBeLessThan(30); // the visible mark stays small
      expect(res.w).toBeGreaterThanOrEqual(44);
      expect(res.h).toBeGreaterThanOrEqual(44);
      expect(res.stolen).toBe(0);
      // a tap at the edge of the hit area opens the tooltip; a tap on a row control does not
      await page.touchscreen.tap(res.left + 1, res.cy);
      await expect(page.getByTestId('auto-generated-tip')).toContainText('Rule-based headline:');
      await unread.locator('[data-aag-row]').first().getByTestId('aag-follow-up').tap();
      await expect(page.getByTestId('auto-generated-tip')).toHaveCount(0);
      await expect(unread.locator('[data-aag-row]').first().getByTestId('aag-mark-read')).toBeVisible();
      expect(await noHScroll(page)).toBe(true);
      await context.close();
    });

    test(`unread row: the icon sits on the first line of a wrapping headline: ${theme} ${width}`, async ({ browser }) => {
      test.setTimeout(120_000);
      const ctl: Ctl = { summary: true, pending: [], wake: null };
      const { context, page } = await open(browser, theme, width, ctl, '/#/at-a-glance');
      const unread = page.getByTestId('aag-section-unread');
      await expect(unread.getByTestId('auto-generated-mark')).toHaveCount(2, { timeout: 20_000 });
      for (const line of await unread.getByTestId('aag-headline').all()) {
        const g = await line.evaluate((p) => {
          const m = p.querySelector('[data-testid="auto-generated-mark"]')!.getBoundingClientRect();
          const t = p.querySelector('.aag-hl-text')!;
          const rng = document.createRange(); rng.selectNodeContents(t);
          const first = rng.getClientRects()[0];
          return { markMid: m.top + m.height / 2, firstMid: first.top + first.height / 2, textLeft: t.getBoundingClientRect().left, markRight: m.right };
        });
        expect(Math.abs(g.markMid - g.firstMid)).toBeLessThanOrEqual(2);
        expect(g.textLeft - g.markRight).toBeLessThanOrEqual(8); // no empty gap where the word was
      }
      await context.close();
    });

    test(`turn panel: recent turns list on a narrow screen: ${theme} ${width}`, async ({ browser }) => {
      test.skip(width >= 768, 'narrow screens only');
      test.setTimeout(120_000);
      const ctl: Ctl = { summary: true, pending: [], wake: null };
      const { context, page } = await open(browser, theme, width, ctl, '/#/at-a-glance');
      const unread = page.getByTestId('aag-section-unread');
      await expect(unread.getByTestId('aag-headline')).toHaveCount(2, { timeout: 20_000 });
      await unread.locator('[data-aag-row]', { hasText: 'docs-rewrite' }).first().getByTestId('aag-open').click();
      const since = page.getByTestId('turn-since');
      await expect(since).toBeVisible({ timeout: 15_000 });
      const mark = since.getByTestId('auto-generated-mark').first();
      await expect(mark).toBeVisible();
      await expect(mark).toHaveAttribute('aria-label', /Auto-generated summary/);
      await expect(mark.locator('.agm-word')).toBeHidden(); // icon only
      // a headline is at most two lines, turn number and time stay on the row
      await expect.poll(() => since.locator('li button').evaluateAll((els) => Math.max(...els.map((b) => b.getBoundingClientRect().right)))).toBeLessThanOrEqual(width);
      const rows = await since.locator('li button').evaluateAll((els) => els.map((b) => {
        const hl = b.querySelector('.pf-hl') as HTMLElement;
        const lh = parseFloat(getComputedStyle(hl).lineHeight) || 16;
        return { lines: Math.round(hl.getBoundingClientRect().height / lh), tn: !!b.querySelector('.pf-tn'), tm: !!b.querySelector('.pf-tm'), right: b.getBoundingClientRect().right};
      }));
      expect(rows.length).toBeGreaterThan(1);
      for (const r of rows) { expect(r.lines).toBeLessThanOrEqual(2); expect(r.tn && r.tm).toBe(true); }
      await expect.poll(() => since.locator('li button').evaluateAll((els) => Math.max(...els.map((b) => b.getBoundingClientRect().right)))).toBeLessThanOrEqual(width); // after the panel slid in
      expect(await noHScroll(page)).toBe(true);
      await shot(page, theme, width, 'since-narrow');
      await context.close();
    });

    test(`settings: switch and shadow-mode figures: ${theme} ${width}`, async ({ browser }) => {
      test.setTimeout(120_000);
      const ctl: Ctl = { summary: false, pending: [], wake: null };
      const { context, page } = await open(browser, theme, width, ctl, '/#/settings/summarizer');
      await page.route('**/api/summarizer/stats*', (route) => route.fulfill({ json: { days: 90, since: 0, per_day: [], by_reason: [], totals: { jobs: 120, done: 115, failed: 5, skipped: 0, cost_usd: 1.2 }, by_kind: [], median_duration_s: 4, unmarked: 20, marked: 95, good: 88, bad: 7, good_share: 88 / 95, asks: { total: 0, marked: 0, right: 0, wrong: 0, right_share: null, right_without_followup: 0 } } }));
      await page.reload();
      const sw = page.getByTestId('summarizer-use-headlines');
      await expect(sw).toBeVisible({ timeout: 20_000 });
      await expect(sw).not.toBeChecked();
      await expect(page.getByTestId('summarizer-figures')).toContainText('95 marked, 93% Good, 4% of jobs failed');
      expect(await noHScroll(page)).toBe(true);
      await page.getByTestId('summarizer-figures').scrollIntoViewIfNeeded();
      await shot(page, theme, width, 'settings');
      await sw.click();
      await expect(sw).toBeChecked({ timeout: 10_000 });
      await sw.click(); // the switch never blocks and restores at once
      await expect(sw).not.toBeChecked({ timeout: 10_000 });
      await context.close();
    });
  }
}
