// Portfolio selection rules (issue #2458, P9). Pure: ids and plain model objects in, ids / counts out.
// No Vue, no stores. The controller (composables/usePortfolioSelection.js) wires these to the page.
import { NO_PROJECT_ID } from '@/utils/portfolioScope'
import { hasFinishedTurn } from '@/utils/sessionRules'

const lower = (v) => String(v ?? '').toLowerCase()
const sessionIdOfKey = (key) => (typeof key === 'string' && key.startsWith('s:') ? key.slice(2) : key)
export { sessionIdOfKey }

/** Session ids of the rows on screen, in display order (rows of collapsed groups / parents are absent). */
export function visibleSessionIds(rows) {
  const out = []
  for (const r of rows || []) if (r.type === 'session') out.push(r.id)
  return out
}

/**
 * Inclusive id range between two ids of `order`, either direction. A missing anchor or target (collapsed,
 * filtered out, deleted) falls back to the target alone, so a range never selects what is not on screen.
 */
export function rangeBetween(order, anchorId, targetId) {
  const a = order.indexOf(anchorId)
  const t = order.indexOf(targetId)
  if (t < 0) return []
  if (a < 0) return [targetId]
  return order.slice(Math.min(a, t), Math.max(a, t) + 1)
}

/** 'none' | 'some' | 'all'. An empty id list is 'none' (never a vacuous 'all'). */
export function triState(ids, selected) {
  if (!ids.length) return 'none'
  let n = 0
  for (const id of ids) if (selected.has(id)) n++
  if (n === 0) return 'none'
  return n === ids.length ? 'all' : 'some'
}

/**
 * The session and all its descendants, read from a FULLY EXPANDED row list (depth-first, `depth`
 * increasing), so collapsed descendants are included. Rows built under a filter are flat, so only
 * shown sessions can appear. [] when the session is not in the list.
 */
export function subtreeIds(expandedRows, id) {
  const rows = expandedRows || []
  const i = rows.findIndex((r) => r.type === 'session' && r.id === id)
  if (i < 0) return []
  const out = [id]
  for (let j = i + 1; j < rows.length && rows[j].type === 'session' && rows[j].depth > rows[i].depth; j++) out.push(rows[j].id)
  return out
}

/** Ids of `ids` that still belong to the live (in-scope) set. Filter-hidden ids are live, so they stay. */
export function pruneIds(ids, liveIds) {
  const live = liveIds instanceof Set ? liveIds : new Set(liveIds)
  const next = new Set()
  for (const id of ids) if (live.has(id)) next.add(id)
  return next.size === ids.size ? ids : next
}

/**
 * What a batch could act on among `ids` (the selected AND shown sessions). One source for the bar
 * counts and the batch operations.
 *  reset: not starting / terminating (a stopped session can be reset like in the Manage modal); resetMidTurn: processing or paused among them.
 *  stop: not terminated (the overview's Stop Selected rule); start: not active / starting / error (the
 *  backend's startable states, an error session is recovered with Restart); midTurn: processing or paused
 *  among the stop targets; unread / read: per `isUnread`, not while processing, `read` also needs a finished turn (the row menu's Mark read / Mark unread rules); projects: distinct project ids (NO_PROJECT_ID kept).
 */
export function applicable(ids, sessionOf, { isUnread = () => false, projectOf = () => null } = {}) {
  const out = { total: 0, stop: [], start: [], reset: [], resetMidTurn: [], unread: [], read: [], midTurn: [], projects: [] }
  const projects = new Set()
  for (const id of ids) {
    const s = sessionOf(id)
    if (!s) continue
    out.total++
    const state = lower(s.state)
    if (state !== 'terminated') {
      out.stop.push(id)
      if (s.is_processing || state === 'paused') out.midTurn.push(id)
    }
    if (state === 'created' || state === 'paused' || state === 'terminated') out.start.push(id)
    if (state !== 'starting' && state !== 'terminating') {
      out.reset.push(id)
      if (s.is_processing || state === 'paused') out.resetMidTurn.push(id)
    }
    if (!s.is_processing) {
      if (isUnread(id)) out.unread.push(id)
      else if (hasFinishedTurn(s)) out.read.push(id)
    }
    projects.add(projectOf(id) ?? s.project_id ?? NO_PROJECT_ID)
  }
  out.projects = [...projects]
  return out
}

/**
 * Move to group (D5): enabled only when every selected-shown session belongs to ONE real project that has
 * at least one custom group. `project` = {id, groups:[{group_id, name}], assignments} for that project or
 * null. Returns {enabled, reason}.
 */
export function moveAvailability(projectIds, project) {
  if (projectIds.length === 0) return { enabled: false, reason: 'Select sessions first' }
  if (projectIds.length > 1) return { enabled: false, reason: 'Selected sessions are in different projects' }
  if (projectIds[0] === NO_PROJECT_ID) return { enabled: false, reason: 'Sessions without a project have no groups' }
  if (!project || !Array.isArray(project.groups) || project.groups.length === 0) return { enabled: false, reason: 'This project has no custom groups' }
  return { enabled: true, reason: '' }
}

/**
 * Menu items for Move to group: Unassigned plus the project's groups, the group ALL selected sessions are
 * already in left out (nothing to do there). Keys are `move:<group id>` like the row menu.
 */
export function moveTargetItems(project, ids) {
  if (!project) return []
  const groups = project.groups || []
  const currents = new Set(ids.map((id) => {
    const g = project.assignments?.[id]
    return g && groups.some((x) => x.group_id === g) ? g : 'unassigned'
  }))
  const common = currents.size === 1 ? [...currents][0] : null
  const out = []
  if (common !== 'unassigned') out.push({ key: 'move:unassigned', label: 'Unassigned' })
  for (const g of groups) if (g.group_id !== common) out.push({ key: `move:${g.group_id}`, label: g.name || 'Untitled' })
  return out
}
