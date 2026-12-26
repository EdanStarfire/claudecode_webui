import type { APIRequestContext } from '@playwright/test';
import { chat, createSession, system, hook, writeSession } from './compaction-seed';

export interface SeededSystemRows {
  projectId: string;
  sessionId: string;
}

/** The task_* rows are suppressed in the message list (they render in SubagentTimeline); the spec injects them. */
/** A session whose stored history renders every SystemMessage.vue row type (issue #2426). */
export async function seedSystemRowSession(api: APIRequestContext): Promise<SeededSystemRows> {
  for (const p of ((await (await api.get('/api/projects')).json()).projects ?? []) as { project_id: string; name: string }[]) {
    if (p.name === 'e2e-system-rows') await api.delete(`/api/projects/${p.project_id}`);
  }
  const pr = await api.post('/api/projects', { data: { name: 'e2e-system-rows', working_directory: '/tmp/e2e' } });
  if (!pr.ok()) throw new Error(`createProject failed: ${pr.status()}`);
  const projectId = (await pr.json()).project.project_id as string;
  const sid = await createSession(api, projectId, 'system-rows');
  const t0 = Date.now() / 1000 - 3600;
  let n = 0;
  const ts = () => t0 + (n += 1);
  const task = (subtype: string, content: string, meta: Record<string, unknown>) =>
    system(sid, ts(), subtype, {}, content, meta);

  const records: unknown[] = [
    chat(sid, ts(), 'user', 'run the checks'),
    task('api_retry', 'API retry', { attempt: 2, max_retries: 5, wait_sec: 4 }),
    system(sid, ts(), 'stderr', {}, 'Warning: deprecated flag --foo; falling back to the default behaviour'),
    ...hook(sid, ts(), 'format-on-save', 'PostToolUse', 'success'),
    ...hook(sid, ts(), 'lint-gate', 'PreToolUse', 'error'),
    system(sid, ts(), 'session_failed', {}, 'Session failed: the API returned an error', {
      error_details: 'Traceback (most recent call last):\n  File "x.py", line 1\nRuntimeError: boom',
      error_subtype: 'error_during_execution',
      error_terminal_reason: 'model_error',
      error_api_error_status: 529,
      errors: ['Overloaded', 'Request failed after 5 attempts'],
    }),
    system(sid, ts(), 'client_launched', {}, 'Client launched', { model: 'mock' }),
    chat(sid, ts(), 'assistant', 'done'),
  ];
  await writeSession(sid, records);
  return { projectId, sessionId: sid };
}
