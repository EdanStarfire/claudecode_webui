// Session state rules shared by the action surfaces (issue #2441). Not yet used by
// ProjectOverview, which keeps its own inline predicates (no behaviour change).

// Mirror of backend/session_lifecycle.py RESTARTABLE_STATES (ACTIVE: unstick a live
// turn; ERROR / TERMINATED: retry / revive). PAUSED is not restartable. The contract
// test sessionRules.contract.test.js parses the Python constant.
export const RESTARTABLE_STATES = Object.freeze(['ACTIVE', 'ERROR', 'TERMINATED'])

export function isRestartable(state) {
  return RESTARTABLE_STATES.includes(String(state ?? '').toUpperCase())
}
