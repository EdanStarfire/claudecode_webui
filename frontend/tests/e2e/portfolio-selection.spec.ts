import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, startSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, currentTheme, type Theme } from './helpers/contrast';

/**
 * Issue #2458 (Portfolio P9, PR-A): selection mode against the real Backend with the MOCK SDK (its own data
 * dir; nothing outside the mock is ever reached, and PR-A has no destructive action). Covers the entry
 * points, checkboxes, range, the bar, Mark read, Move to group, the Esc order and the compatibility matrix.
 * Optional environment: E2E_SHOTS_DIR writes one labelled contact sheet per theme x width.
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const FIXTURE = 'single_turn';
const VIEWPORTS = [
  { name: '1440', size: { width: 1440, height: 900 } },
  { name: '390', size: { width: 390, height: 844 } },
  { name: '360', size: { width: 360, height: 740 } },
];
const DESKTOP = VIEWPORTS[0].size;
const PHONE_360 = VIEWPORTS[2].size;

let api: Awaited<ReturnType<typeof getApi>>;
let seq = 0;

test.beforeAll(async () => {
  api = await getApi();
  await deleteAllProjects(api);
});

async function seed(name: string, active: number, stopped: number) {
  const projectId = await createProject(api, `${name}-${++seq}`);
  const act: string[] = [];
  const stop: string[] = [];
  for (let i = 0; i < active; i++) { const id = await createSession(api, projectId, FIXTURE); await startSession(api, id); act.push(id); }
  for (let i = 0; i < stopped; i++) stop.push(await createSession(api, projectId, FIXTURE));
  return { projectId, act, stop };
}

async function open(browser: Browser, theme: Theme, viewport: { width: number; height: number }, hash: string, opts: { rewrite?: (p: Page) => Promise<void> } = {}) {
  const context = await browser.newContext({ viewport });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  if (opts.rewrite) await opts.rewrite(page);
  await page.goto(`/#${hash}`);
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  return { context, page, errors };
}

const sess = (p: Page, id: string) => p.locator(`[data-testid=portfolio-session-row][data-session-id="${id}"]`);
const projRow = (p: Page, id: string) => p.locator(`[data-testid=portfolio-group-row][data-project-id="${id}"]`);
const menuBtn = (row: ReturnType<typeof sess>) => row.getByTestId('portfolio-menu-button');
const item = (p: Page, key: string) => p.getByTestId(`portfolio-menu-item-${key}`);
const toasts = (p: Page) => p.locator('[data-testid=portfolio-toast] .pf-toast-text');
const bar = (p: Page) => p.getByTestId('portfolio-selection-bar');
const count = (p: Page) => p.getByTestId('portfolio-selection-count');
const check = (p: Page, id: string) => sess(p, id).getByTestId('portfolio-row-check');
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
const openPanel = async (p: Page) => {
  if ((await p.getByTestId('portfolio-options-button').getAttribute('aria-expanded')) !== 'true') await p.getByTestId('portfolio-options-button').click();
  await expect(p.getByTestId('portfolio-options-panel')).toBeVisible();
};
const trackBox = (p: Page) => p.locator('[data-testid=portfolio-rows-header] .pf-cell-track').boundingBox();
const selectViaMenu = async (p: Page, id: string) => { await menuBtn(sess(p, id)).click(); await item(p, 'select').click(); };

test.describe('Portfolio selection (#2458)', () => {
  test('entry from the row menu, checkboxes, range, tri-state, Done; the track never moves', async ({ browser }) => {
    const s = await seed('select', 4, 0);
    const { context, page, errors } = await open(browser, 'light', DESKTOP, `/portfolio?project=${s.projectId}`);
    for (const id of s.act) await expect(sess(page, id)).toHaveAttribute('data-status', /idle|processing/, { timeout: 20_000 });
    await expect(page.getByTestId('portfolio-rows').locator('input[type=checkbox]')).toHaveCount(0);
    await expect(bar(page)).toBeHidden();
    const before = await trackBox(page);

    await selectViaMenu(page, s.act[1]);
    await expect(bar(page)).toBeVisible();
    await expect(count(page)).toHaveText('1 selected');
    await expect(check(page, s.act[1])).toBeChecked();
    // the track cell does not move or resize when the checkboxes appear
    expect(await trackBox(page)).toEqual(before);
    // 32 px targets
    const box = await check(page, s.act[0]).locator('xpath=..').boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(32);

    // range (display order is the project's session order): shift-click the last one
    await check(page, s.act[3]).click({ modifiers: ['Shift'] });
    await expect(count(page)).toHaveText(/^[2-4] selected$/);
    const group = projRow(page, s.projectId).getByTestId('portfolio-group-check');
    // all selected or part, never "none"
    await expect(group).not.toHaveAttribute('data-check-state', 'none');
    await page.getByTestId('portfolio-selection-all').click();
    await expect(count(page)).toHaveText('4 selected');
    await expect(group).toBeChecked();
    await expect(page.getByTestId('portfolio-header-check')).toBeChecked();
    await group.click();
    await expect(count(page)).toHaveText('Select sessions');

    // a row click toggles instead of opening; the session page is not reached
    await sess(page, s.act[0]).click({ position: { x: 100, y: 10 } });
    await expect(count(page)).toHaveText('1 selected');
    expect(page.url()).toContain('/portfolio');
    await page.getByTestId('portfolio-selection-done').click();
    await expect(bar(page)).toBeHidden();
    await expect(page.getByTestId('portfolio-rows').locator('input[type=checkbox]')).toHaveCount(0);
    expect(await trackBox(page)).toEqual(before);
    expect(errors).toEqual([]);
    await context.close();
  });

  test('project menu Select all (N), ☰ entry, Mark read, and Move to group (disabled reasons, then a real move)', async ({ browser }) => {
    const a = await seed('moveA', 3, 0);
    const b = await seed('moveB', 1, 0);
    const g = await api.post(`/api/projects/${a.projectId}/kanban-groups`, { data: { name: 'Review' } });
    const groups = (await g.json()).project?.kanban_groups ?? [];
    const gid = groups[groups.length - 1]?.group_id;
    const unread = a.act[0];
    const iso = (ago: number) => new Date(Date.now() - ago).toISOString();
    const { context, page, errors } = await open(browser, 'dark', DESKTOP, '/portfolio', {
      rewrite: async (p) => {
        await p.route('**/api/sessions', async (route) => {
          if (route.request().method() !== 'GET') return route.continue();
          const res = await route.fetch();
          const body = await res.json();
          body.sessions = body.sessions.map((x: any) => (x.session_id === unread ? { ...x, state: 'active', is_processing: false, last_completion_at: iso(3_600_000), last_viewed_at: iso(5 * 3_600_000), finished_turn_count: 2, read_up_to: 1 } : x));
          await route.fulfill({ response: res, json: body });
        });
      },
    });
    await expect(sess(page, a.act[0])).toHaveAttribute('data-status', /idle|processing/, { timeout: 20_000 });

    await menuBtn(projRow(page, a.projectId)).click();
    await expect(item(page, 'select-all')).toContainText('Select all (3)');
    await item(page, 'select-all').click();
    await expect(count(page)).toHaveText('3 selected');
    await expect(page.getByTestId('portfolio-selection-mark-read')).toHaveText('Mark read 1');
    await page.getByTestId('portfolio-selection-mark-read').click();
    await expect(toasts(page).filter({ hasText: 'Marked 1 read' })).toHaveCount(1);
    await expect(count(page)).toHaveText('3 selected');

    // issue #2617: the read sessions can be marked unread again, same semantics as the single-session action
    await expect(page.getByTestId('portfolio-selection-mark-unread')).toBeVisible();
    await page.getByTestId('portfolio-selection-mark-unread').click();
    await expect(toasts(page).filter({ hasText: /Marked \d+ unread/ })).toHaveCount(1);
    await expect(count(page)).toHaveText('3 selected');

    // Move to group: enabled for one project with groups; the menu lists the group
    await page.getByTestId('portfolio-selection-move').click();
    // all three are unassigned, so Unassigned is omitted (nothing to do there)
    await expect(item(page, `move:${gid}`)).toBeVisible();
    await expect(item(page, 'move:unassigned')).toHaveCount(0);
    await item(page, `move:${gid}`).click();
    await expect(toasts(page).filter({ hasText: 'Moved 3 sessions to Review' })).toHaveCount(1);
    const assigned = await (await api.get(`/api/projects/${a.projectId}`)).json();
    expect(Object.keys(assigned.project?.kanban_group_assignments ?? assigned.kanban_group_assignments ?? {}).sort()).toEqual([...a.act].sort());

    // a session of another project makes Move disabled, with a visible reason
    await sess(page, b.act[0]).click({ position: { x: 100, y: 10 } });
    await expect(page.getByTestId('portfolio-selection-move')).toBeDisabled();
    await expect(page.getByTestId('portfolio-selection-move-reason')).toContainText(/different projects/);
    await page.getByTestId('portfolio-selection-done').click();

    // ☰ Actions entry: empty select mode
    await openPanel(page);
    await page.getByTestId('portfolio-action-select').click();
    await expect(page.getByTestId('portfolio-options-panel')).toHaveCount(0);
    await expect(count(page)).toHaveText('Select sessions');
    expect(errors).toEqual([]);
    await context.close();
  });

  test('compatibility: filter note, zoom / pan / drag keep the selection, Esc order, 360 px', async ({ browser }) => {
    const s = await seed('compat', 3, 1);
    const { context, page, errors } = await open(browser, 'light', PHONE_360, `/portfolio?project=${s.projectId}`);
    for (const id of s.act) await expect(sess(page, id)).toHaveAttribute('data-status', /idle|processing/, { timeout: 20_000 });
    await selectViaMenu(page, s.act[0]);
    await sess(page, s.stop[0]).click({ position: { x: 100, y: 10 } });
    await expect(count(page)).toHaveText('2 selected');

    // status filter: the stopped one stays selected and visible; the other is hidden and noted
    // (issue #2612: on a phone the state pills live in the options panel; the bar shows the chip)
    await openPanel(page);
    await page.getByTestId('portfolio-status-stopped').click();
    await page.getByTestId('portfolio-options-button').click();
    await expect(count(page)).toHaveText('1 selected');
    await expect(page.getByTestId('portfolio-selection-hidden')).toContainText('+1 hidden by filter');
    await page.getByTestId('portfolio-bar-status-chip').click();
    await expect(count(page)).toHaveText('2 selected');

    // time controls never change the selection; no horizontal page scroll with the bar wrapped
    await page.getByTestId('portfolio-zoom-in').click();
    await page.getByTestId('portfolio-zoom-out').click();
    const trackCell = sess(page, s.act[1]).locator('.pf-cell-track');
    const tb = await trackCell.boundingBox();
    await page.mouse.move(tb!.x + 40, tb!.y + 10);
    await page.mouse.down();
    await page.mouse.move(tb!.x + 90, tb!.y + 12, { steps: 4 });
    await page.mouse.up();
    await expect(count(page)).toHaveText('2 selected');
    expect(await noHScroll(page)).toBe(true);
    const bb = await bar(page).boundingBox();
    expect(bb!.x + bb!.width).toBeLessThanOrEqual(360);

    // Esc order (state sequence): menu + select mode -> menu closes, then select mode ends
    const states: string[] = [];
    const snap = async (label: string) => states.push(`${label}: menu=${await page.locator('.pf-menu').count()} bar=${await bar(page).isVisible()} selected=${await count(page).textContent()}`);
    await menuBtn(sess(page, s.act[1])).click();
    await snap('menu open');
    await page.keyboard.press('Escape');
    await snap('after Esc 1');
    await page.keyboard.press('Escape');
    await snap('after Esc 2');
    expect(states).toEqual([
      'menu open: menu=1 bar=true selected=2 selected',
      'after Esc 1: menu=0 bar=true selected=2 selected',
      'after Esc 2: menu=0 bar=false selected=Select sessions',
    ]);
    console.log(states.join('\n'));
    expect(errors).toEqual([]);
    await context.close();
  });
});

// ---- evidence: one labelled contact sheet per theme x width ----
type Frame = { label: string; buf: Buffer };
const H = 3600_000;
const iso = (agoMs: number) => new Date(Date.now() - agoMs).toISOString();

async function frame(page: Page, theme: Theme, label: string, frames: Frame[], expectText: string | RegExp) {
  expect(await currentTheme(page)).toBe(theme);
  await expect(page.locator('body')).toContainText(expectText);
  const vp = page.viewportSize()!;
  frames.push({ label, buf: await page.screenshot({ clip: { x: 0, y: 0, width: vp.width, height: vp.height } }) });
}

async function sheet(browser: Browser, theme: Theme, vpName: string, frames: Frame[], cols: number, cellW: number) {
  const ctx = await browser.newContext({ viewport: { width: cols * (cellW + 16) + 16, height: 600 } });
  const p = await ctx.newPage();
  const cells = frames
    .map((f) => `<figure><figcaption>${f.label}</figcaption><img src="data:image/png;base64,${f.buf.toString('base64')}" width="${cellW}"></figure>`)
    .join('');
  await p.setContent(`<body style="margin:0;padding:16px;background:#888;font:600 14px sans-serif;color:#fff"><div style="font-size:18px;margin-bottom:8px">#2458 ${theme} @ ${vpName}px</div><div style="display:grid;grid-template-columns:repeat(${cols},${cellW}px);gap:16px">${cells}</div></body>`);
  mkdirSync(SHOTS_DIR!, { recursive: true });
  await p.screenshot({ path: path.join(SHOTS_DIR!, `sheet__${theme}__${vpName}.png`), fullPage: true });
  await ctx.close();
}

test.describe('Portfolio selection evidence (#2458)', () => {
  test('contact sheets: 4 themes x 1440 / 390 / 360', async ({ browser }) => {
    test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR to capture');
    test.setTimeout(900_000);
    const prepare = async () => {
      const a = await seed('evidence-a', 5, 1);
      const b = await seed('evidence-b', 1, 0);
      const [idle, running, paused, , unread] = a.act;
      const g = await api.post(`/api/projects/${a.projectId}/kanban-groups`, { data: { name: 'Review' } });
      const gid = ((await g.json()).project?.kanban_groups ?? []).slice(-1)[0]?.group_id;
      if (gid) await api.put(`/api/projects/${a.projectId}/sessions/${idle}/kanban-group`, { data: { group_id: gid } });
      const rewrite = async (p: Page) => {
        await p.route('**/api/sessions', async (route) => {
          if (route.request().method() !== 'GET') return route.continue();
          const res = await route.fetch();
          const body = await res.json();
          body.sessions = body.sessions.map((x: any) => {
            if (x.session_id === running) return { ...x, state: 'active', is_processing: true };
            if (x.session_id === paused) return { ...x, state: 'paused' };
            if (x.session_id === unread) return { ...x, state: 'active', is_processing: false, last_completion_at: iso(H), last_viewed_at: iso(5 * H), finished_turn_count: 2, read_up_to: 1 };
            return x;
          });
          await route.fulfill({ response: res, json: body });
        });
      };
      return { a, b, rewrite, ids: { idle, running, paused, unread, stopped: a.stop[0] } };
    };
    for (const theme of THEMES) {
      for (const vp of VIEWPORTS) {
        if (process.env.E2E_ONLY && process.env.E2E_ONLY !== `${theme}:${vp.name}`) continue;
        const phone = vp.size.width < 768;
        const frames: Frame[] = [];
        const { a, b, rewrite, ids } = await prepare();
        const { context, page } = await open(browser, theme, vp.size, `/portfolio?project=${a.projectId}`, { rewrite });
        await expect(sess(page, ids.paused)).toHaveAttribute('data-status', 'paused', { timeout: 20_000 });
        const done = () => page.getByTestId('portfolio-selection-done').click();

        // entry points
        await menuBtn(sess(page, ids.idle)).click();
        await frame(page, theme, 'entry: row menu "Select"', frames, 'Select');
        await item(page, 'select').click();
        await expect(bar(page)).toBeVisible();
        await frame(page, theme, 'select mode: 1 selected, checkboxes', frames, '1 selected');
        await done();
        await menuBtn(projRow(page, a.projectId)).click();
        await frame(page, theme, 'entry: project menu "Select all (N)"', frames, /Select all \(6\)/);
        await item(page, 'select-all').click();
        await frame(page, theme, 'project Select all: tri-state all', frames, '6 selected');
        await done();
        await openPanel(page);
        await frame(page, theme, 'entry: ☰ Actions "Select sessions…"', frames, 'Select sessions…');
        await page.getByTestId('portfolio-action-select').click();
        await frame(page, theme, 'bar: empty', frames, 'Select sessions');

        // indeterminate + range before / after
        await sess(page, ids.idle).click({ position: { x: 100, y: 10 } });
        await frame(page, theme, 'indeterminate group + header, range anchor', frames, '1 selected');
        await check(page, ids.stopped).click({ modifiers: ['Shift'] });
        await frame(page, theme, 'range after shift-click', frames, /\d selected/);

        // hidden by filter
        // (issue #2612: phones pick the state in the options panel and clear it with the bar's chip)
        const phoneBar = vp.size.width < 768;
        const toggleStopped = async () => {
          if (!phoneBar) { await page.getByTestId('portfolio-count-stopped').click(); return; }
          if (await page.getByTestId('portfolio-bar-status-chip').count()) { await page.getByTestId('portfolio-bar-status-chip').click(); return; }
          await openPanel(page);
          await page.getByTestId('portfolio-status-stopped').click();
          await page.getByTestId('portfolio-options-button').click();
        };
        await toggleStopped();
        await frame(page, theme, 'bar: +K hidden by filter', frames, /hidden by filter/);
        await page.getByTestId('portfolio-selection-clear-hidden').click();
        await toggleStopped();

        // Mark read + Move to group (enabled)
        await page.getByTestId('portfolio-selection-all').click();
        await page.getByTestId('portfolio-selection-move').click();
        await frame(page, theme, 'Move to group menu (enabled)', frames, 'Unassigned');
        await page.keyboard.press('Escape');
        await page.getByTestId('portfolio-selection-mark-read').click();
        await expect(toasts(page).filter({ hasText: 'Marked' })).toHaveCount(1);
        await frame(page, theme, 'Mark read toast above the bar', frames, /Marked 1 read/);
        await expect(page.getByTestId('portfolio-selection-mark-unread')).toBeVisible();
        await page.getByTestId('portfolio-selection-mark-unread').click();
        await expect(toasts(page).filter({ hasText: /Marked \d+ unread/ })).toHaveCount(1);
        await frame(page, theme, 'Mark unread toast above the bar', frames, /Marked \d+ unread/);

        // Esc layering: menu above select mode
        await menuBtn(sess(page, ids.running)).click();
        await frame(page, theme, 'Esc 1/2: menu open over select mode', frames, 'Select');
        await page.keyboard.press('Escape');
        await frame(page, theme, 'Esc 1 done: menu closed, select mode stays', frames, /selected/);
        await page.keyboard.press('Escape');
        await frame(page, theme, 'Esc 2 done: select mode ended', frames, 'Session');
        await context.close();

        // disabled Move (two projects) in the All scope
        const second = await open(browser, theme, vp.size, '/portfolio', { rewrite });
        await expect(sess(second.page, b.act[0])).toHaveAttribute('data-status', /idle|processing/, { timeout: 20_000 });
        await selectViaMenu(second.page, ids.idle);
        await sess(second.page, b.act[0]).click({ position: { x: 100, y: 10 } });
        await frame(second.page, theme, 'Move to group disabled + reason', frames, /different projects/);
        await second.context.close();

        await sheet(browser, theme, vp.name, frames, phone ? 6 : 3, phone ? vp.size.width : 640);
      }
    }
  });
});
