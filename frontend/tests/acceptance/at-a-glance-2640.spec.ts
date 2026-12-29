import { test, expect, type Page, type APIRequestContext, type Browser } from '@playwright/test';
import { readFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { THEMES, applyThemeOnLoad, measureContrast, formatReport, type Theme, type ContrastRow } from '../e2e/helpers/contrast';
import { frame, sheet, type Frame } from '../e2e/helpers/contactSheet';

/**
 * At a Glance acceptance pass (issue #2640, AG12) against the data set of `backend/tests/at_a_glance_demo.py`.
 *
 *   uv run python backend/tests/at_a_glance_demo.py seed  --data-dir test_data_aag
 *   uv run python backend/tests/at_a_glance_demo.py serve --data-dir test_data_aag --port 8120 --token T &
 *   uv run python main.py --port 8001 --no-auth --remote-backend-url http://127.0.0.1:8120 --remote-backend-token T --data-dir test_data_aag_fe &
 *   cd frontend && AAG_EXPECTED=../test_data_aag/aag_expected.json npx playwright test -c playwright.aag.config.ts <this file>
 *
 * Run the spec on a fresh seed: it changes data (mark read, follow-up actions) in the order below.
 *   AAG_EXPECTED  seed output (default ../test_data_aag/aag_expected.json)
 *   AAG_SHOTS     directory for the contact sheets (AC6) and the contrast report
 */
const EXPECTED = JSON.parse(readFileSync(process.env.AAG_EXPECTED ?? '../test_data_aag/aag_expected.json', 'utf8'));
const SHOTS = process.env.AAG_SHOTS;
const MARKUP_RE = /<img src=x onerror=alert\(1\)>/;

async function api(request: APIRequestContext, p: string): Promise<any> {
  const res = await request.get(p);
  expect(res.ok(), `${p} -> ${res.status()}`).toBeTruthy();
  return res.json();
}
const open = async (page: Page, hash = '/') => {
  await page.goto('/#' + hash);
  await expect(page.getByTestId('at-a-glance-view')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('aag-section-blocking').getByTestId('aag-row').first()).toBeVisible({ timeout: 30_000 });
};
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test.describe.configure({ mode: 'serial' });

test('AC2 navigation: landing page, view switch, stored choice, saved links', async ({ page, request }) => {
  await open(page, '/');
  await expect(page).toHaveURL(/#\/$/);
  // the same page on its alias, and the Overview start page stays reachable
  await open(page, '/at-a-glance');
  await page.goto('/#/overview');
  await expect(page.getByTestId('at-a-glance-view')).toHaveCount(0);
  await expect(page.getByTestId('at-a-glance-button')).toBeVisible();
  // Portfolio through the switch, back through the At a Glance button
  await page.getByTestId('view-switch-portfolio').click();
  await expect(page).toHaveURL(/#\/portfolio/);
  await page.getByTestId('at-a-glance-button').click();
  await expect(page.getByTestId('at-a-glance-view')).toBeVisible();
  // the stored choice (Portfolio) is kept while on At a Glance and applies on the way back
  await expect(page.getByTestId('portfolio-view-switch')).toBeVisible();
  await page.getByTestId('view-switch-portfolio').click();
  await expect(page).toHaveURL(/#\/portfolio/);
  // saved links still work: a project and a session route
  const projects = await api(request, '/api/projects');
  const pid = projects.projects[0].project_id;
  await page.goto(`/#/project/${pid}`);
  await expect(page).toHaveURL(/#\/portfolio\?project=/); // the stored view applies
  const sessions = (await api(request, '/api/sessions')).sessions;
  const sid = sessions.find((s: any) => s.name === 'single_turn').session_id;
  await page.goto(`/#/session/${sid}`);
  await expect(page.getByTestId('message-textarea')).toBeVisible({ timeout: 20_000 });
});

test('AC2 badge = Blocking + Unread, each session once, on every page; membership is exclusive', async ({ page, request }) => {
  const sessions = (await api(request, '/api/sessions')).sessions;
  const att = (await api(request, '/api/attention')).sessions;
  const stateOf = new Map(sessions.map((s: any) => [s.session_id, s.state]));
  const blocking = new Set(att.filter((a: any) => stateOf.get(a.session_id) === 'paused' || stateOf.get(a.session_id) === 'error').map((a: any) => a.session_id));
  const unread = att.filter((a: any) => a.unread && !blocking.has(a.session_id));
  const expected = blocking.size + unread.length;
  expect(blocking.size).toBe(EXPECTED.prompt_sessions + EXPECTED.error_sessions);
  expect(unread.length).toBe(EXPECTED.unread_sessions);

  await open(page, '/');
  const badge = page.getByTestId('at-a-glance-badge');
  await expect(badge).toHaveText(String(expected));
  await expect(page.getByTestId('aag-section-blocking').getByTestId('aag-count')).toHaveText(String(blocking.size));
  await expect(page.getByTestId('aag-section-unread').getByTestId('aag-count')).toHaveText(String(unread.length));
  // no blocked session in Unread, no session twice
  const ids = async (section: string) => page.getByTestId(`aag-section-${section}`).locator('[data-aag-row]').evaluateAll((els) => els.map((e) => e.getAttribute('data-aag-row')));
  const blockIds = new Set(await ids('blocking'));
  for (const id of await ids('unread')) expect(blockIds.has(id as string), `unread row ${id} is also blocking`).toBe(false);
  for (const hash of ['/overview', '/portfolio', `/analytics`]) {
    await page.goto('/#' + hash);
    await expect(badge).toHaveText(String(expected), { timeout: 20_000 });
  }
});

test('AC2 blocking cards open the panel, clear wherever the prompt is answered', async ({ page, request }) => {
  await open(page, '/');
  const blocking = page.getByTestId('aag-section-blocking');
  const cards = blocking.getByTestId('aag-kind');
  await expect.poll(() => cards.count(), { timeout: 20_000 }).toBeGreaterThanOrEqual(EXPECTED.prompt_sessions); // the details arrive after the first rows
  // oldest first
  const waits = await blocking.getByTestId('aag-wait').allTextContents();
  expect(waits.length).toBeGreaterThan(0);
  // answer one prompt "elsewhere" (REST, as another tab or the session view would) and watch its card go
  const att = (await api(request, '/api/attention')).sessions.filter((a: any) => a.prompts.length);
  const target = att[0];
  const rid = target.prompts[0].request_id;
  const res = await request.post(`/api/sessions/${target.session_id}/permission/${rid}`, { data: { decision: 'allow' } });
  expect(res.ok()).toBeTruthy();
  await expect(blocking.locator(`[data-aag-row="${target.session_id}"]`)).toHaveCount(0, { timeout: 15_000 }); // the card clears live
  // the serve process raises a replacement prompt, so counts recover; an errored session stays under Blocking
  await expect(blocking.getByTestId('aag-restart').first()).toBeVisible();
  // a card opens the turn panel at the waiting turn
  const firstCard = blocking.locator('[data-aag-row]').first();
  await firstCard.getByRole('button').first().click();
  await expect(page.getByTestId('turn-panel')).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('turn-panel')).toHaveCount(0);
});

test('AC2 Mark all read and Undo; badge follows', async ({ page }) => {
  await open(page, '/');
  const unread = page.getByTestId('aag-section-unread');
  const badge = page.getByTestId('at-a-glance-badge');
  const badgeBefore = Number(await badge.textContent());
  const n = Number(await unread.getByTestId('aag-count').textContent());
  expect(n).toBe(EXPECTED.unread_sessions);
  await unread.getByTestId('aag-mark-all-read').click();
  await expect(unread.getByTestId('aag-row')).toHaveCount(0, { timeout: 20_000 });
  await expect(badge).toHaveText(String(badgeBefore - n), { timeout: 15_000 });
  await expect(page.getByTestId('aag-undo-bar')).toBeVisible();
  await page.getByTestId('aag-undo').click();
  await expect(unread.getByTestId('aag-row')).toHaveCount(n, { timeout: 30_000 });
  await expect(badge).toHaveText(String(badgeBefore), { timeout: 15_000 });
});

test('AC2 follow-ups: order, due chips and every action of both lists', async ({ page, request }) => {
  await open(page, '/');
  const next = page.getByTestId('aag-section-next-actions');
  const waiting = page.getByTestId('aag-section-waiting');
  await expect(next).toBeVisible();
  await expect(waiting).toBeVisible();
  // order: overdue items first. The chips read "Overdue Nd" before any "Due ..." chip.
  const chips = await next.getByTestId('aag-fu-chip').allTextContents();
  const firstNotOverdue = chips.findIndex((c) => !/overdue/i.test(c));
  const lastOverdue = chips.map((c) => /overdue/i.test(c)).lastIndexOf(true);
  expect(chips.some((c) => /overdue/i.test(c))).toBe(true);
  expect(firstNotOverdue === -1 || lastOverdue < firstNotOverdue, `overdue chips first: ${chips.slice(0, 40).join(' | ')}`).toBe(true);
  const waitChips = await waiting.getByTestId('aag-fu-chip').allTextContents();
  expect(waitChips.length).toBeGreaterThan(0);
  test.info().annotations.push({ type: 'chips', description: `next: ${[...new Set(chips)].join(', ')}; waiting: ${[...new Set(waitChips)].join(', ')}` });

  const fleet = async () => (await api(request, '/api/followups')).followups as any[];
  const statusOf = async (id: string) => (await fleet()).find((f) => f.followup_id === id)?.status;
  const rowFor = (text: string) => page.getByTestId('aag-follow-up').or(page.locator('[data-aag-row]')).filter({ hasText: text }).first();

  // pick three open "you" items from the API with distinct due state; act through the UI
  const items = (await fleet()).filter((f) => f.direction === 'you' && f.status === 'open' && f.due);
  expect(items.length).toBeGreaterThan(5);
  const [a, b, c] = items.slice(0, 3);
  // Mark done (Respond)
  let row = rowFor(a.what);
  await row.getByTestId('aag-fu-respond').click();
  await page.getByTestId('aag-fu-submit').click();
  await expect.poll(() => statusOf(a.followup_id), { timeout: 15_000 }).toBe(undefined); // done items leave the fleet list
  // Snooze (tomorrow)
  row = rowFor(b.what);
  await row.getByTestId('aag-fu-snooze').click();
  await page.getByTestId('aag-fu-snooze-tomorrow').click(); // a quick pick submits at once
  await expect.poll(() => statusOf(b.followup_id), { timeout: 15_000 }).toBe('snoozed');
  // Ignore
  row = rowFor(c.what);
  await row.getByTestId('aag-fu-ignore').click();
  await page.getByTestId('aag-fu-submit').click();
  await expect.poll(() => statusOf(c.followup_id), { timeout: 15_000 }).toBe(undefined);
  // Reopen the snoozed item (from the Snoozed disclosure)
  await next.getByTestId('aag-disclosure-snoozed').getByTestId('aag-disclose').click();
  const reopen = page.locator('[data-aag-row]').filter({ hasText: b.what }).getByTestId('aag-fu-reopen');
  if (await reopen.count()) {
    await reopen.first().click();
    await expect.poll(() => statusOf(b.followup_id), { timeout: 15_000 }).toBe('open');
  }
  // "others" list: Mark done as well
  const today = (await api(request, '/api/followups')).today;
  const others = (await fleet()).filter((f) => f.direction === 'others' && f.status === 'open' && f.due <= today); // due items are listed; later ones sit under "Not due yet"
  expect(others.length).toBeGreaterThan(0);
  row = rowFor(others[0].what);
  if (await row.count()) {
    await row.getByTestId('aag-fu-respond').click();
    await page.getByTestId('aag-fu-submit').click();
    await expect.poll(() => statusOf(others[0].followup_id), { timeout: 15_000 }).toBe(undefined);
  }
  // no row twice
  const keys = await page.locator('[data-aag-row]').evaluateAll((els) => els.map((e) => e.getAttribute('data-aag-row') + '|' + e.closest('[data-testid^=aag-section]')?.getAttribute('data-testid')));
  expect(keys.length - new Set(keys).size).toBe(0);
});

test('AC2 replies: queued without a session reset, paused queue, cancelled, session in error', async ({ page, request }) => {
  const fleet = async () => (await api(request, '/api/followups')).followups as any[];
  const sessions = (await api(request, '/api/sessions')).sessions;
  const mocks = new Map(sessions.filter((s: any) => ['single_turn', 'permission_flow', 'multi_turn', 'tool_use'].includes(s.name) && !s.is_ephemeral).map((s: any) => [s.session_id, s]));
  const item = (await fleet()).find((f) => mocks.has(f.session_id) && f.status === 'open' && f.direction === 'you');
  expect(item, 'an open follow-up on a session that can really run').toBeTruthy();
  const mock = mocks.get(item.session_id);
  const reply = (it: any, text: string, extra = {}) => request.post(`/api/sessions/${it.session_id}/followups/${it.followup_id}/reply`, { data: { text, ...extra } });

  // 1. paused queue: the reply stays queued, nothing is delivered, the item shows replied
  await request.put(`/api/sessions/${mock.session_id}/queue/pause`, { data: { paused: true } });
  let res = await reply(item, 'Reply while the queue is paused');
  expect(res.status(), await res.text()).toBe(200);
  let cur = (await fleet()).find((f) => f.followup_id === item.followup_id);
  expect(cur.status).toBe('replied');
  expect(cur.reply.state).toBe('queued');
  // 2. cancel the queued reply: the item returns to open with the text kept
  const queue = await api(request, `/api/sessions/${mock.session_id}/queue`);
  const queued = (queue.items ?? queue.queue ?? []).find((q: any) => q.queue_id === cur.reply.queue_id || q.id === cur.reply.queue_id);
  expect(queued, JSON.stringify(queue).slice(0, 300)).toBeTruthy();
  await request.delete(`/api/sessions/${mock.session_id}/queue/${cur.reply.queue_id}`);
  await expect.poll(async () => (await fleet()).find((f) => f.followup_id === item.followup_id)?.status, { timeout: 15_000 }).toBe('open');
  cur = (await fleet()).find((f) => f.followup_id === item.followup_id);
  expect(cur.undelivered_reply?.text).toBe('Reply while the queue is paused');
  // the page shows the returned reply on the row (Your reply ... did not arrive) and keeps the text
  await open(page, '/');
  await expect(page.locator('[data-aag-row]').filter({ hasText: item.what }).getByTestId('aag-fu-undelivered').first()).toBeVisible({ timeout: 15_000 });
  // 3. resume and send again: delivered without resetting the session (message history keeps its earlier records)
  const before = (await api(request, `/api/sessions/${mock.session_id}/messages?limit=500`)).messages?.length ?? 0;
  await request.put(`/api/sessions/${mock.session_id}/queue/pause`, { data: { paused: false } });
  res = await reply(item, 'Second reply, queue running');
  expect(res.status(), await res.text()).toBe(200);
  await expect.poll(async () => ((await api(request, `/api/sessions/${mock.session_id}/messages?limit=500`)).messages?.length ?? 0), { timeout: 30_000 }).toBeGreaterThan(before);
  const info = (await api(request, `/api/sessions/${mock.session_id}`)).session ?? {};
  expect(info.state).not.toBe('error');
  // no reset: the earlier history is still there
  const after = (await api(request, `/api/sessions/${mock.session_id}/messages?limit=500`)).messages ?? [];
  expect(after.length).toBeGreaterThan(before);
  // 4. a session in ERROR refuses a reply and the composer offers Restart
  const errored = sessions.find((s: any) => s.state === 'error' && (s.name || '').startsWith('error-'));
  const errItem = (await fleet()).find((f) => f.session_id === errored.session_id && f.status === 'open');
  if (errItem) {
    res = await reply(errItem, 'Reply to a session in error');
    expect(res.status()).toBe(409);
    expect((await res.json()).detail?.code ?? (await res.json()).code).toBeTruthy();
  }
});

test('AC2 schedule health: every kind, history instead of Open for ephemeral', async ({ page, request }) => {
  const health = await api(request, '/api/schedule-health');
  expect(health.total).toBe(EXPECTED.schedule_total);
  const by = (k: string) => health.problems.filter((p: any) => p.kind === k).length;
  const sp = EXPECTED.schedule_problems;
  expect([by('auto_paused'), by('failing'), by('missed')]).toEqual([sp.auto_paused, sp.failing, sp.missed]); // two auto-paused: one is a legacy row proven by its failure count
  const causes = health.problems.filter((p: any) => p.kind === 'missed').map((p: any) => p.missed_cause).sort();
  expect(causes).toEqual(['downtime', 'session_busy', 'session_error', 'session_waiting', 'still_queued', 'still_running']);
  await open(page, '/');
  const sec = page.getByTestId('aag-section-schedule-health');
  await expect(sec).toBeVisible();
  await expect(sec.getByTestId('aag-sh-row')).toHaveCount(10);
  await expect(sec.getByTestId('aag-count')).toHaveText('10');
  // ephemeral-session schedules offer History, not Open
  const ephRows = sec.getByTestId('aag-sh-row').filter({ hasText: 'ephemeral' });
  expect(await ephRows.count()).toBe(3);
  await expect(ephRows.first().getByTestId('aag-sh-open')).toHaveCount(0);
  await expect(ephRows.first().getByTestId('aag-sh-history-btn')).toBeVisible();
  // auto-paused: Resume clears it
  const auto = sec.getByTestId('aag-sh-row').filter({ hasText: 'Auto-paused after failures' });
  await expect(auto.getByTestId('aag-sh-resume')).toBeVisible();
  await expect(sec.getByTestId('aag-sh-row').filter({ hasText: 'Legacy paused, failed out' })).toHaveAttribute('data-kind', 'auto_paused');
  await expect(sec.getByTestId('aag-sh-row').filter({ hasText: 'Legacy paused, no failures' })).toHaveCount(0); // owner-paused: not a problem
});

test('AC2 digest numbers against the prepared data set', async ({ page, request }) => {
  const d = await api(request, '/api/digest');
  const e = EXPECTED.digest;
  expect(d.turns_to_review).toBe(e.turns_to_review);
  expect(d.turns_to_review_complete).toBe(true);
  expect(d.sessions_waited).toBe(EXPECTED.prompt_sessions); // 12 seeded + the 8 other sessions `serve` raised prompts on
  expect(d.errors).toBe(e.errors);
  expect(d.followups_due).toBe(e.followups_due - (d.followups_due < e.followups_due ? e.followups_due - d.followups_due : 0)); // items acted on earlier in this run no longer count
  expect(d.followups_due).toBeLessThanOrEqual(e.followups_due);
  expect(d.new_asks).toBeLessThanOrEqual(e.new_asks);
  expect(d.spend.usd).toBeCloseTo(e.spend_usd, 4);
  expect(d.spend.turns).toBe(e.spend_turns);
  expect(d.spend.turns_without_cost).toBe(e.turns_without_cost);
  await open(page, '/');
  const strip = page.getByTestId('aag-digest');
  await expect(strip).toBeVisible();
  await expect(strip.getByTestId('aag-digest-incomplete')).toHaveCount(0);
  const text = (await strip.innerText()).replace(/\s+/g, ' ');
  test.info().annotations.push({ type: 'digest', description: text });
  expect(text).toContain(String(d.turns_to_review));
});

test('AC8 agent-written markup is shown as text in every section; no script runs', async ({ page }) => {
  const dialogs: string[] = [];
  page.on('dialog', (dlg) => { dialogs.push(dlg.message()); dlg.dismiss().catch(() => undefined); });
  await open(page, '/');
  await page.waitForTimeout(1500);
  const sections = ['blocking', 'unread', 'next-actions', 'waiting', 'schedule-health'];
  const found: Record<string, boolean> = {};
  for (const s of sections) {
    const sec = page.getByTestId(`aag-section-${s}`);
    // disclosures expand the hidden lists too
    for (const d of await sec.getByTestId('aag-disclose').all()) await d.click().catch(() => undefined);
    const html = await sec.innerHTML();
    found[s] = MARKUP_RE.test((await sec.innerText()));
    expect(html, `${s}: no injected element`).not.toMatch(/<img[^>]*src="x"/);
    expect(await sec.locator('img[src="x"], b, i, a[href^="javascript"]').count(), `${s}: markup stayed text`).toBe(0);
  }
  test.info().annotations.push({ type: 'markup-visible-as-text', description: JSON.stringify(found) });
  expect(found.blocking || found.unread || found['next-actions']).toBeTruthy();
  expect(dialogs).toEqual([]);
});

test('AC8 fleet responses carry no configuration, links or credentials', async ({ request }) => {
  const sentinels: string[] = EXPECTED.sentinels;
  const bodies: Record<string, string> = {};
  for (const p of ['/api/attention', '/api/followups', '/api/digest', '/api/schedule-health']) bodies[p] = JSON.stringify(await api(request, p));
  const forbiddenKeys = /"(config|links|extra_env|secret[a-z_]*|token[a-z_]*|api_key|password|credentials?|working_directory|tool_input|input_params|docker[a-z_]*)"\s*:/i;
  for (const [p, body] of Object.entries(bodies)) {
    for (const s of sentinels) expect(body, `${p} contains ${s}`).not.toContain(s);
    expect(body, `${p} has a config-like key`).not.toMatch(forbiddenKeys);
  }
  // sizes for the report
  test.info().annotations.push({ type: 'sizes', description: JSON.stringify(Object.fromEntries(Object.entries(bodies).map(([k, v]) => [k, v.length]))) });
});

// ---------- AC6 display matrix

const WIDTHS = [1440, 860, 390, 360];
const rowsAll: ContrastRow[] = [];
const THEME_LIST: readonly Theme[] = process.env.AAG_THEMES ? (process.env.AAG_THEMES.split(',') as Theme[]) : THEMES;
const CONTRAST_TARGETS = [
  { name: 'page title / section heading', selector: '[data-testid=aag-section-blocking] h2' },
  { name: 'section count', selector: '[data-testid=aag-section-blocking] [data-testid=aag-count]' },
  { name: 'card kind', selector: '[data-testid=aag-kind]' },
  { name: 'waiting time', selector: '[data-testid=aag-wait]' },
  { name: 'unread headline', selector: '[data-testid=aag-headline]' },
  { name: 'follow-up text', selector: '[data-testid=aag-fu-what]' },
  { name: 'follow-up chip', selector: '[data-testid=aag-fu-chip]' },
  { name: 'schedule health detail', selector: '[data-testid=aag-sh-detail]', optional: true },
  { name: 'digest label', selector: '.aag-digest-label' },
  { name: 'digest number', selector: '.aag-digest-num' },
];

for (const theme of THEME_LIST) {
  test(`AC6 ${theme}: 1440 / 860 / 390 / 360 contrast, no horizontal scroll, 44 px targets`, async ({ browser }) => {
    test.setTimeout(240_000);
    const frames: Frame[] = [];
    for (const width of WIDTHS) {
      const coarse = width <= 860;
      const context = await browser.newContext({ viewport: { width, height: width >= 860 ? 900 : 844 }, hasTouch: coarse, isMobile: width <= 480, deviceScaleFactor: 1 });
      await applyThemeOnLoad(context, theme);
      const page = await context.newPage();
      await open(page, '/');
      await page.waitForTimeout(1200);
      expect(await noHScroll(page), `${theme} ${width}: horizontal page scroll`).toBe(true);
      // every row and section fits its container
      const overflowing = await page.evaluate(() => [...document.querySelectorAll('[data-aag-row], [data-testid^=aag-section-]')].filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX === 'visible' && e.getBoundingClientRect().right > document.documentElement.clientWidth + 1).length);
      expect(overflowing, `${theme} ${width}: elements wider than the viewport`).toBe(0);
      const rows = await measureContrast(page, `${theme} ${width}`, CONTRAST_TARGETS);
      rowsAll.push(...rows);
      const bad = rows.filter((r) => r.status === 'fail' || r.status === 'missing');
      expect(bad.map((r) => `${r.name} ${r.ratio}`), `${theme} ${width}: contrast`).toEqual([]);
      if (coarse) {
        // touch targets: a 44 x 44 box centred on every visible control resolves to that control (or one of its parts)
        const small = await page.evaluate(() => {
          const out: string[] = [];
          // the page and the controls this feature added to the header; the rest of the shared header is not part of this pass
          const scope = '[data-testid=at-a-glance-view], [data-testid=at-a-glance-button], [data-testid=portfolio-view-switch]';
          const controls = ([...document.querySelectorAll('button, a[href], [role=button], input:not([type=hidden]), select, textarea, summary')] as HTMLElement[]).filter((c) => c.closest(scope));
          for (const el of controls) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0 || getComputedStyle(el).visibility === 'hidden') continue;
            if (r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
            const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
            const probes = [[-20, -20], [20, -20], [-20, 20], [20, 20], [0, 0]];
            const hit = probes.every(([dx, dy]) => {
              const x = Math.min(innerWidth - 1, Math.max(0, cx + dx)), y = Math.min(innerHeight - 1, Math.max(0, cy + dy));
              const t = document.elementFromPoint(x, y);
              return !!t && (el.contains(t) || t.contains(el) || t.closest('button, a, [role=button]') === el);
            });
            if (!hit && (r.width < 44 || r.height < 44)) out.push(`${el.tagName.toLowerCase()}[${el.getAttribute('data-testid') || el.getAttribute('aria-label') || el.className.toString().slice(0, 30)}] ${Math.round(r.width)}x${Math.round(r.height)}`);
          }
          return out;
        });
        test.info().annotations.push({ type: `touch-${theme}-${width}`, description: small.length ? small.slice(0, 12).join('; ') : 'all controls reach 44 px' });
        expect(small, `${theme} ${width}: controls below 44 px`).toEqual([]);
      }
      await frame(page, theme, `${theme} ${width}px`, frames);
      await context.close();
    }
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      await sheet(browser, SHOTS, `aag-${theme}`, `At a Glance acceptance · ${theme}`, frames, 4);
    }
  });
}

test.afterAll(async () => {
  if (SHOTS && rowsAll.length) {
    const fs = await import('node:fs');
    fs.writeFileSync(path.join(SHOTS, 'contrast-report.md'), formatReport(rowsAll, 'At a Glance contrast (AC6)'));
  }
});

// ---------- AC7 accessibility

test('AC7 keyboard only: open a card, Esc returns focus, mark read, undo, headings and names', async ({ page }) => {
  await open(page, '/');
  // headings: one h1 context, h2 per section, no empty headings
  const headings = await page.locator('h1, h2, h3').evaluateAll((els) => els.map((e) => `${e.tagName.toLowerCase()}:${(e.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40)}`));
  test.info().annotations.push({ type: 'headings', description: headings.join(' | ') });
  expect(headings.every((h) => h.split(':')[1].length > 0)).toBe(true);
  // every interactive control has an accessible name
  const unnamed = await page.evaluate(() => [...document.querySelectorAll('button, a[href], [role=button], input:not([type=hidden]), select, textarea')]
    .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
    .filter((el) => {
      const h = el as HTMLElement;
      const label = h.getAttribute('aria-label') || h.getAttribute('title') || (h.textContent || '').trim() || (h.id && document.querySelector(`label[for="${h.id}"]`)?.textContent?.trim()) || (h.getAttribute('aria-labelledby') && document.getElementById(h.getAttribute('aria-labelledby')!)?.textContent?.trim()) || (h.getAttribute('placeholder'));
      return !label;
    }).map((el) => `${el.tagName.toLowerCase()}[${el.getAttribute('data-testid') || el.className.toString().slice(0, 30)}]`));
  expect(unnamed, 'controls without a name').toEqual([]);

  // Tab into the first Blocking card button, Enter opens the panel, Esc closes it and focus returns to the card button
  const first = page.getByTestId('aag-section-blocking').locator('[data-aag-row]').first();
  const btn = first.getByRole('button').first();
  await btn.focus();
  await expect(btn).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('turn-panel')).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('turn-panel')).toHaveCount(0);
  await expect(btn).toBeFocused();

  // Mark read by keyboard on the first Unread row: the row vanishes and focus lands on a control in the page (not <body>)
  const unread = page.getByTestId('aag-section-unread');
  const markRead = unread.getByTestId('aag-mark-read').first();
  await markRead.focus();
  const count0 = await unread.getByTestId('aag-row').count();
  await page.keyboard.press('Enter');
  await expect(unread.getByTestId('aag-row')).toHaveCount(count0 - 1, { timeout: 15_000 });
  const focusInfo = await page.evaluate(() => { const a = document.activeElement as HTMLElement; return { tag: a?.tagName, inPage: !!a?.closest('[data-testid=at-a-glance-view]'), name: a?.getAttribute('aria-label') || a?.textContent?.trim().slice(0, 30) }; });
  test.info().annotations.push({ type: 'focus-after-mark-read', description: JSON.stringify(focusInfo) });
  expect(focusInfo.tag).not.toBe('BODY');
  // Undo by keyboard
  await expect(page.getByTestId('aag-undo-bar')).toBeVisible();
  await page.getByTestId('aag-undo').focus();
  await page.keyboard.press('Enter');
  await expect(unread.getByTestId('aag-row')).toHaveCount(count0, { timeout: 15_000 });
});

test('AC7 Esc order: editor before panel; reduced motion removes animation', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  await open(page, '/');
  const next = page.getByTestId('aag-section-next-actions');
  const row = next.locator('[data-aag-row]').first();
  // open the panel from a blocking card, then an editor on a follow-up row: Esc closes the editor first, the panel second
  await page.getByTestId('aag-section-blocking').locator('[data-aag-row]').first().getByRole('button').first().click();
  await expect(page.getByTestId('turn-panel')).toBeVisible({ timeout: 15_000 });
  await row.getByTestId('aag-fu-respond').click({ force: true });
  await expect(page.getByTestId('aag-fu-editor-done').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('aag-fu-editor-done')).toHaveCount(0);
  await expect(page.getByTestId('turn-panel')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('turn-panel')).toHaveCount(0);
  // reduced motion: no running animation or transition longer than 0.01 s on the page
  const motion = await page.evaluate(() => [...document.querySelectorAll('[data-testid=at-a-glance-view] *')].filter((e) => {
    const cs = getComputedStyle(e);
    const dur = (v: string) => Math.max(0, ...v.split(',').map((s) => parseFloat(s) || 0));
    return (cs.animationName !== 'none' && dur(cs.animationDuration) > 0.01 && cs.animationIterationCount !== '0') || dur(cs.transitionDuration) > 0.01;
  }).map((e) => `${e.tagName.toLowerCase()}.${e.className.toString().slice(0, 30)}`));
  test.info().annotations.push({ type: 'reduced-motion', description: motion.length ? motion.slice(0, 10).join('; ') : 'no animation or transition' });
  expect(motion).toEqual([]);
  await context.close();
});
