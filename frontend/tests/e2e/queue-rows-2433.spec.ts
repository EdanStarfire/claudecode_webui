import { test, expect, type Page } from '@playwright/test';
import { getApi, seedSessionFromFixture } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';
import { sheet, type Frame } from './helpers/contactSheet';

/**
 * Issue #2433: every Queued Messages row identifies its item (sender, comm type, summary / body
 * preview / fallback, attachment count) in all themes and on a phone.
 *
 * The queue listing is served by a route override (the mock backend cannot receive minion comms);
 * the real payload shape is covered by backend/tests/test_pending_store.py.
 * Optional environment: E2E_SHOTS_DIR writes the contact sheets (4 themes x 1440 / 390).
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;

const NOW = Date.now() / 1000;
const base = {
  session_id: 's', status: 'pending', position: 0, created_at: NOW - 120, sent_at: null, error: null,
  reset_session: false, inject_timestamp: true, summary: '', comm_type: 'system',
  from_minion_name: null, from_user: false, sender_type: null, attachments_count: 0, attachments: [],
  metadata: {},
};
const ITEMS = [
  { ...base, queue_id: 'q-summary-att', content: '', summary: 'sensitive-dark 360 10 phone header', comm_type: 'info', from_minion_name: 'Builder-2428', sender_type: 'minion', attachments_count: 1, attachments: [{ name: 'header-360.png', size: 1, mime_type: 'image/png' }] },
  { ...base, queue_id: 'q-body', content: 'Please **review** the <b>PR</b> for the queue rows', comm_type: 'task', from_minion_name: 'Overseer-with-a-very-long-name', sender_type: 'minion' },
  { ...base, queue_id: 'q-nothing', content: '', comm_type: 'report', from_minion_name: 'Builder-FE1', sender_type: 'minion' },
  { ...base, queue_id: 'q-sched', content: 'run the nightly checks', from_user: true, sender_type: 'schedule', metadata: { schedule_name: 'Nightly checks' } },
  { ...base, queue_id: 'q-slack', content: 'deploy the staging build', from_user: true, sender_type: 'user', metadata: { relay_inbound: { kind: 'instruction' } } },
  { ...base, queue_id: 'q-manual', content: 'a plain queued user message', from_user: true, sender_type: 'user' },
  { ...base, queue_id: 'q-sent', status: 'sent', sent_at: NOW - 30, content: '', summary: 'delivered screenshot report', comm_type: 'info', from_minion_name: 'Builder-2428', sender_type: 'minion', attachments_count: 12 },
];

async function setup(page: Page, sessionId: string) {
  await page.route(`**/api/sessions/${sessionId}/queue?*`, (route) =>
    route.fulfill({ json: { items: ITEMS.map((i) => ({ ...i, session_id: sessionId })), total: ITEMS.length, pending_count: 6, paused: false, has_more: false } }));
  await page.addInitScript(() => {
    localStorage.setItem('webui-sidebar-panels', JSON.stringify({
      links: { expanded: false, weight: 1 }, tasks: { expanded: false, weight: 1 }, resources: { expanded: false, weight: 1 },
      queue: { expanded: true, weight: 1 },
    }));
  });
  await page.goto(`/#/session/${sessionId}`);
  const toggle = page.getByLabel('Toggle right panel');
  await expect(toggle).toBeVisible({ timeout: 20_000 });
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await expect(page.locator('.queue-item').first()).toBeVisible();
  // the phone overlay slides in; wait until it has settled inside the viewport
  const vw = page.viewportSize()!.width;
  await expect.poll(async () => { const b = await page.locator('#right-sidebar').boundingBox(); return b ? Math.round(b.x + b.width) : 9999; }).toBeLessThanOrEqual(vw);
}

let sessionId: string;
test.beforeAll(async () => {
  sessionId = (await seedSessionFromFixture(await getApi(), 'single_turn')).sessionId;
});

test('rows identify their item and are never blank', async ({ page }) => {
  await setup(page, sessionId);
  const rows = page.locator('.queue-item');
  await expect(rows).toHaveCount(6); // pending only; history hidden
  for (let i = 0; i < 6; i++) expect((await rows.nth(i).locator('.item-label').innerText()).trim()).not.toBe('');

  const t1 = rows.nth(0);
  await expect(t1.locator('.item-sender')).toHaveText('Builder-2428');
  await expect(t1.locator('.item-type')).toHaveText('Info');
  await expect(t1.locator('.item-label')).toHaveText('sensitive-dark 360 10 phone header');
  await expect(t1.locator('.item-attachments')).toContainText('1');
  await expect(t1.locator('.item-content')).toHaveAttribute('title', /header-360\.png/);

  await expect(rows.nth(1).locator('.item-label')).toHaveText('Please review the PR for the queue rows');
  await expect(rows.nth(2).locator('.item-label')).toHaveText('Report from Builder-FE1');
  await expect(rows.nth(3).locator('.item-label')).toHaveText('Nightly checks');
  await expect(rows.nth(4).locator('.item-label')).toHaveText('Slack: deploy the staging build');
  await expect(rows.nth(5).locator('.item-label')).toHaveText('a plain queued user message');
  await expect(rows.nth(5).locator('.item-sender')).toHaveCount(0);

  await page.locator('.history-toggle').click();
  const sent = rows.nth(6);
  await expect(sent.locator('.item-label')).toHaveText('delivered screenshot report');
  await expect(sent.locator('.item-attachments')).toContainText('12');
});

test('narrow layout keeps the description to one truncated line without overlapping the timestamp and cancel button', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await setup(page, sessionId);
  const rows = page.locator('.queue-item');
  const n = await rows.count();
  for (let i = 0; i < n; i++) {
    const row = rows.nth(i);
    const box = await row.boundingBox();
    expect(box!.height).toBeLessThan((await row.locator('.item-meta').count()) ? 60 : 40);
    const content = (await row.locator('.item-content').boundingBox())!;
    const ts = (await row.locator('.item-timestamp').boundingBox())!;
    const inside = ts.x >= content.x && ts.x + ts.width <= content.x + content.width + 0.5;
    // comm rows carry the timestamp on their second line; other rows keep it beside the text
    expect(inside || content.x + content.width <= ts.x + 0.5).toBe(true);
    const sender = row.locator('.item-sender');
    if (await sender.count() && (await sender.innerText()).startsWith('Builder-')) {
      expect(await sender.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
    }
    const cancel = row.locator('button[title="Cancel"]');
    if (await cancel.count()) {
      const c = (await cancel.boundingBox())!;
      expect(content.x + content.width).toBeLessThanOrEqual(c.x + 0.5);
      expect(ts.x + ts.width).toBeLessThanOrEqual(c.x + 0.5);
      expect(c.x + c.width).toBeLessThanOrEqual(360);
    }
  }
});

test('contact sheets: five row kinds in four themes at 1440 and 390', async ({ browser }) => {
  test.skip(!SHOTS_DIR, 'E2E_SHOTS_DIR not set');
  test.setTimeout(120_000);
  for (const [name, vp] of [['1440', { width: 1440, height: 900 }], ['390', { width: 390, height: 844 }]] as const) {
    const frames: Frame[] = [];
    for (const theme of THEMES as readonly Theme[]) {
      const context = await browser.newContext({ viewport: vp });
      await applyThemeOnLoad(context, theme);
      const page = await context.newPage();
      await setup(page, sessionId);
      await page.locator('.history-toggle').click();
      const panel = page.locator('#right-sidebar');
      const buf = await panel.screenshot();
      frames.push({ label: theme, w: Math.min(vp.width, 380), buf });
      await context.close();
    }
    await sheet(browser, SHOTS_DIR!, `queue-rows-${name}`, `#2433 Queued Messages ${name}px`, frames, 4);
  }
});
