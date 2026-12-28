import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, currentTheme, type Theme } from './helpers/contrast';

/**
 * Issue #2439 (Portfolio P6): status counts, filters, search and the options panel (part 1).
 *
 * Same state setup as portfolio-rows.spec.ts: the real Backend (mock SDK) supplies projects and
 * sessions, GET /api/sessions is rewritten in the browser to reach paused / error / unread / quiet /
 * stopped. Optional environment: E2E_SHOTS_DIR writes one labelled contact sheet per theme x width.
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [
  { name: '1440', size: { width: 1440, height: 900 } },
  { name: '390', size: { width: 390, height: 844 } },
  { name: '360', size: { width: 360, height: 740 } },
];
const DESKTOP = VIEWPORTS[0].size;
const PHONE_360 = VIEWPORTS[2].size;
const H = 3600_000;
const iso = (agoMs: number) => new Date(Date.now() - agoMs).toISOString();
const ids: Record<string, string> = {};

const OVERRIDES: Record<string, (s: any) => any> = {
  'lead-planner': (s) => ({ ...s, state: 'active', is_processing: false, role: 'planner', last_activity_at: iso(2 * H) }),
  'kid-paused': (s) => ({ ...s, parent_overseer_id: ids.lead, state: 'paused', last_activity_at: iso(3 * H) }),
  'kid-error': (s) => ({ ...s, parent_overseer_id: ids.lead, state: 'error', last_activity_at: iso(5 * H) }),
  'kid-running': (s) => ({ ...s, parent_overseer_id: ids.lead, state: 'active', is_processing: true }),
  'solo-unread': (s) => ({ ...s, state: 'active', is_processing: false, last_completion_at: iso(H), last_viewed_at: iso(5 * H), last_activity_at: iso(H), finished_turn_count: 2, read_up_to: 1 }),
  'solo-quiet': (s) => ({ ...s, state: 'active', is_processing: false, last_activity_at: iso(7 * 24 * H), latest_message_time: iso(7 * 24 * H) }),
  'solo-stopped': (s) => ({ ...s, state: 'terminated', last_activity_at: iso(30 * H) }),
  'beta-idle': (s) => ({ ...s, state: 'active', is_processing: false, last_activity_at: iso(20 * 60_000) }),
};
const LOOSE = { session_id: 'loose-session-id', name: 'orphan-loose', project_id: null, state: 'active', is_processing: false, order: 99, last_activity_at: new Date(Date.now() - 4 * H).toISOString() };

async function rewriteSessions(page: Page) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = [...body.sessions.map((s: any) => (OVERRIDES[s.name] ? OVERRIDES[s.name](s) : s)), LOOSE];
    await route.fulfill({ response: res, json: body });
  });
}

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  ids.alpha = await createProject(api, 'Alpha Project');
  ids.beta = await createProject(api, 'Beta Project');
  ids.lead = await createSession(api, ids.alpha, 'lead-planner');
  for (const [n, key] of [['kid-paused', 'kidPaused'], ['kid-error', 'kidError'], ['kid-running', ''], ['solo-unread', ''], ['solo-quiet', ''], ['solo-stopped', '']]) {
    const id = await createSession(api, ids.alpha, n);
    if (key) ids[key] = id;
  }
  ids.betaIdle = await createSession(api, ids.beta, 'beta-idle');
  // Issue #2507: custom groups (Alpha: Doing, Done; Beta: Doing), the rest stays Unassigned
  const mkGroup = async (project: string, name: string) => (await (await api.post(`/api/projects/${project}/kanban-groups`, { data: { name } })).json()).project.kanban_groups.at(-1).group_id;
  const assign = async (project: string, session: string, group: string) => { await api.put(`/api/projects/${project}/sessions/${session}/kanban-group`, { data: { group_id: group } }); };
  const doing = (ids.doing = await mkGroup(ids.alpha, 'Doing'));
  const done = await mkGroup(ids.alpha, 'Done');
  const betaDoing = (ids.betaDoing = await mkGroup(ids.beta, 'Doing'));
  await assign(ids.alpha, ids.lead, doing);
  await assign(ids.alpha, ids.kidPaused, doing);
  await assign(ids.alpha, ids.kidError, done);
  await assign(ids.beta, ids.betaIdle, betaDoing);
});

async function open(browser: Browser, theme: Theme, viewport: { width: number; height: number }, hash = '/portfolio', ready = 'Paused on you, 1') {
  const context = await browser.newContext({ viewport });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await rewriteSessions(page);
  await page.goto(`/#${hash}`);
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  // issue #2612: phones (< 768 px) have no state chips in the bar; "All sessions · N" tells the sessions are loaded
  if (viewport.width < 768) await expect(page.getByTestId('portfolio-bar-all')).toContainText('9', { timeout: 20_000 });
  else await expect(page.getByTestId('portfolio-count-paused')).toHaveAccessibleName(ready, { timeout: 20_000 });
  return { context, page };
}

const row = (p: Page, name: string) => p.locator('[data-testid=portfolio-session-row]', { has: p.locator(`.pf-name:text-is("${name}")`) });
const sessionRows = (p: Page) => p.locator('[data-testid=portfolio-session-row]');
const count = (p: Page, k: string) => p.getByTestId(`portfolio-count-${k}`);
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
const openPanel = async (p: Page) => {
  if ((await p.getByTestId('portfolio-options-button').getAttribute('aria-expanded')) !== 'true') await p.getByTestId('portfolio-options-button').click();
  await expect(p.getByTestId('portfolio-options-panel')).toBeVisible();
};

test.describe('Portfolio filters (#2439)', () => {
  test('counts match the rows, click filters flat, click again restores the hierarchy', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    for (const [k, n] of Object.entries({ processing: 1, paused: 1, error: 1, unread: 1, idle: 5, quiet: 1, stopped: 1 })) {
      await expect(count(page, k)).toContainText(String(n));
    }
    const before = await sessionRows(page).count();
    expect(before).toBe(9);
    const level = (n: string) => row(page, n).getAttribute('aria-level');
    expect(Number(await level('kid-paused'))).toBe(3);
    await count(page, 'paused').click();
    await expect(count(page, 'paused')).toHaveAttribute('aria-pressed', 'true');
    await expect(sessionRows(page)).toHaveCount(1);
    await expect(row(page, 'kid-paused')).toBeVisible();
    expect(await level('kid-paused')).toBe('2'); // flat: a root under its group (hierarchy level 3 -> 2)
    await expect(page.getByTestId('portfolio-scope-summary')).toContainText('flat while filtering');
    await count(page, 'paused').click();
    await expect(sessionRows(page)).toHaveCount(before);
    await expect(count(page, 'paused')).toHaveAttribute('aria-pressed', 'false');
    await context.close();
  });

  test('Idle filter (#2508): idle = display status idle (incl. unread and quiet), combines with search, panel agrees', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    await count(page, 'idle').click();
    await expect(count(page, 'idle')).toHaveAttribute('aria-pressed', 'true');
    await expect(sessionRows(page)).toHaveCount(5);
    for (const n of ['lead-planner', 'solo-unread', 'solo-quiet', 'beta-idle', 'orphan-loose']) await expect(row(page, n)).toBeVisible();
    await expect(page.getByTestId('portfolio-scope-summary')).toContainText('Idle');
    await openPanel(page);
    await expect(page.getByTestId('portfolio-status-idle')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('portfolio-status-idle')).toContainText('5');
    await page.getByTestId('portfolio-search-input').fill('solo');
    await expect(sessionRows(page)).toHaveCount(2);
    await page.getByTestId('portfolio-status-quiet').click();
    await expect(sessionRows(page)).toHaveCount(1);
    await expect(row(page, 'solo-quiet')).toBeVisible();
    await context.close();
  });

  test('Custom group filter (#2507): per-project groups + Unassigned, several at once, AND with status and search, Clear', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    await openPanel(page);
    const g = (k: string) => page.getByTestId(`portfolio-group-cg:${k}`);
    await expect(page.getByTestId('portfolio-options-groups')).toBeVisible();
    await expect(g(`${ids.alpha}:unassigned`)).toContainText('Alpha Project › Unassigned');
    await expect(g(`${ids.beta}:unassigned`)).toContainText('Beta Project › Unassigned');
    await g(`${ids.alpha}:${ids.doing}`).click();
    await expect(sessionRows(page)).toHaveCount(2); // lead-planner, kid-paused
    await expect(page.getByTestId('portfolio-scope-summary')).toContainText('Group: Alpha Project › Doing');
    await expect(page.getByTestId('portfolio-scope-summary')).toContainText('flat while filtering');
    await g(`${ids.beta}:${ids.betaDoing}`).click();
    await expect(sessionRows(page)).toHaveCount(3);
    await expect(row(page, 'beta-idle')).toBeVisible();
    await count(page, 'paused').click();
    await expect(sessionRows(page)).toHaveCount(1);
    await expect(row(page, 'kid-paused')).toBeVisible();
    await count(page, 'paused').click(); // an outside click closes the panel
    await openPanel(page);
    await page.getByTestId('portfolio-search-input').fill('lead');
    await expect(sessionRows(page)).toHaveCount(1);
    await page.getByTestId('portfolio-search-input').fill('');
    await g(`${ids.alpha}:unassigned`).click();
    await expect(page.getByTestId('portfolio-scope-summary')).toContainText('3 groups');
    await expect(sessionRows(page)).toHaveCount(7); // Alpha Doing 2 + Alpha Unassigned 4 + Beta Doing 1
    await page.getByTestId('portfolio-groups-clear').click();
    await expect(sessionRows(page)).toHaveCount(9);
    await expect(page.getByTestId('portfolio-groups-clear')).toBeDisabled();
    await context.close();
  });

  test('Custom group filter (#2507): empty state with Clear; a project scope offers its own unqualified groups', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    await openPanel(page);
    await page.getByTestId(`portfolio-group-cg:${ids.beta}:${ids.betaDoing}`).click();
    await count(page, 'paused').click();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('portfolio-empty')).toContainText('No sessions match');
    await page.getByTestId('portfolio-empty-clear').click();
    await expect(sessionRows(page)).toHaveCount(9);
    await context.close();
    const b = await open(browser, 'light', DESKTOP, `/portfolio?project=${ids.beta}`, 'Paused on you, 0');
    await openPanel(b.page);
    await expect(b.page.locator('[data-testid^="portfolio-group-cg:"]')).toHaveCount(2);
    await expect(b.page.locator('[data-testid^="portfolio-group-cg:"]').first()).toHaveText('Doing');
    await b.context.close();
  });

  test('search by name, role and project; empty state with Clear; Clear restores', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    await openPanel(page);
    const input = page.getByTestId('portfolio-search-input');
    await input.fill('kid-');
    await expect(sessionRows(page)).toHaveCount(3);
    await input.fill('PLANNER');
    await expect(sessionRows(page)).toHaveCount(1);
    await input.fill('beta proj');
    await expect(row(page, 'beta-idle')).toBeVisible();
    await expect(sessionRows(page)).toHaveCount(1);
    await input.fill('no project');
    await expect(page.getByTestId('portfolio-empty')).toContainText('No sessions match');
    await expect(page.getByTestId('portfolio-search-matches')).toHaveText('No sessions match');
    await page.keyboard.press('Escape'); // the panel may cover the empty state
    await page.getByTestId('portfolio-empty-clear').click();
    await expect(sessionRows(page)).toHaveCount(9);
    await openPanel(page);
    await expect(input).toHaveValue('');
    await context.close();
  });

  test('panel: open / Esc / focus return / outside click; Esc leaves a project list case alone', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    const btn = page.getByTestId('portfolio-options-button');
    await openPanel(page);
    await expect(btn).toHaveAttribute('aria-expanded', 'true');
    await page.getByTestId('portfolio-search-input').focus();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('portfolio-options-panel')).toHaveCount(0);
    await expect(btn).toBeFocused();
    await openPanel(page);
    await page.getByTestId('portfolio-footer').click();
    await expect(page.getByTestId('portfolio-options-panel')).toHaveCount(0);
    // the panel sits above the sticky header and the time controls
    await openPanel(page);
    const top = await page.evaluate(() => {
      const p = document.querySelector('[data-testid=portfolio-options-panel]')!.getBoundingClientRect();
      const el = document.elementFromPoint(p.left + 20, p.top + 10);
      return !!el?.closest('[data-testid=portfolio-options-panel]');
    });
    expect(top).toBe(true);
    await context.close();
  });

  test('Custom group filter (#2507) at 360 px: badge, chips with Clear stay visible with the panel closed, no h-scroll', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', PHONE_360);
    await expect(page.getByTestId('portfolio-options-badge')).toHaveCount(0);
    await openPanel(page);
    await page.getByTestId(`portfolio-group-cg:${ids.alpha}:${ids.doing}`).click();
    await page.getByTestId(`portfolio-group-cg:${ids.beta}:${ids.betaDoing}`).click();
    await page.getByTestId('portfolio-options-button').click();
    await expect(page.getByTestId('portfolio-options-panel')).toHaveCount(0);
    await expect(page.getByTestId('portfolio-options-badge')).toHaveText('2');
    // issue #2612: the bar shows the selection as removable chips (one per kind), scrolling instead of wrapping
    await expect(page.getByTestId('portfolio-bar-groups-chip')).toBeVisible();
    await expect(page.getByTestId('portfolio-bar-groups-chip')).toContainText('Beta Project › Doing');
    await expect(page.getByTestId('portfolio-bar-groups-chip')).toContainText('Alpha Project › Doing');
    expect(await noHScroll(page)).toBe(true);
    await expect(sessionRows(page)).toHaveCount(3);
    await page.getByTestId('portfolio-bar-groups-chip').click();
    await expect(sessionRows(page)).toHaveCount(9);
    await expect(page.getByTestId('portfolio-options-badge')).toHaveCount(0);
    await expect(page.getByTestId('portfolio-bar-all')).toBeVisible();
    await context.close();
  });

  test('360 px: one-row bar without state chips, no page scroll, panel is full width (#2612)', async ({ browser }) => {
    const { context, page } = await open(browser, 'sensitive-dark', PHONE_360);
    expect(await noHScroll(page)).toBe(true);
    const bar = (await page.getByTestId('portfolio-control-bar').boundingBox())!;
    expect(bar.height).toBeLessThanOrEqual(52);
    await expect(page.getByTestId('portfolio-status-counts')).toHaveCount(0);
    await expect(page.getByTestId('portfolio-scope-summary')).toHaveCount(0);
    const time = (await page.getByTestId('portfolio-zoom-group').boundingBox())!;
    expect(time.x + time.width).toBeLessThanOrEqual(PHONE_360.width + 0.5);
    await openPanel(page);
    const panel = (await page.getByTestId('portfolio-options-panel').boundingBox())!;
    expect(panel.x).toBeLessThanOrEqual(bar.x + 1);
    expect(panel.width).toBeGreaterThanOrEqual(PHONE_360.width - 2);
    // the panel is bounded by the page frame (which clips): its lower part stays reachable by scrolling it
    const view = (await page.getByTestId('portfolio-view').boundingBox())!;
    expect(panel.y + panel.height).toBeLessThanOrEqual(view.y + view.height + 0.5);
    expect(await page.getByTestId('portfolio-options-panel').evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    expect(await noHScroll(page)).toBe(true);
    await context.close();
  });
});

// ---- evidence: one labelled contact sheet per theme x width ----
type Frame = { label: string; buf: Buffer };

async function frame(page: Page, theme: Theme, label: string, frames: Frame[], clipH: number, expectText: string | RegExp) {
  expect(await currentTheme(page)).toBe(theme);
  await expect(page.locator('body')).toContainText(expectText);
  const vp = page.viewportSize()!;
  frames.push({ label, buf: await page.screenshot({ clip: { x: 0, y: 0, width: vp.width, height: Math.min(clipH, vp.height) } }) });
}

async function sheet(browser: Browser, theme: Theme, vpName: string, frames: Frame[], cols: number, cellW: number, tag = '2439') {
  const ctx = await browser.newContext({ viewport: { width: cols * (cellW + 16) + 16, height: 600 } });
  const p = await ctx.newPage();
  const cells = frames
    .map((f) => `<figure><figcaption>${f.label}</figcaption><img src="data:image/png;base64,${f.buf.toString('base64')}" width="${cellW}"></figure>`)
    .join('');
  await p.setContent(`<body style="margin:0;padding:16px;background:#888;font:600 14px sans-serif;color:#fff"><div style="font-size:18px;margin-bottom:8px">#${tag} ${theme} @ ${vpName}px</div><div style="display:grid;grid-template-columns:repeat(${cols},${cellW}px);gap:16px">${cells}</div></body>`);
  mkdirSync(SHOTS_DIR!, { recursive: true });
  await p.screenshot({ path: path.join(SHOTS_DIR!, tag === '2439' ? `sheet__${theme}__${vpName}.png` : `sheet-${tag}__${theme}__${vpName}.png`), fullPage: true });
  await ctx.close();
}

test.describe('Portfolio filters evidence (#2439)', () => {
  test('contact sheets: 4 themes x 1440 / 390 / 360', async ({ browser }) => {
    test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR to capture');
    test.setTimeout(600_000);
    for (const theme of THEMES) {
      for (const vp of VIEWPORTS) {
        const phone = vp.size.width < 768;
        const clipH = phone ? vp.size.height : 520;
        const frames: Frame[] = [];
        const { context, page } = await open(browser, theme, vp.size);
        await frame(page, theme, 'bar with counts', frames, clipH, 'Paused on you');
        for (const [k, label] of [['processing', 'Processing'], ['paused', 'Paused on you'], ['error', 'Error'], ['unread', 'Unread'], ['idle', 'Idle'], ['quiet', 'Quiet over 5 days'], ['stopped', 'Stopped']]) {
          await count(page, k).click();
          await expect(count(page, k)).toHaveAttribute('aria-pressed', 'true');
          await expect(sessionRows(page)).toHaveCount(k === 'idle' ? 5 : 1);
          await frame(page, theme, `filter: ${label}`, frames, clipH, /flat while filtering/);
          await count(page, k).click();
        }
        // flat while filtering with groups: two statuses' worth is one at a time, so use a search matching two groups
        await openPanel(page);
        const input = page.getByTestId('portfolio-search-input');
        await input.fill('o');
        await expect(sessionRows(page).first()).toBeVisible();
        await frame(page, theme, 'search "o": flat, groups kept', frames, clipH, 'Search');
        const panel = page.getByTestId('portfolio-options-panel');
        await input.fill('kid');
        await expect(sessionRows(page)).toHaveCount(3);
        await frame(page, theme, 'panel: Search + results', frames, clipH + 160, 'Search');
        await page.getByTestId('portfolio-options-status').scrollIntoViewIfNeeded();
        await panel.evaluate((el) => { el.scrollTop = el.querySelector('[data-testid=portfolio-options-status]')!.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - 4; });
        await frame(page, theme, 'panel: Status', frames, clipH + 160, 'Paused on you');
        await panel.evaluate((el) => { el.scrollTop = el.scrollHeight; });
        await frame(page, theme, 'panel: Key', frames, clipH + 160, 'shares the idle ring');
        await input.fill('zzz-none');
        await page.getByTestId('portfolio-options-button').click();
        await expect(page.getByTestId('portfolio-empty')).toContainText('No sessions match');
        await frame(page, theme, 'empty state + Clear', frames, clipH, 'Clear');
        await page.getByTestId('portfolio-empty-clear').click();
        await expect(sessionRows(page)).toHaveCount(9);
        await context.close();

        // a count at zero: Beta project has only an idle session
        const z = await open(browser, theme, vp.size, `/portfolio?project=${ids.beta}`, 'Paused on you, 0');
        await expect(count(z.page, 'paused')).toHaveAccessibleName('Paused on you, 0');
        await frame(z.page, theme, 'zero counts (dimmed)', frames, clipH, 'Paused on you');
        await count(z.page, 'paused').click();
        await expect(z.page.getByTestId('portfolio-empty')).toBeVisible();
        await frame(z.page, theme, 'zero count still filters: empty', frames, clipH, 'No sessions match');
        await z.context.close();

        await sheet(browser, theme, vp.name, frames, phone ? 6 : 3, phone ? vp.size.width : 640);
      }
    }
  });
});

test.describe('Portfolio custom-group filter evidence (#2507)', () => {
  test('contact sheets: 4 themes x 1440 / 390 / 360', async ({ browser }) => {
    test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR to capture');
    test.setTimeout(600_000);
    const alphaDoing = `portfolio-group-cg:${ids.alpha}:${ids.doing}`;
    for (const theme of THEMES) {
      for (const vp of VIEWPORTS) {
        const phone = vp.size.width < 768;
        const clipH = phone ? vp.size.height : 520;
        const frames: Frame[] = [];
        const { context, page } = await open(browser, theme, vp.size);
        await openPanel(page);
        const panel = page.getByTestId('portfolio-options-panel');
        const scrollToGroups = () => panel.evaluate((el) => { el.scrollTop = el.querySelector('[data-testid=portfolio-options-groups]')!.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - 4; });
        await scrollToGroups();
        await frame(page, theme, 'panel: Custom group section', frames, clipH + 160, 'Custom group');
        await page.getByTestId(alphaDoing).click();
        await page.getByTestId(`portfolio-group-cg:${ids.beta}:${ids.betaDoing}`).click();
        await expect(sessionRows(page)).toHaveCount(3);
        await scrollToGroups();
        await frame(page, theme, 'panel: two groups selected', frames, clipH + 160, 'Clear groups');
        await page.getByTestId('portfolio-options-button').click();
        await expect(page.getByTestId('portfolio-options-panel')).toHaveCount(0);
        await frame(page, theme, 'active filter: flat list', frames, clipH, phone ? 'Paused on you' : /Group: /);
        await count(page, 'error').click();
        await expect(page.getByTestId('portfolio-empty')).toContainText('No sessions match');
        await frame(page, theme, 'empty state + Clear', frames, clipH, 'Clear');
        await page.getByTestId('portfolio-empty-clear').click();
        await expect(sessionRows(page)).toHaveCount(9);
        await context.close();
        await sheet(browser, theme, vp.name, frames, phone ? 4 : 2, phone ? vp.size.width : 640, '2507');
      }
    }
  });
});
