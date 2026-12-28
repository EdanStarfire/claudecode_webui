// Issue #2618: pure helpers of the turn panel search. A server search hit carries the cursor `b:<offset>` of the matching
// record; the history index lists every turn's first-record offset in turn-number order (the turns API numbering), so the
// turn of a hit is the last turn whose offset is <= the hit's offset.

export const FIELD_LABELS = Object.freeze({ content: 'message', thinking: 'thinking', tool_name: 'tool', tool_input: 'tool input', tool_result: 'tool result' })

/** `b:123` -> 123, anything else -> null. */
export function parseCursor(cursor) {
  const m = typeof cursor === 'string' ? /^b:(\d+)$/.exec(cursor) : null
  return m ? Number(m[1]) : null
}

/** Turn start offsets from the history index payload (`turns: [[cursor, message_id, size_hint]]`), in turn order. */
export function turnOffsets(turns) {
  return (Array.isArray(turns) ? turns : []).map((t) => parseCursor(Array.isArray(t) ? t[0] : null))
}

/**
 * Turn number (1-based) containing the record at `offset`; 0 when the offset lies before the first turn ("Start"), null when
 * unknown (no offset, empty or malformed index).
 */
export function turnOfOffset(offsets, offset) {
  if (!Number.isFinite(offset) || !offsets?.length || offsets.some((o) => o === null)) return null
  let lo = 0
  let hi = offsets.length - 1
  if (offset < offsets[0]) return 0
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (offsets[mid] <= offset) lo = mid
    else hi = mid - 1
  }
  return lo + 1
}

/** Rank (0-based) of `match` among the loaded matches of the same message, tool and field, in text order. */
export function fieldOccurrence(match, matches) {
  let rank = 0
  for (const m of matches) {
    if (m === match || (m.messageId !== match.messageId || m.toolId !== match.toolId || m.field !== match.field)) continue
    if (m.matchStart < match.matchStart) rank++
  }
  return rank
}

/**
 * What the panel can show of a hit in `turn` (a full turn):
 * `start` (opening message), `final` (final message), `tool` (a listed tool call), `elsewhere` (intermediate message,
 * thinking, a call beyond the list cap, text beyond the truncated part: open it in the session).
 */
export function hitTarget(match, turn) {
  if (!match || !turn) return { kind: 'elsewhere', toolUseId: null }
  if (match.field === 'tool_name' || match.field === 'tool_input' || match.field === 'tool_result') {
    const call = (turn.tool_calls || []).find((c) => c.tool_use_id === match.toolId)
    return call ? { kind: 'tool', toolUseId: call.tool_use_id } : { kind: 'elsewhere', toolUseId: null }
  }
  if (match.field !== 'content') return { kind: 'elsewhere', toolUseId: null }
  for (const [kind, msg] of [['start', turn.starting_message], ['final', turn.final_message]]) {
    if (msg && msg.message_id === match.messageId) {
      const shown = typeof msg.text === 'string' ? msg.text.length : 0
      return msg.truncated && match.matchStart >= shown ? { kind: 'elsewhere', toolUseId: null } : { kind, toolUseId: null }
    }
  }
  return { kind: 'elsewhere', toolUseId: null }
}

/** One-line reason shown when a hit is not visible in the panel. */
export function elsewhereText(match) {
  if (match?.field === 'thinking') return 'This match is in the agent’s thinking, which the panel does not show.'
  if (match?.field && match.field !== 'content') return 'This match is in a tool call the panel does not list.'
  return 'This match is in an intermediate message, which the panel does not show.'
}

/** Short label for the kind of a hit in the result list. */
export function resultKind(match, turn) {
  if (match?.field === 'content') {
    if (turn?.starting_message && turn.starting_message.message_id === match.messageId) return 'your message'
    return 'message'
  }
  return FIELD_LABELS[match?.field] || 'message'
}

/** Splits a snippet around the first case-insensitive occurrence of `query` for text-only highlighting (never HTML). */
export function splitSnippet(snippet, query) {
  const text = typeof snippet === 'string' ? snippet : ''
  const q = (query || '').trim().toLowerCase()
  const at = q ? text.toLowerCase().indexOf(q) : -1
  if (at < 0) return { before: text, hit: '', after: '' }
  return { before: text.slice(0, at), hit: text.slice(at, at + q.length), after: text.slice(at + q.length) }
}
