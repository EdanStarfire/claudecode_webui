import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, currentTheme, type Theme } from './helpers/contrast';

/**
 * Issue #2470: full session names on hover / focus / long-press and a resizable Session column.
 * Real Backend (mock SDK); GET /api/sessions is rewritten in the browser to give the sessions the long
 * names and a hierarchy. Optional environment: E2E_SHOTS_DIR writes one labelled contact sheet per
 * theme x width plus the 168 / 184 / 200 phone-default comparison sheets.
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [
  { name: '1440', size: { width: 1440, height: 900 } },
  { name: '390', size: { width: 390, height: 844 } },
  { name: '360', size: { width: 360, height: 740 } },
];
const DESKTOP = VIEWPORTS[0].size;
const PHONE_390 = VIEWPORTS[1].size;
const PHONE_360 = VIEWPORTS[2].size;
const H = 3600_000;
const iso = (agoMs: number) => new Date(Date.now() - agoMs).toISOString();

const NAMES = {
  planner: 'Planner-2470',
  builder: 'Builder-1666',
  deep: 'WebUI-Agent-reviewer-subagent-deep-child-session',
  agent: 'WebUI-Agent',
  nospace: 'Xyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy',
  long: 'Planner-2470 implementation review follow-up notes for the portfolio column width change',
};
const LONG_DESC = 'Reviewing the implementation plan and the follow-up notes for the column width change';

let api: Awaited<ReturnType<typeof getApi>>;
let ids: Record<string, string> = {};
let projectId = '';
let secondProject = '';

test.beforeAll(async () => {
  api = await getApi();
  await deleteAllProjects(api);
  projectId = await createProject(api, 'Alpha Project with a rather long working title for the group row');
  secondProject = await createProject(api, 'Beta');
  for (const k of Object.keys(NAMES)) ids[k] = await createSession(api, projectId, 'single_turn');
  ids.beta = await createSession(api, secondProject, 'single_turn');
});

async function rewriteSessions(page: Page) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    const byId = Object.fromEntries(Object.entries(ids).map(([k, v]) => [v, k]));
    body.sessions = body.sessions.map((s: any) => {
      const k = byId[s.session_id];
      if (!k) return s;
      const base = { ...s, state: 'active', is_processing: false, last_activity_at: iso(2 * H) };
      if (k === 'beta') return { ...base, name: 'Beta-session' };
      const extra: any = { name: (NAMES as any)[k] };
      if (k === 'builder') extra.parent_overseer_id = ids.planner;
      if (k === 'deep') extra.parent_overseer_id = ids.builder;
      if (k === 'long') extra.latest_message = LONG_DESC;
      if (k === 'planner') extra.role = 'planner';
      return { ...base, ...extra };
    });
    await route.fulfill({ response: res, json: body });
  });
}

async function open(browser: Browser, theme: Theme, viewport: { width: number; height: number }, opts: { phoneW?: number; desktopW?: number; density?: string; touch?: boolean } = {}) {
  const context = await browser.newContext({ viewport, hasTouch: !!opts.touch });
  await applyThemeOnLoad(context, theme);
  await context.addInitScript((o) => {
    if (sessionStorage.getItem('__pf_init')) return;
    sessionStorage.setItem('__pf_init', '1');
    if (o.phoneW) localStorage.setItem('webui-portfolio-name-w-phone', String(o.phoneW));
    if (o.desktopW) localStorage.setItem('webui-portfolio-name-w-desktop', String(o.desktopW));
    if (o.density) localStorage.setItem('webui-portfolio-density', o.density);
  }, opts);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await rewriteSessions(page);
  await page.goto(`/#/portfolio?project=${projectId}`);
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[data-testid=portfolio-session-row]').first()).toBeVisible({ timeout: 20_000 });
  return { context, page, errors };
}

const sess = (p: Page, key: string) => p.locator(`[data-testid=portfolio-session-row][data-session-id="${ids[key]}"]`);
const nameEl = (p: Page, key: string) => sess(p, key).locator('[data-pf-name]');
const handle = (p: Page) => p.getByTestId('portfolio-name-resizer');
const tip = (p: Page) => p.getByTestId('portfolio-name-tip');
const groupRow = (p: Page) => p.locator('[data-testid=portfolio-group-row]').first();
const nameW = (p: Page) => p.getByTestId('portfolio-rows').evaluate((el) => getComputedStyle(el).getPropertyValue('--pf-name-w').trim() || el.querySelector('.pf-header-row .pf-cell-name')!.getBoundingClientRect().width + 'px');
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

/** x of the track start in the header, a group row, a session row, and of the overlay (all must agree) */
async function trackXs(p: Page) {
  return p.evaluate(() => {
    const x = (el: Element | null) => (el ? el.getBoundingClientRect().left : NaN);
    const g = document.querySelector('[data-testid=portfolio-rows]')!;
    const now = g.querySelector('[data-testid=portfolio-now-line]');
    const track = g.querySelector('.pf-header-row .pf-cell-track')!.getBoundingClientRect();
    const nowX = now ? now.getBoundingClientRect().left : null;
    return {
      header: x(g.querySelector('.pf-header-row .pf-cell-track')),
      group: x(g.querySelector('[data-testid=portfolio-group-row] .pf-cell-track')),
      session: x(g.querySelector('[data-testid=portfolio-session-row] .pf-cell-track')),
      overlay: x(g.querySelector('.pf-track-overlay')),
      nowInside: nowX === null || (nowX >= track.left - 1 && nowX <= track.right + 1),
    };
  });
}
async function expectAligned(p: Page, label: string) {
  const t = await trackXs(p);
  for (const k of ['group', 'session', 'overlay'] as const) expect(Math.abs((t as any)[k] - t.header), `${label}: ${k} vs header`).toBeLessThanOrEqual(0.6);
  expect(t.nowInside, `${label}: now line inside the track`).toBe(true);
}
const key = async (p: Page, k: string) => { await handle(p).focus(); await p.keyboard.press(k); };

test.describe('Portfolio Session column (#2470)', () => {
  test('desktop: hover and focus tip, description line, no double title, Esc', async ({ browser }) => {
    const { context, page, errors } = await open(browser, 'light', DESKTOP);
    // a fitting name: no tip, native description title untouched
    await sess(page, 'agent').locator('.pf-cell-name').hover();
    await page.waitForTimeout(600);
    await expect(tip(page)).toHaveCount(0);
    // a truncated name
    await nameEl(page, 'long').hover();
    await expect(tip(page)).toBeVisible();
    await expect(tip(page)).toContainText(NAMES.long);
    await expect(tip(page)).toContainText(LONG_DESC);
    await expect(sess(page, 'long')).not.toHaveAttribute('title', /.+/);
    await page.keyboard.press('Escape');
    await expect(tip(page)).toHaveCount(0);
    await expect(page).toHaveURL(/#\/portfolio/);
    // moving to the track restores the native title
    await sess(page, 'long').locator('.pf-cell-track').hover({ position: { x: 20, y: 5 } });
    await expect(sess(page, 'long')).toHaveAttribute('title', LONG_DESC);
    // keyboard focus
    await page.mouse.move(5, 5);
    await sess(page, 'long').focus();
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowDown');
    await expect(tip(page)).toBeVisible();
    // group row
    await page.mouse.move(5, 5);
    await groupRow(page).locator('[data-pf-name]').hover();
    await expect(tip(page)).toContainText('Alpha Project');
    expect(errors).toEqual([]);
    await context.close();
  });

  test('desktop: handle drag / keys, alignment at three widths, no open / sort, persisted per class', async ({ browser }) => {
    const { context, page, errors } = await open(browser, 'light', DESKTOP);
    await expectAligned(page, 'default');
    const h = (await handle(page).boundingBox())!;
    await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
    await page.mouse.down();
    await page.mouse.move(h.x + 160, h.y + 10, { steps: 6 });
    await page.mouse.up();
    await expect(page).toHaveURL(/#\/portfolio/);
    await expect(handle(page)).toHaveAttribute('aria-valuenow', /^4[6-9]\d$|^480$/);
    await expectAligned(page, 'dragged wide');
    await key(page, 'Home');
    await expect(handle(page)).toHaveAttribute('aria-valuenow', '140');
    await expectAligned(page, 'narrow');
    await key(page, 'End');
    await expectAligned(page, 'wide');
    await page.reload();
    await expect(handle(page)).toBeVisible();
    await expect(handle(page)).not.toHaveAttribute('aria-valuenow', '320');
    expect(await page.evaluate(() => localStorage.getItem('webui-portfolio-name-w-phone'))).toBeNull();
    await handle(page).dblclick();
    await expect(handle(page)).toHaveAttribute('aria-valuenow', '320');
    expect(await noHScroll(page)).toBe(true);
    expect(errors).toEqual([]);
    await context.close();
  });

  test('phone 390: resize keeps header / rows / overlay aligned and the scroll-to-now position', async ({ browser }) => {
    const { context, page, errors } = await open(browser, 'light', PHONE_390, { touch: true });
    await expectAligned(page, 'default');
    const edge = () => page.getByTestId('portfolio-rows').evaluate((g) => Math.round(g.scrollWidth - g.clientWidth - g.scrollLeft));
    expect(await edge()).toBeLessThanOrEqual(1);
    await key(page, 'ArrowRight');
    await key(page, 'ArrowRight');
    await expectAligned(page, 'wide');
    expect(await edge()).toBeLessThanOrEqual(1);
    await key(page, 'Home');
    await expectAligned(page, 'narrow');
    expect(await edge()).toBeLessThanOrEqual(1);
    expect(await noHScroll(page)).toBe(true);
    expect(await page.evaluate(() => localStorage.getItem('webui-portfolio-name-w-desktop'))).toBeNull();
    expect(errors).toEqual([]);
    await context.close();
  });

  test('select mode: checkbox and menu stay reachable at the narrowest width', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', PHONE_360, { phoneW: 100, touch: true });
    await sess(page, 'planner').getByTestId('portfolio-menu-button').click();
    await page.getByTestId('portfolio-menu-item-select').click();
    const row = sess(page, 'planner');
    const cell = (await row.locator('.pf-cell-name').boundingBox())!;
    for (const sel of ['[data-testid=portfolio-row-check]', '[data-testid=portfolio-menu-button]']) {
      const b = (await row.locator(sel).boundingBox())!;
      expect(b.x).toBeGreaterThanOrEqual(cell.x - 0.5);
      expect(b.x + b.width).toBeLessThanOrEqual(cell.x + cell.width + 0.5);
    }
    await context.close();
  });
});

// ---- evidence ----
type Frame = { label: string; buf: Buffer };
async function frame(page: Page, theme: Theme, label: string, frames: Frame[], expectText: string | RegExp) {
  expect(await currentTheme(page)).toBe(theme);
  await expect(page.locator('body')).toContainText(expectText);
  const vp = page.viewportSize()!;
  frames.push({ label, buf: await page.screenshot({ clip: { x: 0, y: 0, width: vp.width, height: vp.height } }) });
}
async function sheet(browser: Browser, title: string, file: string, frames: Frame[], cols: number, cellW: number) {
  const ctx = await browser.newContext({ viewport: { width: cols * (cellW + 16) + 16, height: 600 } });
  const p = await ctx.newPage();
  const cells = frames
    .map((f) => `<figure style="margin:0"><figcaption>${f.label}</figcaption><img src="data:image/png;base64,${f.buf.toString('base64')}" width="${cellW}"></figure>`)
    .join('');
  await p.setContent(`<body style="margin:0;padding:16px;background:#888;font:600 14px sans-serif;color:#fff"><div style="font-size:18px;margin-bottom:8px">${title}</div><div style="display:grid;grid-template-columns:repeat(${cols},${cellW}px);gap:16px">${cells}</div></body>`);
  mkdirSync(SHOTS_DIR!, { recursive: true });
  await p.screenshot({ path: path.join(SHOTS_DIR!, file), fullPage: true });
  await ctx.close();
}
const longPress = async (page: Page, loc: ReturnType<typeof nameEl>) => {
  await loc.evaluate((el) => {
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'touch', pointerId: 7, clientX: r.left + 10, clientY: r.top + 6, isPrimary: true }));
  });
  await page.waitForTimeout(650);
};
const lift = (loc: ReturnType<typeof nameEl>) => loc.evaluate((el) => {
  el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerType: 'touch', pointerId: 7 }));
});
const enterSelect = async (p: Page) => {
  await sess(p, 'planner').getByTestId('portfolio-menu-button').click();
  await p.getByTestId('portfolio-menu-item-select').click();
  await expect(p.getByTestId('portfolio-selection-bar')).toBeVisible();
};

test.describe('Portfolio Session column evidence (#2470)', () => {
  test('contact sheets: 4 themes x 1440 / 390 / 360', async ({ browser }) => {
    test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR to capture');
    test.setTimeout(900_000);
    for (const theme of THEMES) {
      for (const vp of VIEWPORTS) {
        if (process.env.E2E_ONLY && process.env.E2E_ONLY !== `${theme}:${vp.name}`) continue;
        const phone = vp.size.width < 768;
        const frames: Frame[] = [];
        const { context, page } = await open(browser, theme, vp.size, { touch: phone });
        const w = async () => `${Math.round((await page.locator('.pf-header-row .pf-cell-name').boundingBox())!.width)}px`;
        await frame(page, theme, `default (${await w()})`, frames, 'Session');
        if (phone) {
          await longPress(page, nameEl(page, 'long'));
          await frame(page, theme, 'long-press: truncated session', frames, NAMES.long);
          await lift(nameEl(page, 'long'));
          await page.mouse.click(2, 2);
          await longPress(page, groupRow(page).locator('[data-pf-name]'));
          await frame(page, theme, 'long-press: group row', frames, 'Alpha Project');
          await lift(groupRow(page).locator('[data-pf-name]'));
          await page.waitForTimeout(100);
        } else {
          await nameEl(page, 'long').hover();
          await expect(tip(page)).toBeVisible();
          await frame(page, theme, 'hover: truncated session + description', frames, NAMES.long);
          await nameEl(page, 'nospace').hover();
          await expect(tip(page)).toBeVisible();
          await frame(page, theme, 'hover: 40-char name without spaces', frames, NAMES.nospace);
          await groupRow(page).locator('[data-pf-name]').hover();
          await expect(tip(page)).toBeVisible();
          await frame(page, theme, 'hover: group row', frames, 'Alpha Project');
          await page.mouse.move(5, 5);
          await sess(page, 'deep').focus();
          await page.keyboard.press('ArrowUp');
          await page.keyboard.press('ArrowDown');
          await expect(tip(page)).toBeVisible();
          await frame(page, theme, 'keyboard focus: deep-level child', frames, NAMES.deep);
          await page.keyboard.press('Escape');
        }
        await handle(page).focus();
        await frame(page, theme, `handle focus ring (${await w()})`, frames, 'Session');
        await page.keyboard.press('Home');
        await frame(page, theme, `narrow (${await w()})`, frames, 'Session');
        await page.keyboard.press('End');
        await frame(page, theme, `wide (${await w()})`, frames, 'Session');
        await page.keyboard.press('Enter');
        await page.keyboard.press('Home');
        await enterSelect(page);
        await frame(page, theme, `select mode, narrow column (${await w()})`, frames, /selected|Select/);
        await context.close();
        const c = await open(browser, theme, vp.size, { touch: phone, density: 'compact', ...(phone ? {} : { desktopW: 200 }) });
        await frame(c.page, theme, `compact density${phone ? '' : ', 200px'}`, frames, 'Session');
        await c.context.close();
        await sheet(browser, `#2470 ${theme} @ ${vp.name}px`, `sheet__${theme}__${vp.name}.png`, frames, phone ? 5 : 3, phone ? vp.size.width : 640);
      }
    }
  });

  test('phone default comparison: name 168 / 184 / 200 at 360 and 390', async ({ browser }) => {
    test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR to capture');
    test.setTimeout(600_000);
    for (const vp of [PHONE_360, PHONE_390]) {
      const frames: Frame[] = [];
      for (const theme of ['light', 'sensitive-dark'] as Theme[]) {
        for (const select of [false, true]) {
          for (const nw of [168, 184, 200]) {
            const { context, page } = await open(browser, theme, vp, { phoneW: nw, touch: true });
            if (select) await enterSelect(page);
            const track = vp.width - nw - 100;
            await frame(page, theme, `${theme} · ${select ? 'select mode' : 'normal'} · name ${nw}px · visible track ${track}px`, frames, 'Session');
            await context.close();
          }
        }
      }
      await sheet(browser, `#2470 name width 168 / 184 / 200 @ ${vp.width}px (activity 100px)`, `compare__${vp.width}.png`, frames, 3, vp.width);
    }
  });
});
