// Portfolio status counts, filters and search (issue #2439, P6). Pure: no stores, no DOM.
// Counts and the status filter use `labelKind` (the same first-match order as the row labels), so a
// count, the filtered rows and the "paused · 2h" label can never disagree.
import { activityMs, labelKind } from '@/utils/portfolioLabels'
import { displayStatus } from '@/utils/portfolioStatus'
import { NO_PROJECT_ID } from '@/utils/portfolioScope'
import { DEFAULT_GROUPING } from '@/utils/portfolioGrouping'
import { DEFAULT_SORT } from '@/utils/portfolioSort'
import { DEFAULT_RANGE } from '@/utils/portfolioView'

export const QUERY_MAX = 200
const QUERY_DISPLAY_MAX = 24

const COUNTED = new Set(['processing', 'paused', 'error', 'unread', 'quiet', 'stopped'])

/**
 * The count bucket of one session, or null (starting, and idle with recent or unknown activity, belong
 * to no count). A session is in at most one bucket.
 */
export function classifySession({ session, unread = false, nowMs }) {
  const kind = labelKind({ status: displayStatus(session).key, unread, nowMs, quietSinceMs: activityMs(session) })
  return COUNTED.has(kind) ? kind : null
}

/**
 * Issue #2508: Idle is the one status that is NOT a bucket. It means "display status idle" (active,
 * not processing), so it overlaps Unread and Quiet over 5 days (an idle session that is unread or quiet
 * is counted in both). Every other status stays a single first-match bucket.
 */
export const isIdleSession = (session) => displayStatus(session).key === 'idle'

/** Does the session match the status filter `key` (an exclusive bucket, or the overlapping Idle)? */
export function matchesStatus({ session, key, unread = false, nowMs }) {
  if (key === 'idle') return isIdleSession(session)
  return classifySession({ session, unread, nowMs }) === key
}

/** One O(n) pass: {processing, paused, error, unread, idle, quiet, stopped}. */
export function countStatuses(sessions, { isUnread = () => false, nowMs }) {
  const out = { processing: 0, paused: 0, error: 0, unread: 0, idle: 0, quiet: 0, stopped: 0 }
  for (const s of sessions) {
    const k = classifySession({ session: s, unread: !!isUnread(s?.session_id), nowMs })
    if (k) out[k]++
    if (isIdleSession(s)) out.idle++
  }
  return out
}

const dot = (state, isProcessing = false) => displayStatus({ state, is_processing: isProcessing })

/** Ordered table behind the bar buttons, the panel Status list and the Key. */
export const STATUS_FILTERS = Object.freeze([
  { key: 'processing', label: 'Processing', status: dot('active', true), unread: false },
  { key: 'paused', label: 'Paused on you', status: dot('paused'), unread: false },
  { key: 'error', label: 'Error', status: dot('error'), unread: false },
  { key: 'unread', label: 'Unread', status: dot('active'), unread: true },
  { key: 'idle', label: 'Idle', status: dot('active'), unread: false },
  { key: 'quiet', label: 'Quiet over 5 days', status: dot('active'), unread: false },
  { key: 'stopped', label: 'Stopped', status: dot('stopped'), unread: false },
])

export const statusFilterLabel = (key) => STATUS_FILTERS.find((f) => f.key === key)?.label ?? ''

/**
 * Predicate for the row model, or null when no filter / search is active.
 * Search: trimmed, case-insensitive substring (never a regex) on session name, role and the group's
 * display name; the synthetic "No project" group is not matched by name. Status AND query AND custom groups
 * (`customGroups`: Set of `cg:` keys; `customGroupKeyOf(session, project)` gives a session's key, null = none, so
 * sessions without a project never match an active group filter) AND global groups (`globalGroups`: Set of `gg:` keys,
 * `globalGroupKeyOf(session)`: `gg:<id>` or `gg:none`).
 * @returns {null | ((session: object, group: {id: string, name: string}) => boolean)}
 */
export function makeSessionFilter({ status = null, query = '', nowMs, isUnread = () => false, customGroups = null, customGroupKeyOf = () => null, globalGroups = null, globalGroupKeyOf = () => null }) {
  const q = String(query ?? '').trim().toLowerCase()
  const cg = customGroups && customGroups.size ? customGroups : null
  const gg = globalGroups && globalGroups.size ? globalGroups : null
  if (!status && !q && !cg && !gg) return null
  const groupLower = new Map()
  return (session, group) => {
    // Issue #2507: custom group (any selected (project, group) pair), AND with status and search.
    if (cg && !cg.has(customGroupKeyOf(session, group))) return false
    // Issue #2553: global group (any selected key), AND with the other kinds; sessions without a group are `gg:none`.
    if (gg && !gg.has(globalGroupKeyOf(session))) return false
    if (status && !matchesStatus({ session, key: status, unread: !!isUnread(session?.session_id), nowMs })) return false
    if (!q) return true
    if (String(session?.name ?? '').toLowerCase().includes(q)) return true
    if (String(session?.role ?? '').toLowerCase().includes(q)) return true
    if (group && group.id !== NO_PROJECT_ID) {
      let g = groupLower.get(group.id)
      if (g === undefined) { g = String(group.name ?? '').toLowerCase(); groupLower.set(group.id, g) }
      if (g.includes(q)) return true
    }
    return false
  }
}

/** Display text for a search term: trimmed, cut to 24 characters with an ellipsis. */
export function truncateQuery(query) {
  const q = String(query ?? '').trim()
  return q.length > QUERY_DISPLAY_MAX ? `${q.slice(0, QUERY_DISPLAY_MAX)}…` : q
}

/**
 * Parts of the scope summary line. `flat` is the "flat while filtering" note.
 * @returns {{grouping: string, groups: string|null, groupsFull: string|null, global: string|null, globalFull: string|null, search: string|null, searchFull: string|null, status: string|null, flat: boolean}}
 */
export function scopeSummaryParts({ groupingLabel = 'by project', query = '', status = null, groupLabels = [], globalLabels = [] }) {
  const q = String(query ?? '').trim()
  return {
    groups: groupLabels.length === 0 ? null : groupLabels.length <= 2 ? `Group: ${groupLabels.join(', ')}` : `${groupLabels.length} groups`,
    groupsFull: groupLabels.length ? groupLabels.join(', ') : null,
    global: globalLabels.length === 0 ? null : globalLabels.length <= 2 ? `Global: ${globalLabels.join(', ')}` : `${globalLabels.length} global groups`,
    globalFull: globalLabels.length ? globalLabels.join(', ') : null,
    grouping: groupingLabel,
    search: q ? truncateQuery(q) : null,
    searchFull: q || null,
    status: status ? statusFilterLabel(status) : null,
    flat: !!(q || status || groupLabels.length || globalLabels.length),
  }
}

/**
 * Issue #2612: how many options / filters differ from their defaults (the compact options button's badge): search text, status,
 * each selected project or global group, grouping, sort, direction, density, time range.
 */
export function changedOptionsCount({ query = '', status = null, groups = 0, globalGroups = 0, grouping, sort, sortReversed = false, density, range }) {
  return (String(query ?? '').trim() !== '' ? 1 : 0) + (status ? 1 : 0) + groups + globalGroups
    + (grouping !== DEFAULT_GROUPING ? 1 : 0) + (sort !== DEFAULT_SORT ? 1 : 0) + (sortReversed ? 1 : 0)
    + (density !== 'normal' ? 1 : 0) + (range !== undefined && range !== DEFAULT_RANGE ? 1 : 0)
}
