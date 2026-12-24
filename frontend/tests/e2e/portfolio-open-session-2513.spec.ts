import { test, expect, type Page } from '@playwright/test';
import { getApi, createProject, deleteAllProjects } from '../helpers/api';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { THEMES, applyThemeOnLoad } from './helpers/contrast';
import { seedLongHistory, type LongHistory } from '../helpers/long-history-seed';

/**
 * Issue #2513: "Open session at the start of this turn" must land on the turn's start message, also for the LATEST turn on a
 * cold load. A real Backend (mock SDK) serves a seeded history of long messages through the real turns API and
 * the real ?msg= deep link; nothing is faked in the browser, so the navigation from the panel is the real one.
 *
 * Root cause of the failure: on a cold load the rows above the target are measured after the landing (long messages
 * are far taller than the estimate); the virtualizer's compensation write was clamped to the still short spacer, the
 * view ended at the bottom and sticky-to-bottom kept it there (MessageList.settleLinkedLanding re-aims now).
 */
const TURNS = 14;
let h: LongHistory;

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  h = await seedLongHistory(api, await createProject(api, 'Open Session Project'), 'open-turn', TURNS);
});

const panel = (p: Page) => p.getByTestId('turn-panel');
async function openPanel(page: Page, turn?: number) {
  await page.goto(`/#/portfolio?panel=${h.sessionId}${turn ? `&turn=${turn}` : ''}`);
  await expect(panel(page)).toBeVisible({ timeout: 20_000 });
  await expect(panel(page)).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
  await expect(page.getByTestId('turn-meta')).toContainText(`Turn ${turn ?? TURNS} of ${TURNS}`);
}

/** The "Question N" row sits at the top of the message list (start-aligned) and stays there. */
async function expectLandedOnQuestion(page: Page, n: number) {
  const row = page.locator('.messages-area .virtual-item-row', { hasText: new RegExp(`Question ${n}$`) }).first();
  await expect(row).toBeVisible({ timeout: 20_000 });
  const offset = () => page.evaluate((i) => {
    const area = document.querySelector('.messages-area')!;
    const rows = [...area.querySelectorAll('.virtual-item-row')];
    const el = rows.find((r) => (r.textContent || '').trim().endsWith(`Question ${i}`));
    return el ? Math.round(el.getBoundingClientRect().top - area.getBoundingClientRect().top) : null;
  }, n);
  await expect.poll(offset, { timeout: 20_000 }).toBeLessThanOrEqual(12);
  expect(await offset()).toBeGreaterThanOrEqual(-4);
  await page.waitForTimeout(1500); // late measurements must not move it away again
  const after = await offset();
  expect(after).not.toBeNull();
  expect(Math.abs(after as number)).toBeLessThanOrEqual(12);
}

test('latest turn on a cold load lands on its start message, not at the bottom', async ({ page }) => {
  await openPanel(page);
  await page.getByTestId('turn-open-session').click();
  await expect(page).toHaveURL(new RegExp(`#/session/${h.sessionId}\\?msg=${h.user[TURNS - 1]}`));
  await expectLandedOnQuestion(page, TURNS);
});

test('an older turn outside the loaded window lands on its start message', async ({ page }) => {
  await openPanel(page, 3);
  await page.getByTestId('turn-open-session').click();
  await expectLandedOnQuestion(page, 3);
});

test('reloading the deep-link URL lands again', async ({ page }) => {
  await openPanel(page);
  await page.getByTestId('turn-open-session').click();
  await expectLandedOnQuestion(page, TURNS);
  await page.reload();
  await expectLandedOnQuestion(page, TURNS);
});

test('Back returns to the panel on the same turn with one history step', async ({ page }) => {
  await openPanel(page, 5);
  const panelUrl = page.url();
  await page.getByTestId('turn-open-session').click();
  await expect(page).toHaveURL(/#\/session\//);
  await page.goBack();
  await expect(page).toHaveURL(panelUrl);
  await expect(panel(page)).toBeVisible();
  await expect(page.getByTestId('turn-meta')).toContainText(`Turn 5 of ${TURNS}`);
});

test('the entry points share one label that fits at 360 px', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 360, height: 740 } });
  const page = await context.newPage();
  // #2521: a never-started session now offers "Send when idle" instead of the link; an errored one still shows the link
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((x: any) => (x.session_id === h.sessionId ? { ...x, state: 'error', is_processing: false } : x));
    await route.fulfill({ response: res, json: body });
  });
  await openPanel(page);
  const label = 'Open session at the start of this turn';
  await expect(page.getByTestId('turn-open-session')).toHaveAttribute('aria-label', label);
  await expect(page.getByTestId('turn-open-session')).toHaveAttribute('title', label);
  await page.waitForTimeout(400); // slide-in
  const reply = page.getByTestId('turn-reply-open'); // the session is in error: the reply bar offers the link
  await expect(reply).toHaveText(label);
  const fits = await reply.evaluate((el) => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && el.scrollWidth <= el.clientWidth + 1; });
  expect(fits).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await reply.click();
  await expectLandedOnQuestion(page, TURNS);
  await context.close();
});

test('an unknown message id opens the session normally with the notice', async ({ page }) => {
  await page.goto(`/#/session/${h.sessionId}?msg=no-such-message`);
  await expect(page.getByTestId('history-notice')).toContainText("Couldn't find that message in the history", { timeout: 20_000 });
});

// E2E_SHOTS_DIR=<dir>: evidence frames of the landed latest turn (4 themes x 3 widths) and the notice fallback.
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [{ name: '1440x900', width: 1440, height: 900 }, { name: '390x844', width: 390, height: 844 }, { name: '360x740', width: 360, height: 740 }];
for (const theme of SHOTS_DIR ? THEMES : []) {
  for (const vp of VIEWPORTS) {
    test(`evidence: ${theme} ${vp.name}`, async ({ browser }) => {
      mkdirSync(SHOTS_DIR!, { recursive: true });
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
      await applyThemeOnLoad(context, theme);
      const page = await context.newPage();
      await openPanel(page);
      await page.getByTestId('turn-open-session').click();
      await expectLandedOnQuestion(page, TURNS);
      await page.screenshot({ path: path.join(SHOTS_DIR!, `${theme}__${vp.name}__landed.png`) });
      if (vp.name === '1440x900') {
        await page.goto(`/#/session/${h.sessionId}?msg=no-such-message`);
        await expect(page.getByTestId('history-notice')).toBeVisible({ timeout: 20_000 });
        await page.screenshot({ path: path.join(SHOTS_DIR!, `${theme}__${vp.name}__notice.png`) });
      }
      await context.close();
    });
  }
}
