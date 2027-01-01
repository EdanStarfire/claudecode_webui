import { isSystem } from './systemKind'

/**
 * Issue #2746: the parent picker. Every project is listed (the session's own first) with the sessions of
 * each as a tree under its same-project parents; a session whose parent lives in another project is a root
 * of its own project here. Entries that cannot be chosen stay visible with the reason.
 *
 * @param {{subject: object, sessions: object[], projects: object[]}} p  sessions/projects are plain objects
 * @returns {{groups: {projectId: string, projectName: string, own: boolean, items: object[]}[], noParentAllowed: boolean}}
 */
export function buildParentTargets({ subject, sessions, projects }) {
  const byId = new Map(sessions.map((s) => [s.session_id, s]))
  const below = new Set()
  const walk = (id) => {
    for (const c of byId.get(id)?.child_minion_ids || []) {
      if (!below.has(c)) {
        below.add(c)
        walk(c)
      }
    }
  }
  walk(subject.session_id)

  const reasonFor = (s) => {
    if (s.session_id === subject.session_id) return 'This is the session itself'
    if (below.has(s.session_id)) return 'Below this session: it would close a loop'
    if (s.is_ephemeral || isSystem(s)) return 'Ephemeral and system sessions cannot be parents'
    return null
  }

  const ordered = [...projects].sort((a, b) =>
    (a.project_id === subject.project_id ? -1 : 0) - (b.project_id === subject.project_id ? -1 : 0) ||
    (a.order ?? 0) - (b.order ?? 0))
  const groups = []
  for (const project of ordered) {
    const inProject = sessions.filter((s) => s.project_id === project.project_id && !isSystem(s))
    const ids = new Set(inProject.map((s) => s.session_id))
    const kids = (s) => (s.child_minion_ids || []).map((c) => byId.get(c)).filter((c) => c && ids.has(c.session_id))
    const roots = inProject.filter((s) => !s.parent_overseer_id || !ids.has(s.parent_overseer_id))
    const items = []
    const seen = new Set()
    const add = (s, depth) => {
      if (seen.has(s.session_id)) return
      seen.add(s.session_id)
      const reason = reasonFor(s)
      items.push({
        id: s.session_id, name: s.name || s.session_id, depth, projectId: project.project_id,
        projectName: project.name, disabled: !!reason, reason,
        current: subject.parent_overseer_id === s.session_id,
      })
      kids(s).forEach((k) => add(k, depth + 1))
    }
    roots.forEach((r) => add(r, 0))
    if (items.length) {
      groups.push({ projectId: project.project_id, projectName: project.name, own: project.project_id === subject.project_id, items })
    }
  }
  return { groups, noParentAllowed: true }
}
