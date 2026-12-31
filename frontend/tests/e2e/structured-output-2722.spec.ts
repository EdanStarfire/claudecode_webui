import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { getApi, createProject } from '../helpers/api';
import { createSession as createSeedSession, writeSession } from '../helpers/compaction-seed';
import { applyThemeOnLoad, type Theme } from './helpers/contrast';
import { frame, sheet, type Frame } from './helpers/contactSheet';

/**
 * Issue #2722: a structured result is readable where turns are read. The seeded history is a tool-free
 * summarizer-style session: no assistant text, a StructuredOutput call and a result record that carries
 * `structured_output`. The real turns API serves the turn panel; the session view shows the call.
 *   E2E_SHOTS_DIR  one contact sheet per theme and width (session view block, turn panel block)
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [
  { name: '1440', size: { width: 1440, height: 900 } },
  { name: '390', size: { width: 390, height: 844 } },
];
const THEME_SET: readonly Theme[] = SHOTS_DIR ? ['light', 'dark'] : ['light'];
const VP_SET = SHOTS_DIR ? VIEWPORTS : [VIEWPORTS[1]];

const OUTPUT = {
  headline: 'Fixed the flaky upload test and re-ran the suite',
  outcome: 'finished',
  changed: ['tests/test_upload.py: wait for the worker before asserting', 'ci.yml: retry the upload job once'],
  asks: [{ what: 'Decide whether to keep the retry', quote: 'Should the CI retry stay?' }],
};
let sessionId = '';

test.beforeAll(async () => {
  const api = await getApi();
  const pid = await createProject(api, 'Structured Output');
  sessionId = await createSeedSession(api, pid, 'summary-job');
  const t = Date.now() / 1000 - 600;
  const base = (ts: number, extra: Record<string, unknown>) => ({ timestamp: ts, session_id: sessionId, message_id: randomUUID(), ...extra });
  await writeSession(sessionId, [
    base(t, { type: 'user', content: 'Summarize this report.', metadata: { tool_uses: [], tool_results: [], session_id: sessionId } }),
    base(t + 1, { type: 'assistant', content: 'Assistant response', metadata: { tool_uses: [{ id: 'so-1', name: 'StructuredOutput', input: OUTPUT }], has_tool_uses: true, session_id: sessionId } }),
    base(t + 2, { type: 'tool_call', tool_use_id: 'so-1', name: 'StructuredOutput', input: OUTPUT, status: 'completed', created_at: t + 2, completed_at: t + 2.1, requires_permission: false, result: 'Structured output provided successfully' }),
    base(t + 3, { type: 'user', content: 'Tool results: 1 results', metadata: { has_tool_results: true, tool_results: [] } }),
    base(t + 4, { type: 'result', content: 'Conversation success', metadata: { subtype: 'success', is_error: false, structured_output: OUTPUT, structured_output_status: 'returned' } }),
  ]);
});

const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

for (const theme of THEME_SET) {
  for (const vp of VP_SET) {
    test(`structured result: ${theme} ${vp.name}`, async ({ browser }) => {
      test.setTimeout(120_000);
      const context = await browser.newContext({ viewport: vp.size, hasTouch: vp.size.width < 600 });
      await applyThemeOnLoad(context, theme);
      const page = await context.newPage();
      const frames: Frame[] = [];

      // turn panel: the stored result stands in for the empty final message
      await page.goto(`/#/portfolio?panel=${sessionId}`);
      const panel = page.getByTestId('turn-panel');
      await expect(panel).toBeVisible({ timeout: 20_000 });
      await expect(panel.getByTestId('structured-output-body')).toContainText(OUTPUT.headline, { timeout: 20_000 });
      await expect(panel.getByText('No message in this turn.')).toHaveCount(0);
      await expect(panel.getByTestId('structured-output-body')).toContainText('Decide whether to keep the retry');
      await page.waitForTimeout(600);
      await frame(page, theme, 'turn panel: structured result in place of the empty final message', frames);
      await panel.getByTestId('structured-output-raw').click();
      expect(JSON.parse((await panel.getByTestId('structured-output-json').textContent())!)).toEqual(OUTPUT);
      await frame(page, theme, 'turn panel: raw JSON', frames);
      expect(await noHScroll(page)).toBe(true);

      // full session view: the StructuredOutput call as labelled fields
      await page.goto(`/#/session/${sessionId}`);
      const node = page.getByText('StructuredOutput').first();
      await expect(node).toBeVisible({ timeout: 20_000 });
      await node.click();
      const block = page.getByTestId('structured-output-body').first();
      await expect(block).toContainText(OUTPUT.headline);
      await expect(block).toContainText('Changed');
      await frame(page, theme, 'session view: StructuredOutput call as fields', frames);
      await page.getByTestId('structured-output-raw').first().click();
      await expect(page.getByTestId('structured-output-json').first()).toContainText('"outcome": "finished"');
      await frame(page, theme, 'session view: raw JSON', frames);
      expect(await noHScroll(page)).toBe(true);

      if (SHOTS_DIR) await sheet(browser, SHOTS_DIR, `structured-output__${theme}__${vp.name}`, `Structured result: ${theme} ${vp.name}`, frames, vp.size.width <= 600 ? 4 : 2);
      await context.close();
    });
  }
}
