// Portfolio scope logic (issue #2428). Pure functions over the existing stores' data; no fetches.

export const ALL_SCOPE = 'all'

/**
 * Resolve the `?project=` query to a scope.
 * @param {string|string[]|null|undefined} queryProject raw route.query.project
 * @param {Map} projects projectStore.projects
 * @param {boolean} loaded uiStore.appDataStatus === 'loaded'
 * @returns {{scope: string, unknown: boolean, pending: boolean}}
 *   While the app data is not loaded the result is `pending` (never `unknown`), so a cold load of
 *   /portfolio?project=X shows no notice and the URL is not rewritten early.
 */
export function resolveScope(queryProject, projects, loaded) {
  const raw = Array.isArray(queryProject) ? queryProject[0] : queryProject
  if (!raw) return { scope: ALL_SCOPE, unknown: false, pending: false }
  if (!loaded) return { scope: ALL_SCOPE, unknown: false, pending: true }
  if (projects && projects.has(raw)) return { scope: raw, unknown: false, pending: false }
  return { scope: ALL_SCOPE, unknown: true, pending: false }
}

// Same rule as getStatusBarSegments: processing = active and is_processing.
export function isProcessing(session) {
  return !!session && session.state === 'active' && !!session.is_processing
}

function countList(sessionList) {
  let processing = 0
  for (const s of sessionList) if (isProcessing(s)) processing++
  return { total: sessionList.length, processing }
}

/**
 * Counts for a scope. All = every session in the store (project-less sessions included);
 * a project = its session_ids that exist in the store.
 * @returns {{total: number, processing: number}}
 */
export function countSessions(scope, projects, sessionsMap) {
  if (scope === ALL_SCOPE || !scope) return countList(Array.from(sessionsMap.values()))
  const project = projects.get(scope)
  if (!project) return { total: 0, processing: 0 }
  const list = []
  for (const sid of project.session_ids || []) {
    const s = sessionsMap.get(sid)
    if (s) list.push(s)
  }
  return countList(list)
}

/** Per-project session totals for the dropdown: Map(projectId -> total). */
export function projectCounts(projects, sessionsMap) {
  const out = new Map()
  for (const [id, project] of projects) {
    let n = 0
    for (const sid of project.session_ids || []) if (sessionsMap.has(sid)) n++
    out.set(id, n)
  }
  return out
}
