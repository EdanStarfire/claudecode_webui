import { test, expect, type Page } from '@playwright/test';
import { getApi, createProject, createSession, startSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';

/**
 * Issue #2613: the turn panel follows the turn started by the owner's own "Send when idle" item.
 * Real Backend with the MOCK SDK, no API rewriting: a stopped session, a real queue item (paused first so the
 * waiting line can be shown), resume -> the session auto-starts, the queue delivers, the panel moves to the new turn.
 *   E2E_SHOTS_DIR  write one contact sheet per viewport (4 themes x waiting / following)
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [
  { name: '1440x900', size: { width: 1440, height: 900 } },
  { name: '390x844', size: { width: 390, height: 844 } },
  { name: '360x740', size: { width: 360, height: 740 } },
];
const VP_SET = SHOTS_DIR ? VIEWPORTS : [VIEWPORTS[0]];
const THEME_SET = SHOTS_DIR ? THEMES : (['light'] as const);

let projectId = '';
test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  projectId = await createProject(api, 'Alpha Project');
});

const panel = (p: Page) => p.getByTestId('turn-panel');
const meta = (p: Page) => p.getByTestId('turn-meta');

for (const vp of VP_SET) {
  test(`follow a queued message on a stopped session: ${vp.name}`, async ({ browser }) => {
    test.setTimeout(240_000);
    const frames: Frame[] = [];
    for (const theme of THEME_SET) {
      const api = await getApi();
      const id = await createSession(api, projectId, 'multi_turn');
      // one real turn first (the reply bar needs history), then stop the session: the owner queues onto a stopped session
      await startSession(api, id);
      await api.post(`/api/sessions/${id}/messages`, { data: { message: 'first turn' } });
      await expect.poll(async () => (await (await api.get(`/api/sessions/${id}/turns?view=headlines`)).json()).latest_turn, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
      await expect.poll(async () => (await (await api.get(`/api/sessions/${id}`)).json()).session?.is_processing ?? false, { timeout: 30_000 }).toBe(false);
      await api.post(`/api/sessions/${id}/terminate`);
      await expect.poll(async () => (await (await api.get(`/api/sessions/${id}`)).json()).session?.state, { timeout: 30_000 }).toBe('terminated');
      const context = await browser.newContext({ viewport: vp.size });
      await applyThemeOnLoad(context, theme);
      const page = await context.newPage();
      await page.goto(`/#/portfolio?panel=${id}`);
      await expect(panel(page)).toBeVisible({ timeout: 20_000 });
      await expect(panel(page)).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
      await api.put(`/api/sessions/${id}/queue/pause`, { data: { paused: true } });
      await page.waitForTimeout(1500); // the queue_update event reaches the queue store
      await page.getByTestId('turn-reply-bar').click();
      await page.getByTestId('turn-reply-input').fill('Then summarise what changed.');
      await page.getByTestId('turn-reply-later').click();
      const waiting = page.getByTestId('turn-reply-waiting');
      await expect(waiting).toContainText('the queue is paused');
      await page.mouse.move(vp.size.width / 2, 120); // a hovered toast does not auto-dismiss
      await expect(page.getByText('the session will be started to deliver it')).toHaveCount(0, { timeout: 30_000 }); // toast dismissed
      await frame(page, theme, `${theme} ${vp.name} waiting (paused)`, frames);
      await api.put(`/api/sessions/${id}/queue/pause`, { data: { paused: false } });
      // the session auto-starts, the queue delivers, the panel moves to the new turn and the wait ends
      await expect(waiting).toHaveCount(0, { timeout: 90_000 });
      await expect(meta(page)).toContainText('Turn 2 of 2', { timeout: 15_000 }); // moved to the queued item's turn
      await expect(page.getByTestId('turn-newer')).not.toHaveAttribute('data-attention', 'true');
      await expect(page.getByTestId('turn-reply-queued')).toHaveCount(0, { timeout: 30_000 }); // the chip counts pending items only
      await frame(page, theme, `${theme} ${vp.name} followed`, frames);
      await context.close();
    }
    if (SHOTS_DIR) await sheet(browser, SHOTS_DIR, `queue-follow-2613__${vp.name}`, `#2613 queued follow ${vp.name}`, frames, vp.size.width > 800 ? 4 : 4);
  });
}
