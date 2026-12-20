import { watch } from 'vue'
import { displayStatus } from '@/utils/portfolioStatus'
import { activityMs } from '@/utils/portfolioLabels'
import { STINT_TYPES } from '@/utils/portfolioTimeline'

// Issue #2436 (P4): live stints without a refetch. Watches the session store's display status and
// feeds transitions to the stints store (which closes / opens stints at the server-aligned now).
// The first sight of a session at mount records nothing (the fetched open stint is the base); a
// session that first appears LATER with a stint-type status opens a stint at its activity time,
// clamped to now. The overlay lives in the stints store, so a reconcile refetch replaces it.
export function usePortfolioLiveStints(getSessions, stintsStore) {
  const known = new Map() // sessionId -> status key
  let initial = true
  const stop = watch(
    () => getSessions().map((s) => `${s?.session_id}|${displayStatus(s).key}`).join(','),
    () => {
      const now = stintsStore.alignedNow()
      const present = new Set()
      for (const s of getSessions()) {
        const id = s?.session_id
        if (!id) continue
        present.add(id)
        const key = displayStatus(s).key
        const prev = known.get(id)
        known.set(id, key)
        if (prev === undefined) {
          // While the base is still loading, a new session is part of it (the response carries its stints).
          if (!initial && stintsStore.status !== 'loading' && STINT_TYPES.includes(key)) {
            const at = activityMs(s)
            stintsStore.openLive(id, key, Number.isFinite(at) ? Math.min(at, now) : now)
          }
        } else if (prev !== key) {
          stintsStore.recordTransition(id, { prevKey: prev, nextKey: key, atMs: now })
        }
      }
      for (const id of Array.from(known.keys())) if (!present.has(id)) known.delete(id)
      initial = false
    },
    { immediate: true }
  )
  return { stop }
}
