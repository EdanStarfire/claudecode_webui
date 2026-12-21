// Portfolio sort (issue #2440, P7). Pure: the Portfolio owns its sort, independent of the overview's.
// Each option has ONE fixed direction (AC9); every comparator ends in the session id, so the order is a
// deterministic total order whatever the input order.
import { activityMs } from '@/utils/portfolioLabels'
import { displayStatus } from '@/utils/portfolioStatus'

export const SORT_OPTIONS = Object.freeze([
  { key: 'created', label: 'Created', hint: 'oldest first' },
  { key: 'name', label: 'Name', hint: 'A to Z' },
  { key: 'activity', label: 'Most recent activity', hint: 'newest first' },
  { key: 'quiet', label: 'Longest quiet', hint: 'quiet longest first, live last' },
])
export const SORT_KEYS = SORT_OPTIONS.map((o) => o.key)
export const DEFAULT_SORT = 'created'

const LIVE = new Set(['processing', 'paused', 'starting'])
const idOf = (s) => String(s?.session_id ?? '')
const byId = (a, b) => idOf(a).localeCompare(idOf(b))

function time(v) {
  if (v == null || v === '') return null
  const t = typeof v === 'number' ? v : Date.parse(v)
  return Number.isFinite(t) ? t : null
}
// Ascending, null last.
function cmpNullLast(x, y) {
  if (x === null && y === null) return 0
  if (x === null) return 1
  if (y === null) return -1
  return x - y
}
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** @returns {(a: object, b: object) => number} */
export function makeComparator(sort) {
  switch (sort) {
    case 'name':
      return (a, b) =>
        String(a?.name ?? '').localeCompare(String(b?.name ?? ''), undefined, { numeric: true, sensitivity: 'base' }) || byId(a, b)
    case 'activity':
      return (a, b) => cmpNullLast(negate(activityMs(a)), negate(activityMs(b))) || byId(a, b)
    case 'quiet': {
      // rank 0: has activity (ascending = longest quiet first), 1: never active, 2: live (not quiet)
      const rank = (s) => (LIVE.has(displayStatus(s).key) ? 2 : activityMs(s) === null ? 1 : 0)
      return (a, b) => {
        const ra = rank(a)
        const rb = rank(b)
        if (ra !== rb) return ra - rb
        return cmpNullLast(activityMs(a), activityMs(b)) || byId(a, b)
      }
    }
    case 'created':
    default:
      return (a, b) =>
        cmpNullLast(time(a?.created_at), time(b?.created_at)) || cmpNullLast(num(a?.order), num(b?.order)) || byId(a, b)
  }
}
function negate(v) { return v === null ? null : -v }
