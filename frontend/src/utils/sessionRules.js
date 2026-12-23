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
