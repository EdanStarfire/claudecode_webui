// Session state rules shared by the action surfaces (issue #2441). Not yet used by
// ProjectOverview, which keeps its own inline predicates (no behaviour change).

// Mirror of backend/session_lifecycle.py RESTARTABLE_STATES (ACTIVE: unstick a live
// turn; ERROR / TERMINATED: retry / revive). PAUSED is not restartable. The contract
// test sessionRules.contract.test.js parses the Python constant.
export const RESTARTABLE_STATES = Object.freeze(['ACTIVE', 'ERROR', 'TERMINATED'])

// Issue #2488: "has at least one finished turn" from the payload counter (what the mark read /
// unread rules need; raw clock-field checks are not allowed outside the label code).
export function hasFinishedTurn(session) {
  return Number.isInteger(session?.finished_turn_count) && session.finished_turn_count > 0
}

export function isRestartable(state) {
  return RESTARTABLE_STATES.includes(String(state ?? '').toUpperCase())
}

// Edit page note (issue #2441, AC5): when a model / permission change takes effect, by session state.
// A live session (active: processing or idle) applies them now; a stopped or paused one at its next start.
// No note for new sessions, unknown or transitional (starting / terminating) states.
export function settingsTimingNote(state) {
  switch (String(state ?? '').toLowerCase()) {
    case 'active':
      return 'Model and permission changes apply to the running session now.'
    case 'paused':
    case 'created':
    case 'terminated':
    case 'error':
      return 'Model and permission changes apply at the next start of this session.'
    default:
      return null
  }
}

// Issue #2584: a session TERMINATING for longer than this is "stuck stopping": the row menu and the Manage
// modal then offer Force stop (the backend finishes the termination; Start / Restart also recover it).
export const STUCK_STOPPING_MS = 30_000

/** Timestamp (ms) of the last real state change: `state_changed_at`, `updated_at` for older state files. */
export function stateSinceMs(session) {
  const ms = Date.parse(session?.state_changed_at ?? session?.updated_at ?? '')
  return Number.isFinite(ms) ? ms : null
}

/** True for a `terminating` session whose state is older than STUCK_STOPPING_MS (never for other states). */
export function isStuckStopping(session, nowMs = Date.now()) {
  if (String(session?.state ?? '').toLowerCase() !== 'terminating') return false
  const since = stateSinceMs(session)
  return since !== null && nowMs - since >= STUCK_STOPPING_MS
}
