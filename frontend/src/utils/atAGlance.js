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
