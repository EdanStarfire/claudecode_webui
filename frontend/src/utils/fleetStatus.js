import { finishedAtMs } from './atAGlance'
import { stateSinceMs } from './sessionRules'

// Issue #2681: the fleet status line of At a Glance. Pure functions over the session list the page already covers
// (non-ephemeral, same assignment as Blocking / Unread), the fleet activity map and the clock. Each session is in exactly one count.

export const QUIET_MIN = 1
export const QUIET_MAX = 120
export const QUIET_DEFAULT = 10

/** Exclusive state of a session: working (processing or starting), waiting (prompt), error, idle (started, not processing), off. */
export function fleetState(session) {
  switch (session?.state) {
    case 'starting':
      return 'working'
    case 'active':
      return session.is_processing ? 'working' : 'idle'
    case 'paused':
      return 'waiting'
    case 'error':
      return 'error'
    default:
      return 'off' // created, terminated, terminating
  }
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v * 1000 : null)

/** Latest activity of a session (epoch ms): the newest of the fleet value, the payload value, its last finished turn and state change. */
export function lastActivityMs(session, activity) {
  const a = activity?.get(session.session_id)
  const payload = Date.parse(session?.last_activity_at ?? '')
  const times = [num(a?.last_activity_at), Number.isFinite(payload) ? payload : null, finishedAtMs(session), stateSinceMs(session)].filter((t) => t !== null)
  return times.length ? Math.max(...times) : null
}

/** Start of the running turn (epoch ms): the server's value, else when the state last changed. */
export function turnStartMs(session, activity) {
  return num(activity?.get(session.session_id)?.processing_since) ?? stateSinceMs(session)
}

/** A working session silent for longer than the threshold. Waiting on a prompt is never quiet (it is not working). */
export function isQuiet(session, activity, nowMs, thresholdMin) {
  if (fleetState(session) !== 'working') return false
  const last = num(activity?.get(session.session_id)?.last_activity_at) ?? turnStartMs(session, activity)
  return last !== null && nowMs - last > thresholdMin * 60_000
}

const clip = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '')

/** "Started by you" / "Started by Planner" / "Started by schedule Nightly" ...; '' when the server sent nothing. */
export function startedByText(kind, name) {
  const who = clip(name, 60)
  switch (kind) {
    case 'user': return 'Started by you'
    case 'comm': return who ? `Started by ${who}` : 'Started by another agent'
    case 'schedule': return who ? `Started by schedule ${who}` : 'Started by a schedule'
    case 'queue': return 'Started from the queue'
    case 'followup_reply': return 'Started by your follow-up reply'
    case 'relay': return 'Started by a Slack message'
    default: return ''
  }
}

/**
 * @returns {{counts: {working, waiting, error, idle, off}, quiet: number, total: number, lists: {working: object[], idle: object[], off: object[]}, lastActivityMs: number|null}}
 *   `lists` hold `{ session, projectName, quiet, startMs, lastMs }` entries, ordered as the issue says.
 */
export function buildFleetStatus({ grouped, projectNames, activity, nowMs, thresholdMin }) {
  const counts = { working: 0, waiting: 0, error: 0, idle: 0, off: 0 }
  const lists = { working: [], idle: [], off: [] }
  let quiet = 0
  let latest = null
  for (const [pid, sessions] of grouped) {
    for (const s of sessions) {
      const kind = fleetState(s)
      counts[kind]++
      const lastMs = lastActivityMs(s, activity)
      if (lastMs !== null && (latest === null || lastMs > latest)) latest = lastMs
      if (!lists[kind]) continue
      const entry = { session: s, projectName: projectNames.get(pid) || '', quiet: false, startMs: null, lastMs }
      if (kind === 'working') {
        entry.quiet = isQuiet(s, activity, nowMs, thresholdMin)
        entry.startMs = turnStartMs(s, activity)
        const a = activity?.get(s.session_id)
        entry.doing = clip(a?.doing, 40)
        entry.startedBy = startedByText(a?.started_by, a?.started_by_name)
        if (entry.quiet) quiet++
      }
      lists[kind].push(entry)
    }
  }
  const name = (e) => String(e.session.name || e.session.session_id).toLowerCase()
  const byName = (a, b) => (name(a) < name(b) ? -1 : name(a) > name(b) ? 1 : 0)
  // Working: quiet first, then longest running. Idle / Off: most recently run first.
  lists.working.sort((a, b) => Number(b.quiet) - Number(a.quiet) || (a.startMs ?? Infinity) - (b.startMs ?? Infinity) || byName(a, b))
  for (const k of ['idle', 'off']) lists[k].sort((a, b) => (b.lastMs ?? -Infinity) - (a.lastMs ?? -Infinity) || byName(a, b))
  return { counts, quiet, total: Object.values(counts).reduce((a, b) => a + b, 0), lists, lastActivityMs: latest }
}

const plural = (n, one, many) => (n === 1 ? one : many)

/** "You're caught up. 12 agents working" / "Nothing is running". `caughtUp` is true only when every section is loaded and empty. */
export function sentence(working, caughtUp) {
  const body = working > 0 ? `${working} ${plural(working, 'agent', 'agents')} working` : 'Nothing is running'
  return caughtUp ? `You're caught up. ${body}` : body
}

/** Compact elapsed time: "just now", "45 s", "3 min", "2 h 5 min", "3 d". */
export function formatSpan(ms) {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 5) return 'just now'
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  if (h < 24) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`
  return `${Math.floor(h / 24)} d`
}
/** "45 s ago" / "just now". */
export const formatAgo = (ms) => (ms < 5000 ? 'just now' : `${formatSpan(ms)} ago`)

/** "14:30" today, "Tue 14:30" within the next week, else "6 Jan 14:30". */
export function formatNextRun(epochSeconds, nowMs, locale) {
  const d = new Date(epochSeconds * 1000)
  const now = new Date(nowMs)
  const time = d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
  if (d.toDateString() === now.toDateString()) return `today ${time}`
  const days = (new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86_400_000
  if (days === 1) return `tomorrow ${time}`
  if (days > 1 && days < 7) return `${d.toLocaleDateString(locale, { weekday: 'short' })} ${time}`
  return `${d.toLocaleDateString(locale, { day: 'numeric', month: 'short' })} ${time}`
}

export const validQuietMinutes = (n) => Number.isInteger(n) && n >= QUIET_MIN && n <= QUIET_MAX
