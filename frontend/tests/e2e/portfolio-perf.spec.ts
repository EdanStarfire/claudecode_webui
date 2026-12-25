import { test, expect, type Page } from '@playwright/test';
import { readFileSync, appendFileSync } from 'node:fs';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { buildFleet, sessionRows, stintsResponse, totalStints, CASE_A, CASE_B, CASE_H, type Fleet } from './helpers/portfolioPerfFixture';

/**
 * Issue #2487 (Portfolio P14, PR-2): opt-in performance harness, NOT part of the normal run.
 *
 *   PERF=1                 enable (otherwise every test here is skipped)
 *   PERF_CASE=A|B          A = 500 sessions x 40 stints over 90 days; B = 2000 x 20 (RENDER-ONLY: served past the
 *                          server's max_sessions = 1000, the real endpoint would answer 413 limit=sessions)
 *   PERF_CASE=H            (issue #2546) 8 sessions x 2,200 hourly stints over 90 days; PERF_EXACT=1 makes the mock ignore
 *                          resolution_ms (the pre-#2546 server), otherwise it merges like the real endpoint; the result
 *                          carries the stints response bytes and the drawn stint rect count
 *   PERF_PHONE=1           390x844 with 4x CPU throttle (default: 1440x900 desktop, no throttle)
 *   PERF_OUT=<path>        append the JSON result line there
 *   PERF_LONG=1            also run the 10 minute live-update soak (heap growth); otherwise only the heap after 10 ticks
 *   PERF_REAL_TICK=0       skip the one real 60 s tick wait (default: measured)
 *
 * Run against the PRODUCTION build (`vite build`, serve `frontend/dist` through the Frontend API and set
 * E2E_BACKEND_PORT = E2E_FRONTEND_PORT = that port); dev-server numbers are not comparable. Numbers are valid ONLY when
 * the host was quiet: `/proc/loadavg` (1 min) is read before and after and `reliable` = both < 3. Budgets are asserted
 * only for reliable runs of case A; case B is reported against the same table for the row-windowing decision.
 */
const ON = !!process.env.PERF;
const CASE = (process.env.PERF_CASE ?? 'A').toUpperCase();
const PHONE = process.env.PERF_PHONE === '1';
const LONG = process.env.PERF_LONG === '1';
const REAL_TICK = process.env.PERF_REAL_TICK !== '0';
const OUT = process.env.PERF_OUT;
const LOAD_LIMIT = 3;
const EXACT = process.env.PERF_EXACT === '1';
const netBytes = { stints: 0, requests: 0 };

/** Budgets, fixed BEFORE the first measurement (PR-2 plan, section 3). */
export const BUDGETS = {
  desktop: { frameP95Ms: 33, firstRenderMs: 3000, tickMs: 100, heapGrowthPct: 20, domNodes: 15000 },
  phone: { frameP95Ms: 66, firstRenderMs: 6000, tickMs: 100, heapGrowthPct: 20, domNodes: 15000 },
};

const loadavg = () => Number(readFileSync('/proc/loadavg', 'utf8').split(' ')[0]);
const ids: Record<string, string> = {};

test.skip(!ON, 'perf harness is opt-in: set PERF=1');

test.beforeAll(async () => {
  if (!ON) return;
  const api = await getApi();
  await deleteAllProjects(api);
  ids.alpha = await createProject(api, 'Alpha Project');
  ids.a = await createSession(api, ids.alpha, 'nav-a');
});

function stats(frames: number[]) {
  const s = [...frames].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? 0;
  return { frames: s.length, p50: +q(0.5).toFixed(1), p95: +q(0.95).toFixed(1), max: +(s[s.length - 1] ?? 0).toFixed(1) };
}

async function route(page: Page, fleet: Fleet) {
  await page.route('**/api/sessions', async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const res = await r.fetch();
    const body = await res.json();
    body.sessions = [...body.sessions, ...sessionRows(fleet, ids.alpha)];
    await r.fulfill({ response: res, json: body });
  });
  await page.route('**/api/portfolio/stints**', async (r) => {
    const u = new URL(r.request().url());
    const since = Number(u.searchParams.get('since'));
    const until = Number(u.searchParams.get('until'));
    const t = Date.now() / 1000;
    const real = { project_id: ids.alpha, created_at: t - 85 * 86400, first_seen_at: t - 85 * 86400, has_lifecycle_rows: true, last_activity_at: t, current_state: 'active', current_is_processing: false, session_id: ids.a, stints: [] };
    const resParam = Number(u.searchParams.get('resolution_ms') ?? 0);
    const body = stintsResponse(fleet, ids.alpha, since, until, [real], t, EXACT ? 0 : resParam);
    netBytes.stints += Buffer.byteLength(JSON.stringify(body));
    netBytes.requests += 1;
    await r.fulfill({ json: body });
  });
}

test(`portfolio perf: case ${CASE} ${PHONE ? 'phone (390x844, 4x CPU)' : 'desktop (1440x900)'}`, async ({ browser }) => {
  test.setTimeout(LONG ? 1_200_000 : 360_000);
  const fleet = buildFleet(CASE === 'B' ? CASE_B : CASE === 'H' ? CASE_H : CASE_A, Date.now() / 1000);
  const viewport = PHONE ? { width: 390, height: 844 } : { width: 1440, height: 900 };
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  await route(page, fleet);
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  if (PHONE) await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m: any) => [m.name, m.value]));
  const cpu = (a: any, b: any) => ({ taskMs: Math.round((b.TaskDuration - a.TaskDuration) * 1000), scriptMs: Math.round((b.ScriptDuration - a.ScriptDuration) * 1000), layoutMs: Math.round((b.LayoutDuration - a.LayoutDuration) * 1000), styleMs: Math.round((b.RecalcStyleDuration - a.RecalcStyleDuration) * 1000) });
  const heapMiB = async () => { await cdp.send('HeapProfiler.collectGarbage'); return +((await metrics()).JSHeapUsedSize / 1048576).toFixed(1); };
  const frames = {
    start: () => page.evaluate(() => { const w = window as any; w.__f = []; let last = performance.now(); const tick = (t: number) => { w.__f.push(t - last); last = t; w.__r = requestAnimationFrame(tick); }; w.__r = requestAnimationFrame(tick); }),
    stop: () => page.evaluate(() => { const w = window as any; cancelAnimationFrame(w.__r); return w.__f as number[]; }),
  };

  const loadBefore = loadavg();
  await page.addInitScript(() => {
    (window as any).__long = [];
    try { new PerformanceObserver((l) => { for (const e of l.getEntries()) (window as any).__long.push(e.duration); }).observe({ entryTypes: ['longtask'] }); } catch { /* unsupported */ }
  });

  // 1. first meaningful render: navigation -> first drawn stint of a synthetic row
  const m0 = await metrics();
  const t0 = Date.now();
  await page.goto('/#/portfolio');
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 180_000 });
  await expect(page.locator('[data-session-id^="synthetic-"] [data-stint]').first()).toBeVisible({ timeout: 180_000 });
  const firstRenderMs = Date.now() - t0;
  const loadCpu = cpu(m0, await metrics());
  await page.waitForTimeout(2500);

  // 2. DOM size
  const dom = await page.evaluate(() => ({
    nodes: document.querySelectorAll('*').length,
    rowsInDom: document.querySelectorAll('[data-pf-row]').length,
    rowsWithStints: document.querySelectorAll('.pf-track-svg .pf-lifeline').length,
    stintRects: document.querySelectorAll('[data-stint]').length,
  }));
  const heapStart = await heapMiB();

  // 2b. (case H, issue #2546) the 90-day view, where the server merge matters: bytes fetched to show it, drawn rects,
  // frame times of a 20-step ctrl+wheel zoom there, then back to the default 2-week view
  let allView: { bytes: number; requests: number; stintRects: number; zoom: ReturnType<typeof stats>; renderMs: number } | null = null;
  if (CASE === 'H') {
    const b0 = { ...netBytes };
    const t1 = Date.now();
    await page.getByTestId('portfolio-range-all').click();
    await expect.poll(() => netBytes.requests, { timeout: 30_000 }).toBeGreaterThan(b0.requests);
    await page.waitForTimeout(2500);
    const renderMs = Date.now() - t1 - 2500;
    const bytes = netBytes.stints - b0.stints;
    const requests = netBytes.requests - b0.requests;
    const stintRects = await page.evaluate(() => document.querySelectorAll('[data-stint]').length);
    const cell0 = (await page.locator('.pf-header-row .pf-cell-track').boundingBox())!;
    await frames.start();
    await page.mouse.move(cell0.x + cell0.width / 2, cell0.y + 14);
    await page.keyboard.down('Control');
    for (let i = 0; i < 20; i++) { await page.mouse.wheel(0, i < 10 ? -100 : 100); await page.waitForTimeout(60); }
    await page.keyboard.up('Control');
    allView = { bytes, requests, stintRects, zoom: stats(await frames.stop()), renderMs };
    await page.getByTestId('portfolio-range-2w').click();
    await page.waitForTimeout(1500);
  }

  // 3. drag (2 s) and ctrl+wheel zoom (20 steps)
  const cell = (await page.locator('.pf-header-row .pf-cell-track').boundingBox())!;
  let c0 = await metrics();
  await frames.start();
  await page.mouse.move(cell.x + 100, cell.y + 60);
  await page.mouse.down();
  for (let i = 0; i < 40; i++) { await page.mouse.move(cell.x + 100 + (i + 1) * 6, cell.y + 60); await page.waitForTimeout(50); }
  await page.mouse.up();
  const drag = stats(await frames.stop());
  const dragCpu = cpu(c0, await metrics());
  await page.getByTestId('portfolio-now-button').click().catch(() => {});
  c0 = await metrics();
  await frames.start();
  await page.mouse.move(cell.x + cell.width / 2, cell.y + 14);
  await page.keyboard.down('Control');
  for (let i = 0; i < 20; i++) { await page.mouse.wheel(0, i < 10 ? -100 : 100); await page.waitForTimeout(60); }
  await page.keyboard.up('Control');
  const zoom = stats(await frames.stop());
  const zoomCpu = cpu(c0, await metrics());
  await page.getByTestId('portfolio-now-button').click().catch(() => {});
  await page.waitForTimeout(800);

  // 4. keyboard row navigation: hold ArrowDown for 2 s
  await page.locator('[data-pf-row][tabindex="0"]').first().focus();
  c0 = await metrics();
  await frames.start();
  const kEnd = Date.now() + 2000;
  while (Date.now() < kEnd) { await page.keyboard.press('ArrowDown'); await page.waitForTimeout(30); }
  const keyboard = stats(await frames.stop());
  const keyboardCpu = cpu(c0, await metrics());
  await page.keyboard.press('Home');

  // 5. 60 s tick re-render: 10 simulated ticks (visibilitychange), time to two rAFs
  c0 = await metrics();
  const ticks: number[] = [];
  for (let i = 0; i < 10; i++) {
    ticks.push(await page.evaluate(() => new Promise<number>((res) => { const a = performance.now(); document.dispatchEvent(new Event('visibilitychange')); requestAnimationFrame(() => requestAnimationFrame(() => res(performance.now() - a))); })));
    await page.waitForTimeout(300);
  }
  const tickCpu = cpu(c0, await metrics());
  const sortedTicks = [...ticks].sort((a, b) => a - b);
  const tickMs = { median: +sortedTicks[5].toFixed(0), max: +sortedTicks[9].toFixed(0) };
  const heapAfterTicks = await heapMiB();

  // 6. one real 60 s tick: wait 62 s, report long tasks and the worst frame gap in the window
  let realTick: { longTasks: number; longTaskMaxMs: number; frameMaxMs: number } | null = null;
  if (REAL_TICK) {
    await page.evaluate(() => { (window as any).__long = []; });
    await frames.start();
    await page.waitForTimeout(62_000);
    const f = await frames.stop();
    const long = await page.evaluate(() => (window as any).__long as number[]);
    realTick = { longTasks: long.length, longTaskMaxMs: +Math.max(0, ...long).toFixed(0), frameMaxMs: +Math.max(0, ...f).toFixed(0) };
  }

  // 7. live updates: a status transition batch through the session store every 10 s for 10 min (PERF_LONG only)
  let heapAfterLive: number | null = null;
  if (LONG) {
    for (let i = 0; i < 60; i++) {
      await page.evaluate((round) => {
        const pinia = (document.getElementById('app') as any).__vue_app__.config.globalProperties.$pinia;
        const store = pinia._s.get('session');
        for (let k = 0; k < 25; k++) store.updateSession(`synthetic-${(round * 25 + k) % 500}`, { is_processing: (round + k) % 2 === 0 });
      }, i);
      await page.waitForTimeout(10_000);
    }
    heapAfterLive = await heapMiB();
  }

  const loadAfter = loadavg();
  const reliable = loadBefore < LOAD_LIMIT && loadAfter < LOAD_LIMIT;
  const heapEnd = heapAfterLive ?? heapAfterTicks;
  const heapGrowthPct = +(((heapEnd - heapStart) / heapStart) * 100).toFixed(1);
  const result = {
    case: CASE, profile: PHONE ? 'phone' : 'desktop', sessions: fleet.spec.sessions, stintsPer: fleet.spec.stintsPer, totalStints: totalStints(fleet), renderOnly: fleet.spec.sessions > 1000,
    allView, exactMock: EXACT, stintsBytes: netBytes.stints, stintsRequests: netBytes.requests,
    loadBefore, loadAfter, reliable, firstRenderMs, loadCpu, ...dom, heapMiB: { start: heapStart, afterTicks: heapAfterTicks, afterLive: heapAfterLive }, heapGrowthPct, heapGrowthBasis: LONG ? '10min' : '10ticks',
    drag, dragCpu, zoom, zoomCpu, keyboard, keyboardCpu, tickMs, tickCpu10: tickCpu, realTick,
  };
  const line = JSON.stringify(result);
  if (OUT) appendFileSync(OUT, line + '\n');
  console.log('PERF_RESULT ' + line);
  console.table({ [`${result.case}/${result.profile}`]: { reliable, loadBefore, loadAfter, firstRenderMs, nodes: dom.nodes, rows: dom.rowsInDom, drawn: dom.rowsWithStints, dragP95: drag.p95, zoomP95: zoom.p95, keyP95: keyboard.p95, tickMedian: tickMs.median, heapPct: heapGrowthPct } });
  await context.close();

  // budgets: reliable runs of case A only; unreliable runs are rejected (rerun on a quiet host), case B is informational
  expect(reliable, `host load ${loadBefore} -> ${loadAfter} (limit ${LOAD_LIMIT}): reject this run and rerun when the host is quiet`).toBe(true);
  if (CASE === 'A') {
    const b = PHONE ? BUDGETS.phone : BUDGETS.desktop;
    expect.soft(drag.p95, 'drag p95').toBeLessThanOrEqual(b.frameP95Ms);
    expect.soft(zoom.p95, 'zoom p95').toBeLessThanOrEqual(b.frameP95Ms);
    expect.soft(firstRenderMs, 'first render').toBeLessThanOrEqual(b.firstRenderMs);
    expect.soft(tickMs.median, 'tick re-render median').toBeLessThanOrEqual(b.tickMs);
    expect.soft(heapGrowthPct, 'heap growth').toBeLessThanOrEqual(b.heapGrowthPct);
    expect.soft(dom.nodes, 'DOM nodes').toBeLessThanOrEqual(b.domNodes);
  }
});
