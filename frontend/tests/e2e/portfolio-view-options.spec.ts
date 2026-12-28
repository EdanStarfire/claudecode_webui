import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, currentTheme, type Theme } from './helpers/contrast';

/**
 * Issue #2440 (Portfolio P7): view options (grouping, sort, density, collapse / expand all, phone time range).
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
  const alphaSessions: Record<string, string> = { 'lead-planner': ids.lead };
  for (const n of ['kid-paused', 'kid-error', 'kid-running', 'solo-unread', 'solo-quiet', 'solo-stopped']) {
    alphaSessions[n] = await createSession(api, ids.alpha, n);
  }
  ids.betaIdle = await createSession(api, ids.beta, 'beta-idle');
  // custom groups: Alpha has "Next" and "Later" (empty) and Unassigned; Beta has none (all Unassigned)
  const mk = async (name: string) => (await (await api.post(`/api/projects/${ids.alpha}/kanban-groups`, { data: { name } })).json()).project.kanban_groups.at(-1).group_id;
  const next = await mk('Next');
  await mk('Later');
  for (const n of ['lead-planner', 'kid-paused']) {
    await api.put(`/api/projects/${ids.alpha}/sessions/${alphaSessions[n]}/kanban-group`, { data: { group_id: next } });
  }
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


type Frame = { label: string; buf: Buffer };

async function frame(page: Page, theme: Theme, label: string, frames: Frame[], clipH: number, expectText: string | RegExp) {
  expect(await currentTheme(page)).toBe(theme);
  await expect(page.locator('body')).toContainText(expectText);
  const vp = page.viewportSize()!;
  frames.push({ label, buf: await page.screenshot({ clip: { x: 0, y: 0, width: vp.width, height: Math.min(clipH, vp.height) } }) });
}

async function sheet(browser: Browser, theme: Theme, vpName: string, frames: Frame[], cols: number, cellW: number, tag = '#2440') {
  const ctx = await browser.newContext({ viewport: { width: cols * (cellW + 16) + 16, height: 600 } });
  const p = await ctx.newPage();
  const cells = frames
    .map((f) => `<figure><figcaption>${f.label}</figcaption><img src="data:image/png;base64,${f.buf.toString('base64')}" width="${cellW}"></figure>`)
    .join('');
  await p.setContent(`<body style="margin:0;padding:16px;background:#888;font:600 14px sans-serif;color:#fff"><div style="font-size:18px;margin-bottom:8px">${tag} ${theme} @ ${vpName}px</div><div style="display:grid;grid-template-columns:repeat(${cols},${cellW}px);gap:16px">${cells}</div></body>`);
  mkdirSync(SHOTS_DIR!, { recursive: true });
  await p.screenshot({ path: path.join(SHOTS_DIR!, `sheet__${theme}__${vpName}.png`), fullPage: true });
  await ctx.close();
}


const groupRows = (p: Page) => p.locator('[data-testid=portfolio-group-row] .pf-group-name');
const names = (p: Page) => p.locator('[data-testid=portfolio-session-row] .pf-name').allTextContents();
const pick = async (p: Page, name: string, key: string) => {
  await openPanel(p);
  // issue #2612: phones have selects (group, sort) and segment buttons (density) instead of radios
  if (name !== 'density' && (await p.getByTestId(`portfolio-view-${name}-select`).count())) await p.getByTestId(`portfolio-view-${name}-select`).selectOption(key);
  else if (await p.getByTestId(`portfolio-view-${name}-${key}`).evaluate((el) => el.tagName === 'BUTTON')) await p.getByTestId(`portfolio-view-${name}-${key}`).click();
  else await p.getByTestId(`portfolio-view-${name}-${key}`).check({ force: true });
};

test.describe('Portfolio view options (#2440)', () => {
  test('groupings: status order, custom labels with Unassigned, none, project', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    const projectOrder = (await groupRows(page).allTextContents()).filter((n) => n !== 'No project'); // project order is the app's
    const customLabels = projectOrder.flatMap((n) => (n === 'Alpha Project' ? ['Alpha Project › Next', 'Alpha Project › Unassigned'] : ['Beta Project › Unassigned']));
    await pick(page, 'group', 'status');
    await expect(groupRows(page)).toHaveText(['Error', 'Paused on you', 'Processing', 'Unread', 'Idle', 'Stopped']);
    await expect(page.locator('[data-testid=portfolio-group-row] .pf-group-cwd')).toHaveCount(0);
    await pick(page, 'group', 'custom');
    await expect(groupRows(page)).toHaveText([...customLabels, 'No project']);
    await pick(page, 'group', 'none');
    await expect(page.locator('[data-testid=portfolio-group-row]')).toHaveCount(0);
    expect(await sessionRows(page).count()).toBe(9);
    await pick(page, 'group', 'project');
    await expect(groupRows(page)).toHaveText([...projectOrder, 'No project']);
    await context.close();
  });

  test('sorts: Name A-Z and persistence across reload; corrupt storage is ignored', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    await pick(page, 'group', 'none');
    await pick(page, 'sort', 'name');
    const sortedNames = await names(page);
    const topLevel = sortedNames.filter((n) => !n.startsWith('kid-'));
    expect(topLevel).toEqual([...topLevel].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })));
    await page.reload();
    await expect(page.getByTestId('portfolio-rows')).toBeVisible();
    await expect(page.locator('[data-testid=portfolio-group-row]')).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem('webui-portfolio-sort'))).toBe('name');
    await page.evaluate(() => { localStorage.setItem('webui-portfolio-group', '{bad'); localStorage.setItem('webui-portfolio-sort', 'zzz'); });
    await page.reload();
    await expect(page.locator('[data-testid=portfolio-group-row]')).toHaveCount(3);
    await context.close();
  });

  test('sort direction toggle (#2506): reverses Name and Created, persists, applies in flat and hierarchy', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    const dir = page.getByTestId('portfolio-sort-direction');
    await pick(page, 'group', 'none');
    await pick(page, 'sort', 'name');
    await expect(dir).toHaveAttribute('aria-pressed', 'false');
    await expect(dir).toContainText('A to Z');
    const top = (all: string[]) => all.filter((n) => !n.startsWith('kid-'));
    const asc = top(await names(page));
    await dir.click();
    await expect(dir).toHaveAttribute('aria-pressed', 'true');
    await expect(dir).toContainText('Z to A');
    await expect(dir).toHaveAccessibleName('Sort direction: Z to A. Activate to reverse.');
    await expect.poll(async () => top(await names(page))).toEqual([...asc].reverse());
    expect(await page.evaluate(() => localStorage.getItem('webui-portfolio-sort-dir'))).toBe('reverse');
    // grouped (hierarchy) view: groups keep their order, sessions inside flip
    await pick(page, 'group', 'project');
    await expect(dir).toHaveAttribute('aria-pressed', 'true');
    const alpha = page.locator('[data-testid=portfolio-session-row]').filter({ hasText: /lead-planner|solo-|kid-/ });
    const inAlpha = top(await alpha.locator('.pf-name').allTextContents());
    expect(inAlpha).toEqual([...inAlpha].sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' })));
    // survives reload; other keys switch label with the same flag
    await page.reload();
    await expect(page.getByTestId('portfolio-rows')).toBeVisible();
    await openPanel(page);
    await expect(dir).toHaveAttribute('aria-pressed', 'true');
    await pick(page, 'sort', 'created');
    await expect(dir).toContainText('newest first');
    await dir.click();
    await expect(dir).toContainText('oldest first');
    expect(await page.evaluate(() => localStorage.getItem('webui-portfolio-sort-dir'))).toBe('default');
    await context.close();
  });

  test('compact density: 26 px rows; normal 34 px', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    const h = () => sessionRows(page).first().evaluate((el) => el.getBoundingClientRect().height);
    expect(await h()).toBe(34);
    await pick(page, 'density', 'compact');
    await expect.poll(h).toBe(26);
    const caret = page.locator('[data-testid=portfolio-group-row] [data-testid=portfolio-caret]').first();
    const box = (await caret.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(32);
    await context.close();
  });

  test('collapse all / expand all per grouping; state kept per grouping', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    await openPanel(page);
    await page.getByTestId('portfolio-collapse-all').click();
    await expect(sessionRows(page)).toHaveCount(0);
    await pick(page, 'group', 'status');
    await expect(sessionRows(page)).toHaveCount(9);
    await page.getByTestId('portfolio-collapse-all').click();
    await expect(sessionRows(page)).toHaveCount(0);
    await page.getByTestId('portfolio-expand-all').click();
    await expect(sessionRows(page)).toHaveCount(9);
    await pick(page, 'group', 'project');
    await expect(sessionRows(page)).toHaveCount(0);
    await page.getByTestId('portfolio-expand-all').click();
    await expect(sessionRows(page)).toHaveCount(9);
    await context.close();
  });

  for (const vp of [PHONE_360, VIEWPORTS[1].size, { width: 600, height: 800 }]) {
    test(`range buttons live in the panel at ${vp.width} px`, async ({ browser }) => {
      const { context, page } = await open(browser, 'light', vp);
      await expect(page.getByTestId('portfolio-control-bar').getByTestId('portfolio-range-1w')).toHaveCount(0);
      await expect(page.getByTestId('portfolio-zoom-in')).toBeVisible();
      await openPanel(page);
      await expect(page.getByTestId('portfolio-options-time-range')).toBeVisible();
      await page.getByTestId('portfolio-range-1w').click();
      await expect(page.getByTestId('portfolio-range-1w')).toHaveAttribute('aria-pressed', 'true');
      expect(await noHScroll(page)).toBe(true);
      await context.close();
    });
  }
  test('custom label keeps the group name visible at 360 px (project part shortens first)', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', PHONE_360);
    await pick(page, 'group', 'custom');
    const leaf = page.locator('[data-testid=portfolio-group-leaf]').first();
    await expect(leaf).toBeVisible();
    // the project part is the one that gives way: it is clipped and narrower than the group name
    const m = await page.locator('[data-testid=portfolio-group-row]').first().evaluate((row) => {
      const q = row.querySelector('[data-testid=portfolio-group-qualifier]') as HTMLElement;
      const l = row.querySelector('[data-testid=portfolio-group-leaf]') as HTMLElement;
      return { qClipped: q.scrollWidth > q.clientWidth, qW: q.clientWidth, lW: l.clientWidth };
    });
    expect(m.qClipped).toBe(true);
    expect(m.lW).toBeGreaterThan(m.qW);
    expect(m.lW).toBeGreaterThanOrEqual(60);
    await context.close();
  });

  test('768 px and wider: range buttons in the bar', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', { width: 768, height: 800 });
    await expect(page.getByTestId('portfolio-control-bar').getByTestId('portfolio-range-1w')).toBeVisible();
    await openPanel(page);
    await expect(page.getByTestId('portfolio-options-time-range')).toHaveCount(0);
    await context.close();
  });

  test('keyboard: arrow keys move the radio selection', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    await openPanel(page);
    await page.getByTestId('portfolio-view-group-project').focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByTestId('portfolio-view-group-status')).toBeChecked();
    await expect(page.getByTestId('portfolio-options-panel')).toBeVisible();
    await context.close();
  });
});

test.describe('Portfolio view options evidence (#2440)', () => {
  test('contact sheets: 4 themes x 1440 / 390 / 360', async ({ browser }) => {
    test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR to capture');
    test.setTimeout(900_000);
    for (const theme of THEMES) {
      for (const vp of VIEWPORTS) {
        const phone = vp.size.width < 768;
        const clipH = phone ? vp.size.height : 520;
        const frames: Frame[] = [];
        const { context, page } = await open(browser, theme, vp.size);
        const panelFrame = async (label: string, section: string, expectText: string) => {
          await openPanel(page);
          const panel = page.getByTestId('portfolio-options-panel');
          await panel.evaluate((el, id) => { const t = el.querySelector(`[data-testid=${id}]`)!; el.scrollTop = t.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - 4; }, section);
          await frame(page, theme, label, frames, clipH + 200, expectText);
        };
        const closePanel = async () => { if ((await page.getByTestId('portfolio-options-button').getAttribute('aria-expanded')) === 'true') await page.getByTestId('portfolio-options-button').click(); };
        await frame(page, theme, 'project (default)', frames, clipH, 'Beta Project');
        await pick(page, 'group', 'status'); await closePanel();
        await frame(page, theme, 'group: status', frames, clipH, 'Paused on you');
        await pick(page, 'group', 'custom'); await closePanel();
        await frame(page, theme, 'group: custom', frames, clipH, 'Alpha Project › Next');
        await pick(page, 'group', 'none'); await closePanel();
        await frame(page, theme, 'group: none', frames, clipH, 'lead-planner');
        await pick(page, 'group', 'project');
        for (const [k, label] of [['created', 'Created'], ['name', 'Name'], ['activity', 'Most recent activity'], ['quiet', 'Longest quiet']]) {
          await pick(page, 'sort', k); await closePanel();
          await frame(page, theme, `sort: ${label}`, frames, clipH, 'Alpha Project');
        }
        await pick(page, 'sort', 'created');
        await pick(page, 'density', 'compact'); await closePanel();
        await frame(page, theme, 'compact density', frames, clipH, 'Alpha Project');
        await openPanel(page);
        await page.getByTestId('portfolio-collapse-all').click(); await closePanel();
        await frame(page, theme, 'collapse all', frames, clipH, 'Beta Project');
        await openPanel(page);
        await page.getByTestId('portfolio-expand-all').click();
        await pick(page, 'density', 'normal');
        await panelFrame('panel: View section', 'portfolio-options-view', 'Collapse all');
        if (phone) {
          await panelFrame('phone panel: Time range', 'portfolio-options-time-range', 'Time range');
          await closePanel();
          await expect(page.getByTestId('portfolio-control-bar').getByTestId('portfolio-range-1w')).toHaveCount(0);
          await frame(page, theme, 'phone bar without range buttons', frames, clipH, 'Alpha Project');
        }
        await context.close();
        await sheet(browser, theme, vp.name, frames, phone ? 4 : 3, phone ? vp.size.width : 640);
      }
    }
  });
});

test.describe('Portfolio sort direction evidence (#2506)', () => {
  test('contact sheets: toggle in both directions and list order flipped, 4 themes x 1440 / 390 / 360', async ({ browser }) => {
    test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR to capture');
    test.setTimeout(900_000);
    for (const theme of THEMES) {
      for (const vp of VIEWPORTS) {
        const phone = vp.size.width < 768;
        const clipH = phone ? vp.size.height : 520;
        const frames: Frame[] = [];
        const { context, page } = await open(browser, theme, vp.size);
        const closePanel = async () => { if ((await page.getByTestId('portfolio-options-button').getAttribute('aria-expanded')) === 'true') await page.getByTestId('portfolio-options-button').click(); };
        const sortPanel = async (label: string, text: string) => {
          await openPanel(page);
          const panel = page.getByTestId('portfolio-options-panel');
          await panel.evaluate((el) => { const t = el.querySelector('[data-testid=portfolio-view-sort]')!; el.scrollTop = t.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - 24; });
          await frame(page, theme, label, frames, clipH + 200, text);
        };
        await pick(page, 'group', 'none');
        await pick(page, 'sort', 'name');
        await sortPanel('panel: Name, A to Z', 'A to Z');
        await closePanel();
        await frame(page, theme, 'list: Name A to Z', frames, clipH, 'lead-planner');
        await openPanel(page);
        await page.getByTestId('portfolio-sort-direction').click();
        await sortPanel('panel: Name, Z to A (pressed)', 'Z to A');
        await closePanel();
        await frame(page, theme, 'list: Name Z to A', frames, clipH, 'lead-planner');
        await pick(page, 'sort', 'activity');
        await sortPanel('panel: Activity reversed, oldest first', 'oldest first');
        await closePanel();
        await frame(page, theme, 'list: Activity, oldest first', frames, clipH, 'lead-planner');
        await context.close();
        await sheet(browser, theme, vp.name, frames, phone ? 3 : 2, phone ? vp.size.width : 700, '#2506');
      }
    }
  });
});

test.describe('Portfolio custom-group label evidence (#2440)', () => {
  test('custom-group frames: 1440 light, 390 and 360 in 4 themes', async ({ browser }) => {
    test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR to capture');
    test.setTimeout(600_000);
    for (const vp of VIEWPORTS) {
      const frames: Frame[] = [];
      for (const theme of vp.name === '1440' ? (['light'] as const) : THEMES) {
        const { context, page } = await open(browser, theme, vp.size);
        await pick(page, 'group', 'custom');
        await page.getByTestId('portfolio-options-button').click();
        await expect(page.getByTestId('portfolio-group-leaf').first()).toBeVisible();
        await frame(page, theme, `custom groups (${theme})`, frames, 400, 'Unassigned');
        await context.close();
      }
      await sheet(browser, 'custom-groups' as any, vp.name, frames, vp.name === '1440' ? 1 : 4, vp.name === '1440' ? 900 : vp.size.width);
    }
  });
});
