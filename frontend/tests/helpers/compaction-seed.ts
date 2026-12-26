import { mkdir, appendFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { APIRequestContext } from '@playwright/test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const DATA_DIR = process.env.E2E_DATA_DIR ?? path.join(REPO_ROOT, 'data-e2e');

// does not exist on purpose: with a real SDK the one-off start attempt in createSession() must fail
const MISSING_DIR = '/tmp/e2e-compaction-missing-dir';
const CONTINUATION_PREFIX = 'This session is being continued from a previous conversation';
const LONG_CONTINUATION = [
  `${CONTINUATION_PREFIX} that ran out of context. The summary below covers the earlier portion.`,
  '',
  'Summary:',
  ...Array.from(
    { length: 36 },
    (_, i) => `${i + 1}. Worked on item ${i + 1}: inspected src/module_${i}.py, adjusted the handler and re-ran the focused tests (all green).`,
  ),
].join('\n');

let counter = 0;
function base(sessionId: string, ts: number) {
  counter += 1;
  return {
    timestamp: ts,
    session_id: sessionId,
    message_id: randomUUID(),
    sdk_uuid: `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`,
  };
}

export function system(sessionId: string, ts: number, subtype: string, initData: Record<string, unknown>, content = 'System message', extraMetadata: Record<string, unknown> = {}) {
  return {
    type: 'system',
    ...base(sessionId, ts),
    content,
    subtype,
    metadata: { subtype, session_id: sessionId, init_data: { type: 'system', subtype, ...initData }, ...extraMetadata },
  };
}

export function chat(sessionId: string, ts: number, type: 'user' | 'assistant', content: string) {
  return {
    type,
    ...base(sessionId, ts),
    content,
    metadata: { tool_uses: [], tool_results: [], session_id: sessionId },
  };
}

export function hook(sessionId: string, ts: number, name: string, event: string, outcome: 'success' | 'error') {
  const id = randomUUID();
  return [
    system(sessionId, ts, 'hook_started', { hook_id: id, hook_name: name, hook_event: event }, `Hook: ${name} (${event})`),
    system(
      sessionId,
      ts + 0.01,
      'hook_response',
      { hook_id: id, hook_name: name, hook_event: event, output: '', stdout: '', stderr: outcome === 'error' ? 'boom' : '', exit_code: outcome === 'error' ? 1 : 0, outcome },
      `Hook: ${name} → ${outcome}`,
    ),
  ];
}

export function compacting(sessionId: string, ts: number) {
  return system(sessionId, ts, 'status', { status: 'compacting' });
}

/** A full compaction group; returns the records and the boundary timestamp. */
function completeGroup(sessionId: string, ts: number, withHooks: boolean, hookOutcome: 'success' | 'error') {
  const recs: unknown[] = [compacting(sessionId, ts)];
  if (withHooks) {
    recs.push(...hook(sessionId, ts + 0.1, 'save-state', 'PreCompact', hookOutcome));
    recs.push(...hook(sessionId, ts + 0.2, 'reload-context', 'SessionStart', 'success'));
  }
  recs.push(system(sessionId, ts + 0.3, 'status', { status: null }));
  recs.push(system(sessionId, ts + 0.4, 'compact_boundary', { compact_metadata: { trigger: 'auto', pre_tokens: 150000, post_tokens: 12000 } }));
  recs.push(chat(sessionId, ts + 0.5, 'user', LONG_CONTINUATION));
  return { recs, boundaryTs: ts + 0.4 };
}

export interface SeededCompaction {
  projectId: string;
  /** one session holding, in order: ready, failed, pending, interrupted, in-progress groups */
  statesSessionId: string;
  /** one session with a single complete banner; the spec switches distillation off in the store */
  disabledSessionId: string;
}

export async function writeSession(sessionId: string, records: unknown[]) {
  const dir = path.join(DATA_DIR, 'sessions', sessionId);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'messages.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return dir;
}

async function seedSummaryResource(sessionDir: string, sessionId: string, boundaryTs: number) {
  const resourceId = randomUUID();
  const resDir = path.join(sessionDir, 'resources');
  await mkdir(resDir, { recursive: true });
  await writeFile(path.join(resDir, resourceId), '# Distilled summary\n\nFixture content.\n');
  await appendFile(
    path.join(resDir, 'resources.jsonl'),
    JSON.stringify({
      resource_id: resourceId,
      session_id: sessionId,
      title: 'Compaction summary',
      description: `compaction:${Math.floor(boundaryTs)}`,
      format: 'md',
      mime_type: 'text/markdown',
      is_image: false,
      size_bytes: 38,
      original_name: 'summary.md',
      timestamp: Date.now() / 1000,
    }) + '\n',
  );
}

export async function createSession(api: APIRequestContext, projectId: string, name: string, extra: Record<string, unknown> = {}) {
  const res = await api.post('/api/sessions', {
    data: { project_id: projectId, name, working_directory: MISSING_DIR, ...extra },
  });
  if (!res.ok()) throw new Error(`createSession failed: ${res.status()} ${await res.text()}`);
  const sessionId = (await res.json()).session_id as string;
  // A session in `created` state is auto-started when opened, and the start would append
  // session_failed / client_launched records into the history. A start that fails (real backend:
  // the working directory does not exist; mock SDK: no fixture carries this name) leaves it in
  // `error`, which is never auto-started again; the history is written after.
  await api.post(`/api/sessions/${sessionId}/start`);
  let state: string | undefined;
  for (let i = 0; i < 50 && state !== 'error'; i++) {
    state = (await (await api.get(`/api/sessions/${sessionId}`)).json()).session?.state;
    if (state !== 'error') await new Promise((r) => setTimeout(r, 200));
  }
  if (state !== 'error') throw new Error(`session ${sessionId} did not reach the error state (got ${state}); it would be auto-started and pollute the seeded history`);
  return sessionId;
}

/**
 * Seed sessions whose stored history renders every compaction banner state. The pending group's
 * boundary lies in the future so its 30 s "Distilling" window never elapses during a test run.
 */
export async function seedCompactionSessions(api: APIRequestContext): Promise<SeededCompaction> {
  for (const p of ((await (await api.get('/api/projects')).json()).projects ?? []) as { project_id: string; name: string }[]) {
    if (p.name === 'e2e-compaction') await api.delete(`/api/projects/${p.project_id}`);
  }
  const pr = await api.post('/api/projects', { data: { name: 'e2e-compaction', working_directory: '/tmp/e2e' } });
  if (!pr.ok()) throw new Error(`createProject failed: ${pr.status()}`);
  const projectId = (await pr.json()).project.project_id as string;

  const statesSessionId = await createSession(api, projectId, 'compaction-states');
  const now = Date.now() / 1000;
  const t0 = now - 3 * 86400;
  const sid = statesSessionId;
  const ready = completeGroup(sid, t0 + 10, true, 'success');
  const failed = completeGroup(sid, t0 + 100, true, 'error');
  const pending = completeGroup(sid, now + 86400, false, 'success');
  const records: unknown[] = [
    chat(sid, t0, 'user', 'first request'),
    chat(sid, t0 + 1, 'assistant', 'working on it'),
    ...ready.recs,
    chat(sid, t0 + 50, 'assistant', 'continued after the first compaction'),
    ...failed.recs,
    chat(sid, t0 + 150, 'assistant', 'continued after the second compaction'),
    ...pending.recs,
    chat(sid, now - 3600, 'assistant', 'continued after the third compaction'),
    // interrupted: compaction started, then the assistant spoke without a continuation
    compacting(sid, now - 3500),
    chat(sid, now - 3400, 'assistant', 'compaction interrupted, continuing'),
    // in progress: still open at the end of the history
    compacting(sid, now - 3300),
    hook(sid, now - 3299, 'slow-hook', 'PreCompact', 'success')[0], // started, no response yet
  ];
  const dir = await writeSession(sid, records);
  await seedSummaryResource(dir, sid, ready.boundaryTs);

  const disabledSessionId = await createSession(api, projectId, 'compaction-disabled');
  const dis = completeGroup(disabledSessionId, t0 + 10, true, 'success');
  await writeSession(disabledSessionId, [chat(disabledSessionId, t0, 'user', 'hello'), ...dis.recs]);

  return { projectId, statesSessionId, disabledSessionId };
}
