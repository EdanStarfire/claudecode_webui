/**
 * Issue #2460 (Portfolio P11): turns API fixtures (GET /api/sessions/{id}/turns, #2459) for the turn panel e2e.
 * `serveTurns` mirrors the real paging contract (newest first, before=, view=headlines|full, limit). Pure data, no I/O.
 */
export type Turn = Record<string, any>;
export interface Scenario { waitingOn?: number | null; latest: number; turns: Record<number, Turn>; readThroughTurn: number; empty?: boolean }

const DAY = 86_400;
const NOW = () => Math.floor(Date.now() / 1000);

const LONG_MD = `# Docs rewrite: install and quickstart pages are done

The **install**, **quickstart** and **configuration** pages now follow the new structure. Old URLs keep working through redirects.

## What changed

- Merged three overlapping install guides into one page with tabs for \`pip\`, \`uv\` and Docker
- Quickstart is now a 5-minute path
- Every code sample is executed in CI

## Page status

| Page | Before | After | Status |
| --- | --- | --- | --- |
| install | 3 pages, 2,140 words | 1 page, 980 words | done |
| quickstart | 1 page, 1,020 words | 1 page, 640 words | done |
| troubleshooting | 1 page | untouched | needs input |

## Try it locally

~~~bash
cd docs
uv sync
uv run mkdocs serve --dev-addr 127.0.0.1:8001
~~~

> The troubleshooting page still mentions the old config file name.

1. Should the troubleshooting page be merged into the FAQ?
2. Keep the Windows tab, or point to WSL only?`;

const NIGHT_MD = `# Nightly report for Dec 22

Latency is **up 8%** against last week, driven by two endpoints.

- p95 latency: 412 ms (last week 381 ms)
- Error rate: 0.14%, unchanged`;

export const PERM_CMD = `cd /srv/app && \\
  git fetch origin && \\
  git checkout release/2026.12 && \\
  ./scripts/migrate.sh --apply --env production \\
    --backup "/var/backups/pre-migrate-$(date +%F).sql"
echo "migration exit: $?"`;

const RUNNING_TEXT = "Backfill is at about 38% (1.8M of 4.8M rows). Batch size 500 is holding at roughly 2.1k rows/s and I haven't seen any lock waits in pg_stat_activity so far. Replica lag peaked at 3s, which is fine. I'm going to tail the log again in a couple of minutes; if lag stays under 5s I'll leave the batch size alone. One thing I noticed while reading the log: rows from before 2024 have NULL created_by, so the NOT NULL constraint in the next step will fail unless I backfill those first.";

export const ROLLOUT_QUESTIONS = [{ question: 'Which rollout strategy should I plan for 2026.12?', header: 'Rollout', multiSelect: false, options: [
        { label: 'Canary (10% for 1 hour)', description: 'Slowest, safest. Needs the metrics dashboard to be watched.' },
        { label: 'Blue/green switch', description: 'Instant cutover and instant rollback, but doubles infrastructure cost for the window.' },
        { label: 'Rolling, one node at a time', description: 'Cheapest. Mixed versions run side by side, which the DB migration does not tolerate.' }] }];

const calls = (names: string[]) => names.map((n, i) => ({ tool_use_id: `tu${i}`, name: n.split(' ')[0], summary: n, status: 'completed', is_error: false }));

/** Issue #2511: the opening user record of a turn, as `view=full` returns it. */
export function startMsg(text: string, over: Turn = {}): Turn {
  return {
    text, truncated: false, total_chars: text.length, message_id: `msg-${text.length}`, timestamp: NOW() - 3600,
    source: 'user', source_detail: null, sender: null, comm_type: null, comm_summary: null, schedule_name: null, queued: false,
    slack: null, attachments: [], attachments_count: 0, ...over,
  };
}
export const SLACK_WRAPPED = '\u{1F4E5} Slack instruction from the owner\n\n[OWNER INSTRUCTION id=a1b2c3d4e5f6 from Slack self-DM]\nCheck the failing nightly job and tell me what broke. **Be brief.**\n[END OWNER INSTRUCTION id=a1b2c3d4e5f6]\n\n---\nSlack thread: channel=D0123456789 thread_ts=1766400000.000100. Answer with the relay `reply` tool.';
export const LONG_PROMPT = 'Please rework the install and quickstart pages of the docs.\n\n- Merge the pip and docker install pages into one page with tabs.\n- Keep every existing anchor working, add redirects where a page moves.\n- Rewrite the quickstart so a new user reaches a running session in five minutes.\n- Update screenshots only where the UI changed.\n\nWhen done, run `mkdocs build --strict` and tell me what you could not verify.';
function defaultStart(n: number, trigger: string, detail: string | null): Turn {
  if (trigger === 'schedule') return startMsg(`Run the ${detail ?? 'scheduled'} job and write the report.`, { source: 'schedule', source_detail: detail, schedule_name: detail, queued: true });
  if (trigger === 'queue') return startMsg(`Queued: continue with step ${n}.`, { source: 'queue', queued: true });
  if (trigger === 'comm') return startMsg(`Please review step ${n}.`, { source: 'comm', source_detail: detail, sender: { name: detail, minion_id: null }, comm_type: 'task' });
  return startMsg(`Please do step ${n} and keep the changes small.`);
}

export function turn(n: number, over: Turn = {}): Turn {
  const started = NOW() - (20 - n) * 3600;
  const text = over.final_message === null ? null : (over.final_message ?? { text: `Finished turn ${n}: all steps done.`, truncated: false, total_chars: 30 });
  return {
    number: n, message_id: `msg-${n}`, cursor: `b:${n * 100}`, started_at: started, ended_at: started + 300, duration_s: 300, paused_s: 0,
    status: 'done', trigger: 'user', trigger_detail: null, ended_by: 'result', continued_in: null, segments: 1, unprompted_segments: 0,
    headline: { text: `Finished turn ${n}: all steps done.`, rule: 'short_message' }, final_message: text, pending_prompts: [],
    tool_calls: [], tool_calls_total: 0, tool_calls_truncated: false, links: [], resource_calls: 0, resources: [],
    starting_message: defaultStart(n, over.trigger ?? 'user', over.trigger_detail ?? null), ...over,
  };
}
const msg = (text: string) => ({ text, truncated: false, total_chars: text.length });
const res = (id: string, title: string, file: string, mime: string, marker: string, extra: Turn = {}) => ({
  resource_id: id, title, description: null, format: file.split('.').pop(), mime_type: mime, is_image: mime.startsWith('image/'), is_video: false,
  size_bytes: 1200, original_name: file, timestamp: NOW() - 3600, version_number: marker === 'new' ? 1 : 2, version_count: marker === 'new' ? 1 : 2, marker,
  preview_url: `/api/sessions/x/resources/${id}`, download_url: `/api/sessions/x/resources/${id}/download`, ...extra,
});
export const RESOURCE_BODIES: Record<string, { type: string; body: string }> = {
  r1: { type: 'text/markdown', body: '## Summary\n\n- p95 **412 ms** (+8%)\n- Error rate **0.14%**\n\n| Endpoint | p95 | Δ |\n| --- | --- | --- |\n| sessions list | 1.9 s | +21% |' },
  r2: { type: 'text/csv', body: 'endpoint,p50_ms,p95_ms,calls\nGET /api/projects/:id/sessions,820,1900,18234\nGET /api/projects/:id/tree,310,640,9120\nPOST /api/sessions/:id/message,120,410,5521' },
  r3: { type: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 200"><rect width="420" height="200" fill="#e8eef9"/><polyline fill="none" stroke="#4466cc" stroke-width="3" points="10,150 60,130 110,140 160,90 210,100 260,60 310,80 360,40 410,55"/></svg>' },
  r4: { type: 'text/x-python', body: 'import csv\nfrom pathlib import Path\n\ndef slowest(rows, n=5):\n    """Return the n slowest endpoints by p95."""\n    return sorted(rows, key=lambda r: -float(r["p95_ms"]))[:n]\n' },
};
const nightlyRes = () => [
  res('r1', 'Nightly summary', 'nightly-2026-12-22.md', 'text/markdown', 'new'),
  res('r2', 'Slowest endpoints', 'slow-endpoints.csv', 'text/csv', 'v2'),
  res('r3', 'Latency over 7 days', 'latency-7d.png', 'image/png', 'new'),
  res('r4', 'Report generator', 'gen_report.py', 'text/x-python', 'v2'),
];
const nightlyLinks = () => [
  { label: 'Grafana: API latency dashboard', url: 'https://grafana.example.dev/d/api-latency?from=now-7d', registered_at: NOW(), tool_use_id: 'l1' },
  { label: 'Issue: sessions list query regression', url: 'https://github.com/example/webui/issues/2471', registered_at: NOW(), tool_use_id: 'l2' },
];

function list(n: number, mk: (i: number) => Turn): Record<number, Turn> {
  const out: Record<number, Turn> = {};
  for (let i = 1; i <= n; i++) out[i] = mk(i);
  return out;
}
const base = (n: number, prefix: string) => list(n, (i) => turn(i, { headline: { text: `${prefix} ${i}: step finished`, rule: 'short_message' }, final_message: msg(`${prefix} ${i}: step finished`) }));

export const SCENARIOS: Record<string, Scenario> = {
  'docs-rewrite': (() => {
    const t = base(7, 'Docs');
    t[7] = turn(7, { starting_message: startMsg(LONG_PROMPT), headline: { text: 'Docs rewrite: install and quickstart pages are done', rule: 'heading' }, final_message: msg(LONG_MD), duration_s: 1560,
      tool_calls: calls(['Read docs/install/pip.md', 'Read docs/install/docker.md', 'Edit docs/install/index.md (+212 −640)', 'Bash uv run mkdocs build --strict']), tool_calls_total: 4,
      resources: [res('r1', 'Install guide', 'install-guide.md', 'text/markdown', 'new'), res('r4', 'Redirect map', 'redirects.yml', 'text/yaml', 'v2')] });
    return { latest: 7, turns: t, readThroughTurn: 6 };
  })(),
  'nightly-report': (() => {
    const t = list(9, (i) => turn(i, { trigger: 'schedule', trigger_detail: 'nightly', started_at: NOW() - (9 - i) * DAY, ended_at: NOW() - (9 - i) * DAY + 240,
      headline: { text: `Report generated: day ${i} ${i === 6 ? 'two endpoints regressed, see attached chart' : 'stable'}`, rule: 'short_message' }, final_message: msg(`Report ${i}`) }));
    t[9] = turn(9, { trigger: 'schedule', trigger_detail: 'nightly', started_at: NOW() - 7 * 60, ended_at: NOW() - 60, headline: { text: 'Nightly report for Dec 22', rule: 'heading' },
      final_message: msg(NIGHT_MD), resources: nightlyRes(), links: nightlyLinks(), resource_calls: 4,
      tool_calls: calls(['Bash psql -f queries/latency.sql -o latency.csv', 'Read latency.csv', 'Write nightly-2026-12-22.md', 'Write slow-endpoints.csv', 'Bash python gen_report.py --chart latency-7d.png', 'register_resource 4 files', 'register_link 2 links']), tool_calls_total: 7 });
    return { latest: 9, turns: t, readThroughTurn: 3 };
  })(),
  'migration-run': (() => {
    const t = base(4, 'Migration');
    t[4] = turn(4, { status: 'running', ended_at: null, duration_s: null, started_at: NOW() - 360, ended_by: null, headline: { text: 'Running: 6m so far', rule: 'fallback' }, final_message: msg(RUNNING_TEXT),
      tool_calls: calls(['Bash python manage.py backfill --batch 500 --resume', 'Read logs/backfill.log', 'Bash tail -n 50 logs/backfill.log', 'Read scripts/backfill.py', 'Edit scripts/backfill.py (+9 −2)']), tool_calls_total: 12 });
    return { latest: 4, turns: t, readThroughTurn: 3 };
  })(),
  'deploy-bot': (() => {
    const t = base(6, 'Deploy');
    t[6] = turn(6, { starting_message: startMsg(LONG_PROMPT), status: 'waiting_on_you', ended_at: null, duration_s: null, started_at: NOW() - 240, ended_by: null,
      headline: { text: 'Wants to run Bash: cd /srv/app && \\', rule: 'permission' }, final_message: msg("The release branch is cut and the changelog is collected. The last backup is 6 hours old, so I want a fresh one before touching the schema. I'll wait for your OK."),
      pending_prompts: [{ kind: 'permission', request_id: 'p1', tool_use_id: 'tu1', tool: 'Bash', input: { command: PERM_CMD }, suggestions: [], message: null, decision_reason: 'The production migration must run before the service restart. It takes a database backup first, so it is reversible.', answerable: true }],
      tool_calls: calls(['Read scripts/migrate.sh', 'Bash git status --short']), tool_calls_total: 2 });
    return { latest: 6, turns: t, readThroughTurn: 3 };
  })(),
  'release-planner': (() => {
    const t = base(4, 'Plan');
    t[4] = turn(4, { status: 'waiting_on_you', ended_at: null, duration_s: null, started_at: NOW() - 540, ended_by: null,
      headline: { text: 'Which rollout strategy should I plan for 2026.12?', rule: 'question' }, final_message: msg("I have the scope and the risk review. The thing I can't decide for you is how to roll this out."),
      pending_prompts: [{ kind: 'question', request_id: 'q1', tool: 'AskUserQuestion', input: { questions: ROLLOUT_QUESTIONS }, answerable: true, questions: ROLLOUT_QUESTIONS.map((x) => ({ question: x.question, header: x.header, multi_select: x.multiSelect, options: x.options })) }] });
    return { latest: 4, turns: t, readThroughTurn: 3 };
  })(),
  'flaky-tests': (() => {
    const t = base(2, 'CI');
    t[2] = turn(2, { status: 'error', ended_by: 'error', headline: { text: 'Command timed out after 600 s: pytest tests/integration/test_sessions_resume.py --count 50', rule: 'error' },
      final_message: msg('Re-ran test_sessions_resume 50 times; failed 4 times.'), tool_calls: calls(['Bash pytest tests/integration/test_sessions_resume.py --count 50']), tool_calls_total: 1 });
    return { latest: 2, turns: t, readThroughTurn: 1 };
  })(),
  'research-scout': (() => {
    const t = base(3, 'Research');
    t[3] = turn(3, { trigger: 'comm', trigger_detail: 'Planner', status: 'interrupted', ended_by: 'interrupt', headline: { text: 'Interrupted by you before it finished', rule: 'fallback' },
      final_message: msg("Searching for recent CRDT benchmark papers. The first two hits are from 2023, so I'm fetching the 2026 benchmark page next to see whether it has numbers for text editing, not just for"),
      tool_calls: calls(['WebSearch crdt text editors benchmark 2026', 'WebFetch https://example.org/crdt-bench']), tool_calls_total: 2 });
    return { latest: 3, turns: t, readThroughTurn: 2 };
  })(),
  'cron-runner': (() => {
    const t = base(2, 'Cron');
    t[2] = turn(2, { status: 'interrupted', ended_by: 'boundary', trigger: 'schedule', trigger_detail: 'hourly', headline: { text: 'Interrupted: the process restarted mid-turn', rule: 'fallback' },
      final_message: msg("Syncing batch 3 of 5. 27 records updated so far, and the remote API is returning 429s now and then, so I'm backing off to 2 requests per second."),
      tool_calls: calls(['Bash python sync.py --batch 3', 'Read sync.log']), tool_calls_total: 2 });
    return { latest: 2, turns: t, readThroughTurn: 1 };
  })(),
  'schema-designer': (() => {
    const t = base(4, 'Schema');
    t[2] = turn(2, { status: 'continued', continued_in: 3, ended_by: 'next_turn', ended_at: null, headline: { text: 'Actually, use UUID primary keys, not serial ints.', rule: 'trigger_text' },
      final_message: msg("Okay, I'm drafting the migration now. Starting with the six tables as proposed, serial integer primary keys, and I'm copying the audit columns from the old schema so the diff stays small. Next I'll write the backfill for"),
      tool_calls: calls(['Read db/schema.sql', 'Write db/migrations/0042_keys.sql']), tool_calls_total: 2 });
    t[3] = turn(3, { status: 'continued', continued_in: 4, ended_by: 'next_turn', ended_at: null, headline: { text: 'Also add a soft-delete flag to sessions and projects.', rule: 'trigger_text' },
      final_message: msg('Switching the draft over to uuid primary keys now, gen_random_uuid() as the default.'), tool_calls: calls(['Edit db/migrations/0042_keys.sql (+31 −24)']), tool_calls_total: 1 });
    t[4] = turn(4, { unprompted_segments: 2, headline: { text: 'Schema v2 is ready: UUID keys, audit columns and soft-delete flags', rule: 'short_message' },
      final_message: msg('Schema v2 is ready: UUID keys, audit columns and soft-delete flags on **sessions** and **projects**.\n\n- 6 tables, 1 migration\n- Rollback script included'), tool_calls: calls(['Read db/schema.sql', 'Edit db/migrations/0042_uuid_keys.sql (+88 −40)']), tool_calls_total: 2 });
    return { latest: 4, turns: t, readThroughTurn: 1 };
  })(),
  'link-checker': (() => {
    const t = base(3, 'Links');
    t[1] = turn(1, { headline: t[1].headline, final_message: t[1].final_message, starting_message: startMsg('Check the links in the attached files.', { attachments: [{ name: 'links.csv', type: 'text/csv', is_image: false, resource_id: null }, { name: 'screenshot.png', type: 'image/png', is_image: true, resource_id: null }], attachments_count: 2 }) });
    t[2] = turn(2, { trigger: 'queue', headline: t[2].headline, final_message: t[2].final_message });
    t[3] = turn(3, { trigger: 'comm', trigger_detail: 'relay:instruction', headline: t[3].headline, final_message: t[3].final_message,
      starting_message: startMsg(SLACK_WRAPPED, { source: 'comm', source_detail: 'relay:instruction', slack: { kind: 'instruction' } }) });
    return { latest: 3, turns: t, readThroughTurn: 3 };
  })(),
  'many-turns': (() => {
    const t = list(200, (i) => turn(i, { started_at: NOW() - (200 - i) * 1800, ended_at: NOW() - (200 - i) * 1800 + 200, headline: { text: `Turn ${i}: processed batch ${i} of the backlog`, rule: 'short_message' }, final_message: msg(`Processed batch ${i}`) }));
    t[200] = turn(200, { headline: { text: 'Backlog drained', rule: 'heading' }, final_message: msg(LONG_MD + '\n\n' + NIGHT_MD), resources: [...nightlyRes(), ...nightlyRes().map((r, i) => ({ ...r, resource_id: `x${i}` })), ...nightlyRes().map((r, i) => ({ ...r, resource_id: `y${i}` }))],
      links: Array.from({ length: 30 }, (_, i) => ({ label: `Link ${i + 1}`, url: `https://example.dev/page/${i + 1}`, registered_at: NOW(), tool_use_id: `ml${i}` })),
      tool_calls: calls(Array.from({ length: 200 }, (_, i) => `Bash step-${i}`)), tool_calls_total: 240, tool_calls_truncated: true });
    return { latest: 200, turns: t, readThroughTurn: 160 };
  })(),
  'no-text': (() => {
    const t = base(2, 'Quiet');
    t[2] = turn(2, { status: 'running', ended_at: null, duration_s: null, started_at: NOW() - 120, ended_by: null, headline: { text: 'Running: 2m so far', rule: 'fallback' }, final_message: null });
    return { latest: 2, turns: t, readThroughTurn: 1 };
  })(),
  'empty-one': { latest: 0, turns: {}, readThroughTurn: 0, empty: true },
};

export function headlineOf(t: Turn) {
  return { number: t.number, message_id: t.message_id, cursor: t.cursor, started_at: t.started_at, ended_at: t.ended_at, status: t.status, trigger: t.trigger, queue_id: t.queue_id ?? null, headline: t.headline, ended_by: t.ended_by, continued_in: t.continued_in, waiting_on_turn: t.waiting_on_turn ?? null, pending_kinds: (t.pending_prompts || []).map((p: Turn) => p.kind) };
}

/** The turns page for a request, mirroring the real endpoint's paging. */
export function serveTurns(sc: Scenario, params: URLSearchParams) {
  const view = params.get('view') ?? 'full';
  const max = view === 'headlines' ? 50 : 10;
  const limit = Math.max(1, Math.min(Number(params.get('limit') ?? (view === 'headlines' ? 20 : 1)), max));
  const before = params.get('before') ? Number(params.get('before')) : sc.latest + 1;
  const nums: number[] = [];
  for (let n = Math.min(before - 1, sc.latest); n >= 1 && nums.length < limit; n--) nums.push(n);
  const low = nums.length ? nums[nums.length - 1] : 1;
  return {
    schema_version: 1, session_id: 'x', history_id: 'h-1', total_turns: sc.latest, latest_turn: sc.latest, waiting_on_turn: sc.waitingOn ?? null, leading_unprompted_segments: 0,
    has_more_before: low > 1, next_before: low > 1 ? low : null, warnings: [],
    turns: nums.map((n) => (view === 'headlines' ? headlineOf(sc.turns[n]) : sc.turns[n])),
  };
}

/**
 * Issue #2593: what GET /api/sessions/{id}/resources answers for a scenario: the resources its turns registered, grouped by
 * filename, newest first; an item with version_count 2 gets a synthetic older version `<id>-v1` (same body).
 */
export function listResources(sc: Scenario) {
  const seen = new Map<string, any>();
  for (const t of Object.values(sc.turns) as any[]) for (const r of t.resources || []) seen.set(r.resource_id, r);
  const groups = [...seen.values()].map((r) => {
    if ((r.version_count ?? 1) < 2) return { ...r, version_count: 1 };
    const older = { ...r, resource_id: `${r.resource_id}-v1`, version_number: 1, version_count: 2, timestamp: r.timestamp - 7200 };
    return { ...r, version_number: 2, version_count: 2, versions: [{ ...r, version_number: 2 }, older] };
  });
  return { resources: groups, total: groups.length, limit: 500, offset: 0, has_more: false };
}
