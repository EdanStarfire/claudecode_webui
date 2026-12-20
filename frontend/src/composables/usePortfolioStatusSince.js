import { onScopeDispose, watch } from 'vue'
import { displayStatus } from '@/utils/portfolioStatus'
import { activityMs } from '@/utils/portfolioLabels'

// Age anchor for status labels (issue #2429). The API has no state-entry time, so the chain is:
// a transition this page observed (client map) -> newest activity timestamp -> null.
// The first sight of a session records nothing (a reload falls back to the chain: heartbeat based,
// may over/under-state a paused/error age). Callers may pass an explicit sinceMs later (P3/P13).
const seen = new Map() // sessionId -> {key, atMs}
const known = new Map() // sessionId -> last seen status key

export function resetStatusSince() {
  seen.clear()
  known.clear()
}

export function recordStatuses(sessions, nowMs = Date.now()) {
  const present = new Set()
  for (const s of sessions) {
    const id = s?.session_id
    if (!id) continue
    present.add(id)
    const key = displayStatus(s).key
    const prev = known.get(id)
    if (prev !== undefined && prev !== key) seen.set(id, { key, atMs: nowMs })
    known.set(id, key)
  }
  for (const id of Array.from(known.keys())) {
    if (!present.has(id)) { known.delete(id); seen.delete(id) }
  }
}

export function sinceMs(session) {
  const entry = seen.get(session?.session_id)
  if (entry && entry.key === displayStatus(session).key) return entry.atMs
  return activityMs(session)
}

/** Watch a getter returning the sessions array; call once from PortfolioRows. */
export function usePortfolioStatusSince(getSessions) {
  watch(
    () => getSessions().map((s) => `${s?.session_id}|${displayStatus(s).key}`).join(','),
    () => recordStatuses(getSessions()),
    { immediate: true }
  )
  // Statuses changed while the view was away were not observed: drop the map so the age falls back
  // to the chain instead of being stamped with the time of the next mount.
  onScopeDispose(resetStatusSince)
  return { sinceMs }
}
