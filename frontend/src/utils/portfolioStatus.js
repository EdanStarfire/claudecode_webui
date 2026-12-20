// Portfolio status mapping (issue #2429, P2). Pure; never throws.
//
// Deliberately NOT getDisplayState(): that one maps paused + processing to 'pending-prompt'.
// Portfolio shows PAUSED as a live mid-turn state ("Paused on you") whatever is_processing says.
// Shapes follow the contract table in assets/portfolio-theme.css (status is never colour only).

const STATUS = {
  processing: { key: 'processing', label: 'Processing', shape: 'filled', token: '--pf-st-processing', muted: false },
  idle: { key: 'idle', label: 'Idle', shape: 'ring', token: '--pf-st-idle', muted: false },
  paused: { key: 'paused', label: 'Paused on you', shape: 'half', token: '--pf-st-paused', muted: false },
  error: { key: 'error', label: 'Error', shape: 'triangle', token: '--pf-st-error', muted: false },
  starting: { key: 'starting', label: 'Starting', shape: 'ring', token: '--pf-st-processing', muted: false },
  stopped: { key: 'stopped', label: 'Stopped', shape: 'square', token: '--pf-st-stopped', muted: true },
}

/**
 * @param {object|null|undefined} session
 * @returns {{key: string, label: string, shape: 'filled'|'ring'|'half'|'triangle'|'square',
 *            token: string, muted: boolean}}
 */
export function displayStatus(session) {
  const state = session && typeof session === 'object' ? session.state : undefined
  switch (state) {
    case 'active':
      return session.is_processing ? STATUS.processing : STATUS.idle
    case 'paused':
      return STATUS.paused
    case 'error':
      return STATUS.error
    case 'starting':
      return STATUS.starting
    default:
      return STATUS.stopped
  }
}
