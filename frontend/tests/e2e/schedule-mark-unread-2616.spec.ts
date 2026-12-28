import { test, expect, type Page } from '@playwright/test';
import { getApi, createProject, createSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';

/**
 * Issue #2616: per-schedule "Mark session unread when a scheduled run finishes" (default off).
 * Real Backend (mock SDK): create form (default off, tick it), saved through REST, edit form, list chip.
 *   E2E_SHOTS_DIR  write one contact sheet per viewport (4 themes x create / edit / list)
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
let sessionId = '';
test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  projectId = await createProject(api, 'Alpha Project');
  sessionId = await createSession(api, projectId, 'single_turn');
});

const toggle = (p: Page, id = 'schedule-mark-unread') => p.getByTestId(id);
async function reveal(page: Page, id: string) {
  await toggle(page, id).scrollIntoViewIfNeeded();
  await page.waitForTimeout(150);
}
const schedules = async () => (await (await (await getApi()).get(`/api/legions/${projectId}/schedules`)).json()).schedules as Array<any>;

for (const vp of VP_SET) {
  test(`schedule unread setting: create, edit, list ${vp.name}`, async ({ browser }) => {
    test.setTimeout(240_000);
    const frames: Frame[] = [];
    for (const theme of THEME_SET) {
      const api = await getApi();
      for (const s of await schedules()) await api.delete(`/api/legions/${projectId}/schedules/${s.schedule_id}`);
      const context = await browser.newContext({ viewport: vp.size });
      await applyThemeOnLoad(context, theme);
      const page = await context.newPage();

      // create: default off, then tick it
      await page.goto(`/#/settings/schedule/__new__/general?legion_id=${projectId}&minion_id=${sessionId}`);
      await page.getByPlaceholder(/name/i).first().fill(`Hourly check ${theme}`).catch(() => {});
      await expect(toggle(page)).toBeVisible({ timeout: 20_000 });
      await expect(toggle(page)).not.toBeChecked();
      await reveal(page, 'schedule-mark-unread');
      await frame(page, theme, `${theme} ${vp.name} create (default off)`, frames);
      await toggle(page).check();
      await frame(page, theme, `${theme} ${vp.name} create (on)`, frames);
      await context.close();

      // a schedule created through REST with the setting on and one with it left off
      const mk = (name: string, extra: object) => api.post(`/api/legions/${projectId}/schedules`, {
        data: { minion_id: sessionId, name, cron_expression: '0 * * * *', prompt: 'Check the build', repeat_count: null, ...extra },
      });
      const off = await (await mk(`Quiet check ${theme}`, {})).json();
      const on = await (await mk(`Marks unread ${theme}`, { mark_unread: true })).json();
      expect(off.schedule.mark_unread).toBe(false);
      expect(on.schedule.mark_unread).toBe(true);

      const ctx2 = await browser.newContext({ viewport: vp.size });
      await applyThemeOnLoad(ctx2, theme);
      const p2 = await ctx2.newPage();
      await p2.goto(`/#/settings/schedule/${on.schedule.schedule_id}/general`);
      await expect(toggle(p2, 'schedule-mark-unread-edit')).toBeChecked({ timeout: 20_000 });
      await reveal(p2, 'schedule-mark-unread-edit');
      await frame(p2, theme, `${theme} ${vp.name} edit (on)`, frames);
      await p2.goto('/#/settings/library/schedules');
      await expect(p2.getByTestId('schedule-unread-chip')).toHaveCount(1, { timeout: 20_000 });
      await frame(p2, theme, `${theme} ${vp.name} list (chip on the one that marks unread)`, frames);
      await ctx2.close();
    }
    if (SHOTS_DIR) await sheet(browser, SHOTS_DIR, `schedule-unread-2616__${vp.name}`, `#2616 schedule unread ${vp.name}`, frames, 3);
  });
}
