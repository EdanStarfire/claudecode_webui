import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi, createProject, createSession, startSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, currentTheme, type Theme } from './helpers/contrast';

/**
 * Issue #2441 (Portfolio P8): row / project / group menus, the confirmation bar, toasts and the Actions
 * section against the real Backend (mock SDK, its own data dir: destructive actions never touch anything
 * else). Sessions use the `single_turn` fixture so they really start, stop and restart.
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

/** A project with `active` started and `stopped` never-started sessions. */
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
  if (opts.rewrite) await opts.rewrite(page);
  await page.goto(`/#${hash}`);
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  return { context, page };
}

const sess = (p: Page, id: string) => p.locator(`[data-testid=portfolio-session-row][data-session-id="${id}"]`);
const status = (p: Page, id: string) => sess(p, id).getAttribute('data-status');
const projRow = (p: Page, id: string) => p.locator(`[data-testid=portfolio-group-row][data-project-id="${id}"]`);
const menuBtn = (row: ReturnType<typeof sess>) => row.getByTestId('portfolio-menu-button');
const item = (p: Page, key: string) => p.getByTestId(`portfolio-menu-item-${key}`);
const toasts = (p: Page) => p.locator('[data-testid=portfolio-toast] .pf-toast-text');
const bar = (p: Page) => p.getByTestId('portfolio-confirm');
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
const openPanel = async (p: Page) => {
  if ((await p.getByTestId('portfolio-options-button').getAttribute('aria-expanded')) !== 'true') await p.getByTestId('portfolio-options-button').click();
  await expect(p.getByTestId('portfolio-options-panel')).toBeVisible();
};

test.describe('Portfolio actions (#2441)', () => {
  test('row menu: start, stop, restart a real session, mark read', async ({ browser }) => {
    const { projectId, act, stop } = await seed('rowmenu', 1, 1);
    const { context, page } = await open(browser, 'light', DESKTOP, `/portfolio?project=${projectId}`);
    await expect(sess(page, act[0])).toHaveAttribute('data-status', /idle|processing/, { timeout: 20_000 });
    await expect(sess(page, stop[0])).toHaveAttribute('data-status', 'stopped');

    // Start (stopped -> starting -> active)
    await menuBtn(sess(page, stop[0])).click();
    await expect(item(page, 'start')).toBeVisible();
    await expect(item(page, 'stop')).toHaveCount(0);
    await item(page, 'start').click();
    await expect(sess(page, stop[0])).toHaveAttribute('data-status', /starting|idle|processing/, { timeout: 20_000 });
    await expect(sess(page, stop[0])).toHaveAttribute('data-status', /idle|processing/, { timeout: 20_000 });
    await expect(toasts(page).filter({ hasText: 'Started' })).toHaveCount(1);

    // Stop (not recorded for Resume)
    await menuBtn(sess(page, stop[0])).click();
    await item(page, 'stop').click();
    await expect(sess(page, stop[0])).toHaveAttribute('data-status', 'stopped', { timeout: 20_000 });
    await menuBtn(projRow(page, projectId)).click();
    await expect(item(page, 'resume')).toContainText('Resume (0)');
    await page.keyboard.press('Escape');

    // Restart an active session
    await menuBtn(sess(page, act[0])).click();
    await item(page, 'restart').click();
    await expect(toasts(page).filter({ hasText: 'Restarted' })).toHaveCount(1, { timeout: 20_000 });
    await expect(sess(page, act[0])).toHaveAttribute('data-status', /idle|processing|starting/, { timeout: 20_000 });

    // Mark read: a completed turn is unread until marked
    await expect.poll(async () => (await api.post(`/api/sessions/${act[0]}/messages`, { data: { message: 'hello' } })).status(), { timeout: 20_000 }).toBe(200);
    await expect(sess(page, act[0])).toHaveAttribute('aria-label', /unread/, { timeout: 30_000 });
    await menuBtn(sess(page, act[0])).click();
    await item(page, 'mark-read').click();
    await expect(sess(page, act[0])).not.toHaveAttribute('aria-label', /unread/);
    await context.close();
  });

  test('project Stop all: Cancel first (nothing happens), then Confirm; Resume in batches', async ({ browser }) => {
    const { projectId, act } = await seed('stopall', 3, 0);
    const { context, page } = await open(browser, 'light', DESKTOP, `/portfolio?project=${projectId}`);
    for (const id of act) await expect(sess(page, id)).toHaveAttribute('data-status', /idle|processing/, { timeout: 20_000 });

    await menuBtn(projRow(page, projectId)).click();
    await expect(item(page, 'stop-all')).toContainText('Stop all (3)');
    await item(page, 'stop-all').click();
    await expect(bar(page)).toContainText(/Stop 3 sessions\?/);
    await expect(page.getByTestId('portfolio-confirm-cancel')).toBeFocused();
    await page.getByTestId('portfolio-confirm-cancel').click();
    await expect(bar(page)).toHaveCount(0);
    for (const id of act) await expect(sess(page, id)).not.toHaveAttribute('data-status', 'stopped');

    await menuBtn(projRow(page, projectId)).click();
    await item(page, 'stop-all').click();
    await page.keyboard.press('Escape');
    await expect(bar(page)).toHaveCount(0);
    for (const id of act) await expect(sess(page, id)).not.toHaveAttribute('data-status', 'stopped');

    await menuBtn(projRow(page, projectId)).click();
    await item(page, 'stop-all').click();
    await page.getByTestId('portfolio-confirm-go').click();
    await expect(toasts(page).filter({ hasText: /Stopped 3 sessions/ })).toHaveCount(1, { timeout: 30_000 });
    for (const id of act) await expect(sess(page, id)).toHaveAttribute('data-status', 'stopped', { timeout: 20_000 });

    await menuBtn(projRow(page, projectId)).click();
    await expect(item(page, 'resume')).toContainText('Resume (3)');
    await expect(item(page, 'stop-all')).toHaveAttribute('aria-disabled', 'true');
    await item(page, 'resume').click();
    await expect(bar(page)).toContainText('Resume 3 sessions in batches of');
    await page.getByTestId('portfolio-confirm-field-batchSize').fill('1');
    await page.getByTestId('portfolio-confirm-field-delay').fill('1');
    await page.getByTestId('portfolio-confirm-go').click();
    await expect(toasts(page).filter({ hasText: /Resumed 3 sessions/ })).toHaveCount(1, { timeout: 40_000 });
    for (const id of act) await expect(sess(page, id)).not.toHaveAttribute('data-status', 'stopped', { timeout: 20_000 });
    await menuBtn(projRow(page, projectId)).click();
    await expect(item(page, 'resume')).toContainText('Resume (0)');
    await context.close();
  });

  test('cross-surface: a stop in the Portfolio is the Overview Resume count (and back)', async ({ browser }) => {
    const { projectId, act } = await seed('cross', 2, 0);
    const { context, page } = await open(browser, 'light', DESKTOP, `/portfolio?project=${projectId}`);
    for (const id of act) await expect(sess(page, id)).toHaveAttribute('data-status', /idle|processing/, { timeout: 20_000 });
    await menuBtn(projRow(page, projectId)).click();
    await item(page, 'stop-all').click();
    await page.getByTestId('portfolio-confirm-go').click();
    await expect(toasts(page).filter({ hasText: /Stopped 2 sessions/ })).toHaveCount(1, { timeout: 30_000 });

    // switch to the Overview through the header switch
    await page.getByRole('radio', { name: /overview/i }).click();
    await page.goto(`/#/project/${projectId}`);
    const resume = page.getByTitle('Resume 2 stopped sessions');
    await expect(resume).toBeVisible({ timeout: 20_000 });
    await resume.click();
    await page.getByLabel('Resume batch delay in seconds').fill('0');
    await page.getByText('Confirm Resume').click();
    await expect(page.getByText(/Resumed 2 sessions/)).toBeVisible({ timeout: 40_000 });

    // and back: stop in the Overview, the Portfolio shows Resume (N)
    await page.getByText('⏹ Stop All').click();
    await page.getByText('Confirm Stop All').click();
    await expect(page.getByTitle('Resume 2 stopped sessions')).toBeVisible({ timeout: 40_000 });
    await page.getByRole('radio', { name: /portfolio/i }).click();
    await page.goto(`/#/portfolio?project=${projectId}`);
    await expect(sess(page, act[0])).toHaveAttribute('data-status', 'stopped', { timeout: 20_000 });
    await menuBtn(projRow(page, projectId)).click();
    await expect(item(page, 'resume')).toContainText('Resume (2)', { timeout: 20_000 });
    await context.close();
  });

  test('All scope Stop all: one failing project does not stop the next; per-project outcome toast', async ({ browser }) => {
    const a = await seed('allscope-a', 1, 0);
    const b = await seed('allscope-b', 1, 0);
    const { context, page } = await open(browser, 'light', DESKTOP, '/portfolio', {
      rewrite: async (p) => {
        await p.route(`**/api/legions/${a.projectId}/halt-all`, (route) => route.fulfill({
          json: { stopped_session_ids: [], failed_sessions: [[a.act[0], 'boom']], total_sessions: 1 },
        }));
      },
    });
    await expect(sess(page, a.act[0])).toHaveAttribute('data-status', /idle|processing/, { timeout: 20_000 });
    await expect(sess(page, b.act[0])).toHaveAttribute('data-status', /idle|processing/, { timeout: 20_000 });
    await openPanel(page);
    await page.getByTestId('portfolio-action-stop-all').click();
    await expect(page.getByTestId('portfolio-options-panel')).toHaveCount(0);
    await expect(bar(page)).toContainText(/sessions in \d+ projects\?/);
    await page.getByTestId('portfolio-confirm-go').click();
    await expect(sess(page, b.act[0])).toHaveAttribute('data-status', 'stopped', { timeout: 30_000 });
    await expect(sess(page, a.act[0])).not.toHaveAttribute('data-status', 'stopped');
    const failure = toasts(page).filter({ hasText: /projects stopped; failed/ });
    await expect(failure).toHaveCount(1);
    await expect(failure).toContainText('1 session');
    await page.waitForTimeout(2500);
    await expect(failure).toHaveCount(1); // persists
    await context.close();
  });

  test('phone 360: the menu and the confirmation bar fit, no horizontal page scroll', async ({ browser }) => {
    const { projectId, act } = await seed('phone', 2, 0);
    const { context, page } = await open(browser, 'light', PHONE_360, `/portfolio?project=${projectId}`);
    await expect(sess(page, act[0])).toHaveAttribute('data-status', /idle|processing/, { timeout: 20_000 });
    await menuBtn(sess(page, act[0])).click();
    const box = await page.locator('.pf-menu').boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(360);
    expect(await noHScroll(page)).toBe(true);
    await page.keyboard.press('Escape');
    await menuBtn(projRow(page, projectId)).click();
    await item(page, 'stop-all').click();
    const b = await bar(page).boundingBox();
    expect(b!.x + b!.width).toBeLessThanOrEqual(360);
    expect(await noHScroll(page)).toBe(true);
    await page.keyboard.press('Escape');
    await context.close();
  });
});

// ---- evidence: one labelled contact sheet per theme x width ----
type Frame = { label: string; buf: Buffer };
const H = 3600_000;
const iso = (agoMs: number) => new Date(Date.now() - agoMs).toISOString();

async function frame(page: Page, theme: Theme, label: string, frames: Frame[], clipH: number, expectText: string | RegExp) {
  expect(await currentTheme(page)).toBe(theme);
  await expect(page.locator('body')).toContainText(expectText);
  const vp = page.viewportSize()!;
  frames.push({ label, buf: await page.screenshot({ clip: { x: 0, y: 0, width: vp.width, height: Math.min(clipH, vp.height) } }) });
}

async function sheet(browser: Browser, theme: Theme, vpName: string, frames: Frame[], cols: number, cellW: number) {
  const ctx = await browser.newContext({ viewport: { width: cols * (cellW + 16) + 16, height: 600 } });
  const p = await ctx.newPage();
  const cells = frames
    .map((f) => `<figure><figcaption>${f.label}</figcaption><img src="data:image/png;base64,${f.buf.toString('base64')}" width="${cellW}"></figure>`)
    .join('');
  await p.setContent(`<body style="margin:0;padding:16px;background:#888;font:600 14px sans-serif;color:#fff"><div style="font-size:18px;margin-bottom:8px">#2441 ${theme} @ ${vpName}px</div><div style="display:grid;grid-template-columns:repeat(${cols},${cellW}px);gap:16px">${cells}</div></body>`);
  mkdirSync(SHOTS_DIR!, { recursive: true });
  await p.screenshot({ path: path.join(SHOTS_DIR!, `sheet__${theme}__${vpName}.png`), fullPage: true });
  await ctx.close();
}

test.describe('Portfolio actions evidence (#2441)', () => {
  test('contact sheets: 4 themes x 1440 / 390 / 360', async ({ browser }) => {
    test.skip(!SHOTS_DIR, 'set E2E_SHOTS_DIR to capture');
    test.setTimeout(900_000);
    // a fresh project per frame set: the toast frames really stop a session
    const prepare = async () => {
      const s = await seed('evidence', 5, 2);
      const [idle, running, paused, errored, unread] = s.act;
      const [stopped1, stopped2] = s.stop;
      const g = await api.post(`/api/projects/${s.projectId}/kanban-groups`, { data: { name: 'Review' } });
      const groups = (await g.json()).project?.kanban_groups ?? [];
      const gid = groups[groups.length - 1]?.group_id;
      if (gid) await api.put(`/api/projects/${s.projectId}/sessions/${idle}/kanban-group`, { data: { group_id: gid } });
      // display states the mock SDK cannot produce in a stable way (and a stopped snapshot for Resume)
      const rewrite = async (p: Page) => {
        await p.route('**/api/sessions', async (route) => {
          if (route.request().method() !== 'GET') return route.continue();
          const res = await route.fetch();
          const body = await res.json();
          body.sessions = body.sessions.map((x: any) => {
            if (x.session_id === running) return { ...x, state: 'active', is_processing: true };
            if (x.session_id === paused) return { ...x, state: 'paused' };
            if (x.session_id === errored) return { ...x, state: 'error' };
            if (x.session_id === unread) return { ...x, state: 'active', is_processing: false, last_completion_at: iso(H), last_viewed_at: iso(5 * H), finished_turn_count: 2, read_up_to: 1 };
            return x;
          });
          await route.fulfill({ response: res, json: body });
        });
        await p.route(`**/api/legions/${s.projectId}/fleet-snapshot`, (route) => route.fulfill({
          json: { stopped_session_ids: [stopped1, stopped2], processing_session_ids: [] },
        }));
      };
      return { s, idle, running, paused, errored, unread, stopped1, rewrite };
    };
    for (const theme of THEMES) {
      for (const vp of VIEWPORTS) {
        const phone = vp.size.width < 768;
        const clipH = vp.size.height; // the whole viewport: the confirmation bar and the toasts sit at the bottom
        const frames: Frame[] = [];
        const { s, idle, running, paused, errored, unread, stopped1, rewrite } = await prepare();
        const { context, page } = await open(browser, theme, vp.size, `/portfolio?project=${s.projectId}`, { rewrite });
        await expect(sess(page, errored)).toHaveAttribute('data-status', 'error', { timeout: 20_000 });
        for (const [id, label] of [[stopped1, 'stopped'], [errored, 'error'], [paused, 'paused'], [running, 'processing'], [idle, 'idle'], [unread, 'unread idle']] as const) {
          await menuBtn(sess(page, id)).click();
          await frame(page, theme, `row menu: ${label}`, frames, clipH, 'Edit session');
          await page.keyboard.press('Escape');
        }
        await menuBtn(projRow(page, s.projectId)).click();
        await frame(page, theme, 'project menu', frames, clipH, 'Stop all');
        await item(page, 'stop-all').click();
        await frame(page, theme, 'stop confirm (mid-turn)', frames, clipH, /mid-turn will be interrupted/);
        await page.getByTestId('portfolio-confirm-cancel').click();
        await menuBtn(projRow(page, s.projectId)).click();
        await item(page, 'resume').click();
        await frame(page, theme, 'resume confirm + batch inputs', frames, clipH, 'in batches of');
        await page.getByTestId('portfolio-confirm-field-batchSize').fill('0');
        await frame(page, theme, 'resume: invalid batch size', frames, clipH, /Batch size/);
        await page.getByTestId('portfolio-confirm-cancel').click();
        await openPanel(page);
        await page.getByTestId('portfolio-options-actions').scrollIntoViewIfNeeded();
        await frame(page, theme, 'options: Actions', frames, clipH, 'Actions');
        await page.keyboard.press('Escape');

        // toasts: a success (auto-dismissing) and a persistent failure
        await menuBtn(sess(page, idle)).click();
        await item(page, 'stop').click();
        await expect(page.locator('.pf-toast-text', { hasText: /^Stopped/ })).toBeVisible();
        await frame(page, theme, 'toast: success', frames, clipH, /Stopped/);
        await page.route(`**/api/sessions/${running}/terminate`, (route) => route.fulfill({ status: 500, json: { detail: 'boom' } }));
        await menuBtn(sess(page, running)).click();
        await item(page, 'stop').click();
        await frame(page, theme, 'toast: failure persists', frames, clipH, /Could not stop/);

        // custom group menu
        await openPanel(page);
        await page.locator('label.pf-opt-radio', { hasText: 'Custom group' }).click();
        await page.keyboard.press('Escape');
        const group = page.locator('[data-testid=portfolio-group-row][data-group-kind=custom]').first();
        await menuBtn(group).click();
        await frame(page, theme, 'custom group menu', frames, clipH, /Rename group/);
        await page.keyboard.press('Escape');

        // edit page: timing note (stopped, active)
        await page.goto(`/#/settings/session/${idle}/general`);
        await frame(page, theme, 'edit page note (stopped)', frames, clipH, /apply at the next start/);
        await page.goto(`/#/settings/session/${unread}/general`);
        await frame(page, theme, 'edit page note (active)', frames, clipH, /apply to the running session now/);
        await context.close();

        await sheet(browser, theme, vp.name, frames, phone ? 6 : 3, phone ? vp.size.width : 640);
      }
    }
  });
});
