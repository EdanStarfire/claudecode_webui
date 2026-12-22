// Issue #2461 (Portfolio P12, PR-B): the reply / steer rule table of the turn panel. Pure; never throws.
//
// kind: 'send'  = ACTIVE and idle: the message is delivered now.
//       'queue' = ACTIVE and processing (steer: the existing SDK queue, it does NOT interrupt), or PAUSED with no
//                 prompt block on screen (accepted by the backend, delivered after the current turn).
//       'disabled' = nothing can be sent; `reason` says why, `openSession` offers the session link (never auto-start).

export const REPLY_REASONS = Object.freeze({
  waiting: 'Answer the waiting request first.',
  starting: 'The session is starting. Replies work once it is running.',
  offline: 'Not connected to the backend. Replies work once it is back.',
  gone: 'The session is no longer available.',
})

const stoppedText = (name) => `${name || 'This session'} is stopped: replies cannot be delivered. Open the session to restart it.`
const DISABLED = (reason, text, openSession = false) => ({ kind: 'disabled', enabled: false, label: 'Send', reason, text, openSession })

/**
 * @param {object|null|undefined} session  store session record ({state, is_processing, name})
 * @param {{connected?: boolean, backendBlocking?: boolean, promptShown?: boolean}} [env]
 * @returns {{kind: 'send'|'queue'|'disabled', enabled: boolean, label: 'Send'|'Queue', reason: string|null, text: string, openSession: boolean}}
 */
export function replyState(session, { connected = true, backendBlocking = false, promptShown = false } = {}) {
  if (!session || typeof session !== 'object') return DISABLED('gone', REPLY_REASONS.gone)
  let kind
  switch (session.state) {
    case 'active':
      kind = session.is_processing ? 'queue' : 'send'
      break
    case 'paused':
      if (promptShown) return DISABLED('waiting', REPLY_REASONS.waiting)
      kind = 'queue'
      break
    case 'starting':
      return DISABLED('starting', REPLY_REASONS.starting)
    default: // created, terminating, terminated, error, unknown
      return DISABLED('stopped', stoppedText(session.name), true)
  }
  if (!connected || backendBlocking) return DISABLED('offline', REPLY_REASONS.offline)
  return { kind, enabled: true, label: kind === 'queue' ? 'Queue' : 'Send', reason: null, text: '', openSession: false }
}

/** Ctrl/Cmd+Enter sends; plain Enter (and Shift+Enter) inserts a newline. */
export const isSendChord = (e) => !!(e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && !e.isComposing)
