// Issue #2744: helpers of the "Move to project" dialog over POST /api/sessions/move (pure, no Vue).

// Reasons whose backend message continues a session name ("is working"); the others are complete sentences.
const NAME_FIRST = new Set(['working', 'waiting', 'starting', 'stopping', 'summarizer', 'schedule_owned', 'inconsistent', 'same_project', 'no_project'])

/** One reason as a sentence: "Bob is working", "'Solo' already exists in the target project". */
export function reasonText(reason) {
  const message = String(reason?.message ?? '')
  return NAME_FIRST.has(reason?.code) && reason?.session_name ? `${reason.session_name} ${message}` : message
}

const moveList = (r) => (Array.isArray(r?.moves) ? r.moves : [])

/** Entries that own their group (an entry with `moves_with` only mirrors the group of its parent). */
export const ownEntries = (results) => (Array.isArray(results) ? results : []).filter((r) => !r.moves_with)

/** Sessions that would move (dry run) or moved (result): every member of every own group that is ok / moved. */
export function movingCount(results, status = 'ok') {
  return ownEntries(results).filter((r) => r.status === status).reduce((n, r) => n + Math.max(1, moveList(r).length), 0)
}

export const refusedEntries = (results) => (Array.isArray(results) ? results : []).filter((r) => r.status === 'refused' || r.status === 'failed')

/** Schedules that travel with the ok groups. */
export const scheduleCount = (results) => ownEntries(results).filter((r) => r.status === 'ok').reduce((n, r) => n + (r.schedule_count || 0), 0)

/** Sessions whose turns will be summarized from now on (old project opted out, new one not). */
export const summaryWarnings = (results) => ownEntries(results).filter((r) => r.status === 'ok' && r.summaries_warning).map((r) => r.name || r.session_id)

/** Name clashes that can be fixed by a new name: [{session_id, name, suggestion}]. */
export function clashes(results) {
  const out = []
  for (const r of Array.isArray(results) ? results : []) {
    for (const reason of r.reasons || []) {
      if (reason.code === 'name_clash' && reason.session_id && !out.some((c) => c.session_id === reason.session_id)) {
        out.push({ session_id: reason.session_id, name: reason.session_name || '', suggestion: reason.suggestion || '' })
      }
    }
  }
  return out
}

/** `renames` for the request: only real changes (non-empty and different from the current name). */
export function effectiveRenames(edits, nameOf) {
  const out = {}
  for (const [sid, value] of Object.entries(edits || {})) {
    const next = String(value ?? '').trim()
    if (next && next !== (nameOf(sid) || '')) out[sid] = next
  }
  return out
}

/** A list of names for a sentence: "A, B and 2 more". */
export function nameList(items, limit = 3) {
  const names = items.map((i) => i?.name || i?.session_id || '').filter(Boolean)
  if (names.length <= limit) return names.join(', ')
  return `${names.slice(0, limit).join(', ')} and ${names.length - limit} more`
}

/** The text of a request error (409 / 404 carry `{code, message}` as detail). */
export const moveErrorText = (e) => e?.data?.detail?.message || (typeof e?.data?.detail === 'string' ? e.data.detail : '') || e?.message || String(e)
