// Portfolio row model (issue #2429, P2). Pure: stores in, a flat DFS row list out.
// The same function yields the footer counts, so footer == visible rows (AC22).
import { NO_PROJECT_ID, assignSessions, isProcessing } from '@/utils/portfolioScope'
import { agentAddress } from '@/utils/reachAddress'
import { displayStatus } from '@/utils/portfolioStatus'
import { activityMs } from '@/utils/portfolioLabels'
import { NO_PROJECT_NAME, groupByGlobal, groupByProject, groupByStatus, isHierarchical, sessionGlobalGroup } from '@/utils/portfolioGrouping'

export { NO_PROJECT_ID, assignSessions }
export { NO_PROJECT_NAME }
export const projectKey = (id) => `p:${id}`
export const sessionKey = (id) => `s:${id}`

const validId = (v) => typeof v === 'string' && v.length > 0

function countOf(list) {
  let processing = 0
  for (const s of list) if (isProcessing(s)) processing++
  return { sessions: list.length, processing }
}

// Parent links inside one project: only a parent present in the same set counts; self and
// malformed ids are roots; each cycle is broken at its first member in sort order (deterministic).
function parentMap(list, cmp) {
  const ids = new Set(list.map((s) => s.session_id))
  const byId = new Map(list.map((s) => [s.session_id, s]))
  const parent = new Map()
  for (const s of list) {
    const p = s.parent_overseer_id
    parent.set(s.session_id, validId(p) && p !== s.session_id && ids.has(p) ? p : null)
  }
  const done = new Set()
  for (const start of ids) {
    const path = []
    const pos = new Map()
    let cur = start
    while (cur && !done.has(cur)) {
      if (pos.has(cur)) {
        const cycle = path.slice(pos.get(cur)).map((id) => byId.get(id)).sort(cmp)
        parent.set(cycle[0].session_id, null)
        break
      }
      pos.set(cur, path.length)
      path.push(cur)
      cur = parent.get(cur)
    }
    for (const id of path) done.add(id)
  }
  return parent
}

// Children/roots of one or several lists; parent links never cross lists (= projects).
function layout(lists, hier, compare) {
  const kids = new Map()
  const roots = []
  for (const list of lists) {
    const parent = hier ? parentMap(list, compare) : new Map()
    for (const s of list) {
      const p = parent.get(s.session_id)
      if (p) {
        if (!kids.has(p)) kids.set(p, [])
        kids.get(p).push(s)
      } else roots.push(s)
    }
  }
  roots.sort(compare)
  for (const arr of kids.values()) arr.sort(compare)
  const descendants = (id) => (kids.get(id) || []).reduce((n, c) => n + 1 + descendants(c.session_id), 0)
  return { roots, kids, descendants }
}

/**
 * @param {object} p
 * @param {object[]} p.projects ordered projects
 * @param {object[]} p.sessions all sessions
 * @param {string} p.scope 'all' or a project id
 * @param {Set<string>} p.collapsed keys (`p:<id>` / `st:<status>` / `gg:<group>` / `s:<id>`)
 * @param {(a: object, b: object) => number} p.compare sibling order
 * @param {(id: string) => boolean} [p.isUnread]
 * @param {((session: object, project: {id: string, name: string}) => boolean) | null} [p.filter]
 *   issue #2439: when set, every match is a flat root at depth 1 (no parents, no session carets), empty
 *   groups are dropped, group items / counts cover the SHOWN sessions only (`totalCount` = unfiltered).
 *   Group collapse is honoured, `s:` keys are neither read nor written; `collapsed` is never mutated.
 *   The predicate gets the session's PROJECT whatever the grouping.
 * @param {{group_id: string, name: string}[]} [p.globalGroups] issue #2551: ordered global group definitions (`global` grouping and the row chips)
 * @param {'project'|'status'|'global'|'none'} [p.grouping] issue #2440. Hierarchy (parents, carets, `s:`
 *   collapse) exists in project and none only; status and global are always flat; none emits no group rows
 *   (per-project parent trees, roots of all projects sorted together).
 * @returns {{rows: object[], counts: {sessions: number, processing: number},
 *           byProject: Map<string, {sessions: number, processing: number}>, shown: number, filtered: boolean,
 *           shownIds: string[], projectOf: Map<string, string>}}
 *   issue #2458: `shownIds` = every session passing scope + filter + search whatever the collapse state
 *   (`shownIds.length === shown`); `projectOf` = session id -> project id (NO_PROJECT_ID for none).
 */
export function buildPortfolioRows({ projects, sessions, scope, collapsed, compare, isUnread = () => false, filter = null, grouping = 'project', globalGroups = [] }) {
  const assigned = assignSessions(projects, sessions, { includeSystem: true })
  const projGroups = groupByProject(projects, assigned, scope)
  const projectOf = new Map()
  for (const g of projGroups) for (const s of g.list) projectOf.set(s.session_id, { id: g.id, name: g.name })
  const hierarchical = isHierarchical(grouping)
  const globalById = new Map(globalGroups.map((g) => [g.group_id, g]))
  // Issue #2551: a session row names its project in the global grouping and its global group in project / status.
  const chips = (s) => {
    if (grouping === 'global') return { projectName: projectOf.get(s.session_id)?.name ?? null }
    if (grouping === 'project' || grouping === 'status') {
      const gg = sessionGlobalGroup(s, globalById)
      return gg ? { globalGroupName: gg.name } : {}
    }
    return {}
  }
  // Issue #2746: a parent in another project is no hierarchy here; the row names it, a parent names its cross-project children.
  const sessionById = new Map(sessions.map((s) => [s.session_id, s]))
  const asLink = (s) => ({ id: s.session_id, name: s.name || s.session_id, address: agentAddress(s, projects) })
  const crossLinks = (s) => {
    const parent = s.parent_overseer_id ? sessionById.get(s.parent_overseer_id) : null
    const kids = (s.child_minion_ids || []).map((c) => sessionById.get(c)).filter((c) => c && c.project_id !== s.project_id)
    return {
      ...(parent && parent.project_id !== s.project_id ? { crossParent: asLink(parent) } : {}),
      ...(kids.length ? { crossChildren: kids.map(asLink) } : {}),
    }
  }
  let groups
  if (grouping === 'status') groups = groupByStatus(projGroups.flatMap((g) => g.list), isUnread)
  else if (grouping === 'global') groups = groupByGlobal(globalGroups, assigned, projGroups.flatMap((g) => g.list))
  else groups = projGroups

  const rows = []
  const byProject = new Map()
  const all = []
  let shown = 0
  const emit = (lists, depth0, g) => {
    const { roots, kids, descendants } = layout(lists, hierarchical && !filter, compare)
    const walk = (s, depth) => {
      const children = kids.get(s.session_id) || []
      const key = sessionKey(s.session_id)
      const open = filter || !hierarchical ? true : !collapsed.has(key)
      rows.push({
        type: 'session', key, id: s.session_id, session: s, ...(s.system_kind ? { systemKind: s.system_kind } : {}), projectId: projectOf.get(s.session_id)?.id ?? g?.projectId ?? null, depth,
        ...(g ? {} : { level: depth }),
        hasChildren: children.length > 0, childCount: children.length,
        descendantCount: children.length ? descendants(s.session_id) : 0,
        expanded: open, unread: !!isUnread(s.session_id), ...chips(s), ...crossLinks(s),
      })
      if (open) for (const c of children) walk(c, depth + 1)
    }
    for (const r of roots) walk(r, depth0)
  }

  if (grouping === 'none') {
    const lists = []
    for (const g of projGroups) {
      const list = filter ? g.list.filter((s) => filter(s, projectOf.get(s.session_id))) : g.list
      if (!list.length) continue
      shown += list.length
      byProject.set(g.id, countOf(list))
      all.push(...list)
      lists.push(list)
    }
    emit(lists, 1, null)
    return { rows, counts: countOf(all), byProject, shown, filtered: !!filter, shownIds: all.map((s) => s.session_id), projectOf: new Map([...projectOf].map(([id, p]) => [id, p.id])) }
  }

  for (const g of groups) {
    g.totalCount = g.list.length
    if (filter) g.list = g.list.filter((s) => filter(s, projectOf.get(s.session_id)))
    // Global: an empty defined group stays visible (in any scope) without a filter (user-managed, so sessions of a single
    // project can be moved into it); "No global group" never.
    const keepEmpty = grouping === 'global' ? !filter && !g.synthetic : !filter && grouping === 'project'
    if (!g.list.length && !keepEmpty) continue
    shown += g.list.length
    byProject.set(g.id, countOf(g.list))
    all.push(...g.list)
    const unreadCount = g.list.reduce((n, s) => n + (isUnread(s.session_id) ? 1 : 0), 0)
    const items = g.list.map((s) => ({ id: s.session_id, status: displayStatus(s).key, activityMs: activityMs(s) }))
    const expanded = !collapsed.has(g.key)
    rows.push({
      type: 'group', key: g.key, id: g.id, kind: g.kind, name: g.name, label: g.label, cwd: g.cwd, projectId: g.projectId, ...(g.groupId ? { groupId: g.groupId } : {}), ...(g.systemKind ? { systemKind: g.systemKind } : {}), depth: 0,
      synthetic: !!g.synthetic, expanded, sessionCount: g.list.length, ...(filter ? { totalCount: g.totalCount } : {}), items, unreadCount,
      ...(g.kind === 'global' ? { programTotal: g.programTotal } : {}),
    })
    if (expanded) emit([g.list], 1, g)
  }
  return { rows, counts: countOf(all), byProject, shown, filtered: !!filter, shownIds: all.map((s) => s.session_id), projectOf: new Map([...projectOf].map(([id, p]) => [id, p.id])) }
}
