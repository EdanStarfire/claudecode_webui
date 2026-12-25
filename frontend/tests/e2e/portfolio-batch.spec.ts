import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, startSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, currentTheme, type Theme } from './helpers/contrast';

/**
 * Issue #2458 (Portfolio P9, PR-B): batch Start / Stop / Reset against the real Backend with the MOCK SDK
 * ONLY (its own data dir; the test asserts that no request leaves the app origin). Covers the destructive
 * checklist (confirm text, Cancel / Esc do nothing, disabled at N=0) and real outcomes.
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


const btn = (p: Page, k: string) => p.getByTestId(`portfolio-selection-${k}`);
const confirmText = (p: Page) => p.getByTestId('portfolio-confirm-text');
const goBtn = (p: Page) => p.getByTestId('portfolio-confirm-go');
const apiCalls = (p: Page, log: string[], suffix: string) => log.filter((u) => u.endsWith(suffix));
const pick = async (p: Page, ids: string[]) => {
  await selectViaMenu(p, ids[0]);
  for (const id of ids.slice(1)) await check(p, id).click();
};
// every request stays on the app origin (mock backend only)
const guardOrigin = (p: Page, log: string[]) => {
  p.on('request', (r) => {
    const u = new URL(r.url());
    if (!['127.0.0.1', 'localhost'].includes(u.hostname)) log.push(`EXTERNAL ${r.url()}`);
    if (r.method() === 'POST') log.push(u.pathname);
  });
};

test.describe('Portfolio batch actions (#2458 PR-B)', () => {
  test('destructive checklist: confirm text, Cancel / Esc do nothing, disabled at N=0, then real Stop and Reset on the mock', async ({ browser }) => {
    const s = await seed('batch', 4, 1);
    const log: string[] = [];
    const { context, page, errors } = await open(browser, 'light', DESKTOP, `/portfolio?project=${s.projectId}`);
    guardOrigin(page, log);
    for (const id of s.act) await expect(sess(page, id)).toHaveAttribute('data-status', /idle|processing/, { timeout: 20_000 });

    // N=0: only active sessions selected -> Start disabled with a reason
    await selectViaMenu(page, s.act[0]);
    await expect(btn(page, 'start')).toBeDisabled();
    await expect(btn(page, 'start')).toHaveAttribute('title', /No selected session/);
    await expect(btn(page, 'stop')).toBeEnabled();

    // Cancel and Esc do nothing; the selection survives
    await check(page, s.act[1]).click();
    await btn(page, 'stop').click();
    await expect(confirmText(page)).toHaveText('Stop 2 sessions?');
    await expect(page.getByTestId('portfolio-confirm-cancel')).toBeFocused();
    await page.getByTestId('portfolio-confirm-cancel').click();
    await expect(count(page)).toHaveText('2 selected');
    await btn(page, 'reset').click();
    await expect(confirmText(page)).toContainText('Each conversation is cleared and restarted; the previous run is archived.');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('portfolio-confirm')).toBeHidden();
    await expect(count(page)).toHaveText('2 selected');
    expect(apiCalls(page, log, '/terminate')).toEqual([]);
    expect(apiCalls(page, log, '/reset')).toEqual([]);

    // real Stop on the mock: both terminated, selection cleared, toast
    await btn(page, 'stop').click();
    await goBtn(page).click();
    await expect(toasts(page).filter({ hasText: 'Stopped 2 of 2 selected' })).toHaveCount(1);
    await expect(count(page)).toHaveText('Select sessions');
    for (const id of s.act.slice(0, 2)) await expect(sess(page, id)).toHaveAttribute('data-status', 'stopped', { timeout: 20_000 });
    expect(apiCalls(page, log, '/terminate')).toHaveLength(2);

    // real Reset on the mock
    await check(page, s.act[2]).click();
    await check(page, s.act[3]).click();
    await btn(page, 'reset').click();
    await goBtn(page).click();
    await expect(toasts(page).filter({ hasText: 'Reset 2 of 2 selected' })).toHaveCount(1, { timeout: 30_000 });
    expect(apiCalls(page, log, '/reset')).toHaveLength(2);

    // real Start of the stopped ones
    await check(page, s.stop[0]).click();
    await check(page, s.act[0]).click();
    await btn(page, 'start').click();
    await page.getByTestId('portfolio-confirm-field-delay').fill('0');
    await goBtn(page).click();
    await expect(toasts(page).filter({ hasText: /^Started 2 of 2 selected/ })).toHaveCount(1, { timeout: 30_000 });

    expect(log.filter((l) => l.startsWith('EXTERNAL'))).toEqual([]);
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

async function sheet(browser: Browser, theme: Theme, vpName: string, frames: Frame[], cols: number, cellW: number, title = '#2458', prefix = 'sheet') {
  const ctx = await browser.newContext({ viewport: { width: cols * (cellW + 16) + 16, height: 600 } });
  const p = await ctx.newPage();
  const cells = frames
    .map((f) => `<figure><figcaption>${f.label}</figcaption><img src="data:image/png;base64,${f.buf.toString('base64')}" width="${cellW}"></figure>`)
    .join('');
  await p.setContent(`<body style="margin:0;padding:16px;background:#888;font:600 14px sans-serif;color:#fff"><div style="font-size:18px;margin-bottom:8px">${title} ${theme} @ ${vpName}px</div><div style="display:grid;grid-template-columns:repeat(${cols},${cellW}px);gap:16px">${cells}</div></body>`);
  mkdirSync(SHOTS_DIR!, { recursive: true });
  await p.screenshot({ path: path.join(SHOTS_DIR!, `${prefix}__${theme}__${vpName}.png`), fullPage: true });
  await ctx.close();
}


// Issue #2540: the Reset confirmation states the sessions' effective archive_on_reset_delete (all / none / mix).
test.describe('Portfolio batch Reset archiving text (#2540)', () => {
  const themes: readonly Theme[] = SHOTS_DIR ? THEMES : ['light'];
  const vps = SHOTS_DIR ? VIEWPORTS : [VIEWPORTS[0], VIEWPORTS[2]];
  for (const theme of themes) {
    for (const vp of vps) {
      test(`confirmation reflects archiving: ${theme} ${vp.name}`, async ({ browser }) => {
        test.setTimeout(240_000);
        const s = await seed('batch-arch', 3, 0);
        const [a, b, c] = s.act;
        let off = new Set<string>();
        const rewrite = async (p: Page) => {
          await p.route('**/api/sessions', async (route) => {
            if (route.request().method() !== 'GET') return route.continue();
            const res = await route.fetch();
            const body = await res.json();
            body.sessions = body.sessions.map((x: any) => (off.has(x.session_id)
              ? { ...x, config: { ...x.config, archive_on_reset_delete: false }, ...(x.effective_config ? { effective_config: { ...x.effective_config, archive_on_reset_delete: false } } : {}) }
              : x));
            await route.fulfill({ response: res, json: body });
          });
        };
        const frames: Frame[] = [];
        const cases: Array<[string, string[], string | RegExp]> = [
          ['all archive', [], 'the previous run is archived.'],
          ['none archive', [a, b, c], 'no archive is kept.'],
          ['mix (1 off)', [b], /2 of 3 will be archived; 1 cleared without an archive \(/],
        ];
        for (const [label, offIds, expected] of cases) {
          off = new Set(offIds);
          const { context, page } = await open(browser, theme, vp.size, `/portfolio?project=${s.projectId}`, { rewrite });
          for (const id of s.act) await expect(sess(page, id)).toHaveAttribute('data-status', /idle|processing/, { timeout: 20_000 });
          await pick(page, s.act);
          await btn(page, 'reset').click();
          await expect(confirmText(page)).toContainText(expected);
          await frame(page, theme, `Reset confirm: ${label}`, frames, 'Each conversation is cleared and restarted');
          await page.keyboard.press('Escape');
          await context.close();
        }
        if (SHOTS_DIR) await sheet(browser, theme, vp.name, frames, 3, vp.size.width < 768 ? vp.size.width : 640, '#2540', 'sheet2540');
      });
    }
  }
});

test.describe('Portfolio batch evidence (#2458 PR-B)', () => {
  test('contact sheets: 4 themes x 1440 / 390 / 360', async ({ browser }) => {
    test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR to capture');
    test.setTimeout(1_800_000);
    const prepare = async () => {
      const a = await seed('batch-ev', 6, 2);
      const [idle, running, paused, idle2, running2] = a.act;
      const rewrite = async (p: Page) => {
        await p.route('**/api/sessions', async (route) => {
          if (route.request().method() !== 'GET') return route.continue();
          const res = await route.fetch();
          const body = await res.json();
          body.sessions = body.sessions.map((x: any) => {
            if (x.session_id === running || x.session_id === running2) return { ...x, state: 'active', is_processing: true };
            if (x.session_id === paused) return { ...x, state: 'paused' };
            return x;
          });
          await route.fulfill({ response: res, json: body });
        });
      };
      return { a, rewrite, idle, running, paused, idle2, running2 };
    };
    for (const theme of THEMES) {
      for (const vp of VIEWPORTS) {
        if (process.env.E2E_ONLY && process.env.E2E_ONLY !== `${theme}:${vp.name}`) continue;
        const phone = vp.size.width < 768;
        const frames: Frame[] = [];
        const { a, rewrite, idle, running, paused, idle2, running2 } = await prepare();
        const { context, page } = await open(browser, theme, vp.size, `/portfolio?project=${a.projectId}`, { rewrite });
        await expect(sess(page, paused)).toHaveAttribute('data-status', 'paused', { timeout: 20_000 });

        // bar with the batch buttons; Start disabled at 0 applicable
        await selectViaMenu(page, idle);
        await expect(btn(page, 'start')).toBeDisabled();
        await frame(page, theme, 'bar: Start disabled at 0 (Stop / Reset enabled)', frames, 'Stop 1');

        // Start: confirm with inputs, then progress, then toast
        await page.getByTestId('portfolio-selection-done').click();
        await selectViaMenu(page, a.stop[0]);
        await check(page, a.stop[1]).click();
        await btn(page, 'start').click();
        await frame(page, theme, 'Start confirm (inputs prefilled)', frames, 'in batches of');
        await page.getByTestId('portfolio-confirm-field-batchSize').fill('1');
        await page.getByTestId('portfolio-confirm-field-delay').fill('3');
        await goBtn(page).click();
        await expect(page.getByTestId('portfolio-confirm-progress')).toContainText('Started 1 of 2', { timeout: 20_000 });
        await frame(page, theme, 'Start progress "Started 1 of 2"', frames, 'Started 1 of 2');
        await expect(toasts(page).filter({ hasText: /^Started 2 of 2 selected/ })).toHaveCount(1, { timeout: 30_000 });
        await frame(page, theme, 'Start success toast', frames, /Started 2 of 2 selected/);

        // Stop: confirm with the mid-turn sentence, partial failure toast, Resume count
        await selectViaMenu(page, idle);
        await check(page, running).click();
        await check(page, paused).click();
        await btn(page, 'stop').click();
        await frame(page, theme, 'Stop confirm with mid-turn sentence', frames, '2 mid-turn will be interrupted.');
        await page.route(`**/api/sessions/${idle}/terminate`, (route) => route.fulfill({ status: 500, json: { detail: 'boom' } }));
        await goBtn(page).click();
        await expect(toasts(page).filter({ hasText: /^Stopped 2 of 3 selected \(1 failed/ })).toHaveCount(1, { timeout: 30_000 });
        await frame(page, theme, 'Stop partial-failure toast (persistent)', frames, /1 failed/);
        await menuBtn(projRow(page, a.projectId)).click();
        await frame(page, theme, 'Resume count after the batch Stop', frames, /Resume \(\d+\)/);
        await page.keyboard.press('Escape');

        // Reset: confirm with mid-turn, progress (slowed on the mock), success toast
        await page.getByTestId('portfolio-selection-done').click();
        await page.route('**/api/sessions/*/reset', async (route) => { await new Promise((r) => setTimeout(r, 2500)); await route.continue(); });
        await selectViaMenu(page, idle2);
        await check(page, running2).click();
        await btn(page, 'reset').click();
        await frame(page, theme, 'Reset confirm with mid-turn', frames, '1 mid-turn will be interrupted.');
        await goBtn(page).click();
        await expect(page.getByTestId('portfolio-confirm-progress')).toContainText(/Reset \d of 2/, { timeout: 20_000 });
        await frame(page, theme, 'Reset progress', frames, /Reset \d of 2/);
        await expect(toasts(page).filter({ hasText: /^Reset 2 of 2 selected/ })).toHaveCount(1, { timeout: 60_000 });
        await frame(page, theme, 'Reset success toast', frames, /Reset 2 of 2 selected/);
        expect(await noHScroll(page)).toBe(true);
        await context.close();
        await sheet(browser, theme, vp.name, frames, phone ? 5 : 3, phone ? vp.size.width : 640);
      }
    }
  });
});
