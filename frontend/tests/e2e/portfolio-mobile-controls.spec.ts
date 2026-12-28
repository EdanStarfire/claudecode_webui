import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync, appendFileSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, startSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';

/**
 * Issue #2612: compact Portfolio controls on phones (< 768 px) against the real Backend with the MOCK SDK.
 * Measures the control bar, the status block, the whole options panel and a row-menu item, checks that nothing scrolls
 * sideways at 360 px, and exercises the chips. Optional environment: E2E_SHOTS_DIR (+ E2E_SHOTS_TAG, default "after")
 * writes the evidence frames and a measurements.txt.
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const TAG = process.env.E2E_SHOTS_TAG || 'after';
const COMPACT = process.env.E2E_EXPECT_COMPACT !== '0';
const FIXTURE = 'single_turn';
const PHONES = [
  { name: '390', size: { width: 390, height: 844 } },
  { name: '360', size: { width: 360, height: 740 } },
];

let api: Awaited<ReturnType<typeof getApi>>;
let projectId = '';
let first = '';

test.beforeAll(async () => {
  api = await getApi();
  await deleteAllProjects(api);
  projectId = await createProject(api, 'Mobile controls');
  for (let i = 0; i < 3; i++) { const id = await createSession(api, projectId, FIXTURE); await startSession(api, id); if (!first) first = id; }
  for (let i = 0; i < 4; i++) await createSession(api, projectId, FIXTURE);
});

async function open(browser: Browser, theme: Theme, size: { width: number; height: number }, coarse: boolean) {
  const context = await browser.newContext({ viewport: size, ...(coarse ? { hasTouch: true, isMobile: true } : {}) });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`/#/portfolio?project=${projectId}`);
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator(`[data-testid=portfolio-session-row][data-session-id="${first}"]`)).toHaveAttribute('data-status', /idle|processing/, { timeout: 20_000 });
  return { context, page, errors };
}
const h = async (p: Page, sel: string) => Math.round((await p.locator(sel).first().boundingBox())?.height ?? -1);
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
async function shot(p: Page, theme: string, vp: string, state: string) {
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  await p.screenshot({ path: path.join(SHOTS_DIR, `${TAG}__${theme}__${vp}__${state}.png`) });
}
function log(line: string) {
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  appendFileSync(path.join(SHOTS_DIR, `${TAG}-measurements.txt`), `${line}\n`);
}

for (const theme of SHOTS_DIR ? THEMES : (['light'] as const)) {
  for (const vp of PHONES) {
    for (const coarse of [false, true]) {
      if (coarse && !SHOTS_DIR && vp.name === '390') continue;
      test(`mobile controls: ${theme} ${vp.name}${coarse ? ' touch' : ''}`, async ({ browser }) => {
        const { context, page, errors } = await open(browser, theme as Theme, vp.size, coarse);
        const m: Record<string, number> = {};
        m.bar = await h(page, '[data-testid=portfolio-control-bar]');
        await shot(page, theme, vp.name + (coarse ? 'c' : ''), '1-bar');

        await page.getByTestId('portfolio-options-button').click();
        await expect(page.getByTestId('portfolio-options-panel')).toBeVisible();
        m.panel = await h(page, '[data-testid=portfolio-options-panel]');
        m.status = COMPACT
          ? await h(page, '[data-testid=portfolio-options-status] .pf-opt-list')
          : await h(page, '[data-testid=portfolio-options-status] .pf-opt-list') + await h(page, '[data-testid=portfolio-options-status] .pf-opt-clear-all');
        // the mockup's panel has search, status, view, range, key and one action row: the same sections measured alone (the real panel also
        // carries Global groups and the Actions buttons)
        m.mockupSections = await page.getByTestId('portfolio-options-panel').evaluate((e) => {
          const ids = ['search', 'status', 'view', 'time-range', 'key'];
          const sum = ids.reduce((n, k) => n + (e.querySelector(`[data-testid=portfolio-options-${k}]`)?.getBoundingClientRect().height ?? 0), 0);
          return Math.round(sum + 36 + 14 + 2);
        });
        log(`sections ${theme} ${vp.name}: ` + JSON.stringify(await page.getByTestId('portfolio-options-panel').evaluate((e) => Object.fromEntries([...e.querySelectorAll('section')].map((x) => [x.getAttribute('data-testid'), Math.round(x.getBoundingClientRect().height)])))));
        m.panelContent = await page.getByTestId('portfolio-options-panel').evaluate((e) => e.scrollHeight);
        await shot(page, theme, vp.name + (coarse ? 'c' : ''), '2-panel');
        await page.getByTestId('portfolio-options-panel').evaluate((e) => { e.scrollTop = e.scrollHeight; });
        await shot(page, theme, vp.name + (coarse ? 'c' : ''), '3-panel-end');
        if (COMPACT) {
          await page.getByTestId('portfolio-status-stopped').click();
          await expect(page.getByTestId('portfolio-bar-status-chip')).toBeVisible();
          expect(await h(page, '[data-testid=portfolio-control-bar]')).toBeLessThanOrEqual(52);
        } else {
          await page.getByTestId('portfolio-status-stopped').click();
        }
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('portfolio-options-panel')).toBeHidden();
        await shot(page, theme, vp.name + (coarse ? 'c' : ''), '4-chip');
        await page.getByTestId('portfolio-options-button').click();
        await page.getByTestId(COMPACT ? 'portfolio-status-clear' : 'portfolio-status-all').click();
        await page.keyboard.press('Escape');

        await page.locator('[data-testid=portfolio-session-row]').first().getByTestId('portfolio-menu-button').click();
        await expect(page.locator('.pf-menu-item').first()).toBeVisible();
        m.menuItem = await h(page, '.pf-menu-item');
        await shot(page, theme, vp.name + (coarse ? 'c' : ''), '5-menu');
        await page.keyboard.press('Escape');

        expect(await noHScroll(page)).toBe(true);
        expect(errors).toEqual([]);
        log(`${theme} ${vp.name}${coarse ? ' touch' : ''}: ${JSON.stringify(m)}`);
        if (COMPACT && !coarse) {
          expect(m.bar).toBeLessThanOrEqual(52);
          expect(m.status).toBeLessThanOrEqual(150);
          expect(m.panel).toBeLessThanOrEqual(440);
          expect(m.menuItem).toBeLessThanOrEqual(40);
        }
        await context.close();
      });
    }
  }
}
