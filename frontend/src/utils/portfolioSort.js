// Portfolio sort (issue #2440, P7). Pure: the Portfolio owns its sort, independent of the overview's.
// Each option has a default direction (AC9) that the owner can reverse (issue #2506). Reversing flips only the
// PRIMARY key: missing values (no created_at / never active) stay last, the `order` tie-break, the live-last rank
// of 'quiet' and the final session id tie-break keep their direction, so the order stays a deterministic total
// order whatever the input order and equal rows never swap between directions.
import { activityMs } from '@/utils/portfolioLabels'
import { displayStatus } from '@/utils/portfolioStatus'

export const SORT_OPTIONS = Object.freeze([
  { key: 'created', label: 'Created', hint: 'oldest first', reverseHint: 'newest first' },
  { key: 'name', label: 'Name', hint: 'A to Z', reverseHint: 'Z to A' },
  { key: 'activity', label: 'Most recent activity', hint: 'newest first', reverseHint: 'oldest first' },
  { key: 'quiet', label: 'Longest quiet', hint: 'quiet longest first, live last', reverseHint: 'quiet shortest first, live last' },
])
export const SORT_KEYS = SORT_OPTIONS.map((o) => o.key)
export const DEFAULT_SORT = 'created'
export const SORT_DIRS = Object.freeze(['default', 'reverse'])
export const DEFAULT_SORT_DIR = 'default'

const LIVE = new Set(['processing', 'paused', 'starting'])
const idOf = (s) => String(s?.session_id ?? '')
const byId = (a, b) => idOf(a).localeCompare(idOf(b))

function time(v) {
  if (v == null || v === '') return null
  const t = typeof v === 'number' ? v : Date.parse(v)
  return Number.isFinite(t) ? t : null
}
// Ascending (dir 1) or descending (dir -1); null always last.
function cmpNullLast(x, y, dir = 1) {
  if (x === null && y === null) return 0
  if (x === null) return 1
  if (y === null) return -1
  return dir * (x - y)
}
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** @param {string} sort @param {boolean} [reversed] flip the primary key's direction (see header)
 * @returns {(a: object, b: object) => number} */
export function makeComparator(sort, reversed = false) {
  const rv = reversed ? -1 : 1
  switch (sort) {
    case 'name':
      return (a, b) =>
        rv * String(a?.name ?? '').localeCompare(String(b?.name ?? ''), undefined, { numeric: true, sensitivity: 'base' }) || byId(a, b)
    case 'activity':
      return (a, b) => cmpNullLast(activityMs(a), activityMs(b), -rv) || byId(a, b)
    case 'quiet': {
      // rank 0: has activity (ascending = longest quiet first), 1: never active, 2: live (not quiet)
      const rank = (s) => (LIVE.has(displayStatus(s).key) ? 2 : activityMs(s) === null ? 1 : 0)
      return (a, b) => {
        const ra = rank(a)
        const rb = rank(b)
        if (ra !== rb) return ra - rb
        return cmpNullLast(activityMs(a), activityMs(b), rv) || byId(a, b)
      }
    }
    case 'created':
    default:
      return (a, b) =>
        cmpNullLast(time(a?.created_at), time(b?.created_at), rv) || cmpNullLast(num(a?.order), num(b?.order)) || byId(a, b)
  }
}
