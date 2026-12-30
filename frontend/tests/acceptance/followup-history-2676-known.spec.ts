import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

/**
 * Follow-up history acceptance pass (issue #2676, H7), the KNOWN data set: report numbers checked by hand for 7, 14 and 30 days.
 * The data set is the fixed one of `KNOWN_RULES` in `backend/tests/followup_history_demo.py` (45 days, recording since 20 days ago), so
 * every number below is the hand count of that table (see the report); `followup_report_oracle.py` recomputes the report from the raw
 * files and compares more than a hundred numbers.
 *
 *   uv run python backend/tests/followup_history_demo.py seed  --data-dir test_data_fh_known --known --since-days 20
 *   uv run python backend/tests/followup_history_demo.py serve --data-dir test_data_fh_known --port 8131 --token T &
 *   uv run python main.py --port 8001 --no-auth --remote-backend-url http://127.0.0.1:8131 --remote-backend-token T --data-dir test_data_fh_known_fe &
 *   cd frontend && FH_DATA=../test_data_fh_known npx playwright test -c playwright.fh.config.ts tests/acceptance/followup-history-2676-known.spec.ts
 */
const DATA = process.env.FH_DATA ?? '../test_data_fh_known';
const URL = process.env.FH_URL ?? 'http://127.0.0.1:8001';

// hand counts of KNOWN_RULES: [new, completed, by owner, by agent, ignored, responses, turns, prompts]
const HAND: Record<number, number[]> = { 7: [17, 12, 9, 3, 2, 7, 17, 3], 14: [31, 21, 16, 5, 5, 14, 35, 5], 30: [63, 42, 32, 10, 10, 30, 75, 10] };
const ASKED_FIRST: Record<number, number> = { 7: 10 / 27, 14: 19 / 54, 30: 40 / 115 };

for (const days of [7, 14, 30]) {
  test(`${days} days: the report equals the hand count, and so do the tiles`, async ({ request, page }) => {
    const rep = await (await request.get(`/api/followups/report?days=${days}`)).json();
    const t = rep.totals;
    const [nw, done, owner, agent, ignored, responses, turns, prompts] = HAND[days];
    expect([t.new, t.completed.total, t.completed.by_owner, t.completed.by_agent, t.ignored, t.followup_responses, t.turns_started, t.prompts_answered])
      .toEqual([nw, done, owner, agent, ignored, responses, turns, prompts]);
    expect(t.agent_asked_first).toBeCloseTo(ASKED_FIRST[days], 12);
    expect(t.median_close_seconds).toBe(18000); // every A and B closes 5 h after its creation; E1 (27 h) and E2 (4 h) leave the middle value alone
    expect(rep.per_day).toHaveLength(days);
    // per day: A closes every day; B closes on d % 3 == 0; responses 1; turns 2 + d % 2; prompts on d % 3 == 0
    await page.goto(`/#/followups?view=report&days=${days}`);
    await expect(page.getByTestId('fh-tile-new')).toContainText(String(nw), { timeout: 20_000 });
    await expect(page.getByTestId('fh-tile-completed')).toContainText(`${done}`);
    await expect(page.getByTestId('fh-tile-completed')).toContainText(`${owner} by you, ${agent} by agents`);
    await expect(page.getByTestId('fh-tile-responses')).toContainText(String(responses));
    await expect(page.getByTestId('fh-tile-turns')).toContainText(String(turns));
    await expect(page.getByTestId('fh-tile-asked-first')).toContainText(`${Math.round(ASKED_FIRST[days] * 100)}%`);
    await expect(page.getByTestId('fh-tile-median')).toContainText('5 h');
  });
}

test('recording since 20 days ago: the 30-day period says it starts before the data, comparisons exist only where the previous period is covered', async ({ request, page }) => {
  // recording began 20 days ago: 7 days (and its previous 7) are covered; 14 days starts 13 days ago (covered) but its previous period is not;
  // 30 days starts 29 days ago (before the data)
  const r7 = await (await request.get('/api/followups/report?days=7')).json();
  const r14 = await (await request.get('/api/followups/report?days=14')).json();
  const r30 = await (await request.get('/api/followups/report?days=30')).json();
  expect([r7.period.starts_before_data, r14.period.starts_before_data, r30.period.starts_before_data]).toEqual([false, false, true]);
  expect([r7.previous_totals !== null, r14.previous_totals !== null, r30.previous_totals !== null]).toEqual([true, false, false]);
  await page.goto('/#/followups?view=report&days=30');
  await expect(page.getByTestId('fh-before-data')).toContainText('lower bounds', { timeout: 20_000 });
  await expect(page.getByTestId('fh-no-compare')).toBeVisible();
  await page.goto('/#/followups?view=report&days=14');
  await expect(page.getByTestId('fh-tile-new')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('fh-before-data')).toHaveCount(0);
  await expect(page.getByTestId('fh-no-compare')).toBeVisible();
  await page.goto('/#/followups?view=report&days=7');
  await expect(page.getByTestId('fh-compare').first()).toBeVisible({ timeout: 20_000 });
});

test('edge cases: reopened then closed once on the latest close; deleted session included; open without action', async ({ request }) => {
  const rep7 = await (await request.get('/api/followups/report?days=7')).json();
  const acts = await (await request.get('/api/followups/actions?days=14&q=Known%20E&limit=50')).json();
  const byName = Object.fromEntries(acts.followups.map((f: any) => [f.what.replace('Known ', ''), f]));
  // E1: created d=2, closed d=2, reopened d=2, closed again d=1: one completed item, status done, closed on the later day
  expect(byName['E1 reopened'].status).toBe('done');
  expect(byName['E1 reopened'].action_count).toBe(4);
  const closeDay = new Date(byName['E1 reopened'].closed_at).toDateString();
  expect(closeDay).toBe(new Date(Date.now() - 86_400_000).toDateString());
  // E2 on a deleted session keeps its stored names and counts in the totals
  expect(byName['E2 deleted session'].session_deleted).toBe(true);
  expect(byName['E2 deleted session'].session_name).toBeTruthy();
  // E3 (created 40 days ago, open) and the older open B items are open with no action in 7 days: counted, never listed
  const listed = new Set([...rep7.completed_with_actions.items, ...rep7.open_with_actions.items].map((i: any) => i.what));
  expect(listed.has('Known E3 old and open')).toBe(false);
  expect(rep7.open_without_action).toBeGreaterThanOrEqual(1);
  // every item with an action in the period is in exactly one of: completed, still open, ignored
  const total7 = (await (await request.get('/api/followups/actions?days=7&limit=1')).json()).total;
  const ignored7 = (await (await request.get('/api/followups/actions?days=7&status=ignored&limit=1')).json()).total;
  expect(rep7.completed_with_actions.total + rep7.open_with_actions.total + ignored7).toBe(total7);
});

test('the independent oracle (raw files, own code) agrees on every number for 7, 14 and 30 days', async () => {
  const script = path.resolve(process.cwd(), '../backend/tests/followup_report_oracle.py');
  const out = execFileSync('uv', ['run', 'python', script, '--data-dir', path.resolve(DATA), '--url', URL], { encoding: 'utf8', cwd: path.resolve(process.cwd(), '..') });
  test.info().annotations.push({ type: 'oracle', description: out.trim().split('\n').slice(-4).join(' | ') });
  expect(out).toContain('ORACLE OK');
});
