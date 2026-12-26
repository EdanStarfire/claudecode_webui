import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getApi } from '../helpers/api';
import { seedCompactionSessions, type SeededCompaction } from '../helpers/compaction-seed';
import { seedSystemRowSession, type SeededSystemRows } from '../helpers/system-rows-seed';
import {
  THEMES, applyThemeOnLoad, currentTheme, failures, formatReport, measureContrast, setThemeLive,
  type ContrastRow, type ContrastTarget, type Theme,
} from './helpers/contrast';
import { sheet, type Frame } from './helpers/contactSheet';

/**
 * Issue #2426: SystemMessage.vue rows follow the theme (all four), keep WCAG AA text contrast and
 * re-style live on a theme switch.
 *
 * Optional environment: E2E_SHOTS_DIR (contact sheets, 1440x900 + 390x844, every theme),
 * E2E_REPORT_FILE (markdown contrast report), E2E_REPORT_ONLY (report without failing: BEFORE baseline).
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const REPORT_FILE = process.env.E2E_REPORT_FILE;
const REPORT_ONLY = !!process.env.E2E_REPORT_ONLY;

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
const ICON = 3; // WCAG 1.4.11 non-text contrast

const P = '.msg-system .msg-pill';
const text = (cls: string) => ({ name: `${cls} text`, selector: `${P}.${cls} .pill-text` });
const TARGETS: ContrastTarget[] = [
  { name: 'Task started: icon', selector: `${P}.pill-task-started .pill-icon`, threshold: ICON },
  text('pill-task-started'),
  { name: 'Task started: type badge', selector: `${P}.pill-task-started .pill-badge-muted` },
  { name: 'Task started: session badge', selector: `${P}.pill-task-started .pill-badge-session` },
  { name: 'Task progress: icon', selector: `${P}.pill-task-progress .pill-icon`, threshold: ICON },
  text('pill-task-progress'),
  { name: 'Task progress: tool badge', selector: `${P}.pill-task-progress .pill-badge-muted` },
  { name: 'Task completed: icon', selector: `${P}.pill-task-completed .pill-icon`, threshold: ICON },
  text('pill-task-completed'),
  { name: 'Task failed: icon', selector: `${P}.pill-task-failed .pill-icon`, threshold: ICON },
  text('pill-task-failed'),
  { name: 'Task stopped: icon', selector: `${P}.pill-task-stopped .pill-icon`, threshold: ICON },
  text('pill-task-stopped'),
  { name: 'Retry: icon', selector: `${P}.pill-retry .retry-icon`, threshold: ICON },
  text('pill-retry'),
  { name: 'Retry: badge', selector: `${P}.pill-retry .pill-badge-retry` },
  text('pill-stderr'),
  text('pill-hook'),
  text('pill-hook-error'),
  text('pill-session-failed'),
  text('pill-expandable:not(.pill-hook):not(.pill-hook-error):not(.pill-stderr):not(.pill-session-failed):not(.pill-retry):not([class*="pill-task"])'),
  { name: 'Timestamp', selector: `${P} .pill-time` },
  { name: 'Chevron', selector: `${P} .pill-chevron` },
  { name: 'Session failed: reason badge', selector: '.session-failed-reason .pill-badge-error-reason' },
  { name: 'Session failed: Show/Hide details', selector: '.details-toggle-btn' },
  { name: 'Session failed: error item', selector: '.result-error-item' },
  { name: 'Session failed: detail block', selector: '.error-detail-pre' },
  { name: 'Hook detail block', selector: '.hook-json' },
  { name: 'Raw detail block', selector: '.raw-json' },
  { name: 'Compaction open row', selector: '[data-compaction-state="in_progress"] .pill-text' },
  { name: 'Compaction interrupted row', selector: '[data-compaction-state="interrupted"] .pill-text' },
];

let rows: SeededSystemRows;
let compaction: SeededCompaction;
test.beforeAll(async () => {
  const api = await getApi();
  rows = await seedSystemRowSession(api);
  compaction = await seedCompactionSessions(api);
});

async function open(browser: Browser, theme: Theme, viewport: { width: number; height: number }, sessionId: string) {
  const context = await browser.newContext({ viewport });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await page.goto(`/#/session/${sessionId}`);
  await expect(page.locator(`${P}.pill-session-failed`).or(page.locator('[data-compaction-state]')).first()).toBeVisible({ timeout: 20_000 });
  return { context, page };
}

/**
 * SystemMessage.vue still styles task_* rows, but the message list suppresses them (they render in the
 * subagent timeline). Clone the markup of a real retry row (same scoped-style attribute) so the real
 * CSS is measured.
 */
async function injectTaskRows(page: Page) {
  await page.evaluate(() => {
    const pill = document.querySelector('.msg-system .msg-pill.pill-retry') as HTMLElement;
    const wrapper = pill.closest('.msg-system') as HTMLElement;
    const attr = pill.getAttributeNames().find((n) => n.startsWith('data-v-'))!;
    const el = (tag: string, cls: string, txt = '') => {
      const e = document.createElement(tag);
      e.setAttribute(attr, '');
      e.className = cls;
      e.textContent = txt;
      return e;
    };
    const mk = (pillCls: string, icon: string, label: string, badges: [string, string][] = []) => {
      const w = wrapper.cloneNode(false) as HTMLElement;
      const p = el('div', `msg-pill pill-expandable ${pillCls}`);
      p.append(el('i', `bi ${icon} pill-icon`), el('span', 'pill-text', label));
      badges.forEach(([c, t]) => p.append(el('span', `pill-badge ${c}`, t)));
      p.append(el('span', 'pill-time', '4:17:40 AM'), el('span', 'pill-chevron', '\u25B6'));
      w.append(p);
      return w;
    };
    const rowsToAdd = [
      mk('pill-task-started', 'bi-play-circle-fill task-icon-started', 'Agent spawned: reviewer', [['pill-badge-muted', 'teammate'], ['pill-badge-session', 'other-cc-ses...']]),
      mk('pill-task-progress', 'bi-fast-forward-fill task-icon-progress', 'Agent working: reading files', [['pill-badge-muted', 'Read']]),
      mk('pill-task-completed', 'bi-check-circle-fill task-icon-completed', 'Agent completed: reviewer'),
      mk('pill-task-failed', 'bi-x-circle-fill task-icon-failed', 'Agent failed: linter'),
      mk('pill-task-stopped', 'bi-dash-circle-fill task-icon-stopped', 'Agent stopped: builder'),
    ];
    wrapper.before(...rowsToAdd);
  });
}

/** A frame of the message column only (a full 1440 px viewport is unreadable on a 4-up sheet). */
async function shot(page: Page, theme: Theme, label: string, frames: Frame[]) {
  expect(await currentTheme(page)).toBe(theme);
  const vp = page.viewportSize()!;
  const box = (await page.locator('.messages-area').boundingBox())!;
  const clip = { x: box.x, y: 0, width: box.width, height: vp.height };
  frames.push({ label, w: Math.round(clip.width * (vp.width > 800 ? 0.75 : 1)), buf: await page.screenshot({ clip }) });
}

async function expandAll(page: Page) {
  for (const sel of [`${P}.pill-hook`, `${P}.pill-hook-error`]) await page.locator(sel).first().click();
  await page.locator('.details-toggle-btn').first().click();
  await page.locator(`${P}.pill-expandable:not(.pill-hook):not(.pill-hook-error):not(.pill-stderr):not(.pill-session-failed):not(.pill-retry):not([class*="pill-task"])`).first().click();
  await expect(page.locator('.raw-json')).toBeVisible();
}

test('AC2: every text pair reaches WCAG AA in all four themes', async ({ browser }) => {
  test.setTimeout(180_000);
  const out: ContrastRow[] = [];
  for (const theme of THEMES) {
    const { context, page } = await open(browser, theme, { width: 1440, height: 4000 }, rows.sessionId);
    expect(await currentTheme(page)).toBe(theme);
    await injectTaskRows(page);
    await expandAll(page);
    out.push(...(await measureContrast(page, theme, TARGETS.filter((t) => !t.name.startsWith('Compaction')))));
    await context.close();
    const c = await open(browser, theme, { width: 1440, height: 4000 }, compaction.statesSessionId);
    out.push(...(await measureContrast(c.page, theme, TARGETS.filter((t) => t.name.startsWith('Compaction')))));
    await c.context.close();
  }
  expect(out.filter((r) => r.ratio !== null).length).toBeGreaterThanOrEqual(THEMES.length * 28);
  const report = formatReport(out, 'System message contrast (WCAG 2.x: text >= 4.5:1, icons >= 3:1)');
  if (REPORT_FILE) {
    mkdirSync(path.dirname(REPORT_FILE), { recursive: true });
    writeFileSync(REPORT_FILE, report);
  }
  console.log(report);
  if (!REPORT_ONLY) expect(failures(out).map((r) => `${r.theme}/${r.name}: ${r.ratio} (${r.status})`)).toEqual([]);
});

test('AC4: a theme switch re-styles open rows without reload', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', { width: 1440, height: 4000 }, rows.sessionId);
  await injectTaskRows(page);
  await expandAll(page);
  await page.evaluate(() => ((window as any).__noReload = 'alive'));
  const sample = () =>
    page.evaluate(() => {
      const css = (sel: string, prop: string) => getComputedStyle(document.querySelector(sel)!).getPropertyValue(prop);
      return [
        css('.pill-task-failed .pill-icon', 'color'), css('.pill-stderr .pill-text', 'color'),
        css('.pill-retry .pill-badge-retry', 'background-color'), css('.hook-json', 'background-color'),
        css('.pill-hook .pill-text', 'color'), css('.error-detail-pre', 'color'),
      ];
    });
  const light = await sample();
  for (const theme of ['dark', 'sensitive-light', 'sensitive-dark'] as Theme[]) {
    await setThemeLive(page, theme);
    expect(await currentTheme(page)).toBe(theme);
    const s = await sample();
    expect(s, `${theme} differs from light`).not.toEqual(light);
    if (theme.endsWith('dark')) s.forEach((v, i) => expect(v, `${theme} #${i}`).not.toBe(light[i]));
  }
  await setThemeLive(page, 'light');
  expect(await sample()).toEqual(light);
  expect(await page.evaluate(() => (window as any).__noReload)).toBe('alive');
  await context.close();
});

test('AC3: contact sheets (every row type, 4 themes, 1440x900 and 390x844)', async ({ browser }) => {
  test.skip(!SHOTS_DIR, 'E2E_SHOTS_DIR not set');
  test.setTimeout(240_000);
  for (const [name, vp] of [['1440', DESKTOP], ['390', PHONE]] as const) {
    const collapsed: Frame[] = [];
    const expanded: Frame[] = [];
    const compact: Frame[] = [];
    for (const theme of THEMES) {
      const { context, page } = await open(browser, theme, vp, rows.sessionId);
      await injectTaskRows(page);
      await page.waitForTimeout(500);
      await shot(page, theme, `${theme}: rows`, collapsed);
      await expandAll(page);
      const area = page.locator('.messages-area');
      const box = (await area.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, 4000);
      await page.waitForTimeout(500);
      await shot(page, theme, `${theme}: expanded details`, expanded);
      await context.close();
      const c = await open(browser, theme, vp, compaction.statesSessionId);
      await c.page.locator('[data-compaction-state="interrupted"]').scrollIntoViewIfNeeded();
      await c.page.waitForTimeout(300);
      await shot(c.page, theme, `${theme}: compaction open / interrupted`, compact);
      await c.context.close();
    }
    await sheet(browser, SHOTS_DIR!, `system-rows-${name}-rows`, `#2426 system rows ${name}`, collapsed, name === '1440' ? 2 : 4);
    await sheet(browser, SHOTS_DIR!, `system-rows-${name}-details`, `#2426 system row details ${name}`, expanded, name === '1440' ? 2 : 4);
    await sheet(browser, SHOTS_DIR!, `system-rows-${name}-compaction`, `#2426 compaction rows ${name}`, compact, name === '1440' ? 2 : 4);
  }
});
