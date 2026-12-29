import { test, expect, type Page } from '@playwright/test';
import { THEMES, applyThemeOnLoad } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';

/**
 * Issue #2660: deleted sessions keep their archived name in Analytics and Audit, with a "deleted"
 * tag; a deleted session without an archive keeps "(deleted)". The Backend responses are
 * route-mocked (the archive lookup itself is covered by backend tests). With E2E_SHOTS_DIR set,
 * contact sheets (4 themes x 1440 / 390 / 360) are written for the Analytics table and the Audit view.
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [
  { name: '1440', size: { width: 1440, height: 900 } },
  { name: '390', size: { width: 390, height: 844 } },
  { name: '360', size: { width: 360, height: 740 } },
];

const now = Math.floor(Date.now() / 1000);
const usage = (id: string, name: string, cost: number, extra: Record<string, unknown> = {}) => ({
  session_id: id, session_name: name, model: 'claude-sonnet-4-6', rates_known: true, turn_count: 12,
  input_tokens: 120000, output_tokens: 30000, cache_write_tokens: 5000, cache_read_tokens: 400000,
  estimated_cost_usd: cost, last_active: now - 3600, is_minion: false, parent_session_id: null, ...extra,
});
const ROWS = [
  usage('d1', 'Builder-AG11', 9.42, { deleted: true, is_minion: true, parent_session_id: 'p' }),
  usage('l1', 'WebUI-Agent', 4.1),
  usage('d2', 'Planner-Names', 2.2, { deleted: true, is_minion: true, parent_session_id: 'p' }),
  usage('d3', '(deleted)', 0.8, { deleted: true }),
];
const TOTALS = {
  input_tokens: 480000, output_tokens: 120000, cache_write_tokens: 20000, cache_read_tokens: 1600000,
  estimated_cost_usd: 16.52, session_count: 4,
  top_session: { session_id: 'd1', session_name: 'Builder-AG11', deleted: true, estimated_cost_usd: 9.42 },
};
const turn = (id: string, name: string, deleted: boolean) => ({
  turn_id: `${id}:1`, session_id: id, session_name: name, session_deleted: deleted, project_id: 'p',
  started_at: now - 600, ended_at: now - 500, in_progress: false, event_count: 9, tool_count: 4,
  error_count: 0, denial_count: 0, permission_count: 1, status: 'completed', sparkline: ['tool', 'tool'],
});
const event = (n: number, id: string, name: string | null, deleted: boolean, type = 'tool_call') => ({
  id: n, timestamp: now - 300 - n, source_ts: null, session_id: id, project_id: 'p', legion_id: null,
  turn_id: null, event_type: type, tool_name: 'Edit', status: type === 'lifecycle' ? 'terminated' : 'error',
  summary: 'src/app.py', message_id: null, extra: null, session_name: name, session_deleted: deleted,
});
const AUDIT = {
  turns: [turn('d1', 'Builder-AG11', true), turn('l1', 'WebUI-Agent', false)],
  standalones: [event(1, 'd2', 'Planner-Names', true, 'lifecycle')],
  next_cursor: null,
};
const EVENTS = { events: [event(2, 'd1', 'Builder-AG11', true), event(3, 'l1', 'WebUI-Agent', false)], next_cursor: null };

async function mock(page: Page) {
  await page.route('**/api/analytics/usage**', async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('group_by') === 'session') {
      return route.fulfill({ json: { group_by: 'session', since: 0, until: now, rows: ROWS, totals: TOTALS } });
    }
    return route.fulfill({ json: { group_by: 'hour', since: 0, until: now, buckets: [], totals: TOTALS } });
  });
  await page.route('**/api/audit/turns**', (r) => r.fulfill({ json: AUDIT }));
  await page.route('**/api/audit/events**', (r) => r.fulfill({ json: EVENTS }));
  await page.route('**/api/poll/audit**', async (r) => { await new Promise((res) => setTimeout(res, 20_000)); await r.fulfill({ json: { events: [] } }).catch(() => {}); });
}

test('deleted sessions show archived names with a deleted tag (4 themes x 3 widths)', async ({ browser }) => {
  test.setTimeout(240_000);
  const analytics: Frame[] = [];
  const auditTurns: Frame[] = [];
  const auditStream: Frame[] = [];
  for (const theme of THEMES) {
    for (const vp of VIEWPORTS) {
      const context = await browser.newContext({ viewport: vp.size });
      await applyThemeOnLoad(context, theme);
      const page = await context.newPage();
      await mock(page);

      await page.goto('/#/analytics');
      const table = page.locator('.analytics-table');
      await expect(table.getByText('Builder-AG11')).toBeVisible({ timeout: 20_000 });
      await expect(table.locator('.deleted-tag')).toHaveCount(2);
      await expect(table.getByText('(deleted)')).toHaveCount(1);
      await expect(page.locator('.top-name .deleted-tag')).toHaveCount(1);
      await frame(page, theme, `Analytics ${theme} ${vp.name}`, analytics);
      await page.evaluate(() => document.querySelector('.analytics-table')?.scrollIntoView({ block: 'start' }));
      await frame(page, theme, `Analytics table ${theme} ${vp.name}`, analytics);

      await page.goto('/#/audit');
      await expect(page.locator('.turn-card').first()).toBeVisible({ timeout: 20_000 });
      await expect(page.locator('.turn-card', { hasText: 'Builder-AG11' }).locator('.deleted-tag')).toHaveCount(1);
      await expect(page.locator('.turn-card', { hasText: 'WebUI-Agent' }).locator('.deleted-tag')).toHaveCount(0);
      await expect(page.locator('.lifecycle-row', { hasText: 'Planner-Names' }).locator('.deleted-tag')).toHaveCount(1);
      await frame(page, theme, `Audit turns ${theme} ${vp.name}`, auditTurns);

      await page.getByRole('button', { name: 'Stream' }).click();
      await expect(page.getByText('Builder-AG11').first()).toBeVisible();
      await expect(page.locator('.deleted-tag').first()).toBeVisible();
      await frame(page, theme, `Audit stream ${theme} ${vp.name}`, auditStream);

      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
      await context.close();
    }
  }
  if (SHOTS_DIR) {
    await sheet(browser, SHOTS_DIR, 'analytics-deleted-names', 'Analytics: archived names for deleted sessions', analytics, 3);
    await sheet(browser, SHOTS_DIR, 'audit-turns-deleted-names', 'Audit (turns): archived names for deleted sessions', auditTurns, 3);
    await sheet(browser, SHOTS_DIR, 'audit-stream-deleted-names', 'Audit (stream): archived names for deleted sessions', auditStream, 3);
  }
});
