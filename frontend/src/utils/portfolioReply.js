// Issue #2461 (Portfolio P12, PR-B): the reply / steer rule table of the turn panel. Pure; never throws.
//
// Issue #2521 extends the table with a second, delayed action ("Send when idle": the session queue, delivered only once the session
// has been idle; `POST /api/sessions/{id}/queue-message`). Fields:
//   kind: 'send'  = ACTIVE and idle: the message is delivered now (immediate only).
//         'queue' = ACTIVE and processing (steer: the existing SDK queue, it does NOT interrupt), or PAUSED (with or without an open
//                   request): immediate "Send now" AND delayed "Send when idle".
//         'later' = CREATED / TERMINATED (stopped): no immediate action (the session is not started by a plain send), the delayed one
//                   queues the message and the queue auto-starts the session.
//         'disabled' = nothing can be sent; `reason` says why, `openSession` offers the session link (never auto-start).
//   note: short text under the bar while a paused session waits on an open request (both actions stay; the request is answered on its own turn).
//   enabled = any action is available (kind !== 'disabled'); immediate / delayed say which ones.
export const DELAYED_LABEL = 'Send when idle'

export const WAITING_NOTE = 'Waiting on a request: the session will act on your message after you answer it.'

export const REPLY_REASONS = Object.freeze({
  waiting: 'Answer the waiting request first.', // legacy wording, no longer produced: a paused session with a request open still takes messages (issue 2599)
  starting: 'The session is starting. Replies work once it is running.',
  offline: 'Not connected to the backend. Replies work once it is back.',
  gone: 'The session is no longer available.',
})

const stoppedText = (name) => `${name || 'This session'} is stopped: replies cannot be delivered. Open the session to restart it.`
const DISABLED = (reason, text, openSession = false) => ({
  kind: 'disabled', enabled: false, immediate: false, delayed: false, label: 'Send', delayedLabel: DELAYED_LABEL, reason, text, openSession,
})

/**
 * @param {object|null|undefined} session  store session record ({state, is_processing, name})
 * @param {{connected?: boolean, backendBlocking?: boolean, promptShown?: boolean}} [env]
 * @returns {{kind: 'send'|'queue'|'later'|'disabled', enabled: boolean, immediate: boolean, delayed: boolean, label: 'Send'|'Send now', delayedLabel: string, reason: string|null, text: string, openSession: boolean}}
 */
export function replyState(session, { connected = true, backendBlocking = false, promptShown = false } = {}) {
  if (!session || typeof session !== 'object') return DISABLED('gone', REPLY_REASONS.gone)
  let kind
  switch (session.state) {
    case 'active':
      kind = session.is_processing ? 'queue' : 'send'
      break
    case 'paused':
      kind = 'queue' // issue 2599: Send now AND Send when idle stay, also while a request is open (the SDK holds the message until it is answered)
      break
    case 'starting':
      return DISABLED('starting', REPLY_REASONS.starting)
    case 'created':
    case 'terminated':
      kind = 'later'
      break
    default: // terminating, error, unknown
      return DISABLED('stopped', stoppedText(session.name), true)
  }
  if (!connected || backendBlocking) return DISABLED('offline', REPLY_REASONS.offline)
  return {
    kind, enabled: true, immediate: kind !== 'later', delayed: kind === 'queue' || kind === 'later',
    label: kind === 'queue' ? 'Send now' : 'Send', delayedLabel: DELAYED_LABEL, reason: null, text: '', openSession: false,
    note: session.state === 'paused' && promptShown ? WAITING_NOTE : '',
  }
}

/** Ctrl/Cmd+Enter sends (alias of Enter; also the only send key below the desktop breakpoint). */
export const isSendChord = (e) => !!(e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && !e.isComposing)

/** Ctrl/Cmd+Alt+Enter queues for later ("Send when idle"). */
export const isQueueChord = (e) => !!(e.key === 'Enter' && (e.ctrlKey || e.metaKey) && e.altKey && !e.shiftKey && !e.isComposing)

/** Issue #2583: plain Enter (no Shift/Ctrl/Meta/Alt, not confirming an IME composition) sends on desktop, like the session message box; Shift+Enter and phones insert a newline. */
export const isPlainEnter = (e) => !!(e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && !e.isComposing && e.keyCode !== 229)
