// The fleet-state bucket of a session (issue #2682): the one rule shared by the top bar accent and the
// At a Glance status line. Pure; never throws. Starting counts as Working, stopped as Off, ephemeral as none.
import { displayStatus } from '@/utils/portfolioStatus'

export const BUCKETS = Object.freeze(['working', 'waiting', 'error', 'idle', 'off'])

/** Order of the top bar shares, left to right; idle and off never show a share. */
export const ACCENT_BUCKETS = Object.freeze(['working', 'waiting', 'error'])

export const BUCKET_LABELS = Object.freeze({
  working: 'Working', waiting: 'Waiting on you', error: 'Error', idle: 'Idle', off: 'Off',
})

const BY_STATUS_KEY = { processing: 'working', starting: 'working', paused: 'waiting', error: 'error', idle: 'idle', stopped: 'off' }

/** Bucket of a displayStatus key (`processing|starting|paused|error|idle|stopped`). */
export const bucketOfStatusKey = (key) => BY_STATUS_KEY[key] || 'off'

/** Bucket of a session whatever its ephemeral flag (callers that already excluded ephemeral ones). */
export const stateBucket = (session) => bucketOfStatusKey(displayStatus(session).key)

/** @returns {'working'|'waiting'|'error'|'idle'|'off'|null} null for a missing or ephemeral session */
export function sessionBucket(session) {
  if (!session || typeof session !== 'object' || session.is_ephemeral) return null
  return stateBucket(session)
}

/** The accent buckets present in `sessions` (any iterable), in the fixed order working, waiting, error. */
export function presentAccentBuckets(sessions) {
  const seen = new Set()
  for (const s of sessions) {
    const b = sessionBucket(s)
    if (b && ACCENT_BUCKETS.includes(b)) seen.add(b)
    if (seen.size === ACCENT_BUCKETS.length) break
  }
  return ACCENT_BUCKETS.filter((b) => seen.has(b))
}
