import { test, expect, type Browser, type Page } from '@playwright/test';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getApi } from '../helpers/api';
import { seedCompactionSessions, type SeededCompaction } from '../helpers/compaction-seed';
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
 * Issue #2419 / #2424: the compaction banner follows the theme (all four), keeps WCAG AA text
 * contrast, re-styles live on a theme switch and fits a 390px phone.
 *
 * Optional environment:
 *   E2E_SHOTS_DIR    write the screenshot matrix (1440x900 + 390x844, every theme) there
 *   E2E_REPORT_FILE  write the markdown contrast report there
 *   E2E_REPORT_ONLY  report contrast without failing (used for the BEFORE baseline)
 */

const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const REPORT_FILE = process.env.E2E_REPORT_FILE;
const REPORT_ONLY = !!process.env.E2E_REPORT_ONLY;

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

const BANNER = '.compaction-root';

const TARGETS: ContrastTarget[] = [
  { name: 'Pill title', selector: `${BANNER} .pill-text` },
  { name: 'Token badge', selector: `${BANNER} .pill-badge` },
  { name: 'Separator', selector: `${BANNER} .pill-sep` },
  { name: 'Timestamp', selector: `${BANNER} .pill-time` },
  { name: 'Chevron', selector: `${BANNER} .pill-chevron` },
  { name: 'Chip: ready (View summary)', selector: `${BANNER} .pill-summary-status.ready` },
  { name: 'Chip: pending (Distilling)', selector: `${BANNER} .pill-summary-status.pending` },
  { name: 'Chip: failed (Summary unavailable)', selector: `${BANNER} .pill-summary-status.failed` },
  { name: 'Detail label (Trigger)', selector: `${BANNER} .detail-section .detail-label` },
  { name: 'Detail value (auto)', selector: `${BANNER} .detail-section .detail-value` },
  { name: 'Summary section label', selector: `${BANNER} .summary-link-section .detail-label` },
  { name: 'Summary link (ready)', selector: `${BANNER} .summary-link` },
  { name: 'Summary empty (pending)', selector: `${BANNER} .summary-empty` },
  { name: 'Summary failed', selector: `${BANNER} .summary-failed` },
  { name: 'Continuation label', selector: `${BANNER} .continuation-section .detail-label` },
  { name: 'Continuation text', selector: `${BANNER} .continuation-text` },
  { name: 'Hook pill name (success)', selector: '.hook-pill.success .pill-name' },
  { name: 'Hook pill name (failure)', selector: '.hook-pill.failure .pill-name' },
  { name: 'Hook pill name (pending)', selector: '.hook-pill.pending .pill-name', optional: true },
  // Rendered by SystemMessage.vue, out of scope here (follow-up #2426): baseline numbers only.
  { name: 'In-progress row title', selector: '[data-compaction-state="in_progress"] .pill-text', reportOnly: true },
  { name: 'Interrupted row title', selector: '[data-compaction-state="interrupted"] .pill-text', reportOnly: true },
];

const HOVERABLE = ['Chip: ready (View summary)', 'Summary link (ready)'];

let seeded: SeededCompaction;

test.beforeAll(async () => {
  seeded = await seedCompactionSessions(await getApi());
});

async function openPage(browser: Browser, theme: Theme, viewport: { width: number; height: number }, sessionId: string, opts: { forcedColors?: boolean } = {}) {
  const context = await browser.newContext({
    viewport,
    forcedColors: opts.forcedColors ? 'active' : 'none',
  });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await page.goto(`/#/session/${sessionId}`);
  await expect(page.locator(`${BANNER} .msg-pill`).first()).toBeVisible({ timeout: 20_000 });
  return { context, page };
}

// A plain (template-less) session has no effective_config in the store, which the banner reads as
// "enabled"; set the value a template/profile-backed session would carry.
async function disableDistillation(page: Page, sessionId: string) {
  await page.evaluate((sid) => {
    const app = (document.querySelector('#app') as any).__vue_app__;
    const store = app.config.globalProperties.$pinia._s.get('session');
    store.effectiveConfigBySession.set(sid, { history_distillation_enabled: false });
  }, sessionId);
}

async function waitForStates(page: Page) {
  await expect(page.locator(`${BANNER} .msg-pill`)).toHaveCount(3);
  await expect(page.locator(`${BANNER} .pill-summary-status.ready`)).toBeVisible();
  await expect(page.locator(`${BANNER} .pill-summary-status.failed`)).toBeVisible();
  await expect(page.locator(`${BANNER} .pill-summary-status.pending`)).toBeVisible();
  await expect(page.locator('[data-compaction-state="in_progress"]')).toHaveCount(1);
  await expect(page.locator('[data-compaction-state="interrupted"]')).toHaveCount(1);
}

async function expandAll(page: Page) {
  const pills = page.locator(`${BANNER} .msg-pill`);
  const n = await pills.count();
  for (let i = 0; i < n; i++) await pills.nth(i).locator('.pill-text').click();
  await expect(page.locator(`${BANNER} .compaction-detail`)).toHaveCount(n);
}

test.describe('Compaction banner theming (#2419)', () => {
  test('AC2: every text pair reaches WCAG AA 4.5:1 in all four themes', async ({ browser }) => {
    test.setTimeout(120_000);
    const rows: ContrastRow[] = [];
    for (const theme of THEMES) {
      // tall viewport so the virtualised list mounts every row at once
      const { context, page } = await openPage(browser, theme, { width: 1440, height: 4000 }, seeded.statesSessionId);
      expect(await currentTheme(page)).toBe(theme);
      await waitForStates(page);
      await expandAll(page);
      rows.push(...(await measureContrast(page, theme, TARGETS)));
      // hover states (the only interactive colour changes: ready chip, summary link)
      for (const t of TARGETS.filter((x) => HOVERABLE.includes(x.name))) {
        await page.locator(t.selector).first().hover();
        rows.push(...(await measureContrast(page, `${theme} (hover)`, [{ ...t, name: `${t.name} :hover` }])));
      }
      await context.close();
    }
    // a selector that silently matches nothing must not make the run vacuous
    expect(rows.filter((r) => r.status === 'pass').length).toBeGreaterThanOrEqual(THEMES.length * 18);
    const report = formatReport(rows, 'Compaction banner contrast (WCAG 2.x, normal text >= 4.5:1)');
    if (REPORT_FILE) {
      mkdirSync(path.dirname(REPORT_FILE), { recursive: true });
      writeFileSync(REPORT_FILE, report);
    }
    console.log(report);
    if (!REPORT_ONLY) {
      expect(failures(rows).map((r) => `${r.theme}/${r.name}: ${r.ratio} (${r.status})`)).toEqual([]);
    }
  });

  test('AC5: a theme switch re-styles an open banner without reload', async ({ browser }) => {
    const { context, page } = await openPage(browser, 'light', { width: 1440, height: 4000 }, seeded.statesSessionId);
    await waitForStates(page);
    await expandAll(page);
    await page.evaluate(() => ((window as any).__noReload = 'alive'));

    const sample = () =>
      page.evaluate(() => {
        const css = (sel: string, prop: string) => getComputedStyle(document.querySelector(sel)!).getPropertyValue(prop);
        return {
          pillBg: css('.compaction-root .msg-pill', 'background-color'),
          detailBg: css('.compaction-root .compaction-detail', 'background-color'),
          contBg: css('.compaction-root .continuation-text', 'background-color'),
          contFg: css('.compaction-root .continuation-text', 'color'),
          label: css('.compaction-root .detail-label', 'color'),
        };
      });

    const light = await sample();
    for (const theme of ['dark', 'sensitive-light', 'sensitive-dark'] as Theme[]) {
      await setThemeLive(page, theme);
      expect(await currentTheme(page)).toBe(theme);
      const s = await sample();
      expect(s, `${theme} differs from light`).not.toEqual(light);
      if (theme.endsWith('dark')) {
        // dark themes change every surface and the text colours
        for (const key of Object.keys(light) as (keyof typeof light)[]) expect(s[key], `${theme} ${key}`).not.toBe(light[key]);
      }
    }
    await setThemeLive(page, 'light');
    expect(await sample()).toEqual(light);
    expect(await page.evaluate(() => (window as any).__noReload)).toBe('alive');
    await context.close();
  });

  test('#2424: nothing is clipped at 390px in any theme', async ({ browser }) => {
    for (const theme of THEMES) {
      const { context, page } = await openPage(browser, theme, PHONE, seeded.statesSessionId);
      await waitForStates(page);
      const pills = page.locator(`${BANNER} .msg-pill`);
      for (let i = 0; i < 3; i++) {
        const pill = pills.nth(i);
        // centred, so the list's floating search button (top-right) is not over the pill
        // a real wheel gesture: the list re-sticks to the bottom after a programmatic scroll
        const list = (await page.locator('.messages-area').boundingBox())!;
        await page.mouse.move(list.x + list.width / 2, list.y + list.height / 2);
        for (let attempt = 0; attempt < 5; attempt++) {
          const delta = await pill.evaluate((el) => {
            const scroller = document.querySelector('.messages-area') as HTMLElement;
            return el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 100;
          });
          if (Math.abs(delta) < 60) break;
          await page.mouse.wheel(0, delta);
          await page.waitForTimeout(400);
        }
        const fit = await pill.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
        expect(fit.scroll, `${theme} pill ${i} overflow`).toBeLessThanOrEqual(fit.client);
        for (const sel of ['.pill-time', '.pill-summary-status']) {
          const target = pill.locator(sel);
          const box = (await target.boundingBox())!;
          expect(box.x, `${theme} ${sel} left`).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width, `${theme} ${sel} right`).toBeLessThanOrEqual(PHONE.width);
          if (sel === '.pill-summary-status') expect(box.height).toBeGreaterThanOrEqual(24);
          // tappable: the hit test at its centre lands on the element itself
          const hit = await target.evaluate((el) => {
            const r = el.getBoundingClientRect();
            const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
            return !!top && el.contains(top) ? 'ok' : `${top?.className} at ${Math.round(r.x)},${Math.round(r.y)}`;
          });
          expect(hit, `${theme} ${sel} hit test`).toBe('ok');
        }
      }
      const docOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
      expect(docOverflow, `${theme} document overflow`).toBe(false);
      await context.close();
    }
  });

  test('fallback: a custom theme without --perm-amber-* tokens still renders readable text', async ({ browser }) => {
    const { context, page } = await openPage(browser, 'dark', { width: 1440, height: 4000 }, seeded.statesSessionId);
    await waitForStates(page);
    await expandAll(page);
    await page.evaluate(() => {
      for (const name of ['--perm-amber-suggestion-bg', '--perm-amber-suggestion-border', '--perm-amber-suggestion-strong']) {
        document.documentElement.style.setProperty(name, 'initial');
      }
    });
    const rows = await measureContrast(page, 'dark-without-amber-tokens', TARGETS.filter((t) => !t.reportOnly && !t.name.startsWith('Hook')));
    expect(failures(rows).map((r) => `${r.name}: ${r.ratio}`)).toEqual([]);
    if (SHOTS_DIR) {
      mkdirSync(SHOTS_DIR, { recursive: true });
      await page.locator(BANNER).first().screenshot({ path: path.join(SHOTS_DIR, 'fallback-no-amber-tokens.png') });
    }
    await context.close();
  });

  test('forced-colors: every banner shape keeps a border (informational screenshot)', async ({ browser }) => {
    const { context, page } = await openPage(browser, 'light', DESKTOP, seeded.statesSessionId, { forcedColors: true });
    await waitForStates(page);
    await expandAll(page);
    const borders = await page.evaluate(() =>
      ['.compaction-root .msg-pill', '.compaction-root .pill-badge', '.compaction-root .pill-summary-status', '.compaction-root .compaction-detail', '.compaction-root .continuation-text'].map((sel) => {
        const cs = getComputedStyle(document.querySelector(sel)!);
        return { sel, width: cs.borderTopWidth, style: cs.borderTopStyle };
      }),
    );
    for (const b of borders) expect(b.width === '0px' || b.style === 'none', `${b.sel} has no border in forced-colors`).toBe(false);
    if (SHOTS_DIR) {
      mkdirSync(SHOTS_DIR, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS_DIR, 'forced-colors-1440.png') });
    }
    await context.close();
  });
});

test.describe('Compaction banner screenshot matrix', () => {
  test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR to capture the screenshot matrix');

  for (const [vpName, viewport] of [['1440x900', DESKTOP], ['390x844', PHONE]] as const) {
    for (const theme of THEMES) {
      test(`${vpName} ${theme}`, async ({ browser }) => {
        test.setTimeout(120_000);
        const dir = SHOTS_DIR!;
        mkdirSync(dir, { recursive: true });
        // Element shots use the profile's width with a tall viewport: the message list is virtualised and
        // sticks to the bottom, so on a short viewport the banner moves between measuring and capture.
        const { context, page } = await openPage(browser, theme, { width: viewport.width, height: 4000 }, seeded.statesSessionId);
        await waitForStates(page);

        // Verify the render really is in this theme (earlier builders mislabelled light renders).
        const proof = await page.evaluate(() => ({
          attr: document.documentElement.getAttribute('data-bs-theme'),
          bodyBg: getComputedStyle(document.body).backgroundColor,
          bodyColor: getComputedStyle(document.body).color,
        }));
        expect(proof.attr).toBe(theme);
        appendFileSync(path.join(dir, 'theme-proof.log'), `${vpName} ${theme}: data-bs-theme=${proof.attr} body-bg=${proof.bodyBg} body-color=${proof.bodyColor}\n`);

        const file = (name: string) => path.join(dir, `${vpName}-${theme}-${name}.png`);
        // Pick banners by their summary state, not by position: the list is virtualised, so on a
        // phone only some banners are mounted and index 0 is not necessarily the oldest one.
        const banner = (state: 'ready' | 'failed' | 'pending') => page.locator(`${BANNER}:has(.pill-summary-status.${state})`).first();
        const reveal = async (state: 'ready' | 'failed' | 'pending') => {
          const b = banner(state);
          const area = (await page.locator('.messages-area').boundingBox())!;
          await page.mouse.move(area.x + area.width / 2, area.y + area.height / 2);
          for (let i = 0; i < 30 && (await b.count()) === 0; i++) {
            await page.mouse.wheel(0, state === 'pending' ? 250 : -250);
            await page.waitForTimeout(250);
          }
          await expect(b).toBeVisible();
          await b.scrollIntoViewIfNeeded();
          return b;
        };

        const proofChip = async (b: ReturnType<typeof banner>, text: RegExp) => expect(b.locator('.pill-summary-status')).toHaveText(text);
        let b = await reveal('ready');
        await proofChip(b, /View summary/);
        await page.screenshot({ path: file('collapsed-pills') });
        await b.screenshot({ path: file('state-ready-collapsed') });
        b = await reveal('failed');
        await proofChip(b, /Summary unavailable/);
        await b.screenshot({ path: file('state-failed-collapsed') });
        b = await reveal('pending');
        await proofChip(b, /Distilling/);
        await b.screenshot({ path: file('state-pending-collapsed') });
        await page.locator('[data-compaction-state="interrupted"]').screenshot({ path: file('row-interrupted') });
        await page.locator('[data-compaction-state="in_progress"]').screenshot({ path: file('row-in-progress') });

        for (const state of ['ready', 'failed', 'pending'] as const) {
          const bb = await reveal(state);
          if (!(await bb.locator('.compaction-detail').count())) await bb.locator('.pill-text').click();
          await expect(bb.locator('.compaction-detail')).toBeVisible();
          const name = { ready: 'expanded-ready-hooks-long-continuation', failed: 'expanded-failed-hook-error', pending: 'expanded-pending' }[state];
          await bb.screenshot({ path: file(name) });
          if (state === 'ready') {
            await bb.locator('.hook-pill-strip').screenshot({ path: file('hook-indicators') });
            await bb.locator('.continuation-section').screenshot({ path: file('long-continuation-box') });
          }
        }
        await context.close();

        // the "disabled" state: no summary chip at all
        const dis = await openPage(browser, theme, viewport, seeded.disabledSessionId);
        await disableDistillation(dis.page, seeded.disabledSessionId);
        await expect(dis.page.locator(`${BANNER} .pill-summary-status`)).toHaveCount(0);
        await dis.page.locator(BANNER).first().screenshot({ path: file('state-disabled') });
        await dis.context.close();
      });
    }
  }
});
