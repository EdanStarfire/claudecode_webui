import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, startSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, currentTheme, type Theme } from './helpers/contrast';
import { SCENARIOS, serveTurns } from './helpers/turnsFixture';

/**
 * Issue #2487 (Portfolio P14, PR-4): accessibility and Esc / focus audit.
 *
 * Real Backend (mock SDK); GET /api/sessions is rewritten in the browser for display states, GET .../turns comes
 * from the P11 fixtures. Covers the accessibility tree of the main surfaces, Esc layering with focus return,
 * 44 px targets on a coarse pointer (touch context), reduced motion and the "no horizontal page scroll" rule.
 *   E2E_SHOTS_DIR  write frames of the changed states (4 themes x 1440x900 / 390x844 / 360x740)
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [
  { name: '1440x900', size: { width: 1440, height: 900 } },
  { name: '390x844', size: { width: 390, height: 844 } },
  { name: '360x740', size: { width: 360, height: 740 } },
];
const DESKTOP = VIEWPORTS[0].size;
const PHONE = VIEWPORTS[1].size;
const H = 3600_000;
const ROLES: Record<string, { fixture: string; start: boolean; override: Record<string, unknown> }> = {
  'idle-one': { fixture: 'single_turn', start: true, override: { state: 'active', is_processing: false } },
  'paused-one': { fixture: 'tool_use', start: true, override: { state: 'paused', is_processing: false } },
  'stopped-one': { fixture: 'raw', start: false, override: { state: 'terminated', is_processing: false } },
};
const ids: Record<string, string> = {};
const idToRole: Record<string, string> = {};

async function routes(page: Page) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any) => {
      const role = idToRole[s.session_id];
      if (!role) return s;
      return { ...s, ...ROLES[role].override, name: role, last_activity_at: new Date(Date.now() - 2 * H).toISOString(),
        last_completion_at: new Date(Date.now() - 3 * H).toISOString(), finished_turn_count: 2, read_up_to: role === 'idle-one' ? 1 : 2 };
    });
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/sessions/*/turns*', async (route) => {
    const url = new URL(route.request().url());
    if (!idToRole[url.pathname.split('/')[3]]) return route.continue();
    await route.fulfill({ json: serveTurns(SCENARIOS['docs-rewrite'], url.searchParams) });
  });
}

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  const pid = await createProject(api, 'Alpha Project');
  for (const [role, r] of Object.entries(ROLES)) {
    ids[role] = await createSession(api, pid, r.fixture);
    idToRole[ids[role]] = role;
    if (r.start) await startSession(api, ids[role]);
  }
});

type Ctx = { touch?: boolean; reducedMotion?: boolean };
async function open(browser: Browser, theme: Theme, viewport: { width: number; height: number }, ctx: Ctx = {}) {
  const context = await browser.newContext({
    viewport, ...(ctx.touch ? { hasTouch: true, isMobile: true } : {}), ...(ctx.reducedMotion ? { reducedMotion: 'reduce' as const } : {}),
  });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await routes(page);
  await page.goto('/#/portfolio');
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[data-testid=portfolio-session-row]')).toHaveCount(Object.keys(ROLES).length, { timeout: 20_000 });
  return { context, page };
}
const row = (p: Page, name: string) => p.locator('[data-testid=portfolio-session-row]', { has: p.locator(`.pf-name:text-is("${name}")`) });
const menu = (p: Page) => p.getByTestId('portfolio-menu');
const panel = (p: Page) => p.getByTestId('turn-panel');
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
async function shot(page: Page, theme: Theme, vp: string, state: string) {
  expect(await currentTheme(page)).toBe(theme);
  expect(await noHScroll(page)).toBe(true);
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, `${theme}__${vp}__${state}.png`) });
}
async function openPanel(page: Page) {
  await row(page, 'idle-one').focus();
  await page.keyboard.press('Enter');
  await expect(panel(page)).toBeVisible();
  await expect(panel(page)).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
  await page.waitForTimeout(250);
}
const activeTestId = (p: Page) => p.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? document.activeElement?.tagName ?? null);

test.describe('Portfolio accessibility tree (#2487)', () => {
  test('grid, rows, status counts, menu and selection bar expose names, roles and states', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    const grid = page.getByRole('treegrid', { name: 'Portfolio sessions' });
    await expect(grid).toHaveAttribute('aria-rowcount', /^\d+$/);
    const r = row(page, 'paused-one');
    await expect(r).toHaveAttribute('role', 'row');
    await expect(r).toHaveAttribute('aria-label', /^paused-one, Paused on you,/);
    await expect(r).toHaveAttribute('aria-level', /^\d+$/);
    await expect(r).toHaveAttribute('aria-rowindex', /^\d+$/);
    await expect(row(page, 'idle-one')).toHaveAttribute('aria-label', /unread/);

    const counts = page.getByRole('group', { name: 'Filter by status' });
    await expect(counts.getByRole('button', { name: /^Processing, \d+$/ })).toBeVisible();
    await expect(counts.getByRole('button', { name: /^Unread, \d+$/ })).toHaveAttribute('aria-pressed', 'false');

    await r.getByRole('button', { name: 'Actions for paused-one' }).click();
    await expect(menu(page)).toHaveAttribute('role', 'menu');
    await expect(page.getByRole('menu', { name: /Actions for paused-one/ }).getByRole('menuitem').first()).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu(page)).toHaveCount(0);

    // selection bar: named region, polite count
    await page.getByTestId('portfolio-options-button').click();
    await page.getByRole('button', { name: /Select sessions/ }).click();
    const bar = page.getByRole('region', { name: 'Selection' });
    await expect(bar).toBeVisible();
    await expect(bar.getByRole('status')).toHaveText('Select sessions');
    await expect(row(page, 'paused-one').locator('input[type=checkbox]')).toHaveAccessibleName('Select paused-one');
    await context.close();
  });

  test('desktop turn panel is a NON-modal dialog (issue #2538): focus moves in, nothing is inert', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    await openPanel(page);
    const dlg = page.getByRole('dialog');
    await expect(dlg).toHaveAttribute('aria-modal', 'false');
    await expect(dlg).toHaveAccessibleName(/idle-one/);
    await expect(dlg.getByRole('button', { name: 'Close turn panel' })).toBeFocused();
    expect(await page.locator('[inert]').count()).toBe(0);
    await expect(page.getByTestId('turn-scrim')).toHaveCount(0);
    await context.close();
  });

  test('turn panel is a modal dialog named by the session, with a labelled body (below 1100 px)', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', { width: 1000, height: 800 });
    await openPanel(page);
    const dlg = page.getByRole('dialog');
    await expect(dlg).toHaveAttribute('aria-modal', 'true');
    await expect(dlg).toHaveAccessibleName(/idle-one/);
    await expect(dlg.getByRole('region', { name: /^Turn \d+ contents$/ })).toBeVisible();
    await expect(dlg.getByRole('button', { name: 'Close turn panel' })).toBeFocused();
    // the page behind is inert
    expect(await page.evaluate(() => !!document.querySelector('[data-testid="portfolio-view"]')?.hasAttribute('inert') || [...(document.querySelector('[data-testid="portfolio-view"]')?.children ?? [])].some((c) => c.hasAttribute('inert')))).toBe(true);
    await context.close();
  });
});

test.describe('Esc layering and focus return (#2487)', () => {
  test('menu: Esc returns focus to its button; Shift+Tab continues from the button', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    const btn = row(page, 'paused-one').getByRole('button', { name: 'Actions for paused-one' });
    await btn.click();
    await page.keyboard.press('Escape');
    await expect(btn).toBeFocused();
    await btn.click();
    await expect(menu(page)).toBeVisible();
    await page.keyboard.press('Shift+Tab');
    await expect(menu(page)).toHaveCount(0);
    // focus moved on from the opener (a control of the same row), not from the end of <body>
    expect(await page.evaluate(() => !!document.activeElement?.closest('[data-testid="portfolio-session-row"]'))).toBe(true);
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).not.toBe('portfolio-menu-button');
    await context.close();
  });

  test('panel + menu: one Esc closes the menu, the next closes the panel and focus returns to the row', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    await openPanel(page);
    await page.getByTestId('turn-menu').click();
    await expect(menu(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu(page)).toHaveCount(0);
    await expect(panel(page)).toBeVisible();
    await expect(page.getByTestId('turn-menu')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(panel(page)).toHaveCount(0);
    await expect(row(page, 'idle-one')).toBeFocused();
    await context.close();
  });

  test('confirmation: Esc cancels and focus returns to the invoking button', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    await page.route('**/api/sessions/*/terminate', (route) => route.fulfill({ json: {} }));
    const group = page.locator('[data-testid=portfolio-group-row]').first();
    const btn = group.getByRole('button', { name: /^Actions for / });
    await btn.focus();
    await page.keyboard.press('Enter');
    await page.getByTestId('portfolio-menu-item-stop-all').click();
    await expect(page.getByTestId('portfolio-confirm')).toBeVisible();
    await expect(page.getByTestId('portfolio-confirm-cancel')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('portfolio-confirm')).toHaveCount(0);
    await expect(btn).toBeFocused();
    await context.close();
  });

  test('select mode: Esc leaves it, focus stays inside the grid', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    await page.getByTestId('portfolio-options-button').click();
    await page.getByRole('button', { name: /Select sessions/ }).click();
    await expect(page.getByTestId('portfolio-selection-bar')).toBeVisible();
    await row(page, 'paused-one').focus();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('portfolio-selection-bar')).toBeHidden();
    await expect(row(page, 'paused-one')).toBeFocused();
    await context.close();
  });
});

test.describe('Targets and motion (#2487)', () => {
  test('coarse pointer: bars, menus and row controls reach 44 px', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', PHONE, { touch: true });
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    const min = async (loc: ReturnType<Page['locator']>, w = 44, h = 44) => {
      const b = (await loc.first().boundingBox())!;
      expect(b.width, 'width').toBeGreaterThanOrEqual(w - 0.5);
      expect(b.height, 'height').toBeGreaterThanOrEqual(h - 0.5);
    };
    // issue #2612: the compact phone bar keeps 36 / 32 px visual controls; the 44 px target is the transparent ::before, so measure box + insets
    const hit = async (loc: ReturnType<Page['locator']>, w = 44, h = 44) => {
      const r = await loc.first().evaluate((el) => {
        const b = el.getBoundingClientRect();
        const cs = getComputedStyle(el, '::before');
        const px = (v: string) => Math.abs(parseFloat(v) || 0);
        return { w: b.width + px(cs.left) + px(cs.right), h: b.height + px(cs.top) + px(cs.bottom) };
      });
      expect(r.w, 'hit width').toBeGreaterThanOrEqual(w - 0.5);
      expect(r.h, 'hit height').toBeGreaterThanOrEqual(h - 0.5);
    };
    await hit(page.getByTestId('portfolio-options-button'));
    await hit(page.getByRole('button', { name: 'Zoom in' }));
    await page.getByTestId('portfolio-options-button').click();
    await hit(page.getByTestId('portfolio-status-error'), 44, 44);
    await page.getByTestId('portfolio-options-button').click();
    // rows are 34 px tall: the row controls widen to 44 px
    await min(row(page, 'paused-one').getByTestId('portfolio-menu-button'), 44, 30);
    await row(page, 'paused-one').getByTestId('portfolio-menu-button').click();
    // issue #2612: phone menu rows are 40 px (the owner's measured target); the full-width row is the hit area
    await min(page.getByTestId('portfolio-menu').getByRole('menuitem').first(), 100, 40);
    await shot(page, 'light', 'touch-390x844', 'menu');
    await page.keyboard.press('Escape');
    await page.getByTestId('portfolio-options-button').click();
    await page.getByRole('button', { name: /Select sessions/ }).click();
    await min(page.getByTestId('portfolio-selection-done'));
    await context.close();
  });

  // Issue #2549: the panel header icons are the chrome's icon buttons (one token set); the 44 px target is a transparent ::before.
  for (const vp of [{ name: '390', size: { width: 390, height: 844 } }, { name: '360', size: { width: 360, height: 740 } }]) {
    test(`panel header icons match the app chrome and keep 44 px hit areas; the reply row keeps the collapsed height: ${vp.name}`, async ({ browser }) => {
      const { context, page } = await open(browser, 'light', vp.size, { touch: true });
      await openPanel(page);
      const m = await page.evaluate(() => {
        const box = (el: Element | null) => { if (!el) return null; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return { w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10, radius: cs.borderTopLeftRadius, border: cs.borderTopWidth }; };
        const hit = (el: Element) => { const b = getComputedStyle(el, '::before'); return { w: parseFloat(b.width), h: parseFloat(b.height) }; };
        const chrome = box(document.querySelector('.header-btn'));
        const icons = [...document.querySelectorAll('[data-testid=turn-header] .pf-tp-tools button')].map((el) => ({ id: el.getAttribute('data-testid'), ...box(el)!, hit: hit(el) }));
        const token = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--hdr-btn-size'));
        const svg = document.querySelector('[data-testid=turn-header] .pf-ib svg')?.getBoundingClientRect();
        const r1 = document.querySelector('[data-testid=turn-header] .pf-tp-r1')!.getBoundingClientRect();
        return { chrome, token, icons, svg: svg ? { w: svg.width, h: svg.height } : null, r1h: r1.height };
      });
      expect(m.chrome).not.toBeNull();
      expect(m.chrome!.w, 'header button = the shared token').toBe(m.token);
      expect(m.chrome!.h).toBe(m.token);
      expect(m.icons.length).toBeGreaterThanOrEqual(4);
      for (const i of m.icons) {
        expect(i.w, `${i.id} width`).toBe(m.chrome!.w); // the app header button, at every phone width (#2752)
        expect(i.h, `${i.id} height`).toBe(m.chrome!.h);
        expect(i.radius, `${i.id} radius`).toBe(m.chrome!.radius);
        expect(i.border, `${i.id} border`).toBe(m.chrome!.border);
        expect(i.hit.h, `${i.id} hit height`).toBeGreaterThanOrEqual(44);
        expect(i.hit.w, `${i.id} hit width`).toBeGreaterThanOrEqual(34);
      }
      expect(m.svg!.w).toBe(16);
      expect(m.r1h).toBeLessThanOrEqual(m.token + 1); // the icon row is exactly one chrome button tall
      // reply bar: the expanded single-line row is as tall as the collapsed bar, and its buttons keep the bar's height
      const dock = page.getByTestId('turn-reply');
      const collapsed = (await dock.boundingBox())!.height;
      const barH = (await page.getByTestId('turn-reply-bar').boundingBox())!.height;
      await page.getByTestId('turn-reply-bar').click();
      await expect(page.getByTestId('turn-reply-form')).toBeVisible();
      const expanded = (await dock.boundingBox())!.height;
      expect(Math.abs(expanded - collapsed), `dock ${collapsed} -> ${expanded}`).toBeLessThanOrEqual(1);
      for (const id of ['turn-reply-send', 'turn-attach', 'turn-reply-collapse']) {
        const b = (await page.getByTestId(id).boundingBox())!;
        expect(Math.round(b.height), id).toBe(Math.round(barH));
        const hit = await page.getByTestId(id).evaluate((el) => { const c = getComputedStyle(el, '::before'); return { w: parseFloat(c.width), h: parseFloat(c.height) }; });
        expect(hit.h, `${id} hit height`).toBeGreaterThanOrEqual(44);
        expect(hit.w, `${id} hit width`).toBeGreaterThanOrEqual(44);
      }
      expect(await noHScroll(page)).toBe(true);
      await context.close();
    });
  }

  test('desktop: the panel header icons are the same chrome size', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP);
    await openPanel(page);
    const sizes = await page.evaluate(() => {
      const sz = (el: Element) => { const r = el.getBoundingClientRect(); return `${r.width}x${r.height}`; };
      return { chrome: sz(document.querySelector('.header-btn')!), icons: [...document.querySelectorAll('[data-testid=turn-header] .pf-tp-tools button')].map(sz) };
    });
    for (const i of sizes.icons) expect(i).toBe(sizes.chrome);
    await context.close();
  });

  test('reduced motion: nothing animates on the page, the panel opens without a slide', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP, { reducedMotion: true });
    await openPanel(page);
    const running = await page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running' && !(a.effect as any)?.target?.closest?.('[data-pf-no-anim-check]')).map((a) => (a as CSSAnimation).animationName ?? a.constructor.name));
    expect(running).toEqual([]);
    await context.close();
  });
});

const THEME_SET: readonly Theme[] = SHOTS_DIR ? THEMES : [];
for (const theme of THEME_SET) {
  for (const vp of VIEWPORTS) {
    test(`evidence frames: ${theme} ${vp.name}`, async ({ browser }) => {
      test.setTimeout(120_000);
      const touch = vp.size.width < 768;
      const { context, page } = await open(browser, theme, vp.size, { touch });
      await shot(page, theme, vp.name, 'grid');
      await row(page, 'paused-one').getByRole('button', { name: /^Actions for/ }).click();
      await expect(menu(page)).toBeVisible();
      await shot(page, theme, vp.name, 'menu');
      await page.keyboard.press('Escape');
      await page.route('**/api/sessions/*/terminate', (route) => route.fulfill({ json: {} }));
      await page.locator('[data-testid=portfolio-group-row]').first().getByRole('button', { name: /^Actions for / }).click();
      await page.getByTestId('portfolio-menu-item-stop-all').click();
      await expect(page.getByTestId('portfolio-confirm')).toBeVisible();
      await shot(page, theme, vp.name, 'confirm');
      await page.keyboard.press('Escape');
      await page.getByTestId('portfolio-options-button').click();
      await page.getByRole('button', { name: /Select sessions/ }).click();
      await row(page, 'paused-one').locator('input[type=checkbox]').check();
      await page.getByTestId('portfolio-options-button').click(); // closes the options panel; select mode stays
      await shot(page, theme, vp.name, 'select');
      await context.close();
    });
  }
}
