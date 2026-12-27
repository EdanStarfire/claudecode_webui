// Portfolio grouping strategies (issue #2440, P7). Pure: each returns ordered groups
// `{kind, id, key, name, label, cwd, projectId, list, synthetic?}`; buildPortfolioRows turns them into rows.
import { NO_PROJECT_ID } from '@/utils/portfolioScope'
import { labelKind } from '@/utils/portfolioLabels'
import { displayStatus } from '@/utils/portfolioStatus'

export const GROUPINGS = Object.freeze([
  { key: 'project', label: 'Project', summary: 'by project' },
  { key: 'status', label: 'Status', summary: 'by status' },
  { key: 'custom', label: 'Custom group', summary: 'custom groups' },
  { key: 'global', label: 'Global group', summary: 'global groups' },
  { key: 'none', label: 'None', summary: 'no grouping' },
])
export const GROUPING_KEYS = GROUPINGS.map((g) => g.key)
export const DEFAULT_GROUPING = 'project'
export const NO_PROJECT_NAME = 'No project'
export const UNASSIGNED_NAME = 'Unassigned'
/** Hierarchy (parent links, session carets) exists in these groupings only. */
export const isHierarchical = (grouping) => grouping === 'project' || grouping === 'none'

export const STATUS_GROUPS = Object.freeze([
  { key: 'error', name: 'Error' },
  { key: 'paused', name: 'Paused on you' },
  { key: 'processing', name: 'Processing' },
  { key: 'unread', name: 'Unread' },
  { key: 'idle', name: 'Idle' },
  { key: 'stopped', name: 'Stopped' },
])

export const statusGroupKey = (key) => `st:${key}`
export const customGroupKey = (projectId, groupId) => `cg:${projectId}:${groupId}`
export const GLOBAL_NONE_ID = 'none'
export const NO_GLOBAL_GROUP_NAME = 'No global group'
export const globalGroupKey = (groupId) => `gg:${groupId}`

/** The known global group of a session (by id), or null: a missing or dangling id reads as ungrouped. */
export const sessionGlobalGroup = (session, byId) => {
  const id = session?.global_group_id
  return typeof id === 'string' && id ? byId.get(id) || null : null
}

/** Bucket of one session: the shared `labelKind` order (no quiet), starting folds into Idle. */
export function statusBucket(session, unread) {
  const kind = labelKind({ status: displayStatus(session).key, unread: !!unread, nowMs: 0 })
  return kind === 'starting' || kind === 'quiet' ? 'idle' : kind
}

export function groupByProject(projects, assigned, scope) {
  const groups = []
  for (const p of projects) {
    if (scope !== 'all' && p.project_id !== scope) continue
    groups.push({
      kind: 'project', id: p.project_id, key: `p:${p.project_id}`, name: p.name || 'Untitled', label: p.name || 'Untitled',
      cwd: p.working_directory || '', projectId: p.project_id, list: assigned.get(p.project_id) || [],
    })
  }
  if (scope === 'all' && assigned.has(NO_PROJECT_ID)) {
    groups.push({
      kind: 'project', id: NO_PROJECT_ID, key: `p:${NO_PROJECT_ID}`, name: NO_PROJECT_NAME, label: NO_PROJECT_NAME, cwd: '',
      projectId: NO_PROJECT_ID, list: assigned.get(NO_PROJECT_ID), synthetic: true,
    })
  }
  return groups
}

export function groupByStatus(sessionsInScope, isUnread) {
  const buckets = new Map(STATUS_GROUPS.map((g) => [g.key, []]))
  for (const s of sessionsInScope) buckets.get(statusBucket(s, isUnread(s.session_id))).push(s)
  return STATUS_GROUPS.map((g) => ({
    kind: 'status', id: statusGroupKey(g.key), key: statusGroupKey(g.key), name: g.name, label: g.name, cwd: '', projectId: null,
    list: buckets.get(g.key),
  }))
}

/**
 * Per project its kanban groups in order, then Unassigned (also for a deleted group id). A label is
 * `Project › Group` when more than one project has sessions in scope.
 */
export function groupByCustom(projects, assigned, scope) {
  const proj = groupByProject(projects, assigned, scope)
  const qualify = proj.filter((g) => !g.synthetic).length > 1
  const out = []
  for (const pg of proj) {
    if (pg.synthetic) {
      out.push({ kind: 'custom', id: customGroupKey(NO_PROJECT_ID, '__none__'), key: `cg:${NO_PROJECT_ID}`, name: NO_PROJECT_NAME, label: NO_PROJECT_NAME, cwd: '', projectId: NO_PROJECT_ID, groupId: '__none__', list: pg.list })
      continue
    }
    const project = projects.find((p) => p.project_id === pg.id)
    const defs = Array.isArray(project?.kanban_groups) ? project.kanban_groups : []
    const assign = project?.kanban_group_assignments || {}
    const known = new Set(defs.map((d) => d.group_id))
    const lists = new Map(defs.map((d) => [d.group_id, []]))
    const unassigned = []
    for (const s of pg.list) {
      const gid = assign[s.session_id]
      if (gid && known.has(gid)) lists.get(gid).push(s)
      else unassigned.push(s)
    }
    const mk = (gid, name, list) => ({
      kind: 'custom', id: customGroupKey(pg.id, gid), key: customGroupKey(pg.id, gid), name,
      label: qualify ? `${pg.name} › ${name}` : name, qualifier: qualify ? pg.name : null, cwd: '', projectId: pg.id, groupId: gid, list,
    })
    for (const d of defs) out.push(mk(d.group_id, d.name || 'Untitled', lists.get(d.group_id)))
    out.push(mk('unassigned', UNASSIGNED_NAME, unassigned))
  }
  return out
}

/**
 * Issue #2507: the custom-group filter options for a scope. Groups are per project (as in the overview's
 * filter, which works on group ids within one project), so an option is one (project, group) pair keyed like
 * the grouping rows (`cg:<project>:<group>`), plus that project's Unassigned. Only projects that define at
 * least one group are offered; the label is `Project › Group` once more than one project in scope has groups.
 * @returns {{key: string, projectId: string, groupId: string, name: string, label: string, qualifier: string|null}[]}
 */
export function customGroupOptions(projects, scope) {
  const withGroups = projects.filter((p) => (scope === 'all' || p.project_id === scope) && Array.isArray(p.kanban_groups) && p.kanban_groups.length)
  const qualify = withGroups.length > 1
  const out = []
  for (const p of withGroups) {
    const pname = p.name || 'Untitled'
    const mk = (groupId, name) => ({
      key: customGroupKey(p.project_id, groupId), projectId: p.project_id, groupId, name,
      label: qualify ? `${pname} › ${name}` : name, qualifier: qualify ? pname : null,
    })
    for (const d of p.kanban_groups) out.push(mk(d.group_id, d.name || 'Untitled'))
    out.push(mk('unassigned', UNASSIGNED_NAME))
  }
  return out
}

/** Filter key of a session's custom group: its project's group, or that project's Unassigned (also for a deleted group id). */
export function sessionCustomGroupKey(project, sessionId) {
  if (!project) return null
  const gid = project.kanban_group_assignments?.[sessionId]
  const known = gid && Array.isArray(project.kanban_groups) && project.kanban_groups.some((d) => d.group_id === gid)
  return customGroupKey(project.project_id, known ? gid : 'unassigned')
}

/**
 * Issue #2551: global groups (they span projects). `inScope` = the sessions of the scope (project-less ones included
 * under All), `assigned` = every non-ephemeral session by project (program-wide totals for the tooltip). Groups in
 * definition order, then "No global group"; a dangling id lands in the last bucket. `programTotal` = members in ALL
 * projects. Empty buckets are returned; the row builder decides what to hide.
 */
export function groupByGlobal(globalGroups, assigned, inScope) {
  const known = new Map(globalGroups.map((g) => [g.group_id, g]))
  const lists = new Map(globalGroups.map((g) => [g.group_id, []]))
  const none = []
  for (const s of inScope) {
    const g = sessionGlobalGroup(s, known)
    if (g) lists.get(g.group_id).push(s)
    else none.push(s)
  }
  const totals = new Map()
  let noneTotal = 0
  for (const list of assigned.values()) {
    for (const s of list) {
      const g = sessionGlobalGroup(s, known)
      if (g) totals.set(g.group_id, (totals.get(g.group_id) || 0) + 1)
      else noneTotal++
    }
  }
  const mk = (id, name, list, programTotal) => ({
    kind: 'global', id, key: globalGroupKey(id), name, label: name, cwd: '', projectId: null, groupId: id, list, programTotal,
  })
  return [
    ...globalGroups.map((g) => mk(g.group_id, g.name, lists.get(g.group_id), totals.get(g.group_id) || 0)),
    { ...mk(GLOBAL_NONE_ID, NO_GLOBAL_GROUP_NAME, none, noneTotal), synthetic: true },
  ]
}

/**
 * Issue #2553: the global group filter options for a scope. Keys are `gg:<id>` (the grouping row keys) and `gg:none`
 * ("No global group"). Under All every defined group is offered (empty ones are shown by the grouping too); in a
 * single-project scope only groups with members in scope; `gg:none` only when a session in scope has no (known)
 * group. Nothing is offered while no global group exists.
 * @param {{group_id: string, name: string}[]} globalGroups ordered definitions
 * @param {object[]} inScope the sessions of the scope
 * @returns {{key: string, groupId: string, name: string, label: string}[]}
 */
export function globalGroupOptions(globalGroups, inScope, scope) {
  if (!globalGroups.length) return []
  const byId = new Map(globalGroups.map((g) => [g.group_id, g]))
  const used = new Set()
  let ungrouped = false
  for (const s of inScope) {
    const g = sessionGlobalGroup(s, byId)
    if (g) used.add(g.group_id); else ungrouped = true
  }
  const out = globalGroups
    .filter((g) => scope === 'all' || used.has(g.group_id))
    .map((g) => ({ key: globalGroupKey(g.group_id), groupId: g.group_id, name: g.name, label: g.name }))
  if (ungrouped) out.push({ key: globalGroupKey(GLOBAL_NONE_ID), groupId: GLOBAL_NONE_ID, name: NO_GLOBAL_GROUP_NAME, label: NO_GLOBAL_GROUP_NAME })
  return out
}

/** Filter key of a session's global group (`gg:<id>`), or `gg:none` for none / a dangling id. */
export const sessionGlobalGroupKey = (session, byId) => globalGroupKey(sessionGlobalGroup(session, byId)?.group_id ?? GLOBAL_NONE_ID)
