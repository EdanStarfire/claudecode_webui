import { test, expect, type Page } from '@playwright/test';
import { getApi, createProject, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, measureContrast, failures, formatReport, type Theme, type ContrastRow } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';

/**
 * Issue #2639 (At a Glance AG11): the digest strip across 4 themes x 1440 / 860 / 390 / 360 in four states
 * (populated, zero, partial data, request failed). The real Frontend + Backend serve the page; `/api/digest` is
 * route-mocked so every state is reachable. With E2E_SHOTS_DIR set, one contact sheet per state is written.
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [
  { name: '1440', size: { width: 1440, height: 900 } },
  { name: '860', size: { width: 860, height: 900 } },
  { name: '390', size: { width: 390, height: 844 } },
  { name: '360', size: { width: 360, height: 740 } },
];

const base = { schema_version: 1, generated_at: 0, window_seconds: 86400, since: 0 };
const STATES: Record<string, { digest?: object; fail?: boolean }> = {
  populated: {
    digest: { ...base, turns_to_review: 14, turns_to_review_complete: true, sessions_waited: 3, errors: 1, followups_due: 2, new_asks: 5, spend: { usd: 12.4, turns: 80, turns_without_cost: 0 } },
  },
  zero: {
    digest: { ...base, turns_to_review: 0, turns_to_review_complete: true, sessions_waited: 0, errors: 0, followups_due: 0, new_asks: 0, spend: { usd: 0, turns: 0, turns_without_cost: 0 } },
  },
  partial: {
    digest: { ...base, turns_to_review: 4, turns_to_review_complete: false, sessions_waited: 1, errors: 0, followups_due: 0, new_asks: 0, spend: { usd: 3.1, turns: 12, turns_without_cost: 4 } },
  },
  'no-cost': {
    digest: { ...base, turns_to_review: 1, turns_to_review_complete: true, sessions_waited: 0, errors: 0, followups_due: 0, new_asks: 0, spend: { usd: null, turns: 3, turns_without_cost: 3 } },
  },
  failed: { fail: true },
};

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  await createProject(api, 'Alpha Project');
});

const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth && document.body.scrollWidth <= document.body.clientWidth);

for (const [state, spec] of Object.entries(STATES)) {
  test(`digest strip: ${state}`, async ({ browser }) => {
    test.setTimeout(300_000);
    const frames: Frame[] = [];
    const rows: ContrastRow[] = [];
    for (const theme of THEMES) {
      for (const vp of VIEWPORTS) {
        const context = await browser.newContext({ viewport: vp.size });
        await applyThemeOnLoad(context, theme as Theme);
        const page = await context.newPage();
        const errors: string[] = [];
        page.on('pageerror', (e) => errors.push(String(e)));
        await page.route('**/api/digest', (route) => (spec.fail ? route.fulfill({ status: 500, json: { detail: 'boom' } }) : route.fulfill({ json: spec.digest })));
        await page.goto('/#/at-a-glance');
        const strip = page.getByTestId('aag-digest');
        await expect(strip).toBeVisible({ timeout: 20_000 });
        if (spec.fail) await expect(page.getByTestId('aag-digest-unavailable')).toBeVisible();
        else await expect(page.getByTestId('aag-digest-turns')).toBeVisible();
        expect(await noHScroll(page), `${state} ${theme} ${vp.name}: horizontal scroll`).toBe(true);
        const box = (await strip.boundingBox())!;
        expect(box.x + box.width).toBeLessThanOrEqual(vp.size.width);
        const targets = spec.fail
          ? [{ name: 'note', selector: '[data-testid=aag-digest-unavailable]' }]
          : [{ name: 'number', selector: '.aag-digest-num' }, { name: 'label', selector: '.aag-digest-label' }, { name: 'title', selector: '.aag-digest-title' }];
        if (state === 'partial') targets.push({ name: 'incomplete note', selector: '[data-testid=aag-digest-incomplete]' });
        rows.push(...(await measureContrast(page, `${theme} ${vp.name}`, targets)));
        await frame(page, theme as Theme, `${theme} ${vp.name}`, frames, 340);
        expect(errors).toEqual([]);
        await context.close();
      }
    }
    expect(failures(rows), formatReport(rows, `Digest strip contrast (${state})`)).toEqual([]);
    if (SHOTS_DIR) await sheet(browser, SHOTS_DIR, `digest-${state}`, `At a Glance digest strip: ${state}`, frames, 4);
  });
}

test('digest strip: the real endpoint answers and the strip shows its numbers', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const seen: string[] = [];
  page.on('response', (r) => { if (r.url().includes('/api/digest')) seen.push(String(r.status())); });
  await page.goto('/#/at-a-glance');
  await expect(page.getByTestId('aag-digest-turns')).toBeVisible({ timeout: 20_000 });
  expect(seen).toContain('200');
  await context.close();
});
