// Portfolio turn panel (issue #2460, P11): pure helpers over the turns API (#2459, P10). No Vue, no I/O,
// never throws on odd input. Turn numbers are 1-based; `latest` is the page's `latest_turn`.
// Timestamps from the API are epoch seconds (floats); ISO strings and epoch ms are tolerated.

export const SNIPPET_CAP = 300
export const UP_TO_DATE_RECENT = 3

/** Epoch ms of an API timestamp (seconds, ms or ISO string); null when unusable. */
export function toMs(v) {
  if (v === null || v === undefined || v === '') return null
  if (typeof v === 'number') return Number.isFinite(v) ? (Math.abs(v) < 1e11 ? v * 1000 : v) : null
  const t = Date.parse(v)
  return Number.isFinite(t) ? t : null
}

// Status shapes follow the contract table in assets/portfolio-theme.css. `continued` is a neutral diamond.
const VISUALS = {
  running: { key: 'processing', label: 'Processing', shape: 'filled', token: '--pf-st-processing', muted: false },
  waiting_on_you: { key: 'paused', label: 'Waiting on you', shape: 'half', token: '--pf-st-paused', muted: false },
  done: { key: 'idle', label: 'Finished', shape: 'ring', token: '--pf-st-idle', muted: false },
  error: { key: 'error', label: 'Error', shape: 'triangle', token: '--pf-st-error', muted: false },
  interrupted: { key: 'interrupted', label: 'Interrupted', shape: 'square', token: '--pf-st-error', muted: false },
  continued: { key: 'continued', label: 'Continued', shape: 'diamond', token: '--pf-muted', muted: false },
}
const UNKNOWN_VISUAL = { key: 'stopped', label: 'Unknown', shape: 'square', token: '--pf-st-stopped', muted: true }

/** displayStatus-compatible object for PortfolioStatusDot, from a turn (or headline) status. */
export function turnVisual(turnOrStatus) {
  const s = typeof turnOrStatus === 'string' ? turnOrStatus : turnOrStatus?.status
  return VISUALS[s] || UNKNOWN_VISUAL
}

/** Who ended an interrupted turn: 'user' (interrupt record), 'restart' (process boundary) or null. */
export function interruptedBy(turn) {
  if (turn?.status !== 'interrupted') return null
  if (turn.ended_by === 'interrupt') return 'user'
  if (turn.ended_by === 'boundary') return 'restart'
  return 'user'
}

/** The status text of the header meta line. */
export function turnStatusLabel(turn) {
  if (!turn) return ''
  if (turn.status === 'continued') return `Continued in turn ${turn.continued_in ?? turn.number + 1}`
  if (turn.status === 'interrupted') return interruptedBy(turn) === 'restart' ? 'Interrupted: process restarted' : 'Interrupted by user'
  return turnVisual(turn).label
}

/** Headline text (rule based; the `rule` stays on the object so a summarizer can replace it). */
export function headlineFor(turn) {
  const h = turn?.headline
  const text = typeof h === 'string' ? h : h?.text
  return typeof text === 'string' && text.trim() ? text.trim() : `Turn ${turn?.number ?? ''}`.trim()
}

/** Start text for the meta line: "Started by you / comm from X / schedule X / the queue". */
export function startedBy(turn) {
  const detail = typeof turn?.trigger_detail === 'string' && turn.trigger_detail ? turn.trigger_detail : ''
  switch (turn?.trigger) {
    case 'comm': return detail ? `comm from ${detail}` : 'a comm'
    case 'schedule': return detail ? `schedule ${detail}` : 'a schedule'
    case 'queue': return 'the queue'
    default: return 'you'
  }
}

/**
 * "Since you last looked" list, CHRONOLOGICAL (oldest first, newest last).
 * Unread turn = finished (`ended_at` set) after `readThroughMs`. None unread -> "up to date" and the last
 * three turns, still oldest first. `headlines` may come in any order.
 * @returns {{mode: 'unread'|'upToDate', items: object[], unreadCount: number}}
 */
export function sinceList(headlines, readThroughMs = 0) {
  const sorted = [...(Array.isArray(headlines) ? headlines : [])].filter((h) => h && Number.isFinite(h.number)).sort((a, b) => a.number - b.number)
  const boundary = Number.isFinite(readThroughMs) ? readThroughMs : 0
  const unread = sorted.filter((h) => {
    const end = toMs(h.ended_at)
    return end !== null && end > boundary
  })
  if (unread.length > 0) return { mode: 'unread', items: unread, unreadCount: unread.length }
  return { mode: 'upToDate', items: sorted.slice(-UP_TO_DATE_RECENT), unreadCount: 0 }
}

/** Number to step to from `current` (dir -1 older, +1 newer), clamped to 1..latest; null when no move. */
export function stepTarget(current, latest, dir) {
  if (!Number.isFinite(current) || !Number.isFinite(latest)) return null
  const next = current + (dir < 0 ? -1 : 1)
  if (next < 1 || next > latest) return null
  return next
}

/**
 * First SNIPPET_CAP characters (code points, never half a surrogate pair), cut back to a word boundary when
 * one exists in the last 40 %, plus an ellipsis. `text` is returned verbatim when short enough.
 * @returns {{text: string, truncated: boolean, total: number}}
 */
export function snippet300(text) {
  const src = typeof text === 'string' ? text : ''
  const points = Array.from(src)
  if (points.length <= SNIPPET_CAP) return { text: src, truncated: false, total: points.length }
  const head = points.slice(0, SNIPPET_CAP).join('')
  const ws = head.search(/\s\S*$/)
  const cut = ws >= SNIPPET_CAP * 0.6 ? head.slice(0, ws) : head
  return { text: `${cut.trimEnd()}…`, truncated: true, total: points.length }
}

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return ''
  const s = Math.round(seconds)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  const rem = m % 60
  return rem ? `${h}h ${rem}m` : `${h}h`
}

/** Elapsed seconds of a turn: recorded duration, or `now - started_at` while it has no end. */
export function elapsedSeconds(turn, nowMs) {
  if (Number.isFinite(turn?.duration_s)) return turn.duration_s
  const start = toMs(turn?.started_at)
  if (start === null || !Number.isFinite(nowMs)) return null
  return Math.max(0, (nowMs - start) / 1000)
}

/** "Read ×2, Edit ×3" from the (<= 200) listed calls, most used first. */
export function toolBreakdown(calls) {
  const counts = new Map()
  for (const c of Array.isArray(calls) ? calls : []) {
    const name = typeof c?.name === 'string' ? c.name.replace(/^mcp__/, '').replace(/__/g, ':') : null
    if (name) counts.set(name, (counts.get(name) || 0) + 1)
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(', ')
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`

/** Counts line from stored records: tool calls, resources, links, paused time, duration. */
export function countsLine(turn, nowMs = null) {
  if (!turn) return ''
  const parts = []
  const calls = Number.isFinite(turn.tool_calls_total) ? turn.tool_calls_total : (turn.tool_calls?.length ?? 0)
  if (calls > 0) parts.push(plural(calls, 'tool call', 'tool calls'))
  const res = turn.resources?.length ?? 0
  if (res > 0) parts.push(plural(res, 'resource', 'resources'))
  const links = turn.links?.length ?? 0
  if (links > 0) parts.push(plural(links, 'link', 'links'))
  if (Number.isFinite(turn.paused_s) && turn.paused_s >= 1) parts.push(`${formatDuration(turn.paused_s)} waiting on you`)
  const dur = formatDuration(elapsedSeconds(turn, nowMs))
  if (dur) parts.push(turn.ended_at == null ? `${dur} so far` : dur)
  return parts.join(' · ')
}

/** Block title of the message section by status (deterministic: no generated summaries). */
export function messageTitle(turn) {
  if (turn?.status === 'continued') return 'Last message before the new message arrived'
  if (turn?.status === 'done' || turn?.status === 'error') return 'Final message'
  return 'Latest message'
}

/** Whether the message is rendered as markdown (finished turns) or raw capped text (everything else). */
export const rendersMarkdown = (turn) => turn?.status === 'done' || turn?.status === 'error'

/** Thin one-line notes: continued from / in, and follow-up runs. */
export function turnNotes(turn, previous) {
  const notes = []
  if (previous && previous.status === 'continued' && previous.continued_in === turn.number) {
    notes.push({ key: 'from', text: `Continued from turn ${previous.number}`, target: previous.number })
  }
  if (turn?.status === 'continued') {
    const to = turn.continued_in ?? turn.number + 1
    notes.push({ key: 'in', text: `Continued in turn ${to}: a new message arrived while this turn was running`, target: to })
  }
  const follow = turn?.unprompted_segments
  if (Number.isFinite(follow) && follow > 0) notes.push({ key: 'follow', text: `Includes ${plural(follow, 'follow-up run', 'follow-up runs')}`, target: null })
  return notes
}

/** Read-only prompt model of a waiting turn (pending_prompts[0]); null when there is none. */
export function promptModel(turn) {
  const p = Array.isArray(turn?.pending_prompts) ? turn.pending_prompts[0] : null
  if (!p) return null
  if (p.kind === 'question') {
    return { kind: 'question', heading: 'Question for you', questions: Array.isArray(p.questions) ? p.questions : [], tool: p.tool, why: p.message || null }
  }
  if (p.kind === 'relay') {
    return { kind: 'relay', heading: 'Approval needed', tool: p.tool, text: p.relay_prompt?.text || p.message || p.title || null, why: p.decision_reason || null }
  }
  const input = p.input
  let command = null
  if (typeof input === 'string') command = input
  else if (input && typeof input === 'object') command = typeof input.command === 'string' ? input.command : JSON.stringify(input, null, 2)
  return {
    kind: 'permission', heading: `Permission to run ${p.display_name || p.tool || 'a tool'}`, tool: p.tool, command,
    inputTruncated: !!p.input_truncated, why: p.decision_reason || p.message || p.description || null,
  }
}

/** The `?msg=` query of "Open session at this turn" (empty for a leading turn without a message id). */
export const openQuery = (turn) => (turn?.message_id ? { msg: turn.message_id } : {})

/** Sanitised numeric turn from a route query value; null when absent or not a positive integer. */
export function parseTurnQuery(v) {
  const raw = Array.isArray(v) ? v[0] : v
  if (typeof raw !== 'string' || !/^\d{1,9}$/.test(raw)) return null
  const n = Number(raw)
  return n >= 1 ? n : null
}
