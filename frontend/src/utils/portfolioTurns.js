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
  if (turn.status === 'continued') return 'Continued in'
  if (turn.status === 'interrupted') return interruptedBy(turn) === 'restart' ? 'Interrupted: process restarted' : 'Interrupted by user'
  return turnVisual(turn).label
}

/** Headline text (rule based; the `rule` stays on the object so a summarizer can replace it). */
export function headlineFor(turn) {
  const h = turn?.headline
  const text = typeof h === 'string' ? h : h?.text
  return typeof text === 'string' && text.trim() ? text.trim() : `Turn ${turn?.number ?? ''}`.trim()
}

/**
 * Issue #2543: does the panel header restate the headline? Not on a finished turn: the "Since you last looked" entry and the
 * final message block already carry the same text. Every other state (running, waiting, error, interrupted, continued, the
 * loading / empty / error states of the panel) and a headline whose rule is permission / question / error keeps it.
 */
export function headerShowsHeadline(turn) {
  if (!turn) return true
  if (turn.status !== 'done') return true
  const rule = typeof turn.headline === 'object' ? turn.headline?.rule : null
  return rule === 'permission' || rule === 'question' || rule === 'error'
}

/** Start text for the meta line: "Started by you / comm from X / schedule X / the queue". */
export function startedBy(turn) {
  const detail = typeof turn?.trigger_detail === 'string' && turn.trigger_detail ? turn.trigger_detail : ''
  switch (turn?.trigger) {
    case 'comm': return detail ? `comm from ${detail}` : 'a comm'
    case 'schedule': return detail ? `schedule ${detail}` : 'a schedule'
    case 'followup_reply': return detail ? `your reply to: ${detail}` : 'your reply to a follow-up'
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
/** Issue 2599: the latest turn reads waiting_on_you while an EARLIER turn owns the open request (`waiting_on_turn`). */
export const waitsElsewhere = (t) => !!t && t.status === 'waiting_on_you' && Number.isFinite(t.waiting_on_turn) && t.waiting_on_turn !== t.number

export function sinceList(headlines, readThroughMs = 0, { archived = false } = {}) {
  const sorted = [...(Array.isArray(headlines) ? headlines : [])].filter((h) => h && Number.isFinite(h.number)).sort((a, b) => a.number - b.number)
  const boundary = Number.isFinite(readThroughMs) ? readThroughMs : 0
  // Issue #2548: an archived run has no read state, no waiting turn and nothing live: its turns, oldest first
  if (archived) return { mode: 'run', items: sorted, unreadCount: 0, waitingCount: 0, waitingNumbers: [], running: false }
  const unread = sorted.filter((h) => {
    const end = toMs(h.ended_at)
    return end !== null && end > boundary
  })
  // Issue #2545: the "needs you" state comes from the same turn status the header / answer block use
  // (`waiting_on_you`); the count is the pending prompts of the waiting turns (at least 1 per waiting turn).
  // issue 2599: a later turn that only points at an earlier waiting turn is not a waiting turn of its own
  const waitingTurns = sorted.filter((h) => h.status === 'waiting_on_you' && !waitsElsewhere(h))
  const waitingCount = waitingTurns.reduce((n, h) => n + Math.max(1, Array.isArray(h.pending_kinds) ? h.pending_kinds.length : 0), 0)
  const running = sorted.some((h) => h.status === 'running')
  const extra = { waitingCount, waitingNumbers: waitingTurns.map((h) => h.number), running }
  if (unread.length > 0) {
    const items = [...unread, ...waitingTurns.filter((h) => !unread.includes(h))]
    return { mode: 'unread', items, unreadCount: unread.length, ...extra }
  }
  const mode = waitingCount > 0 ? 'waiting' : running ? 'running' : 'upToDate'
  return { mode, items: sorted.slice(-UP_TO_DATE_RECENT), unreadCount: 0, ...extra }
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

/**
 * Meta line of the "Latest message" block, deterministic from stored records:
 * "12 tool calls · Bash ×7, Read ×4, Edit ×1 · 6m so far"; no tool calls = the duration only.
 */
export function countsLine(turn, nowMs = null) {
  if (!turn) return ''
  const parts = []
  const calls = Number.isFinite(turn.tool_calls_total) ? turn.tool_calls_total : (turn.tool_calls?.length ?? 0)
  if (calls > 0) {
    parts.push(plural(calls, 'tool call', 'tool calls'))
    const breakdown = toolBreakdown(turn.tool_calls)
    if (breakdown) parts.push(breakdown)
  }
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

/** First turn of the chain of `continued` turns that were continued into `turn` (== turn.number when none). */
export function continuedChainStart(turn, lookup) {
  let n = turn.number
  while (n > 1) {
    const prev = lookup(n - 1)
    if (prev && prev.status === 'continued' && (prev.continued_in ?? n) === n) n--
    else break
  }
  return n
}

/** Thin one-line notes: continued from / in, and follow-up runs. `lookup(number)` gives a turn or headline. */
export function turnNotes(turn, previous, lookup = () => null, waitingOn = null) {
  const notes = []
  // issue 2599: another turn owns the open request: say where it is and link to it
  if (Number.isFinite(waitingOn) && waitingOn !== turn?.number) {
    notes.push({ key: 'waiting', text: `Waiting on you in turn ${waitingOn}`, target: waitingOn })
  }
  if (previous && previous.status === 'continued' && previous.continued_in === turn.number) {
    notes.push({ key: 'from', lead: 'Continued from', target: previous.number })
  }
  if (turn?.status === 'continued') {
    const to = turn.continued_in ?? turn.number + 1
    notes.push({ key: 'in', lead: 'Continued in', target: to, detail: 'a new message arrived while this turn was running' })
  }
  const follow = turn?.unprompted_segments
  if (Number.isFinite(follow) && follow > 0) {
    const from = continuedChainStart(turn, lookup)
    const span = from < turn.number ? ` (turn${turn.number - from === 1 ? '' : 's'} ${from === turn.number - 1 ? from : `${from}–${turn.number - 1}`} ${turn.number - from === 1 ? 'was' : 'were'} continued into this turn)` : ''
    notes.push({ key: 'follow', text: `Includes ${plural(follow, 'follow-up run', 'follow-up runs')}${span}`, target: null })
  }
  return notes
}

/** Model of one pending prompt (kind permission | question | relay) with the fields P12 needs to answer it. */
function modelOf(p, index) {
  const common = { requestId: p.request_id || null, toolUseId: p.tool_use_id || null, askedAt: p.requested_at ?? null, answerable: p.answerable ?? null, index }
  if (p.kind === 'question') {
    // the API's normalised questions use `multi_select`; the answer builders read `multiSelect`. `inputQuestions` is the
    // tool's ORIGINAL questions array: the REST answer echoes it back in `updated_input`, as the in-session prompt does.
    const questions = (Array.isArray(p.questions) ? p.questions : []).map((q) => ({ ...q, multiSelect: !!(q.multiSelect || q.multi_select) }))
    const inputQuestions = !p.input_truncated && Array.isArray(p.input?.questions) ? p.input.questions : null
    return { ...common, kind: 'question', heading: 'Question for you', questions, inputQuestions, inputTruncated: !!p.input_truncated, tool: p.tool, why: p.message || null }
  }
  if (p.kind === 'relay') {
    return { ...common, kind: 'relay', heading: 'Approval needed', tool: p.tool, text: p.relay_prompt?.text || p.message || p.title || null, why: p.decision_reason || null }
  }
  const input = p.input
  let command = null
  if (typeof input === 'string') command = input
  else if (input && typeof input === 'object') command = typeof input.command === 'string' ? input.command : JSON.stringify(input, null, 2)
  return {
    ...common, kind: 'permission', heading: `Permission to run ${p.display_name || p.tool || 'a tool'}`, tool: p.tool, command,
    inputTruncated: !!p.input_truncated, why: p.decision_reason || p.message || p.description || null,
    suggestions: Array.isArray(p.suggestions) ? p.suggestions : [],
  }
}

/** Every pending prompt of a waiting turn in API order (oldest first); [] when there is none. */
export function promptModels(turn) {
  const list = Array.isArray(turn?.pending_prompts) ? turn.pending_prompts : []
  return list.filter((p) => p && typeof p === 'object').map((p, i) => modelOf(p, i))
}

/** First prompt of a waiting turn; null when there is none. */
export function promptModel(turn) {
  return promptModels(turn)[0] || null
}

/** Label of every "open the session" entry point of the turn panel (header, waiting block, reply bar): the link lands on the turn's START message. */
export const OPEN_SESSION_LABEL = 'Open session at the start of this turn'

/** The `?msg=` query of "Open session at the start of this turn" (empty for a leading turn without a message id). */
export const openQuery = (turn) => (turn?.message_id ? { msg: turn.message_id } : {})

/** Sanitised numeric turn from a route query value; null when absent or not a positive integer. */
export function parseTurnQuery(v) {
  const raw = Array.isArray(v) ? v[0] : v
  if (typeof raw !== 'string' || !/^\d{1,9}$/.test(raw)) return null
  const n = Number(raw)
  return n >= 1 ? n : null
}

const pad = (n) => String(n).padStart(2, '0')
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** "09:10" for today, "Dec 20 02:00" otherwise (local time); '' when unusable. */
export function formatClock(v, nowMs = Date.now()) {
  const ms = toMs(v)
  if (ms === null) return ''
  const d = new Date(ms)
  const n = new Date(nowMs)
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const same = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()
  return same ? time : `${MONTHS[d.getMonth()]} ${d.getDate()} ${time}`
}

/** "Dec 25 23:56" (local time, always with the date); '' when unusable. Same format as formatClock for a day other than today. */
export function formatDateTime(v) {
  const ms = toMs(v)
  if (ms === null) return ''
  const d = new Date(ms)
  return `${MONTHS[d.getMonth()]} ${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** Only http(s) URLs become links (a registered link is untrusted text). */
export const safeHttpUrl = (u) => (typeof u === 'string' && /^https?:\/\//i.test(u) ? u : null)

/** Resource kind chip + preview mode from the turns API resource shape. */
export function resourceKind(r) {
  const name = String(r?.original_name || r?.title || '').toLowerCase()
  const ext = name.includes('.') ? name.split('.').pop() : ''
  const mime = String(r?.mime_type || r?.format || '').toLowerCase()
  if (r?.is_image === true || mime.startsWith('image/')) return { label: 'Image', preview: 'image' }
  if (r?.is_video === true || mime.startsWith('video/')) return { label: 'Video', preview: null }
  if (ext === 'md' || ext === 'markdown' || mime === 'text/markdown') return { label: 'Markdown', preview: 'markdown' }
  if (ext === 'csv' || mime === 'text/csv') return { label: 'CSV', preview: 'csv' }
  if (['py', 'js', 'ts', 'jsx', 'tsx', 'sh', 'sql', 'rs', 'go', 'java', 'c', 'cpp', 'h', 'rb', 'php', 'json', 'yaml', 'yml', 'toml', 'xml', 'html', 'css', 'vue'].includes(ext)) return { label: 'Code', preview: 'text' }
  if (mime.startsWith('text/') || ['txt', 'log', 'ini', 'cfg', 'conf'].includes(ext)) return { label: 'Text', preview: 'text' }
  return { label: 'File', preview: null }
}

/** Tiny CSV reader (quoted fields, doubled quotes); at most `maxRows` rows. */
export function parseCsv(text, maxRows = 200) {
  const rows = []
  let row = []
  let cell = ''
  let q = false
  const src = String(text ?? '')
  for (let i = 0; i < src.length && rows.length < maxRows; i++) {
    const c = src[i]
    if (q) {
      if (c === '"' && src[i + 1] === '"') { cell += '"'; i++ } else if (c === '"') q = false
      else cell += c
    } else if (c === '"') q = true
    else if (c === ',') { row.push(cell); cell = '' }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++
      row.push(cell); cell = ''
      rows.push(row); row = []
    } else cell += c
  }
  if ((cell || row.length) && rows.length < maxRows) { row.push(cell); rows.push(row) }
  return rows
}

/**
 * Issue #2510: the turn the owner's panel message started = the first turn NUMBERED above the latest turn known at send
 * time whose trigger is `user`. Comm / schedule / queue turns and anything numbered at or below `base` (continued turns,
 * idle-started activity, which stay inside an existing turn) never match. `after` skips turns an earlier match consumed.
 * @returns {number|null}
 */
export function findStartedTurn(entry, base, after = 0) {
  if (!entry) return null
  const floor = Math.max(base || 0, after || 0)
  let best = null
  for (const [n, t] of entry.headlines) {
    if (n > floor && t?.trigger === 'user' && (best === null || n < best)) best = n
  }
  for (const [n, t] of entry.turns) {
    if (n > floor && t?.trigger === 'user' && (best === null || n < best)) best = n
  }
  return best
}

/**
 * Issue #2613: the lowest-numbered turn (headlines or full) started by one of the owner's queue items: exact `queue_id` match,
 * so scheduled prompts, other queue items and comm turns never match. -> {number, queueId} | null
 */
export function findQueuedTurn(entry, queueIds) {
  if (!entry || !queueIds?.length) return null
  const ids = new Set(queueIds)
  let best = null
  for (const m of [entry.headlines, entry.turns]) {
    for (const [n, t] of m) {
      if (t?.queue_id && ids.has(t.queue_id) && (best === null || n < best.number)) best = { number: n, queueId: t.queue_id }
    }
  }
  return best
}

const SLACK_LABELS = { instruction: 'Slack', monitor: 'Slack monitor', digest: 'Slack digest', unread: 'Slack unread' }

/**
 * Source label of a turn's starting message (issue #2511): "You", "From <agent>", "Scheduled: <name>", "Queued", "Slack".
 * Reads `starting_message` and falls back to the turn's `trigger` / `trigger_detail` (older records degrade to a generic label).
 */
export function startLabel(turn) {
  const sm = turn?.starting_message
  if (sm?.slack) return SLACK_LABELS[sm.slack.kind] || 'Slack'
  const source = sm?.source || turn?.trigger
  const detail = (typeof sm?.source_detail === 'string' && sm.source_detail) || (typeof turn?.trigger_detail === 'string' && turn.trigger_detail) || ''
  switch (source) {
    case 'comm': return detail.startsWith('relay:') ? 'Slack' : `From ${sm?.sender?.name || detail || 'agent'}`
    case 'schedule': return detail ? `Scheduled: ${detail}` : 'Scheduled'
    case 'followup_reply': return 'Your reply to a follow-up'
    case 'queue': return 'Queued'
    default: return 'You'
  }
}

/** Display text of a starting message: a Slack instruction wrapper is unwrapped by `parseInstruction`; empty text falls back to the comm summary. */
export function startText(sm, parseInstruction) {
  if (!sm) return { text: '', received: null, plain: false }
  const raw = typeof sm.text === 'string' ? sm.text : ''
  if (sm.followup_reply) {
    // the owner's own words; what the agent received (follow-up context included) is the fold
    const own = typeof sm.followup_reply.text === 'string' ? sm.followup_reply.text : ''
    return { text: own || raw, received: own ? raw : null, plain: false, context: sm.followup_reply.what ? `Reply to follow-up: ${sm.followup_reply.what}` : 'Reply to a follow-up' }
  }
  if (sm.slack) {
    const parsed = sm.slack.kind === 'instruction' && !sm.truncated ? parseInstruction(raw) : null
    return { text: parsed ? parsed.text : raw, received: parsed ? raw : null, plain: true }
  }
  return { text: raw.trim() ? raw : (sm.comm_summary || ''), received: null, plain: false }
}

/** Why an earlier run cannot be opened (issue #2548): the reason code of the run list as a sentence. */
export function runUnavailableText(reason) {
  if (reason === 'no_archive') return 'No archive kept. Archiving was off when this run was reset, or the archive was erased.'
  if (reason === 'archive_empty') return 'The archive has no messages.'
  return 'This run cannot be opened.'
}
