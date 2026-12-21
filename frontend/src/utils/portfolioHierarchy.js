// Portfolio row model (issue #2429, P2). Pure: stores in, a flat DFS row list out.
// The same function yields the footer counts, so footer == visible rows (AC22).
import { NO_PROJECT_ID, assignSessions, isProcessing } from '@/utils/portfolioScope'
import { displayStatus } from '@/utils/portfolioStatus'
import { activityMs } from '@/utils/portfolioLabels'

export { NO_PROJECT_ID, assignSessions }
export const NO_PROJECT_NAME = 'No project'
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

/**
 * @param {object} p
 * @param {object[]} p.projects ordered projects
 * @param {object[]} p.sessions all sessions
 * @param {string} p.scope 'all' or a project id
 * @param {Set<string>} p.collapsed keys (`p:<id>` / `s:<id>`)
 * @param {(a: object, b: object) => number} p.compare sibling order
 * @param {(id: string) => boolean} [p.isUnread]
 * @param {((session: object, group: {id: string, name: string}) => boolean) | null} [p.filter]
 *   issue #2439: when set, every match is a flat root at depth 1 (no parents, no session carets), empty
 *   groups are dropped, group items / counts cover the SHOWN sessions only (`totalCount` = unfiltered).
 *   `p:` collapse is honoured, `s:` keys are neither read nor written; `collapsed` is never mutated.
 * @returns {{rows: object[], counts: {sessions: number, processing: number},
 *           byProject: Map<string, {sessions: number, processing: number}>, shown: number, filtered: boolean}}
 */
export function buildPortfolioRows({ projects, sessions, scope, collapsed, compare, isUnread = () => false, filter = null }) {
  const assigned = assignSessions(projects, sessions)
  const groups = []
  for (const p of projects) {
    if (scope !== 'all' && p.project_id !== scope) continue
    groups.push({ id: p.project_id, name: p.name || 'Untitled', cwd: p.working_directory || '', list: assigned.get(p.project_id) || [] })
  }
  if (scope === 'all' && assigned.has(NO_PROJECT_ID)) {
    groups.push({ id: NO_PROJECT_ID, name: NO_PROJECT_NAME, cwd: '', list: assigned.get(NO_PROJECT_ID), synthetic: true })
  }

  const rows = []
  const byProject = new Map()
  const all = []
  let shown = 0
  for (const g of groups) {
    g.totalCount = g.list.length
    if (filter) {
      g.list = g.list.filter((s) => filter(s, g))
      if (!g.list.length) continue
    }
    shown += g.list.length
    byProject.set(g.id, countOf(g.list))
    all.push(...g.list)
    const parent = filter ? new Map() : parentMap(g.list, compare)
    const kids = new Map()
    const roots = []
    for (const s of g.list) {
      const p = parent.get(s.session_id)
      if (p) {
        if (!kids.has(p)) kids.set(p, [])
        kids.get(p).push(s)
      } else roots.push(s)
    }
    roots.sort(compare)
    for (const arr of kids.values()) arr.sort(compare)
    const descendants = (id) => (kids.get(id) || []).reduce((n, c) => n + 1 + descendants(c.session_id), 0)

    const items = g.list.map((s) => ({ id: s.session_id, status: displayStatus(s).key, activityMs: activityMs(s) }))
    const gKey = projectKey(g.id)
    const expanded = !collapsed.has(gKey)
    rows.push({
      type: 'group', key: gKey, id: g.id, name: g.name, cwd: g.cwd, depth: 0, synthetic: !!g.synthetic,
      expanded, sessionCount: g.list.length, ...(filter ? { totalCount: g.totalCount } : {}), items,
    })
    if (!expanded) continue
    const walk = (s, depth) => {
      const children = kids.get(s.session_id) || []
      const key = sessionKey(s.session_id)
      const open = filter ? true : !collapsed.has(key)
      rows.push({
        type: 'session', key, id: s.session_id, session: s, projectId: g.id, depth,
        hasChildren: children.length > 0, childCount: children.length,
        descendantCount: children.length ? descendants(s.session_id) : 0,
        expanded: open, unread: !!isUnread(s.session_id),
      })
      if (open) for (const c of children) walk(c, depth + 1)
    }
    for (const r of roots) walk(r, 1)
  }
  return { rows, counts: countOf(all), byProject, shown, filtered: !!filter }
}
