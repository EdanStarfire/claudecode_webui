// Compaction-group state machine (issue #2415).
//
// ONE pure function decides what a compaction group is, for the live path and the load path alike
// (buildDisplayableItems and correlateHooks both call it; backend/history_index.py mirrors it, and
// both are pinned by backend/tests/fixtures/history_index_cases.json).
//
// A group starts at a `compacting` status (or, when the start is not loaded, at a
// `compact_boundary` / continuation), absorbs every tolerated record, and ends at the continuation
// user record. Tolerated = every system record except client_launched / session_failed / interrupt
// (hooks, repeated or null statuses, init, microcompact_boundary, ...). Anything else (assistant,
// a user record that is not the continuation, result, permission_*, a tool-result carrier, the
// three system records above) ends the group early: one collapsed "interrupted" pill.
import { resolveMessageId } from '@/search/messageSearch'

export const CONTINUATION_PREFIX = 'This session is being continued from a previous conversation'

const NON_TOLERATED_SYSTEM = new Set(['client_launched', 'session_failed', 'interrupt'])

function systemSubtype(msg) {
  return msg.subtype || msg.metadata?.subtype
}

export function isContinuation(msg) {
  return msg.type === 'user' && typeof msg.content === 'string' && msg.content.startsWith(CONTINUATION_PREFIX)
}

// 'compacting' | 'boundary' | 'continuation' | 'tolerated' | 'other'
function kindOf(msg) {
  if (msg.type === 'user') return isContinuation(msg) ? 'continuation' : 'other'
  if (msg.type !== 'system') return 'other'
  const subtype = systemSubtype(msg)
  if (subtype === 'status' && msg.metadata?.init_data?.status === 'compacting') return 'compacting'
  if (subtype === 'compact_boundary') return 'boundary'
  if (NON_TOLERATED_SYSTEM.has(subtype)) return 'other'
  return 'tolerated'
}

/**
 * @param {Array} messages  the loaded interval's message list (tool calls are not in it)
 * @returns {Array<{start:number,end:number,state:'complete'|'in_progress'|'interrupted',
 *   groupKey:string|null,messages:Array,boundary:object|null,continuation:object|null}>}
 *   `[start, end)` spans in list order; `in_progress` = still open at the end of the list.
 */
export function findCompactionGroups(messages) {
  const groups = []
  let start = -1
  let boundary = null

  const emit = (end, state, continuation = null) => {
    const span = messages.slice(start, end)
    groups.push({
      start, end, state, messages: span,
      groupKey: resolveMessageId(span[0]) || null,
      boundary, continuation,
    })
    start = -1
    boundary = null
  }

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    const kind = kindOf(msg)
    if (start < 0) {
      if (kind === 'compacting') start = i
      else if (kind === 'boundary') { start = i; boundary = msg }
      else if (kind === 'continuation') { start = i; emit(i + 1, 'complete', msg) }
      continue
    }
    if (kind === 'continuation') emit(i + 1, 'complete', msg)
    else if (kind === 'boundary') boundary = boundary || msg
    else if (kind === 'other') emit(i, 'interrupted')
  }
  if (start >= 0) emit(messages.length, 'in_progress')
  return groups
}
