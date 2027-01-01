import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';
import { SCENARIOS, serveTurns } from './helpers/turnsFixture';

/**
 * Issue #2732: summary headlines on At a Glance (Unread), the turn panel (Since you last looked / recent turns, "what changed")
 * and the Summarizer settings (switch + shadow-mode figures).
 *
 * Real Backend (mock SDK) supplies projects, sessions and the config endpoint; the attention data, the turns pages and the live
 * events are supplied in the browser so every state is reachable (no real summarizer model is involved).
 *   E2E_SHOTS_DIR  write single-state screenshots per theme x width
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const WIDTHS = [1440, 390, 360];
const THEME_SET: readonly Theme[] = SHOTS_DIR ? (['light', 'dark'] as Theme[]).filter((t) => THEMES.includes(t)) : ['light'];
const WIDTH_SET = SHOTS_DIR ? WIDTHS : [1440, 360];
const NAMES = ['docs-rewrite', 'nightly-report'];
const ids: Record<string, string> = {};
const idToName: Record<string, string> = {};
const MIN = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const MARKUP = '**Nightly** <b>report</b>: two endpoints regressed [details](http://example.test/x)';
const DOCS_SUMMARY = 'Docs rewrite: install and quickstart merged into two pages; troubleshooting still open';

type Ctl = { summary: boolean; pending: any[]; wake: (() => void) | null };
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
          t.headline = { ...t.headline, summary: { text: t.number === sc.latest ? DOCS_SUMMARY : `${MARKUP}`, changed: ['Merged the install guides into one page', 'Quickstart is now a 5-minute path', 'Added redirects for the old URLs'] } };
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

      const changed = page.getByTestId('turn-changed');
      await expect(changed).toBeVisible();
      if (width < 768) {
        await expect(changed.locator('li').first()).toBeHidden(); // collapsed on a narrow screen
        await changed.getByTestId('turn-changed-toggle').click();
      }
      await expect(changed.locator('li')).toHaveCount(3);
      await expect(changed.getByTestId('auto-generated-mark')).toBeVisible();
      await expect(page.getByTestId('turn-message')).toBeVisible(); // the final message stays
      await changed.scrollIntoViewIfNeeded();
      expect(await noHScroll(page)).toBe(true);
      await shot(page, theme, width, 'changed');

      // a summary withdrawn (marked Bad) restores the rule headline in place
      const row7 = since.locator('[data-turn="7"] .pf-hl');
      await expect(row7).toContainText(DOCS_SUMMARY);
      await push(ctl, { type: 'summary_headline', data: { session_id: ids['docs-rewrite'], run: 1, turn: 7, rule_headline: 'Docs rewrite: install and quickstart pages are done', summary: null } });
      await expect(row7).toHaveText('Docs rewrite: install and quickstart pages are done');
      await expect(row7.getByTestId('auto-generated-mark')).toHaveCount(0);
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
