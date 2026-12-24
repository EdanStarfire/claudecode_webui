import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { APIRequestContext } from '@playwright/test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const DATA_DIR = process.env.E2E_DATA_DIR ?? path.join(REPO_ROOT, 'data-e2e');
// does not exist on purpose: the one-off start attempt fails and leaves the session in `error`, which is never auto-started
const MISSING_DIR = '/tmp/e2e-long-history-missing-dir';
const FILLER = 'Detailed log line for the turn. '.repeat(500); // ~16 KB per message: older turns leave the tail window

export interface LongHistory { sessionId: string; user: string[]; mid: string[]; final: string[] }

let counter = 0;
function rec(sessionId: string, type: string, ts: number, content: string, metadata: Record<string, unknown> = {}) {
  counter += 1;
  return {
    type, timestamp: ts, session_id: sessionId, message_id: randomUUID(),
    sdk_uuid: `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`, content,
    metadata: { tool_uses: [], tool_results: [], session_id: sessionId, ...metadata },
  };
}

/** A session in `error` state whose messages.jsonl holds `turns` finished turns of long messages (Question N / Working on N / FINAL-N answer). */
export async function seedLongHistory(api: APIRequestContext, projectId: string, name: string, turns: number): Promise<LongHistory> {
  const res = await api.post('/api/sessions', { data: { project_id: projectId, name, working_directory: MISSING_DIR } });
  if (!res.ok()) throw new Error(`createSession failed: ${res.status()}`);
  const sessionId = (await res.json()).session_id as string;
  await api.post(`/api/sessions/${sessionId}/start`);
  for (let i = 0; i < 50; i++) {
    if ((await (await api.get(`/api/sessions/${sessionId}`)).json()).session?.state === 'error') break;
    await new Promise((r) => setTimeout(r, 200));
  }
  const t0 = Date.now() / 1000 - 3 * 3600;
  const out: LongHistory = { sessionId, user: [], mid: [], final: [] };
  const records: unknown[] = [];
  for (let n = 1; n <= turns; n++) {
    const base = t0 + n * 100;
    const u = rec(sessionId, 'user', base, `Question ${n}`);
    const mid = rec(sessionId, 'assistant', base + 1, `Working on ${n}. ${FILLER}`);
    const fin = rec(sessionId, 'assistant', base + 2, `FINAL-${n} answer. ${FILLER}`);
    records.push(u, mid, fin, rec(sessionId, 'result', base + 3, 'Conversation success', { subtype: 'success', is_error: false }));
    out.user.push(u.message_id); out.mid.push(mid.message_id); out.final.push(fin.message_id);
  }
  const dir = path.join(DATA_DIR, 'sessions', sessionId);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'messages.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return out;
}
