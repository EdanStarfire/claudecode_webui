// Issue #2674 (follow-up history H5): pure helpers of the turn panel follow-ups tray and the per-turn list. Agent- and owner-written
// text only ever leaves here as plain strings; the components render it through text interpolation.

const PLACEHOLDER_NOTE = 'agent_update' // the stored reason of a note-less agent update that returned an item to open
const OPEN = new Set(['open', 'snoozed', 'replied'])

export const isOpenStatus = (status) => OPEN.has(status)
export const STATUS_LABELS = Object.freeze({ open: 'Open', snoozed: 'Snoozed', replied: 'Replied', done: 'Done', ignored: 'Ignored' })
export const ACTORS = Object.freeze({ owner: 'You', agent: 'Agent', system: 'System' })

const ms = (iso) => {
  const t = Date.parse(typeof iso === 'string' ? iso : '')
  return Number.isFinite(t) ? t : 0
}
const text = (v) => (typeof v === 'string' ? v : '')
const int = (v) => (Number.isInteger(v) && v >= 1 ? v : null)

/** "Sent to the session" state of a reply entry: sent | queued | not_delivered. */
function replySent(reply) {
  if (reply?.delivered_at) return 'sent'
  if (reply?.outcome === 'not_delivered') return 'not_delivered'
  return 'queued'
}

function verbOf(entry) {
  const { from, to, actor } = entry
  if (entry.reply) return entry.reply.mark_done && to === 'done' ? 'Replied and marked done' : 'Replied'
  if (from === to) return 'Updated'
  if (to === 'done') return 'Marked done'
  if (to === 'ignored') return 'Ignored'
  if (to === 'snoozed') return 'Snoozed'
  if (to === 'open') {
    if (actor === 'system') return from === 'snoozed' ? 'Returned from snooze' : 'Back to open'
    if (actor === 'agent' && (from === 'snoozed' || from === 'replied')) return 'Updated'
    return 'Reopened'
  }
  return 'Changed'
}

/**
 * Every action of a follow-up in time order: the creation (synthesized, it has no history entry) then the history entries.
 * @returns {{key: string, followupId: string, at: number, actor: string, who: string, verb: string, text: string,
 *   turn: number|null, run: number|null, sent: 'sent'|'queued'|'not_delivered'|'not_sent'|null, created: boolean}[]}
 */
export function actionsOf(item) {
  const id = text(item?.followup_id)
  const out = [{
    key: `${id}:created`, followupId: id, at: ms(item?.created_at), actor: item?.source === 'agent' ? 'agent' : 'owner',
    verb: item?.source === 'agent' ? 'Asked' : 'Added', text: '', turn: int(item?.created_turn), run: int(item?.created_run),
    sent: null, created: true,
  }]
  const history = Array.isArray(item?.history) ? item.history : []
  history.forEach((h, i) => {
    if (!h || typeof h !== 'object') return
    const actor = ACTORS[h.actor] ? h.actor : 'system'
    const reason = text(h.reason)
    const body = h.reply ? text(h.reply.text) : reason === PLACEHOLDER_NOTE ? '' : reason
    const turn = int(h.turn)
    const run = int(h.run)
    out.push({
      key: `${id}:${i}:${text(h.at)}`, followupId: id, at: ms(h.at), actor, verb: verbOf({ ...h, actor }), text: body,
      turn: turn && run ? turn : null, run: turn && run ? run : null,
      sent: h.reply ? replySent(h.reply) : actor === 'owner' ? 'not_sent' : null, created: false,
    })
  })
  for (const a of out) a.who = ACTORS[a.actor]
  return out.sort((a, b) => a.at - b.at) // stable: the creation stays first on equal times
}

/**
 * The number of actions of an item: the creation plus its owner and agent history entries. System entries (an item returning from
 * snooze or from a reply that got no update) stay in the list but are not actions (the Follow-ups page and report count the same
 * way). A cut history adds its hidden older entries (`action_count` is the full count of entries), whose actors are not known.
 */
export function actionCountOf(item) {
  const history = Array.isArray(item?.history) ? item.history : []
  const hidden = Number.isInteger(item?.action_count) ? Math.max(item.action_count - history.length, 0) : 0
  return 1 + hidden + history.filter((h) => h && (h.actor === 'owner' || h.actor === 'agent')).length
}

/** One tray item: the follow-up plus its actions, its last action and its flat lower-cased search key (title + action text). */
export function buildTrayItem(item) {
  const actions = actionsOf(item)
  const last = actions.findLast((a) => a.actor === 'owner' || a.actor === 'agent') // the creation is never a system entry
  return {
    item, id: item.followup_id, title: text(item.what), open: isOpenStatus(item.status), actions, last, count: actionCountOf(item),
    truncated: item.actions_truncated === true, key: [text(item.what), ...actions.map((a) => a.text)].join('\n').toLowerCase(),
  }
}

/** Open ones first, then completed (done / ignored); in each, the latest action first. */
export function sortTrayItems(rows) {
  const rank = (r) => (r.open ? 0 : 1)
  return [...rows].sort((a, b) => rank(a) - rank(b) || b.last.at - a.last.at || (a.id < b.id ? -1 : 1))
}

export function trayCounts(rows) {
  let open = 0
  for (const r of rows) if (r.open) open++
  return { open, done: rows.length - open, total: rows.length }
}

/** "2 open · 3 done" */
export const countsText = (c) => `${c.open} open · ${c.done} done`

/** Rows whose title or action text contains the (trimmed, case-insensitive) query; all rows for an empty query. */
export function filterTrayRows(rows, query) {
  const q = (query || '').trim().toLowerCase()
  return q ? rows.filter((r) => r.key.includes(q)) : rows
}

/**
 * Where a turn link of an action leads. `liveRun`: the session's current run number (null while unknown); `runs`: the earlier runs
 * (`usePortfolioRunsStore` shape). An action without a turn, a run that is unknown or has no archive, or a turn past the archive's
 * turns has no link (the action then shows its time only).
 * @returns {{kind: 'current'|'run', turn: number, run: number, archive: object|null}|null}
 */
export function resolveTurnLink(action, liveRun, runs) {
  if (!action?.turn || !action.run) return null
  if (liveRun != null && action.run === liveRun) return { kind: 'current', turn: action.turn, run: action.run, archive: null }
  const r = (runs || []).find((x) => x.number === action.run)
  if (!r || !r.available || !r.archiveId) return null
  if (r.turns != null && action.turn > r.turns) return null
  return { kind: 'run', turn: action.turn, run: action.run, archive: r }
}

/** The actions recorded in one turn of one run, across all follow-ups, in time order: [{row, action}]. */
export function actionsInTurn(rows, run, turn) {
  if (!run || !turn) return []
  const out = []
  for (const row of rows) for (const action of row.actions) if (action.run === run && action.turn === turn) out.push({ row, action })
  return out.sort((a, b) => a.action.at - b.action.at)
}

export const SENT_TEXT = Object.freeze({
  sent: 'Sent to the session', queued: 'Waiting to be sent to the session', not_delivered: 'Not delivered to the session', not_sent: 'Not sent to the session',
})
