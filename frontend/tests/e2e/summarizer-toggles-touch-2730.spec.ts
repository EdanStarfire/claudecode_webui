import { test, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getApi } from '../helpers/api';
import { applyThemeOnLoad, currentTheme, type Theme } from './helpers/contrast';

/**
 * Issue #2730: the Summarizer settings switches on a touch device match the Features-page switches (visible box), and the
 * 44 px target is a transparent hit area. Real Backend with the mock SDK; touch is emulated (hasTouch + isMobile).
 *   E2E_SHOTS_DIR  single-state frames: both switches above a Features-page switch (light and dark, on and off)
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const THEME_SET: readonly Theme[] = SHOTS_DIR ? ['light', 'dark'] : ['light'];

async function putSummarizer(patch: Record<string, unknown>) {
  const res = await (await getApi()).put('/api/config', { data: { summarizer: patch } });
  expect(res.ok()).toBe(true);
}

async function open(browser: Browser, theme: Theme, touch: boolean) {
  const context = await browser.newContext(
    touch ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: 1280, height: 800 } },
  );
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await page.goto('/#/settings/summarizer');
  await expect(page.getByTestId('summarizer-enabled')).toBeVisible({ timeout: 20_000 });
  expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(touch);
  return { context, page };
}

const box = async (page: Page, testId: string) => {
  await page.getByTestId(testId).scrollIntoViewIfNeeded(); // the page is longer than a phone screen
  return (await page.getByTestId(testId).boundingBox())!;
};

async function featuresBox(page: Page) {
  await page.goto('/#/settings/features');
  const sw = page.locator('input.form-check-input[type="checkbox"]').first();
  await expect(sw).toBeVisible({ timeout: 15_000 });
  return { sw, box: (await sw.boundingBox())! };
}

for (const theme of THEME_SET) {
  test(`touch: switches match the Features switch, ${theme}`, async ({ browser }) => {
    await putSummarizer({ enabled: false, show_project: false });
    const { context, page } = await open(browser, theme, true);
    const { box: ref } = await featuresBox(page);
    await page.goto('/#/settings/summarizer');
    await expect(page.getByTestId('summarizer-enabled')).toBeVisible();
    for (const id of ['summarizer-enabled', 'summarizer-show']) {
      const b = await box(page, id);
      expect(b.width).toBeGreaterThan(b.height);
      expect(Math.abs(b.width - ref.width)).toBeLessThan(0.5);
      expect(Math.abs(b.height - ref.height)).toBeLessThan(0.5);
    }
    // aligned with the first label line
    const sw = await box(page, 'summarizer-enabled');
    const label = (await page.locator('label[for="sum-enabled"]').boundingBox())!;
    expect(Math.abs(sw.y + sw.height / 2 - (label.y + label.height / 2))).toBeLessThan(4);

    if (SHOTS_DIR) {
      mkdirSync(SHOTS_DIR, { recursive: true });
      const shoot = async (state: string) => {
        await page.goto('/#/settings/summarizer');
        await expect(page.getByTestId('summarizer-enabled')).toBeVisible();
        expect(await currentTheme(page)).toBe(theme);
        await page.getByTestId('summarizer-enabled').scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(SHOTS_DIR, `${theme}__390__summarizer-enabled-${state}.png`) });
        await page.getByTestId('summarizer-show').scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(SHOTS_DIR, `${theme}__390__summarizer-show-${state}.png`) });
        await page.goto('/#/settings/features');
        await expect(page.locator('input.form-check-input[type="checkbox"]').first()).toBeVisible();
        await page.screenshot({ path: path.join(SHOTS_DIR, `${theme}__390__features-${state}.png`) });
      };
      await shoot('off');
      await putSummarizer({ enabled: true, show_project: true });
      await shoot('on');
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await context.close();
  });
}

test('touch: tapping the switch and its label changes each state exactly once', async ({ browser }) => {
  await putSummarizer({ enabled: false, show_project: false });
  const { context, page } = await open(browser, 'light', true);
  const api = await getApi();
  const flags = async () => {
    const s = await (await api.get('/api/summarizer')).json();
    return { enabled: s.enabled, show: s.show_project };
  };
  const changes: string[] = [];
  page.on('request', (r) => { if (r.method() === 'PUT' && r.url().includes('/api/config')) changes.push(r.postData() || ''); });

  const sb = await box(page, 'summarizer-show');
  await page.touchscreen.tap(sb.x + sb.width / 2, sb.y + sb.height / 2);
  await expect.poll(async () => (await flags()).show).toBe(true);
  await expect(page.getByTestId('summarizer-show')).toBeEnabled();
  await page.locator('label[for="sum-show"]').tap();
  await expect.poll(async () => (await flags()).show).toBe(false);
  await expect(page.getByTestId('summarizer-show')).toBeEnabled();
  // the transparent hit area (outside the label text, above the switch row) also toggles once
  const lb = (await page.locator('label[for="sum-show"]').boundingBox())!;
  await page.touchscreen.tap(lb.x + 4, lb.y - 8);
  await expect.poll(async () => (await flags()).show).toBe(true);
  await page.waitForTimeout(500);
  expect(changes).toHaveLength(3);
  expect((await flags()).show).toBe(true);
  await putSummarizer({ enabled: false, show_project: false });
  await context.close();
});

test('desktop: switches keep the Features size', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', false);
  const { box: ref } = await featuresBox(page);
  await page.goto('/#/settings/summarizer');
  await expect(page.getByTestId('summarizer-enabled')).toBeVisible();
  const b = await box(page, 'summarizer-enabled');
  expect(Math.abs(b.width - ref.width)).toBeLessThan(0.5);
  expect(Math.abs(b.height - ref.height)).toBeLessThan(0.5);
  await context.close();
});
