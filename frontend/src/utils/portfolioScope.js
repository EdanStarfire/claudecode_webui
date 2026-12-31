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

export const NO_PROJECT_ID = '__none__'
const validId = (v) => typeof v === 'string' && v.length > 0

/**
 * Assign each non-ephemeral session to a project: session.project_id if that project exists, else
 * the project listing it in session_ids, else the synthetic "No project" bucket.
 * `includeSystem` (issue #2723, the Portfolio only) also keeps the system sessions (the summarizer's debug
 * view); At a Glance and the fleet status never pass it, so they stay out of both.
 * @returns {Map<string, object[]>} projectId (or NO_PROJECT_ID) -> sessions
 */
export function assignSessions(projects, sessions, { includeSystem = false } = {}) {
  const byId = new Map(projects.map((p) => [p.project_id, p]))
  const listed = new Map()
  for (const p of projects) for (const sid of p.session_ids || []) if (!listed.has(sid)) listed.set(sid, p.project_id)
  const out = new Map()
  for (const s of sessions) {
    if (!s || !validId(s.session_id)) continue
    if (s.is_ephemeral && !(includeSystem && s.system_kind)) continue
    const pid = byId.has(s.project_id) ? s.project_id : listed.get(s.session_id) || NO_PROJECT_ID
    if (!out.has(pid)) out.set(pid, [])
    out.get(pid).push(s)
  }
  return out
}

function countList(sessionList) {
  let processing = 0
  for (const s of sessionList) if (isProcessing(s)) processing++
  return { total: sessionList.length, processing }
}

/**
 * The sessions of a scope, from the same assignment the Portfolio rows use (so footer == rows == status
 * counts). All = every non-ephemeral session (project-less ones included); a project = the sessions
 * assigned to it.
 */
export function sessionsInScope(scope, projects, sessionsMap) {
  const assigned = assignSessions(Array.from(projects.values()), Array.from(sessionsMap.values()), { includeSystem: true })
  if (scope === ALL_SCOPE || !scope) return Array.from(assigned.values()).flat()
  return assigned.get(scope) || []
}

/**
 * Counts for a scope. Ephemeral (scheduled) sessions are excluded, as in the overview.
 * @returns {{total: number, processing: number}}
 */
export function countSessions(scope, projects, sessionsMap) {
  return countList(sessionsInScope(scope, projects, sessionsMap))
}

/** Per-project session totals for the dropdown: Map(projectId -> total). */
export function projectCounts(projects, sessionsMap) {
  const assigned = assignSessions(Array.from(projects.values()), Array.from(sessionsMap.values()), { includeSystem: true })
  const out = new Map()
  for (const id of projects.keys()) out.set(id, (assigned.get(id) || []).length)
  return out
}

/** Issue #2716: the Portfolio address of a project filter (`all` / null = none). Query-only change on /portfolio: the dirty guard is skipped. */
export function projectLocation(id) {
  return { path: '/portfolio', query: !id || id === ALL_SCOPE ? {} : { project: id } }
}
