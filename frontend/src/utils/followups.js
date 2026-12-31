// Issue #2636 (At a Glance AG8): pure follow-up rules of the page: the server's day, due chips, list membership and order.
// Due dates are date-only strings (`YYYY-MM-DD`) in the SERVER's local time zone; the browser's own zone never decides what
// "today" is. The server reports its UTC offset with the fleet request and the date is derived from `now` + that offset.

const DAY_MS = 86400000
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

const str = (v) => (typeof v === 'string' ? v : '')
const utcDay = (iso) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10))

export const isDate = (v) => typeof v === 'string' && ISO_DATE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`))

/** The server-local date (YYYY-MM-DD) at epoch `nowMs`, given the server's offset from UTC in minutes. */
export function serverToday(nowMs, offsetMinutes) {
  return new Date(nowMs + offsetMinutes * 60000).toISOString().slice(0, 10)
}

/** `iso` plus `n` calendar days. */
export function addDays(iso, n) {
  return new Date(utcDay(iso) + n * DAY_MS).toISOString().slice(0, 10)
}

/** Whole days from `today` to `due` (negative = overdue). */
export function daysUntil(due, today) {
  return Math.round((utcDay(due) - utcDay(today)) / DAY_MS)
}

/** @returns {{text: string, tone: 'overdue'|'today'|'soon'|'later'|'none'}} "Overdue Nd", "Today", "Tomorrow", "In Nd", "No date". */
export function dueChip(due, today) {
  if (!isDate(due)) return { text: 'No date', tone: 'none' }
  const d = daysUntil(due, today)
  if (d < 0) return { text: `Overdue ${-d}d`, tone: 'overdue' }
  if (d === 0) return { text: 'Today', tone: 'today' }
  if (d === 1) return { text: 'Tomorrow', tone: 'soon' }
  return { text: `In ${d}d`, tone: 'later' }
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** "Jan 5" (the year is added when it differs from today's). Not locale-dependent: the date is a plain calendar date. */
export function dateLabel(iso, today) {
  if (!isDate(iso)) return ''
  const label = `${SHORT_MONTHS[+iso.slice(5, 7) - 1]} ${+iso.slice(8, 10)}`
  return isDate(today) && iso.slice(0, 4) !== today.slice(0, 4) ? `${label}, ${iso.slice(0, 4)}` : label
}

const createdMs = (f) => {
  const t = Date.parse(str(f.created_at))
  return Number.isFinite(t) ? t : 0
}
const byCreated = (a, b) => createdMs(a) - createdMs(b) || (a.followup_id < b.followup_id ? -1 : a.followup_id > b.followup_id ? 1 : 0)
/** Dated items by date (so overdue first, most overdue first), undated last (oldest first). */
const byDue = (a, b) => {
  const da = isDate(a.due)
  const db = isDate(b.due)
  if (da && db && a.due !== b.due) return a.due < b.due ? -1 : 1
  if (da !== db) return da ? -1 : 1
  return byCreated(a, b)
}

/**
 * Splits the fleet items into the lists of the two sections. Only items of `knownSession(session_id)` appear (a deleted session's
 * items never do). A `replied` item stays in the list its open state belongs to (its row shows the reply state).
 * @returns {{next: object[], snoozed: object[], ignoredYou: object[], waiting: object[], notDue: object[], ignoredOthers: object[], undelivered: object[]}}
 *   next: open `you` items; snoozed: snoozed `you` items (by return date); waiting: open `others` items due today or earlier;
 *   notDue: later open `others` items and every snoozed `others` item; ignored*: ignored items the agent updated since;
 *   undelivered: closed items whose reply never reached the agent (the owner is told, and can send it again).
 */
export function buildFollowUpLists(items, today, knownSession = () => true) {
  const out = { next: [], snoozed: [], ignoredYou: [], waiting: [], notDue: [], ignoredOthers: [], undelivered: [] }
  for (const f of items) {
    if (!f || !knownSession(f.session_id)) continue
    const you = f.direction !== 'others'
    if (f.status === 'done' || (f.status === 'ignored' && !f.agent_updated)) {
      if (f.undelivered_reply) out.undelivered.push(f)
    } else if (f.status === 'open' || f.status === 'replied') {
      if (you) out.next.push(f)
      else if (!isDate(f.due) || f.due <= today) out.waiting.push(f)
      else out.notDue.push(f)
    } else if (f.status === 'snoozed') {
      ;(you ? out.snoozed : out.notDue).push(f)
    } else if (f.status === 'ignored' && f.agent_updated) {
      ;(you ? out.ignoredYou : out.ignoredOthers).push(f)
    }
  }
  out.next.sort(byDue)
  out.waiting.sort(byDue)
  out.snoozed.sort(byDue)
  out.notDue.sort(byDue)
  out.ignoredYou.sort(byCreated)
  out.ignoredOthers.sort(byCreated)
  out.undelivered.sort(byCreated)
  return out
}

/** The 409 detail of a refused change: `{code, message, current?}` or null. */
export function refusalOf(error) {
  const detail = error?.data?.detail
  return detail && typeof detail === 'object' ? detail : null
}

export function errorText(error, fallback = 'Request failed') {
  const detail = refusalOf(error)
  if (detail?.message) return String(detail.message)
  const message = error?.message
  return typeof message === 'string' && message ? message : fallback
}

export const WHAT_MAX = 500
export const WHO_MAX = 200
export const WHY_MAX = 2000
export const REASON_MAX = 1000

/**
 * Field errors of the Follow up form (`{what?, who?, due?}`; empty = valid). "Waiting on someone" needs who and a date.
 * @param {{what: string, direction: 'you'|'others', who: string, due: string|null, why?: string}} form (Edit also passes `why`; its `today` is
 * empty because an edit may set a past date)
 */
export function validateFollowUpForm(form, today) {
  const errors = {}
  const what = form.what.trim()
  if (!what) errors.what = 'Describe the next step.'
  else if (what.length > WHAT_MAX) errors.what = `Use at most ${WHAT_MAX} characters.`
  if (form.direction === 'others') {
    const who = form.who.trim()
    if (!who) errors.who = 'Say who you are waiting on.'
    else if (who.length > WHO_MAX) errors.who = `Use at most ${WHO_MAX} characters.`
    if (!isDate(form.due)) errors.due = 'Pick a date to check in.'
  }
  if (isDate(form.due) && isDate(today) && form.due < today) errors.due = 'The date is in the past.'
  if (typeof form.why === 'string' && form.why.trim().length > WHY_MAX) errors.why = `Use at most ${WHY_MAX} characters.`
  return errors
}

export const REPLY_MAX = 10000

/**
 * The one line of the composer about delivery, for the session's current state (AC1). `waitingOnPrompt`: the session is stopped on
 * an open prompt. Returns `{text, canSend}`; a session in error cannot receive messages (the composer offers Restart instead).
 */
export function deliveryLine(session, waitingOnPrompt = false) {
  if (!session) return { text: 'The session no longer exists.', canSend: false }
  if (session.state === 'error') return { text: 'The session stopped with an error and cannot receive messages. Restart it to send a reply.', canSend: false }
  if (session.queue_paused) return { text: "The session's queue is paused. Your reply stays queued and is delivered when the queue resumes.", canSend: true }
  if (session.state === 'terminated' || session.state === 'created') return { text: 'The session is stopped. It is started to deliver your reply.', canSend: true }
  if (waitingOnPrompt || session.state === 'paused') return { text: 'The session is waiting on a prompt. Your reply does not answer it; it is delivered once the session is idle.', canSend: true }
  if (session.is_processing) return { text: 'The session is working. Your reply is delivered when it is idle, without interrupting it.', canSend: true }
  return { text: 'The session is idle. Your reply is delivered now.', canSend: true }
}

/** What the row says about a reply in flight: "Reply queued" (plus the paused queue) or "Reply delivered, waiting for the agent". */
export function replyStateText(followup, session) {
  const reply = followup?.reply
  if (!reply) return ''
  if (reply.state === 'delivered') return 'Reply delivered, waiting for the agent'
  return session?.queue_paused ? 'Reply queued; the session queue is paused' : 'Reply queued'
}

export const KEEP_DAYS = Object.freeze([1, 3, 7, 14])

/** "How it was closed" line of a Completed row (`closed_how`, `closed_after_reply`, `status` of the closed row / item). */
export function closedHowText(f) {
  const ignored = f.status === 'ignored'
  if (f.closed_how === 'reply') return 'You replied and closed it'
  if (f.closed_how === 'agent') return f.closed_after_reply ? 'Agent acted on your reply and closed it' : 'Agent closed it'
  if (f.closed_how === 'owner') return ignored ? 'You ignored it' : 'You closed it'
  return ignored ? 'Ignored automatically' : 'Closed automatically'
}

/** Who gave the reason: "you" or "the agent" (the system gives none worth naming). */
export const reasonGiver = (f) => (f.closed_by === 'agent' ? 'the agent' : f.closed_by === 'owner' ? 'you' : 'the system')

/** Result of the latest reply for the Unread tag: `{kind, text}` or null while it is unknown. */
export function replyResult(lastReply) {
  const o = lastReply?.outcome
  if (o === 'agent_done' || o === 'agent_ignored') return { kind: 'closed', text: 'The agent closed it' }
  if (o === 'agent_update') return { kind: 'updated', text: 'The agent updated it (still open)' }
  if (o === 'no_update') return { kind: 'none', text: 'No update to it' }
  if (lastReply?.mark_done) return { kind: 'closed', text: 'Closed with your reply' }
  return null
}

/** One History entry as a sentence: who did what. */
export function historyLine(entry) {
  const who = entry.actor === 'agent' ? 'Agent' : entry.actor === 'owner' ? 'You' : 'System'
  const to = entry.to
  if (entry.reply) return entry.reply.mark_done ? `${who} replied and marked it done` : `${who} replied`
  if (entry.update) return `${who} updated it`
  if (entry.from === to) return `${who} changed it`
  const verb = { done: 'closed it', ignored: 'ignored it', snoozed: 'snoozed it', replied: 'replied', open: entry.from === 'replied' || entry.from === 'snoozed' ? 'brought it back' : 'reopened it' }[to]
  return `${who} ${verb || `set it to ${to}`}`
}
