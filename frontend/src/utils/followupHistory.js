// Issue #2675 (follow-up history H6): pure helpers of the Follow-ups page (Report and All views). Everything the agent or the owner wrote
// (titles, reasons, names) leaves here as plain strings; components render it through text interpolation only.
import { actionsOf, ACTORS } from '@/utils/portfolioFollowups'

export const PERIODS = Object.freeze([7, 14, 30])
export const DEFAULT_PERIOD = 7
export const VIEWS = Object.freeze(['report', 'all'])
export const STATUSES = Object.freeze(['open', 'snoozed', 'replied', 'done', 'ignored'])
export const NO_PROJECT = 'No project'

export const parsePeriod = (v) => {
  const n = Number(Array.isArray(v) ? v[0] : v)
  return PERIODS.includes(n) ? n : DEFAULT_PERIOD
}
export const parseView = (v) => ((Array.isArray(v) ? v[0] : v) === 'all' ? 'all' : 'report')

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
export { plural }

/** A date-only 'YYYY-MM-DD' as a Date at local noon (DST-safe), an ISO timestamp or an epoch in seconds as that moment. */
export function localDate(value) {
  if (typeof value === 'number') return new Date(value * 1000)
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof value === 'string' ? value : '')
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12)
  const t = Date.parse(typeof value === 'string' ? value : '')
  return Number.isFinite(t) ? new Date(t) : null
}

const fmt = (opts) => new Intl.DateTimeFormat(undefined, opts)
export function shortDate(value) {
  const d = localDate(value)
  return d ? fmt({ day: 'numeric', month: 'short' }).format(d) : ''
}
export function longDate(value) {
  const d = localDate(value)
  return d ? fmt({ weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).format(d) : ''
}
export function dayTime(value) {
  const d = localDate(value)
  return d ? `${fmt({ day: 'numeric', month: 'short' }).format(d)}, ${fmt({ hour: '2-digit', minute: '2-digit' }).format(d)}` : ''
}
export const weekdayShort = (value) => {
  const d = localDate(value)
  return d ? fmt({ weekday: 'short' }).format(d) : ''
}

/** "Dec 24 – Dec 30, 2026" style range of a period ({start, end} local dates). */
export function periodText(period) {
  if (!period?.start || !period?.end) return ''
  const year = localDate(period.end)?.getFullYear()
  return `${shortDate(period.start)} – ${shortDate(period.end)}, ${year}`
}

/** 45 s, 12 min, 3 h 20 min, 2 d 4 h. */
export function durationText(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '—'
  const s = Math.round(seconds)
  if (s < 60) return `${s} s`
  const min = Math.round(s / 60)
  if (min < 60) return `${min} min`
  const h = Math.floor(min / 60)
  if (h < 24) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`
  const d = Math.floor(h / 24)
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`
}
export const percentText = (x) => (Number.isFinite(x) ? `${Math.round(x * 100)}%` : '—')

/**
 * Comparison of a value with the one of the previous period. Direction is always spelled out (arrow + words), never colour alone.
 * `previous` null (no previous period or no value) = no comparison.
 */
export function compareText(current, previous, kind = 'count', days = 7) {
  if (previous == null || current == null) return { dir: 'none', arrow: '', text: '' }
  let diff = current - previous
  let amount
  if (kind === 'percent') {
    diff = Math.round(current * 100) - Math.round(previous * 100)
    amount = `${Math.abs(diff)} points`
  } else if (kind === 'duration') {
    amount = durationText(Math.abs(diff))
  } else {
    amount = String(Math.abs(diff))
  }
  const dir = diff === 0 || (kind === 'duration' && Math.round(Math.abs(diff)) === 0) ? 'same' : diff > 0 ? 'up' : 'down'
  const arrow = dir === 'up' ? '▲' : dir === 'down' ? '▼' : '='
  const base = `the previous ${days} days`
  const text = dir === 'same' ? `same as ${base}` : `${dir === 'up' ? 'up' : 'down'} ${amount} from ${base}`
  return { dir, arrow, text }
}

/**
 * The six tiles of the report. `previous` = `previous_totals` (null unless available).
 * @returns {{key: string, label: string, value: string, sub: string, compare: {dir: string, arrow: string, text: string}}[]}
 */
export function buildTiles(report) {
  const t = report?.totals
  if (!t) return []
  const p = report.previous_totals || null
  const days = report.days
  const c = t.completed
  const subParts = [`${c.by_owner} by you`, `${c.by_agent} by agents`]
  if (c.by_system) subParts.push(`${c.by_system} by the system`)
  return [
    { key: 'completed', label: 'Completed', value: String(c.total), sub: subParts.join(', '), compare: compareText(c.total, p?.completed.total, 'count', days) },
    { key: 'new', label: 'New', value: String(t.new), sub: 'follow-ups created', compare: compareText(t.new, p?.new, 'count', days) },
    { key: 'responses', label: 'Follow-up responses', value: String(t.followup_responses), sub: 'you answered a follow-up', compare: compareText(t.followup_responses, p?.followup_responses, 'count', days) },
    { key: 'turns', label: 'Turns you started', value: String(t.turns_started), sub: 'by writing to a session', compare: compareText(t.turns_started, p?.turns_started, 'count', days) },
    {
      key: 'asked-first', label: 'Agent asked first',
      value: t.agent_asked_first == null ? '—' : percentText(t.agent_asked_first),
      sub: t.agent_asked_first == null ? 'no activity in this period' : 'of your actions answered an ask',
      compare: compareText(t.agent_asked_first, p?.agent_asked_first, 'percent', days),
    },
    {
      key: 'median', label: 'Median time to complete', value: t.median_close_seconds == null ? '—' : durationText(t.median_close_seconds),
      sub: t.median_close_seconds == null ? 'nothing completed' : 'from the first ask to the close',
      compare: compareText(t.median_close_seconds, p?.median_close_seconds, 'duration', days),
    },
  ]
}

export const HOW_CLOSED = Object.freeze({ owner: 'by you', agent: 'by the agent', system: 'by the system' })
export const closedByText = (row) => HOW_CLOSED[row?.closed_by] || 'by the system'
export const whoNext = (row) => (row?.direction === 'others' ? (row.who ? `Waiting on ${row.who}` : 'Waiting on others') : 'On you')
export const sessionLabel = (row) => row?.session_name || 'Unnamed session'
export const projectLabel = (row) => row?.project_name || NO_PROJECT

/** Items grouped by project (largest group first, "No project" last among equals), items keep their order. */
export function groupByProject(items) {
  const groups = new Map()
  for (const it of items || []) {
    const key = it.project_id || it.project_name || ''
    if (!groups.has(key)) groups.set(key, { key, name: projectLabel(it), items: [] })
    groups.get(key).items.push(it)
  }
  return [...groups.values()].sort((a, b) => b.items.length - a.items.length || (a.key === '' ? 1 : b.key === '' ? -1 : a.name.localeCompare(b.name)))
}

/** Per-session rows for "Where you stepped in": plain counts, most turns started first. */
export function stepRows(perSession) {
  const total = (r) => r.turn_started + r.followup_response + r.prompt_answered
  return [...(perSession || [])].sort((a, b) => b.turn_started - a.turn_started || total(b) - total(a) || sessionLabel(a).localeCompare(sessionLabel(b)))
}

/** The per-day series of the two charts. */
export const ACTIVITY_SERIES = Object.freeze([
  { key: 'turn_started', label: 'Turns you started', short: 'turns started', shape: 'solid' },
  { key: 'followup_response', label: 'Follow-up responses', short: 'follow-up responses', shape: 'hollow' },
])
export const FLOW_SERIES = Object.freeze([
  { key: 'new', label: 'New', short: 'new', shape: 'solid' },
  { key: 'completed', label: 'Completed', short: 'completed', shape: 'hollow' },
])

/** Accessible name of one chart day: "Mon, Dec 28: 3 turns started, 1 follow-up responses". */
export function dayName(day, series) {
  const parts = series.map((s) => `${day[s.key] ?? 0} ${s.short}`)
  return `${weekdayShort(day.date)}, ${shortDate(day.date)}: ${parts.join(', ')}`
}

/** Rows newest action first (ties by title, then id). */
export function sortLatest(rows) {
  const at = (r) => Date.parse(r.last_action_at || '') || 0
  return [...rows].sort((a, b) => at(b) - at(a) || (a.what || '').localeCompare(b.what || '') || (a.followup_id < b.followup_id ? -1 : 1))
}

/** Merge a later page into the loaded rows (an item once), then sort by latest action. */
export function mergeRows(have, more) {
  const seen = new Map(have.map((r) => [r.followup_id, r]))
  for (const r of more) seen.set(r.followup_id, r)
  return sortLatest([...seen.values()])
}

/**
 * The actions of one follow-up from its history entries: those inside the period (owner / agent, the creation included) and the
 * earlier ones. System entries (a snooze returning to open) are not actions and are never listed.
 */
export function splitActions(row, history, startTs, endTs) {
  const all = actionsOf({ followup_id: row.followup_id, created_at: row.created_at, source: row.source, history }).filter((a) => a.actor !== 'system')
  const lo = startTs * 1000
  const hi = endTs * 1000
  return {
    period: all.filter((a) => a.at >= lo && a.at < hi),
    earlier: all.filter((a) => a.at < lo),
  }
}

/** The plain text of "Copy as text": completed items by project, then the waiting-on-others items that moved. */
export function buildCopyText({ period, days, completed, waiting, completedTotal, waitingTotal }) {
  const lines = [`Follow-ups, ${periodText(period)} (last ${days} days)`, '']
  lines.push(`Completed (${completedTotal ?? completed.length})`)
  if (!completed.length) lines.push('Nothing was completed.')
  for (const g of groupByProject(completed)) {
    lines.push('', g.name)
    for (const it of g.items) {
      const reason = it.close_reason ? ` — ${it.close_reason.replace(/\s+/g, ' ').trim()}` : ''
      lines.push(`- ${oneLine(it.what)} (${sessionLabel(it)}; closed ${closedByText(it)} on ${shortDate(it.closed_at)}; ${plural(it.action_count, 'action')})${reason}`)
    }
  }
  if (completedTotal != null && completedTotal > completed.length) lines.push('', `${completed.length} of ${completedTotal} completed items are listed.`)
  lines.push('', `Waiting on others, moved in this period (${waitingTotal ?? waiting.length})`)
  if (!waiting.length) lines.push('Nothing moved.')
  for (const it of waiting) {
    lines.push(`- ${oneLine(it.what)} — ${whoNext(it).replace('Waiting on ', 'waiting on ')} (${sessionLabel(it)}, ${projectLabel(it)}; last action ${shortDate(it.last_action_at)}; ${plural(it.action_count, 'action')})`)
  }
  if (waitingTotal != null && waitingTotal > waiting.length) lines.push('', `${waiting.length} of ${waitingTotal} waiting items are listed.`)
  return lines.join('\n')
}
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()

export { ACTORS }
