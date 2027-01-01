import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import {
  THEMES,
  applyThemeOnLoad,
  currentTheme,
  failures,
  formatReport,
  measureContrast,
  setThemeLive,
  type ContrastRow,
  type ContrastTarget,
  type Theme,
} from './helpers/contrast';

/**
 * Issue #2428 (Portfolio P1): view switch, /portfolio shell, theme tokens, project filter, footer.
 *
 * Optional environment:
 *   E2E_SHOTS_DIR    write the screenshot matrix (4 themes x 1440x900 / 390x844 / 360x800)
 *   E2E_REPORT_FILE  write the markdown contrast report there
 * Themes are applied through localStorage `webui-theme` (the app's mechanism), never prefers-color-scheme.
 */

const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const REPORT_FILE = process.env.E2E_REPORT_FILE;

const DESKTOP = { width: 1440, height: 900 };
const PHONE_390 = { width: 390, height: 844 };
const PHONE_360 = { width: 360, height: 800 };
const VIEWPORTS = [
  { name: '1440x900', size: DESKTOP },
  { name: '390x844', size: PHONE_390 },
  { name: '360x800', size: PHONE_360 },
];

const ALPHA = 'Alpha Project';
const BETA = 'Beta Project';
const EMPTY = 'Empty Project';

const ids: Record<string, string> = {};

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  ids.alpha = await createProject(api, ALPHA);
  ids.beta = await createProject(api, BETA);
  ids.empty = await createProject(api, EMPTY);
  await createSession(api, ids.alpha, 'pf-a1');
  await createSession(api, ids.alpha, 'pf-a2');
  ids.b1 = await createSession(api, ids.beta, 'pf-b1');
});

async function open(browser: Browser, theme: Theme, viewport: { width: number; height: number }, hash: string, extra?: (ctx: any) => Promise<void>) {
  const context = await browser.newContext({ viewport });
  await applyThemeOnLoad(context, theme);
  if (extra) await extra(context);
  const page = await context.newPage();
  await page.goto(`/#${hash}`);
  return { context, page };
}

const footer = (p: Page) => p.getByTestId('portfolio-footer');

async function waitPortfolio(page: Page, footerText: string | RegExp) {
  await expect(page.getByTestId('portfolio-view')).toBeVisible({ timeout: 20_000 });
  await expect(footer(page)).toHaveText(footerText, { timeout: 20_000 });
}

/** Verify the frame really is in `theme` (attribute + computed body colours) before a capture. */
async function assertTheme(page: Page, theme: Theme) {
  expect(await currentTheme(page)).toBe(theme);
  const colours = await page.evaluate(() => {
    const cs = getComputedStyle(document.body);
    return { bg: cs.backgroundColor, fg: cs.color };
  });
  const expected: Record<Theme, string> = {
    light: 'rgb(255, 255, 255)',
    dark: 'rgb(19, 28, 46)',
    'sensitive-light': 'rgb(255, 245, 245)',
    'sensitive-dark': 'rgb(26, 10, 10)',
  };
  expect(colours.bg, `${theme} body background`).toBe(expected[theme]);
}

async function shot(page: Page, theme: Theme, vp: string, state: string) {
  if (!SHOTS_DIR) return;
  await assertTheme(page, theme);
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, `${theme}-${vp}-${state}.png`) });
}

/** The project filter lives in the options panel (#2716): open it unless it is already open. */
async function openProjectFilter(page: Page) {
  const trigger = page.getByTestId('portfolio-project-select');
  if (!(await trigger.isVisible())) await page.getByTestId('portfolio-options-button').click();
  await expect(trigger).toBeVisible();
  return trigger;
}

const noHScroll = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test.describe('Portfolio shell (#2428)', () => {
  test('T1: the header Portfolio button opens the Portfolio and is current there; the retired preference key is removed', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP, '/', async (c) => {
      await c.addInitScript(() => localStorage.setItem('webui-view-mode', 'overview'));
    });
    const btn = page.getByTestId('portfolio-button');
    await expect(btn).toBeVisible({ timeout: 20_000 });
    await expect(btn).not.toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('portfolio-view-switch')).toHaveCount(0);
    await btn.click();
    await expect(page).toHaveURL(/#\/portfolio$/);
    await expect(btn).toHaveAttribute('aria-current', 'page');
    await page.reload();
    await expect(page.getByTestId('portfolio-view')).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('webui-view-mode'))).toBeNull();
    await context.close();
  });

  test('T2: breadcrumb project card -> /portfolio?project=<id>; the button returns to the last scope; old addresses redirect', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP, `/session/${ids.b1}`);
    await expect(page.getByTestId('portfolio-button')).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: /Choose a project|Switch project/ }).click();
    await page.locator('.bc-project-card', { hasText: ALPHA }).click();
    await expect(page).toHaveURL(new RegExp(`#/portfolio\\?project=${ids.alpha}$`));
    await expect(page.locator('.breadcrumb-bar')).toHaveCount(0); // the bar is only in the full session view (#2715)
    await waitPortfolio(page, /Portfolio · 2 sessions · 0 processing/);
    // Right sidebar is hidden on /portfolio (D-C)
    const sidebar = page.locator('aside.right-sidebar');
    await expect(sidebar).toHaveCount(1); // present in the DOM, so "hidden" cannot mean "selector matched nothing"
    await expect(sidebar).toBeHidden();
    await expect(page.getByTestId('portfolio-scope-bar')).toHaveCount(0);
    await expect(page.getByTestId('portfolio-summary-project')).toContainText(ALPHA);
    await expect((await openProjectFilter(page))).toContainText(ALPHA);
    // away and back: the button returns to the last scope
    await page.getByTestId('at-a-glance-button').click();
    await expect(page).toHaveURL(/#\/(at-a-glance)?$/);
    await page.getByTestId('portfolio-button').click();
    await expect(page).toHaveURL(new RegExp(`#/portfolio\\?project=${ids.alpha}$`));
    // retired addresses land on the Portfolio (Back does not return to them)
    await page.evaluate((h) => { location.hash = h; }, `/project/${ids.alpha}?panel=x`);
    await expect(page).toHaveURL(new RegExp(`#/portfolio\\?project=${ids.alpha}$`));
    await page.evaluate((h) => { location.hash = h; }, '/overview');
    await expect(page).toHaveURL(/#\/portfolio$/);
    await context.close();
  });

  test('T3: bogus project shows the notice and falls back to All', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP, '/portfolio?project=does-not-exist');
    await waitPortfolio(page, /Portfolio · 3 sessions/);
    await expect(page.getByTestId('portfolio-notice')).toHaveText(/Project not found — showing all projects\./);
    await expect(page).toHaveURL(/#\/portfolio$/);
    await page.getByRole('button', { name: 'Dismiss notice' }).click();
    await expect(page.getByTestId('portfolio-notice')).toHaveCount(0);
    await context.close();
  });

  test('T3b: a cold load of a real scope never flashes the notice', async ({ browser }) => {
    // a MutationObserver installed before any app script records a notice that ever renders
    const { context, page } = await open(browser, 'light', DESKTOP, `/portfolio?project=${ids.alpha}`, async (c) => {
      await c.addInitScript(() => {
        (window as any).__noticeSeen = false;
        new MutationObserver(() => {
          if (document.querySelector('[data-testid=portfolio-notice]')) (window as any).__noticeSeen = true;
        }).observe(document, { childList: true, subtree: true });
      });
    });
    await waitPortfolio(page, /Portfolio · 2 sessions/);
    await expect(page.getByTestId('portfolio-notice')).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).__noticeSeen)).toBe(false);
    await expect(page).toHaveURL(new RegExp(`project=${ids.alpha}`));
    await context.close();
  });

  test('T4: creating and deleting a session updates the counts without reload', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP, '/portfolio');
    await waitPortfolio(page, /Portfolio · 3 sessions/);
    await page.evaluate(() => ((window as any).__noReload = 'alive'));
    const api = await getApi();
    const sid = await createSession(api, ids.beta, 'pf-b2');
    await waitPortfolio(page, /Portfolio · 4 sessions/);
    await (await openProjectFilter(page)).click();
    await expect(page.getByRole('option', { name: /^All projects\s*4$/ })).toBeVisible();
    await expect(page.getByRole('option', { name: new RegExp(`^${BETA}\\s*2$`) })).toBeVisible();
    await page.keyboard.press('Escape'); // the list first
    await expect(page.getByTestId('portfolio-options-panel')).toBeVisible();
    await page.keyboard.press('Escape'); // then the panel
    await expect(page.getByTestId('portfolio-options-panel')).toHaveCount(0);
    await api.delete(`/api/sessions/${sid}`);
    await waitPortfolio(page, /Portfolio · 3 sessions/);
    expect(await page.evaluate(() => (window as any).__noReload)).toBe('alive');
    await context.close();
  });

  test('T5: cycling the theme restyles instantly without reload', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP, '/portfolio');
    await waitPortfolio(page, /Portfolio · 3 sessions/);
    await page.evaluate(() => ((window as any).__noReload = 'alive'));
    const bg = () => page.evaluate(() => getComputedStyle(document.querySelector('[data-testid=portfolio-view]')!).backgroundColor);
    const seen = new Set<string>();
    for (const theme of THEMES) {
      await setThemeLive(page, theme);
      expect(await currentTheme(page)).toBe(theme);
      seen.add(await bg());
    }
    expect(seen.size).toBe(4);
    // the real header toggle also works on this page
    await page.locator('.theme-toggle-btn').click();
    expect(await page.evaluate(() => (window as any).__noReload)).toBe('alive');
    await context.close();
  });

  test('AC: text pairs reach 4.5:1 in all four themes (rendered)', async ({ browser }) => {
    test.setTimeout(120_000);
    const TARGETS: ContrastTarget[] = [
      { name: 'Session row name', selector: '[data-session-id] .pf-name' },
      { name: 'Dropdown trigger label', selector: '[data-testid=portfolio-project-select] .pf-select-label' },
      { name: 'Dropdown trigger count', selector: '[data-testid=portfolio-project-select] .pf-select-count' },
      { name: 'Footer', selector: '[data-testid=portfolio-footer]' },
      { name: 'Notice', selector: '.pf-notice-text' },
      { name: 'Portfolio button (current)', selector: '[data-testid=portfolio-button].pf-nav-active' },
      { name: 'Follow-ups button', selector: '[data-testid=followups-button]' },
    ];
    const rows: ContrastRow[] = [];
    for (const theme of THEMES) {
      const { context, page } = await open(browser, theme, DESKTOP, '/portfolio?project=zzz');
      await waitPortfolio(page, /Portfolio · 3 sessions/);
      await expect(page.getByTestId('portfolio-notice')).toBeVisible();
      await openProjectFilter(page);
      rows.push(...(await measureContrast(page, theme, TARGETS)));
      await context.close();
    }
    expect(rows.filter((r) => r.status === 'pass').length).toBe(THEMES.length * TARGETS.length);
    const report = formatReport(rows, 'Portfolio shell contrast (WCAG 2.x, text >= 4.5:1)');
    if (REPORT_FILE) {
      mkdirSync(path.dirname(REPORT_FILE), { recursive: true });
      writeFileSync(REPORT_FILE, report);
    }
    console.log(report);
    expect(failures(rows).map((r) => `${r.theme}/${r.name}: ${r.ratio}`)).toEqual([]);
  });

  test('#2716: a long project name is cut and the chip × stays inside the viewport at 360 and 390', async ({ browser }) => {
    const api = await getApi();
    const long = await createProject(api, 'Customer migration programme workstream number 1 with a very long name');
    await createSession(api, long, 'pf-long');
    try {
    for (const vp of [PHONE_360, PHONE_390]) {
      const { context, page } = await open(browser, 'light', vp, `/portfolio?project=${long}`);
      const chip = page.getByTestId('portfolio-bar-project-chip');
      await expect(chip).toBeVisible({ timeout: 20_000 });
      const x = await chip.locator('.pf-bchip-x').boundingBox();
      const c = await chip.boundingBox();
      expect(x!.x + x!.width, `× inside the viewport at ${vp.width}`).toBeLessThanOrEqual(vp.width);
      expect(c!.x + c!.width).toBeLessThanOrEqual(vp.width);
      // the zoom controls stay reachable beside it
      await expect(page.getByTestId('portfolio-control-bar').locator('button', { hasText: '+' }).last()).toBeInViewport();
      expect(await noHScroll(page)).toBe(true);
      await context.close();
    }
    } finally {
      await api.delete(`/api/projects/${long}`);
    }
  });

  test('T8: no horizontal scroll at 360 and 390, header controls all reachable', async ({ browser }) => {
    test.setTimeout(180_000); // 16 cold page loads
    for (const theme of THEMES) {
      for (const vp of [PHONE_360, PHONE_390]) {
        for (const hash of ['/', '/portfolio']) {
          const { context, page } = await open(browser, theme, vp, hash);
          await expect(page.getByTestId('portfolio-button')).toBeVisible({ timeout: 20_000 });
          expect(await noHScroll(page), `${theme} ${vp.width} ${hash}`).toBe(true);
          // nothing in the header is clipped off the right edge
          const right = await page.evaluate(() => {
            const el = document.querySelector('.header-row1')!;
            return [...el.querySelectorAll('button, .header-indicator')].map((n) => (n as HTMLElement).getBoundingClientRect().right);
          });
          // the row ends inside its 8px padding at 360 (no special-casing needed any more)
          for (const r of right) expect(r).toBeLessThanOrEqual(vp.width - 8);
          await context.close();
        }
      }
    }
  });

  test('Portfolio button matches At a Glance and Follow-ups: 11px font, 24px high on desktop / the 28px chrome token up to 480, 44px coarse target, icon-only on narrow', async ({ browser }) => {
    for (const vp of [DESKTOP, PHONE_360, PHONE_390]) {
      const { context, page } = await open(browser, 'light', vp, '/');
      await expect(page.getByTestId('portfolio-button')).toBeVisible({ timeout: 20_000 });
      const m = await page.evaluate(() => {
        const read = (id: string) => {
          const el = document.querySelector(`[data-testid=${id}]`) as HTMLElement;
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          return {
            h: r.height, font: cs.fontSize, hit: parseFloat(getComputedStyle(el, '::before').height),
            label: getComputedStyle(el.querySelector('span[aria-hidden]') as HTMLElement).display,
          };
        };
        const order = [...document.querySelectorAll('.header-brand button')].map((b) => b.getAttribute('data-testid'));
        return { pf: read('portfolio-button'), aag: read('at-a-glance-button'), fu: read('followups-button'), order };
      });
      expect(m.pf.h).toBe(m.aag.h);
      expect(m.fu.h).toBe(m.aag.h);
      expect(m.pf.h).toBe(vp.width <= 480 ? 28 : 24); // #2752: 28 px = --hdr-btn-size on phones; desktop labelled buttons unchanged
      expect(m.pf.font).toBe(m.aag.font);
      expect(m.pf.hit).toBe(m.fu.hit);
      expect(m.pf.label).toBe(m.fu.label);
      expect(m.pf.label === 'none').toBe(vp.width <= 480);
      expect(m.order.slice(0, 3)).toEqual(['at-a-glance-button', 'portfolio-button', 'followups-button']);
      const header = await page.evaluate(() => document.querySelector('.header-row1')!.getBoundingClientRect().height);
      expect(header).toBe(42); // the button does not grow the header
      await context.close();
    }
  });

  test('#2752: header buttons are 28 px at every phone width, inside the padding, touch areas tile without overlap', async ({ browser }) => {
    test.setTimeout(180_000);
    const measure = (page: Page) => page.evaluate(() => {
      const hdr = document.querySelector('.header-row1')!;
      const token = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--hdr-btn-size'));
      const btns = [...hdr.querySelectorAll('.header-brand button, .header-right button')] as HTMLElement[];
      const boxes = btns.map((b) => { const r = b.getBoundingClientRect(); return { id: b.getAttribute('data-testid') || b.getAttribute('aria-label'), l: r.left, r: r.right, w: r.width, h: r.height, right: !!b.closest('.header-right') }; });
      const ind = hdr.querySelector('.header-indicator')!.getBoundingClientRect();
      const gap = parseFloat(getComputedStyle(hdr.querySelector('.header-right')!).columnGap);
      const hit = btns.filter((b) => b.closest('.header-right')).map((b) => { const r = b.getBoundingClientRect(); const c = getComputedStyle(b, '::before'); const w = parseFloat(c.width); const mid = (r.left + r.right) / 2; return { l: mid - w / 2, r: mid + w / 2, h: parseFloat(c.height) }; });
      return { token, boxes, indRight: ind.right, gap, hit, hdrH: hdr.getBoundingClientRect().height, pad: parseFloat(getComputedStyle(hdr).paddingRight) };
    });
    for (const w of [360, 390, 400, 401, 412, 480]) {
      const { context, page } = await open(browser, 'light', { width: w, height: 800 }, '/');
      await expect(page.getByTestId('portfolio-button')).toBeVisible({ timeout: 20_000 });
      const m = await measure(page);
      expect(m.token).toBe(28);
      expect(m.hdrH).toBe(42);
      for (const b of m.boxes) {
        expect([b.w, b.h], `${b.id} at ${w}`).toEqual([28, 28]);
        expect(b.r, `${b.id} inside the padding at ${w}`).toBeLessThanOrEqual(w - m.pad);
      }
      expect(m.gap).toBeGreaterThanOrEqual(3);
      expect(m.indRight).toBeLessThan(m.boxes.find((b) => b.right)!.l);
      expect(await noHScroll(page), `no sideways scroll at ${w}`).toBe(true);
      await context.close();
    }
    for (const w of [360, 390, 400]) {
      const context = await browser.newContext({ viewport: { width: w, height: 800 }, hasTouch: true, isMobile: true });
      await applyThemeOnLoad(context, 'light');
      const page = await context.newPage();
      await page.goto('/#/');
      await expect(page.getByTestId('portfolio-button')).toBeVisible({ timeout: 20_000 });
      const m = await measure(page);
      expect(m.hit.length).toBe(6);
      for (const [i, h] of m.hit.entries()) {
        expect(h.h, `hit height ${i} at ${w}`).toBe(42); // as tall as the header
        if (i > 0) expect(h.l, `hit ${i} starts at or after the previous one ends (${w})`).toBeGreaterThanOrEqual(m.hit[i - 1].r - 0.01);
        if (i > 0) expect(h.l - m.hit[i - 1].r, 'no dead gap either').toBeLessThanOrEqual(0.01);
      }
      await context.close();
    }
  });

  test('#2752: two-digit badges at 360 stay inside the header and off the neighbouring buttons', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', PHONE_360, '/');
    await expect(page.getByTestId('portfolio-button')).toBeVisible({ timeout: 20_000 });
    await page.evaluate(() => {
      const pinia = (document.querySelector('#app') as any).__vue_app__.config.globalProperties.$pinia;
      for (let i = 0; i < 12; i++) pinia._s.get('session').sessions.set(`badge${i}`, { session_id: `badge${i}`, name: `b${i}`, state: 'error', project_id: null });
      const tray = pinia._s.get('notificationTray');
      for (let i = 0; i < 12; i++) tray.entries.push({ id: `t${i}`, eventType: 'task_complete', title: 't', body: '', sessionId: 's', sessionName: 'n', timestamp: Date.now() });
    });
    await expect(page.getByTestId('at-a-glance-badge')).toHaveText(/^\d\d/);
    const m = await page.evaluate(() => {
      const box = (el: Element | null) => { const r = el!.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom }; };
      const btn = (sel: string) => box(document.querySelector(sel));
      return {
        aag: box(document.querySelector('.aag-nav-badge')), pf: btn('[data-testid=portfolio-button]'),
        tray: box(document.querySelector('.tray-badge')), theme: btn('.theme-toggle-btn'), trayTxt: document.querySelector('.tray-badge')!.textContent,
        hdr: box(document.querySelector('.header-row1')),
      };
    });
    expect(m.trayTxt).toMatch(/^\d\d$/);
    expect(m.aag.r).toBeLessThanOrEqual(m.pf.l);
    expect(m.tray.r).toBeLessThanOrEqual(m.theme.l);
    for (const b of [m.aag, m.tray]) { expect(b.t).toBeGreaterThanOrEqual(m.hdr.t); expect(b.b).toBeLessThanOrEqual(m.hdr.b); expect(b.l).toBeGreaterThanOrEqual(0); }
    await context.close();
  });

  test('keyboard: tab order reaches the Portfolio button and the dropdown with visible focus rings', async ({ browser }) => {
    const { context, page } = await open(browser, 'light', DESKTOP, '/portfolio');
    await waitPortfolio(page, /Portfolio · 3 sessions/);
    const trigger = page.getByTestId('portfolio-project-select');
    // open the panel from its button, then reach the trigger by keyboard (real tab order), so :focus-visible applies
    await page.getByTestId('portfolio-options-button').focus();
    await page.keyboard.press('Enter');
    for (let i = 0; i < 25 && !(await trigger.evaluate((el) => el === document.activeElement)); i++) {
      await page.keyboard.press('Tab');
    }
    await expect(trigger).toBeFocused();
    const outline = await trigger.evaluate((el) => getComputedStyle(el).outlineStyle);
    expect(outline).not.toBe('none');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('listbox')).toBeVisible();
    await page.keyboard.press('ArrowDown'); // All projects -> first project
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/#\/portfolio\?project=[\w-]+$/);
    await expect(trigger).toBeFocused();
    await context.close();
  });

  test('palette sheet: regenerated from the live page (shipped values)', async ({ browser }) => {
    test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR to capture');
    const { context, page } = await open(browser, 'light', DESKTOP, '/portfolio');
    await waitPortfolio(page, /Portfolio · 3 sessions/);
    const TOKENS = ['bg', 'card', 'panel', 'header', 'line', 'text', 'muted', 'accent', 'accent-soft', 'accent-btn', 'on-accent',
      'st-processing', 'st-paused', 'st-error', 'st-idle', 'st-unread', 'st-stopped', 'st-unread-edge'];
    const data = await page.evaluate(({ themes, tokens }) => {
      const out: Record<string, Record<string, string>> = {};
      for (const t of themes) {
        const host = document.createElement('div');
        host.setAttribute('data-bs-theme', t);
        document.body.appendChild(host);
        out[t] = {};
        for (const n of tokens) {
          const probe = document.createElement('i');
          probe.style.backgroundColor = `var(--pf-${n})`;
          host.appendChild(probe);
          out[t][n] = getComputedStyle(probe).backgroundColor;
        }
        host.remove();
      }
      return out;
    }, { themes: [...THEMES], tokens: TOKENS });
    const hex = (c: string) => '#' + (c.match(/[\d.]+/g) ?? []).slice(0, 3).map((v) => Math.round(+v).toString(16).padStart(2, '0')).join('');
    const cols = THEMES.map((t) => {
      const bg = data[t].bg;
      const text = data[t].text;
      const rows = TOKENS.map((n) => `<div style="display:flex;align-items:center;gap:8px;margin:3px 0"><span style="width:34px;height:20px;border:1px solid ${text};background:${data[t][n]}"></span><span>${n} <b>${hex(data[t][n])}</b></span></div>`).join('');
      return `<div style="background:${bg};color:${text};padding:14px;flex:1;font:12px monospace"><div style="font:600 14px sans-serif;margin-bottom:8px">${t}</div>${rows}</div>`;
    }).join('');
    await page.setContent(`<body style="margin:0"><div style="display:flex">${cols}</div></body>`);
    await page.setViewportSize({ width: 1440, height: 560 });
    mkdirSync(SHOTS_DIR!, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS_DIR!, 'palette-sheet.png') });
    expect(hex(data['sensitive-light']['st-unread'])).toBe('#f97316');
    await context.close();
  });

  test('screenshots: four themes x three viewports', async ({ browser }) => {
    test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR to capture');
    test.setTimeout(600_000);
    for (const theme of THEMES) {
      for (const vp of VIEWPORTS) {
        // the header button on the landing page and on the Portfolio
        let { context, page } = await open(browser, theme, vp.size, '/');
        await expect(page.getByTestId('portfolio-button')).toBeVisible({ timeout: 20_000 });
        await page.waitForTimeout(300);
        await shot(page, theme, vp.name, '01-button-landing');
        await page.getByTestId('portfolio-button').click();
        await waitPortfolio(page, /Portfolio · 3 sessions · 0 processing/);
        await expect(page.getByTestId('portfolio-button')).toHaveAttribute('aria-current', 'page');
        await shot(page, theme, vp.name, '02-button-portfolio-all');
        if (vp.size.width <= 390) await shot(page, theme, vp.name, '10-phone-header');
        // dropdown open (inside the options panel)
        await (await openProjectFilter(page)).click();
        await expect(page.getByRole('option', { name: /^All projects\s*3$/ })).toBeVisible();
        await shot(page, theme, vp.name, '04-dropdown-open');
        await page.getByRole('option', { name: new RegExp(`^${ALPHA}`) }).click();
        await waitPortfolio(page, /Portfolio · 2 sessions · 0 processing/);
        await expect(page.getByTestId('portfolio-project-select')).toContainText(ALPHA);
        await shot(page, theme, vp.name, '08-panel-project-selected');
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('portfolio-options-panel')).toHaveCount(0);
        await expect(page.getByTestId(vp.size.width < 768 ? 'portfolio-bar-project-chip' : 'portfolio-summary-project')).toContainText(ALPHA);
        await shot(page, theme, vp.name, '03-scoped-project');
        // project with no sessions
        await page.goto(`/#/portfolio?project=${ids.empty}`);
        await waitPortfolio(page, /Portfolio · 0 sessions · 0 processing/);
        await expect(page.getByTestId('portfolio-timeline')).toHaveText(new RegExp(`No sessions in ${EMPTY} yet\\.`));
        await shot(page, theme, vp.name, '06-empty-project-no-sessions');
        await openProjectFilter(page);
        await shot(page, theme, vp.name, '09-empty-project-panel-open');
        // unknown project notice
        await page.goto('/#/portfolio?project=does-not-exist');
        await expect(page.getByTestId('portfolio-notice')).toHaveText(/Project not found — showing all projects\./);
        await waitPortfolio(page, /Portfolio · 3 sessions/);
        await shot(page, theme, vp.name, '05-unknown-project-notice');
        await context.close();
      }
    }
    // empty state: no projects at all (last: removes the seeded data)
    const api = await getApi();
    await deleteAllProjects(api);
    for (const theme of THEMES) {
      for (const vp of VIEWPORTS) {
        const { context, page } = await open(browser, theme, vp.size, '/portfolio');
        await waitPortfolio(page, /Portfolio · 0 sessions · 0 processing/);
        await expect(page.getByTestId('portfolio-timeline')).toHaveText(/No projects yet\. Use New project in the options menu to create one\./);
        await shot(page, theme, vp.name, '07-empty-no-projects');
        await context.close();
      }
    }
  });
});
