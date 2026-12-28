import { NO_PROJECT_ID, assignSessions } from './portfolioScope'
import { stateSinceMs } from './sessionRules'

// Issue #2632 (At a Glance AG2): the membership rule of the page and the badge, one pure function. Blocking = PAUSED (a
// prompt is open) or ERROR sessions; Unread = the app's unread rule (`isUnreviewed`) minus Blocking, so a session is on one
// list only. Ephemeral sessions are never listed (assignSessions skips them); project-less ones are.

const str = (v) => (typeof v === 'string' ? v : '')
const ms = (v) => {
  const t = typeof v === 'number' ? v : Date.parse(v ?? '')
  return Number.isFinite(t) ? t : null
}

/** Finish time (epoch ms) of the latest finished turn: the one place that reads the raw completion time of a session. */
export function finishedAtMs(session) {
  return ms(session?.last_completion_at)
}

export function blockingKind(session) {
  const state = str(session?.state).toLowerCase()
  if (state === 'paused') return 'prompt'
  if (state === 'error') return 'error'
  return null
}

function entryOf(session, projectName, kind) {
  const id = session.session_id
  return {
    id,
    kind,
    session,
    name: str(session.name).trim() || String(id),
    projectName,
    errorText: kind === 'error' ? str(session.error_message).trim() : '',
    sinceMs: kind === 'unread' ? finishedAtMs(session) : stateSinceMs(session),
  }
}

const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

/**
 * @param {{projects: object[], sessions: object[], isUnreviewed: (id: string) => boolean}} input
 * @returns {{blocking: object[], unread: object[]}} blocking: prompts first, then errors, oldest state first (stable);
 *   unread: newest finish first.
 */
export function buildAtAGlance({ projects, sessions, isUnreviewed }) {
  const grouped = assignSessions(projects, sessions)
  const names = new Map(projects.map((p) => [p.project_id, str(p.name) || 'Project']))
  const blocking = []
  const unread = []
  for (const [pid, list] of grouped) {
    const projectName = pid === NO_PROJECT_ID ? '' : names.get(pid) || ''
    for (const s of list) {
      const kind = blockingKind(s)
      if (kind) blocking.push(entryOf(s, projectName, kind))
      else if (isUnreviewed(s.session_id)) unread.push(entryOf(s, projectName, 'unread'))
    }
  }
  const rank = { prompt: 0, error: 1 }
  blocking.sort((a, b) => rank[a.kind] - rank[b.kind] || (a.sinceMs ?? Infinity) - (b.sinceMs ?? Infinity) || byId(a, b))
  unread.sort((a, b) => (b.sinceMs ?? -Infinity) - (a.sinceMs ?? -Infinity) || byId(a, b))
  return { blocking, unread }
}

export const BADGE_MAX = 99
export const badgeText = (n) => (n > BADGE_MAX ? `${BADGE_MAX}+` : String(n))

export const TEXT_MAX = 280
/** Agent- or error-written text is shown as plain text, shortened. */
export const shorten = (text, max = TEXT_MAX) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

// Issue #2633 (AG4): the Blocking cards and Unread headlines, from the fleet attention data (`GET /api/attention`, issue #2630).
// Membership stays state-based (above); the attention data only adds detail. Without it a paused session is one plain card.

/** Kind chip of a prompt: "Permission · Bash", "Question", "Slack · tool". */
export function promptKindLabel(prompt) {
  const tool = str(prompt?.tool).trim()
  const base = prompt?.kind === 'question' ? 'Question' : prompt?.kind === 'relay' ? 'Slack' : 'Permission'
  return tool && base !== 'Question' ? `${base} · ${tool}` : base
}

const timeOrNull = (v) => (typeof v === 'string' && v ? ms(v) : null)
const oldestFirst = (a, b) => (a.atMs ?? Infinity) - (b.atMs ?? Infinity)

/**
 * One card per open prompt (a session with several shows each), oldest first, then one card per errored session, oldest
 * error first; errors without a known time come last. A paused session without prompt details (attention not loaded, or
 * not known yet) is one plain card timed by its state change.
 * @param {object[]} blocking the session-level Blocking entries
 * @param {Map<string, object>} attention session id -> attention entry
 */
export function buildBlockingCards(blocking, attention) {
  const prompts = []
  const errors = []
  for (const entry of blocking) {
    const a = attention?.get(entry.id)
    if (entry.kind === 'prompt') {
      const list = Array.isArray(a?.prompts) ? a.prompts : []
      if (!list.length) prompts.push({ key: `${entry.id}:p`, entry, type: 'prompt', detailed: false, label: '', summary: '', atMs: entry.sinceMs })
      for (const p of list) {
        prompts.push({
          key: `${entry.id}:${p.request_id}`, entry, type: 'prompt', detailed: true, label: promptKindLabel(p),
          summary: str(p.summary).trim(), atMs: timeOrNull(p.raised_at),
        })
      }
    } else {
      const known = a?.error?.at_known === true
      errors.push({
        key: `${entry.id}:e`, entry, type: 'error', text: entry.errorText || str(a?.error?.message).trim(),
        atMs: known ? timeOrNull(a.error.at) : null, resumeAtMs: timeOrNull(a?.error?.resume_at),
      })
    }
  }
  prompts.sort((x, y) => oldestFirst(x, y) || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0))
  errors.sort((x, y) => oldestFirst(x, y) || byId(x.entry, y.entry))
  return [...prompts, ...errors]
}

export const HEADLINE_MISSING = 'Summary not available yet'
export const HEADLINE_UNAVAILABLE = 'Details unavailable'

/** Text of the headline line of an Unread row: the headline, else a neutral line (never empty, never an error). */
export function unreadHeadlineText(attention, status) {
  const text = str(attention?.unread?.headline?.text).trim()
  if (text) return text
  if (status === 'failed' && !attention) return HEADLINE_UNAVAILABLE
  return HEADLINE_MISSING
}
