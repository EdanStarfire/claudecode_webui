// Portfolio action menus (issue #2441, P8): pure rule tables. Plain objects in, item descriptors out;
// the caller maps `key` to an action. Item: {key, label, disabled?, hint?, danger?, divider?, heading?}.
import { displayStatus } from '@/utils/portfolioStatus'
import { hasFinishedTurn, isRestartable, isStuckStopping, settingsTimingNote } from '@/utils/sessionRules'
import { NO_PROJECT_ID } from '@/utils/portfolioScope'
import { earlierRuns, isExpandable, runLabel } from '@/utils/portfolioRuns'

export const UNASSIGNED_ID = 'unassigned'
export const GLOBAL_NONE_KEY = 'gmove:none'
const item = (key, label, extra = {}) => ({ key, label, ...extra })
const divider = (key) => ({ key, divider: true })
const heading = (key, label) => ({ key, heading: true, label })

const stateOf = (session) => String(session?.state ?? '').toLowerCase()

import { PERMISSION_MODES, normalizeMode, permissionModeIcon } from '@/utils/permissionModes'
export { PERMISSION_MODES, normalizeMode, permissionModeIcon }
export const permissionModeLabel = (mode) => PERMISSION_MODES.find((m) => m.value === normalizeMode(mode))?.label ?? String(mode)
// The backend rejects a mode change only while the session is starting or stopping (active: live; any stopped state:
// persisted for the next start). Mirrors SessionCoordinator.set_permission_mode.
export const permissionModeBlocked = (session) => {
  const state = stateOf(session)
  return state === 'starting' ? 'Starting…' : state === 'terminating' ? 'Stopping…' : null
}

/** Radio items of the permission mode picker (panel, issue #2485): the current mode is checked. */
export function permissionModeItems(session) {
  if (!session) return []
  const current = normalizeMode(session.current_permission_mode)
  const blocked = permissionModeBlocked(session)
  const out = PERMISSION_MODES.map((m) => item(`mode:${m.value}`, `${m.icon} ${m.label}`, {
    checked: m.value === current, ...(blocked ? { disabled: true, hint: blocked } : {}),
  }))
  const note = settingsTimingNote(session.state)
  if (note && !blocked) out.push(divider('pm-d'), { key: 'pm-note', note: note.replace('Model and permission changes', 'Permission changes') })
  return out
}

/**
 * Session row menu. `project` = {id, groups: [{group_id, name}], assignments} or null (no custom groups).
 * Order: Open; Show last turn (issue #2460); Select (+ Select with children); Mark read | unread; Start / Restart / Stop (Force stop for a session stuck stopping, issue #2584); Edit, Manage, New
 * from configuration; Move to project group; Global group (issue #2552: `globalGroups` = {groups: [{group_id, name}], current} or null,
 * offered for every session incl. project-less ones). `selectable` (issue #2458) adds the Select entries; `descendants` = descendant
 * count of the row (Select with children (N) only when > 0, N includes the session itself). `panel` (issue #2485, the turn
 * panel's session menu) drops Show last turn, Resources and links and the Select entries and adds Permission mode.
 */
export function sessionMenuItems(session, { unread = false, project = null, globalGroups = null, selectable = false, descendants = 0, panel = false, nowMs = Date.now(), resourceCount } = {}) {
  if (!session) return []
  const state = stateOf(session)
  const status = displayStatus(session).key
  const stopping = state === 'terminating'
  const stuck = isStuckStopping(session, nowMs)
  const out = [item('open', 'Open session')]
  if (!panel) out.push(item('show-turn', 'Show last turn'))
  // issue #2618: opens the panel's search bar on demand (no permanent search row)
  else out.push(item('search-session', 'Search session…'))
  // issue #2593: opens the panel with the resource / link tray; N = files + links (null until the count is known, hidden at 0)
  if (!panel && resourceCount !== undefined && resourceCount !== 0) out.push(item('resources-links', resourceCount === null ? 'Resources and links…' : `Resources and links (${resourceCount})`))
  if (selectable && !panel) {
    out.push(item('select', 'Select'))
    if (descendants > 0) out.push(item('select-subtree', `Select with children (${descendants + 1})`))
  }

  if (hasFinishedTurn(session)) {
    out.push(unread
      ? item('mark-read', 'Mark read', { disabled: !!session.is_processing, hint: session.is_processing ? 'Not while processing' : undefined })
      : item('mark-unread', 'Mark unread', { disabled: !!session.is_processing, hint: session.is_processing ? 'Not while processing' : undefined }))
  }

  if (status === 'stopped') {
    // issue #2584: a session stuck stopping can be started (the backend recovers it) and force-stopped
    out.push(item('start', 'Start', stopping && !stuck ? { disabled: true, hint: 'Stopping…' } : {}))
    if (stuck) out.push(item('force-stop', 'Force stop', { danger: true, hint: 'Stuck stopping' }))
  }
  // Restart: the backend rule (isRestartable) applies to live sessions (active, error); a stopped one uses Start.
  if (status !== 'stopped' && (isRestartable(state) || status === 'starting')) {
    out.push(item('restart', 'Restart', status === 'starting' ? { disabled: true, hint: 'Starting…' } : {}))
  }
  // Stop: processing, idle and paused (not error: Restart is the recovery there).
  if (status === 'processing' || status === 'idle' || status === 'paused' || status === 'starting') {
    out.push(item('stop', 'Stop', { danger: true, ...(status === 'starting' ? { disabled: true, hint: 'Starting…' } : {}) }))
  }

  out.push(divider('d1'), item('edit', 'Edit session…', panel ? { title: 'Opens the settings; Back returns to this panel' } : {}), item('manage', 'Manage session…'))
  // issue #2485: the turn panel adds the permission mode picker (the Portfolio row has no such entry)
  if (panel) {
    const blocked = permissionModeBlocked(session)
    out.push(item('permission-mode', `Permission mode: ${permissionModeLabel(session.current_permission_mode)}…`, blocked ? { disabled: true, hint: blocked } : {}))
  }
  out.push(item('new-from-config', 'New session from this configuration'))

  if (project && project.id && project.id !== NO_PROJECT_ID && Array.isArray(project.groups) && project.groups.length > 0) {
    const current = project.assignments?.[session.session_id] || UNASSIGNED_ID
    const known = project.groups.some((g) => g.group_id === current)
    const options = []
    if (current !== UNASSIGNED_ID && known) options.push(item('move:unassigned', 'Unassigned'))
    else if (!known && current !== UNASSIGNED_ID) { /* stale assignment: treated as Unassigned */ }
    for (const g of project.groups) if (g.group_id !== current) options.push(item(`move:${g.group_id}`, g.name || 'Untitled'))
    if (options.length > 0) out.push(divider('d2'), heading('move-h', 'Move to project group'), ...options)
  }
  if (globalGroups) out.push(divider('d3'), heading('gmove-h', 'Global group'), ...globalGroupMoveItems(globalGroups.groups, [globalGroups.current || null]))
  return out
}

/**
 * Issue #2552: targets of "Global group" (session menu) and "Move to global group" (selection bar). `currents` = the current group id of
 * each session concerned (null / unknown = none): "No global group" only when some session has one, a group is left out when ALL of them
 * are already in it. Then "New global group…" (creates, then assigns).
 */
export function globalGroupMoveItems(groups, currents = []) {
  const known = new Set(groups.map((g) => g.group_id))
  const cur = new Set(currents.map((c) => (c && known.has(c) ? c : null)))
  const common = cur.size === 1 ? [...cur][0] : undefined
  const out = []
  if (cur.size === 0 || [...cur].some((c) => c !== null)) out.push(item(GLOBAL_NONE_KEY, 'No global group'))
  for (const g of groups) if (g.group_id !== common) out.push(item(`gmove:${g.group_id}`, g.name || 'Untitled'))
  out.push(item('gnew', 'New global group…'))
  return out
}

/**
 * Issue #2552: global group row menu; `null` for "No global group". Select all, Rename, Move up / down, Delete.
 */
export function globalGroupMenuItems({ group, index = -1, count = 0, selectCount = null } = {}) {
  if (!group || group.kind !== 'global' || !group.groupId || group.synthetic) return null
  const out = []
  if (selectCount !== null) out.push(item('select-all', `Select all (${selectCount})`, selectCount === 0 ? { disabled: true, hint: 'No sessions shown' } : {}), divider('d1'))
  out.push(
    item('rename-group', 'Rename…'),
    item('move-up', 'Move up', index <= 0 ? { disabled: true, hint: 'Already first' } : {}),
    item('move-down', 'Move down', index < 0 || index >= count - 1 ? { disabled: true, hint: 'Already last' } : {}),
    divider('d2'),
    item('delete-group', 'Delete group…', { danger: true }),
  )
  return out
}

/**
 * Project group menu. `stopCount` = sessions a Stop all would act on; `resumeCount` = resumable from the
 * fleet snapshot, or null when the snapshot could not be read. `selectCount` (issue #2458; null = no entry) =
 * shown sessions of the project: "Select all (N)", disabled at 0.
 */
export function projectMenuItems({ project, stopCount = 0, resumeCount = 0, scopedToThis = false, selectCount = null } = {}) {
  if (!project || !project.id || project.id === NO_PROJECT_ID) return null
  const out = [item('new-session', 'New session in project'), item('edit-project', 'Edit project…')]
  if (!scopedToThis) out.push(item('only-project', 'Show only this project'))
  out.push(divider('d1'))
  if (selectCount !== null) out.push(item('select-all', `Select all (${selectCount})`, selectCount === 0 ? { disabled: true, hint: 'No sessions shown' } : {}))
  if (resumeCount === null) out.push(item('resume', 'Resume (?)', { disabled: true, hint: 'Snapshot unavailable' }))
  else out.push(item('resume', `Resume (${resumeCount})`, resumeCount === 0 ? { disabled: true, hint: 'Nothing to resume' } : {}))
  out.push(item('stop-all', `Stop all (${stopCount})`, { danger: true, ...(stopCount === 0 ? { disabled: true, hint: 'Nothing to stop' } : {}) }))
  return out
}

/** Custom group menu; `null` for anything that is not a real custom group. */
export function groupMenuItems({ group, index = -1, count = 0, selectCount = null } = {}) {
  if (!group || group.kind !== 'custom' || !group.groupId) return null
  if (group.groupId === UNASSIGNED_ID || group.groupId === NO_PROJECT_ID || group.synthetic) return null
  const out = []
  if (selectCount !== null) out.push(item('select-all', `Select all (${selectCount})`, selectCount === 0 ? { disabled: true, hint: 'No sessions shown' } : {}), divider('d1'))
  out.push(
    item('rename-group', 'Rename group…'),
    item('move-up', 'Move up', index <= 0 ? { disabled: true, hint: 'Already first' } : {}),
    item('move-down', 'Move down', index < 0 || index >= count - 1 ? { disabled: true, hint: 'Already last' } : {}),
    divider('d2'),
    item('promote-group', 'Promote to global group…'),
  )
  return out
}

/**
 * Issue #2537 / #2548: the "run N" chip menu. "Show on the timeline" = one entry per known earlier run, newest first (one run at a
 * time, never "all"), checked while expanded, disabled with a reason beyond the 90 day window; "Open in the turn panel" = the same
 * runs, read in the panel (#2548: archived turns; a run without an archive says why when chosen). "Collapse earlier runs" while any
 * is expanded. `expanded` = Set of run numbers.
 */
export function runMenuItems(entry, { expanded = new Set(), nowMs = Date.now(), panel = true } = {}) {
  const out = [heading('runs-h', 'Show on the timeline')]
  const runs = earlierRuns(entry)
  if (!runs.length) out.push(item('runs-none', 'No earlier run is loaded for this time range', { disabled: true }))
  for (const r of runs) {
    const ok = isExpandable(r, nowMs)
    out.push(item(`run:${r.number}`, runLabel(r), { checked: expanded.has(r.number), ...(ok ? {} : { disabled: true, hint: 'older than 90 days' }) }))
  }
  if (panel && runs.length) {
    out.push(divider('runs-d2'), heading('runs-ph', 'Open in the turn panel'))
    for (const r of runs) out.push(item(`panel:${r.number}`, runLabel(r)))
  }
  if (expanded.size) out.push(divider('runs-d'), item('collapse-runs', 'Collapse earlier runs'))
  return out
}
