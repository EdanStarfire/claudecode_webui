// Portfolio grouping strategies (issue #2440, P7). Pure: each returns ordered groups
// `{kind, id, key, name, label, cwd, projectId, list, synthetic?}`; buildPortfolioRows turns them into rows.
import { NO_PROJECT_ID } from '@/utils/portfolioScope'
import { labelKind } from '@/utils/portfolioLabels'
import { displayStatus } from '@/utils/portfolioStatus'

export const GROUPINGS = Object.freeze([
  { key: 'project', label: 'Project', summary: 'by project' },
  { key: 'status', label: 'Status', summary: 'by status' },
  { key: 'custom', label: 'Custom group', summary: 'custom groups' },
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
