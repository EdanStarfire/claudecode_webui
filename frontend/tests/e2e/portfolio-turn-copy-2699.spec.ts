import { test, expect, type Browser, type Page } from '@playwright/test';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';
import { SCENARIOS } from './helpers/turnsFixture';
import { serveTurns } from './helpers/turnsFixture';

/**
 * Issue #2699: copy buttons of the turn panel (starting message, agent message).
 * The clipboard is replaced in the page (records writes, can refuse) so the copied text is asserted exactly.
 *   E2E_SHOTS_DIR  one contact sheet per theme and width: check mark, error, over-limit note, running turn
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [
  { name: '1440', size: { width: 1440, height: 900 } },
  { name: '390', size: { width: 390, height: 844 } },
  { name: '360', size: { width: 360, height: 740 } },
];
const THEME_SET: readonly Theme[] = SHOTS_DIR ? THEMES : ['light'];
const VP_SET = SHOTS_DIR ? VIEWPORTS : [VIEWPORTS[2]];
const ids: Record<string, string> = {};
const idToName: Record<string, string> = {};
const NAMES = ['docs-rewrite', 'migration-run', 'no-text'];

async function open(browser: Browser, theme: Theme, viewport: { width: number; height: number }) {
  const context = await browser.newContext({ viewport, hasTouch: viewport.width < 600 });
  await applyThemeOnLoad(context, theme);
  await context.addInitScript(() => {
    (window as any).__clip = [];
    (window as any).__deny = false;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t: string) => { if ((window as any).__deny) throw new Error('denied'); (window as any).__clip.push(t); } } });
  });
  const page = await context.newPage();
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any) => (SCENARIOS[s.name] ? { ...s, last_viewed_at: new Date().toISOString() } : s));
    await route.fulfill({ response: res, json: body });
  });
  await page.route('**/api/sessions/*/turns*', async (route) => {
    const url = new URL(route.request().url());
    const sc = SCENARIOS[idToName[url.pathname.split('/')[3]]];
    if (!sc) return route.continue();
    await route.fulfill({ json: serveTurns(sc, url.searchParams) });
  });
  await page.goto('/#/portfolio');
  await expect(page.locator('[data-testid=portfolio-session-row]')).toHaveCount(NAMES.length, { timeout: 20_000 });
  return { context, page };
}
const panel = (p: Page) => p.getByTestId('turn-panel');
async function openPanel(page: Page, name: string, turn?: number) {
  await page.evaluate((h) => { location.hash = h; }, `/portfolio?panel=${ids[name]}${turn ? `&turn=${turn}` : ''}`);
  await expect(panel(page)).toBeVisible();
  await expect(panel(page)).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
  await page.waitForTimeout(250);
}
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
const clip = (p: Page) => p.evaluate(() => (window as any).__clip as string[]);

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  const pid = await createProject(api, 'Alpha Project');
  for (const n of NAMES) { ids[n] = await createSession(api, pid, n); idToName[ids[n]] = n; }
});

for (const theme of THEME_SET) {
  for (const vp of VP_SET) {
    test(`turn panel copy buttons: ${theme} ${vp.name}`, async ({ browser }) => {
      test.setTimeout(240_000);
      const { context, page } = await open(browser, theme, vp.size);
      const frames: Frame[] = [];
      await openPanel(page, 'docs-rewrite');
      const startBtn = page.getByRole('button', { name: 'Copy starting message' });
      const finalBtn = page.getByRole('button', { name: 'Copy final message' });
      await expect(startBtn).toBeVisible();
      await expect(page.getByTestId('turn-start-more')).toHaveText('Show more');
      const url = page.url();
      const scroll = await page.getByTestId('turn-body').evaluate((e) => e.scrollTop);
      await startBtn.click();
      expect((await clip(page)).at(-1)).toBe(SCENARIOS['docs-rewrite'].turns[7].starting_message.text);
      await expect(page.getByTestId('turn-start-more')).toHaveText('Show more'); // not expanded
      expect(page.url()).toBe(url);
      expect(await page.getByTestId('turn-body').evaluate((e) => e.scrollTop)).toBe(scroll);
      await expect(startBtn).toBeFocused();
      await frame(page, theme, 'starting message copied (check mark, collapsed)', frames);
      // a click on the other button while the first still shows its check
      await finalBtn.click();
      expect((await clip(page)).at(-1)).toBe(SCENARIOS['docs-rewrite'].turns[7].final_message.text);
      await frame(page, theme, 'final message copied', frames);
      if (vp.size.width < 600) {
        const b = (await finalBtn.boundingBox())!;
        const box = await finalBtn.evaluate((e) => { const s = getComputedStyle(e, '::before'); return [s.width, s.height]; });
        expect(b.width).toBeGreaterThanOrEqual(28);
        expect(box).toEqual(['44px', '44px']);
      }
      // refused
      await page.waitForTimeout(2200);
      await page.evaluate(() => { (window as any).__deny = true; });
      const before = await finalBtn.evaluate((e) => e.closest('section')!.getBoundingClientRect().height);
      await finalBtn.click();
      await expect(page.getByTestId('copy-icon-note').first()).toContainText('Could not copy');
      expect(await finalBtn.evaluate((e) => e.closest('section')!.getBoundingClientRect().height)).toBe(before);
      await frame(page, theme, 'copy refused (error at the button)', frames);
      await page.evaluate(() => { (window as any).__deny = false; });
      await expect(page.getByTestId('copy-icon-note')).toHaveCount(0, { timeout: 7000 });
      // over the limit
      const fm = SCENARIOS['docs-rewrite'].turns[7].final_message;
      SCENARIOS['docs-rewrite'].turns[7].final_message = { ...fm, truncated: true, total_chars: 90_000 };
      try {
        await openPanel(page, 'migration-run');
        await openPanel(page, 'docs-rewrite');
        await finalBtn.click();
        await expect(page.getByTestId('copy-icon-live').nth(1)).toHaveText('Copied. Not the full message.');
        await frame(page, theme, 'over the limit: not the full message', frames);
      } finally { SCENARIOS['docs-rewrite'].turns[7].final_message = fm; }
      // running turn: latest message
      await openPanel(page, 'migration-run');
      await page.getByRole('button', { name: 'Copy latest message' }).click();
      expect((await clip(page)).at(-1)).toContain((SCENARIOS['migration-run'].turns[SCENARIOS['migration-run'].latest].final_message.text as string).slice(0, 30));
      await frame(page, theme, 'running turn: latest message copied', frames);
      // no text, no button
      await openPanel(page, 'no-text');
      await expect(page.getByRole('button', { name: /^Copy (final|latest) message$/ })).toHaveCount(0);
      expect(await noHScroll(page)).toBe(true);
      if (SHOTS_DIR) await sheet(browser, SHOTS_DIR, `copy-buttons__${theme}__${vp.name}`, `Turn panel copy buttons: ${theme} ${vp.name}`, frames, vp.size.width <= 600 ? 3 : 2);
      await context.close();
    });
  }
}
