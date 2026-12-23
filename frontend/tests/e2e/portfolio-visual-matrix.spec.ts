import { test, expect, type Browser, type Page } from '@playwright/test';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';
import { SCENARIOS, serveTurns } from './helpers/turnsFixture';

/**
 * Issue #2487 (Portfolio P14, AC7): the visual QA matrix.
 *
 * 4 themes x 1440 / 768 / 390 / 360 x normal / compact density, per surface: rows + track + markers,
 * selection bar, row menu + options panel, confirmation bar + toast, turn panel. Every cell asserts the
 * page never scrolls horizontally and the theme really applied; with E2E_SHOTS_DIR set, one contact sheet
 * per surface and density is written (`<surface>__<density>__<main|768>.png`: the main sheet is
 * 4 themes x 1440 / 390 / 360, the 768 sheet 4 themes x 768). Real Backend (mock SDK) supplies projects and
 * sessions; sessions, stints and turns are route-mocked so every status is reachable.
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [
  { name: '1440', size: { width: 1440, height: 900 } },
  { name: '768', size: { width: 768, height: 1024 } },
  { name: '390', size: { width: 390, height: 844 } },
  { name: '360', size: { width: 360, height: 740 } },
];
const DENSITIES = ['normal', 'compact'] as const;
type Density = (typeof DENSITIES)[number];
type Vp = (typeof VIEWPORTS)[number];

const H = 3600;
const ids: Record<string, string> = {};
const idToName: Record<string, string> = {};
const NAMES = Object.keys(SCENARIOS);
const iso = (agoS: number) => new Date(Date.now() - agoS * 1000).toISOString();
const TYPES = ['processing', 'paused', 'error'] as const;

function sessionOverride(s: any, i: number) {
  const name = s.name as string;
  const sc = SCENARIOS[name];
  const last = sc?.turns[sc.latest];
  const waiting = last?.status === 'waiting_on_you';
  const state = waiting ? 'paused' : name === 'flaky-tests' ? 'error' : name === 'research-scout' ? 'terminated' : 'active';
  return {
    ...s, state, is_processing: last?.status === 'running', last_activity_at: iso((i + 1) * H),
    last_completion_at: iso((i + 1) * H), last_viewed_at: iso((i + 3) * H),
    finished_turn_count: sc?.latest ?? 0, read_up_to: Math.max(0, (sc?.readThroughTurn ?? 0)),
  };
}

function stintsFixture(since: number, until: number) {
  const t = Date.now() / 1000;
  const sessions = NAMES.map((n, i) => {
    const stints = Array.from({ length: 14 }, (_, k) => {
      const start = t - (k * 0.9 + 0.2 + (i % 4) * 0.15) * 86400;
      return { type: TYPES[(k + i) % 3], start, end: start + (1 + (k % 5)) * H };
    });
    if (i % 3 === 0) stints.push({ type: 'processing', start: t - 25 * 60, end: null as any });
    return {
      session_id: ids[n], project_id: ids.alpha, created_at: t - 20 * 86400, first_seen_at: t - 20 * 86400, has_lifecycle_rows: true,
      last_activity_at: t, current_state: 'active', current_is_processing: false,
      history: { coverage: 'complete', covered_from: t - 20 * 86400 },
      stints: stints.filter((s) => (s.end ?? t) >= since && s.start <= until),
    };
  });
  return { server_time: t, since, until, limits: { max_window_days: 90, max_sessions: 1000, max_rows: 100000, max_stints: 20000 }, sessions };
}

async function routes(page: Page) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any, i: number) => (SCENARIOS[s.name] ? sessionOverride(s, i) : s));
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/portfolio/stints**', async (route) => {
    const u = new URL(route.request().url());
    await route.fulfill({ json: stintsFixture(Number(u.searchParams.get('since')), Number(u.searchParams.get('until'))) });
  });
  await page.route('**/api/sessions/*/turns*', async (route) => {
    const url = new URL(route.request().url());
    const sc = SCENARIOS[idToName[url.pathname.split('/')[3]]];
    if (!sc) return route.continue();
    await route.fulfill({ json: serveTurns(sc, url.searchParams) });
  });
}

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  ids.alpha = await createProject(api, 'Alpha Project');
  for (const n of NAMES) {
    ids[n] = await createSession(api, ids.alpha, n);
    idToName[ids[n]] = n;
  }
});

async function open(browser: Browser, theme: Theme, vp: Vp, density: Density, extra: { reducedMotion?: boolean } = {}) {
  const context = await browser.newContext({ viewport: vp.size, reducedMotion: extra.reducedMotion ? 'reduce' : 'no-preference' });
  await applyThemeOnLoad(context, theme);
  await context.addInitScript((d) => { try { localStorage.setItem('webui-portfolio-density', d); } catch { /* blocked */ } }, density);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await routes(page);
  await page.goto('/#/portfolio');
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[data-testid=portfolio-session-row]')).toHaveCount(NAMES.length, { timeout: 20_000 });
  await expect(page.locator(`[data-session-id="${ids['docs-rewrite']}"] [data-stint]`).first()).toBeVisible({ timeout: 20_000 });
  return { context, page, errors };
}

const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
const rowOf = (p: Page, name: string) => p.locator(`[data-testid=portfolio-session-row][data-session-id="${ids[name]}"]`);
const openOptions = async (p: Page) => {
  if ((await p.getByTestId('portfolio-options-button').getAttribute('aria-expanded')) !== 'true') await p.getByTestId('portfolio-options-button').click();
  await expect(p.getByTestId('portfolio-options-panel')).toBeVisible();
};

type Surface = { id: string; sheetDensities: Density[]; run: (page: Page, theme: Theme, vp: Vp, density: Density, frames: Frame[]) => Promise<void> };

const SURFACES: Surface[] = [
  {
    id: 'rows-track-markers', sheetDensities: ['normal', 'compact'],
    run: async (page, theme, vp, density, frames) => {
      // a row is 34 px normal / 26 px compact (P7 density metrics)
      const h = (await rowOf(page, 'docs-rewrite').boundingBox())!.height;
      expect(Math.round(h)).toBe(density === 'compact' ? 26 : 34);
      await expect(page.locator('[data-testid=portfolio-session-row] [data-stint]').first()).toBeVisible();
      await frame(page, theme, `${theme} ${vp.name}`, frames);
    },
  },
  {
    id: 'selection-bar', sheetDensities: ['normal', 'compact'],
    run: async (page, theme, vp, _d, frames) => {
      await openOptions(page);
      await page.getByTestId('portfolio-action-select').click();
      await expect(page.getByTestId('portfolio-options-panel')).toHaveCount(0);
      await rowOf(page, 'docs-rewrite').click({ position: { x: 60, y: 8 } });
      await rowOf(page, 'flaky-tests').click({ position: { x: 60, y: 8 } });
      await expect(page.getByTestId('portfolio-selection-bar')).toBeVisible();
      await frame(page, theme, `${theme} ${vp.name}`, frames);
    },
  },
  {
    id: 'menus-and-options', sheetDensities: ['normal', 'compact'],
    run: async (page, theme, vp, _d, frames) => {
      await rowOf(page, 'docs-rewrite').getByTestId('portfolio-menu-button').click();
      await expect(page.getByTestId('portfolio-menu')).toBeVisible();
      await frame(page, theme, `${theme} ${vp.name} row menu`, frames);
      await page.keyboard.press('Escape');
      await openOptions(page);
      expect(await noHScroll(page)).toBe(true);
      await frame(page, theme, `${theme} ${vp.name} options`, frames);
    },
  },
  {
    id: 'confirm-bar-and-toast', sheetDensities: ['normal'],
    run: async (page, theme, vp, _d, frames) => {
      const group = page.locator('[data-testid=portfolio-group-row]').first();
      await group.getByTestId('portfolio-menu-button').click();
      const stopAll = page.getByTestId('portfolio-menu-item-stop-all');
      if (await stopAll.isVisible()) await stopAll.click();
      else { await page.keyboard.press('Escape'); await page.getByTestId('portfolio-menu-item-resume').click().catch(() => undefined); }
      await frame(page, theme, `${theme} ${vp.name} confirm`, frames);
      if (await page.getByTestId('portfolio-confirm-cancel').isVisible()) await page.getByTestId('portfolio-confirm-cancel').click();
      await frame(page, theme, `${theme} ${vp.name} after cancel`, frames);
    },
  },
  {
    id: 'turn-panel', sheetDensities: ['normal'],
    run: async (page, theme, vp, _d, frames) => {
      for (const [name, label] of [['docs-rewrite', 'latest done'], ['deploy-bot', 'waiting']] as const) {
        await page.evaluate((h) => { location.hash = h; }, `/portfolio?panel=${ids[name]}`);
        const panel = page.getByTestId('turn-panel');
        await expect(panel).toBeVisible();
        await expect(panel).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
        await page.waitForTimeout(250);
        await frame(page, theme, `${theme} ${vp.name} ${label}`, frames);
        await page.evaluate(() => { location.hash = '/portfolio'; });
        await expect(panel).toHaveCount(0);
      }
    },
  },
];

for (const surface of SURFACES) {
  test.describe(`visual matrix: ${surface.id}`, () => {
    test(`${THEMES.length} themes x ${VIEWPORTS.length} widths x ${DENSITIES.length} densities`, async ({ browser }) => {
      test.setTimeout(900_000);
      for (const density of DENSITIES) {
        const bySheet: Record<'main' | '768', Frame[]> = { main: [], '768': [] };
        for (const theme of THEMES) {
          for (const vp of VIEWPORTS) {
            const { context, page, errors } = await open(browser, theme, vp, density);
            const frames: Frame[] = [];
            await surface.run(page, theme, vp, density, frames);
            expect(await noHScroll(page), `${surface.id} ${theme} ${vp.name} ${density}: horizontal page scroll`).toBe(true);
            expect(errors).toEqual([]);
            bySheet[vp.name === '768' ? '768' : 'main'].push(...frames);
            await context.close();
          }
        }
        if (SHOTS_DIR && surface.sheetDensities.includes(density)) {
          for (const k of ['main', '768'] as const) {
            const perCell = bySheet[k].length / (k === 'main' ? THEMES.length * 3 : THEMES.length);
            await sheet(browser, SHOTS_DIR, `${surface.id}__${density}__${k}`, `#2487 ${surface.id} (${density})${k === '768' ? ' @768' : ' @1440 / 390 / 360'}`, bySheet[k], k === 'main' ? 3 * perCell : perCell);
          }
        }
      }
    });
  });
}

test.describe('reduced motion (issue #2487)', () => {
  for (const theme of THEMES) {
    test(`${theme}: no animation runs and static states stay readable`, async ({ browser }) => {
      const { context, page } = await open(browser, theme, VIEWPORTS[0], 'normal', { reducedMotion: true });
      expect(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(true);
      // a processing stint is open and a session is processing: the pulses/spinners must be off
      await expect(page.locator('[data-testid=portfolio-session-row][data-status=processing]').first()).toBeVisible();
      await page.waitForTimeout(400);
      // Scope: the Portfolio view. The legacy AgentChip status square (layout/, retired with the overview in P15) pulses
      // regardless of the setting: reported as an annotation, not asserted here.
      const all = await page.evaluate(() => document.getAnimations()
        .filter((a) => a instanceof CSSAnimation && a.playState === 'running')
        .map((a) => {
          const el = (a.effect as KeyframeEffect)?.target as Element | null;
          return { name: (a as CSSAnimation).animationName, inView: !!el?.closest('[data-testid=portfolio-view]'), cls: String(el?.className ?? '?') };
        }));
      const outside = all.filter((x) => !x.inView);
      if (outside.length) test.info().annotations.push({ type: 'reduced-motion outside Portfolio', description: outside.map((x) => `${x.name} on ${x.cls}`).join('; ') });
      expect(all.filter((x) => x.inView), 'running CSS animations inside the Portfolio view').toEqual([]);
      // the same state is still distinguishable without motion: the processing row keeps its text + shape
      await expect(page.locator('[data-testid=portfolio-session-row][data-status=processing]').first()).toContainText(/processing/i);
      await context.close();
    });
  }
});
