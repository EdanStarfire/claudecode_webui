// Portfolio last-activity labels (issue #2429, P2). Pure: all times are epoch ms, so DST and the
// browser time zone cannot skew a duration.

export const QUIET_DAYS = 5
const MIN = 60000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

/** "5m" / "3h" / "2d" (floored). Under a minute, negative (clock skew) or NaN render "1m". */
export function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < MIN) return '1m'
  if (ms < HOUR) return `${Math.floor(ms / MIN)}m`
  if (ms < DAY) return `${Math.floor(ms / HOUR)}h`
  return `${Math.floor(ms / DAY)}d`
}

function age(sinceMs, nowMs) {
  return typeof sinceMs === 'number' && Number.isFinite(sinceMs) ? formatDuration(nowMs - sinceMs) : null
}

/**
 * The ONE first-match order behind both the last-activity label and the status counts (issue #2439):
 * starting, processing, paused, error, unread, stopped, quiet (idle >= 5 days), idle.
 * `status` is the displayStatus key. Idle with unknown / non-finite activity stays `idle`.
 * @returns {'starting'|'processing'|'paused'|'error'|'unread'|'stopped'|'quiet'|'idle'}
 */
export function labelKind({ status, unread = false, nowMs, quietSinceMs = null }) {
  if (status === 'starting') return 'starting'
  if (status === 'processing') return 'processing'
  if (status === 'paused') return 'paused'
  if (status === 'error') return 'error'
  if (unread) return 'unread'
  if (status === 'stopped') return 'stopped'
  if (typeof quietSinceMs === 'number' && Number.isFinite(quietSinceMs) && nowMs - quietSinceMs >= QUIET_DAYS * DAY) return 'quiet'
  return 'idle'
}

/**
 * Label for the last-activity column (kinds per `labelKind`).
 * @param {{status: string, unread?: boolean, sinceMs?: number|null, nowMs: number,
 *          quietSinceMs?: number|null}} p
 *   sinceMs: age anchor of the current status; quietSinceMs: last activity (chain), for quiet/idle.
 * @returns {{text: string, bold: boolean}}
 */
export function sessionLabel({ status, unread = false, sinceMs = null, nowMs, quietSinceMs = null }) {
  const withAge = (word) => {
    const a = age(sinceMs, nowMs)
    return a ? `${word} · ${a}` : word
  }
  switch (labelKind({ status, unread, nowMs, quietSinceMs })) {
    case 'starting': return { text: 'starting…', bold: true }
    case 'processing': return { text: 'processing', bold: true }
    case 'paused': return { text: withAge('paused'), bold: true }
    case 'error': return { text: withAge('error'), bold: true }
    case 'unread': return { text: withAge('unread'), bold: true }
    case 'stopped': return { text: withAge('stopped'), bold: false }
    default: break
  }
  const idleAge = age(quietSinceMs, nowMs)
  if (!idleAge) return { text: '—', bold: false }
  if (labelKind({ status: 'idle', nowMs, quietSinceMs }) === 'quiet') return { text: `quiet ${idleAge}`, bold: true }
  return { text: `${idleAge} ago`, bold: false }
}

/**
 * Group-row summary: coloured counts when anything needs attention, else the newest activity.
 * @param {Array<{status: string, activityMs?: number|null}>} items
 * @returns {{error: number, paused: number, processing: number, recent: string}}
 *   `recent` is "2h ago" or "—"; shown only when all three counts are 0.
 */
export function groupSummary(items, nowMs) {
  const out = { error: 0, paused: 0, processing: 0, recent: '—' }
  let newest = null
  for (const it of items) {
    if (it.status === 'error') out.error++
    else if (it.status === 'paused') out.paused++
    else if (it.status === 'processing') out.processing++
    if (typeof it.activityMs === 'number' && Number.isFinite(it.activityMs)) {
      if (newest === null || it.activityMs > newest) newest = it.activityMs
    }
  }
  if (newest !== null) out.recent = `${formatDuration(nowMs - newest)} ago`
  return out
}

function ms(v) {
  if (v == null || v === '') return null
  const t = typeof v === 'number' ? v : Date.parse(v)
  return Number.isFinite(t) ? t : null
}

/**
 * Last-activity anchor (epoch ms) from the session payload: the newest of last_activity_at,
 * latest_message_time and last_completion_at (last_activity_at is only a watchdog heartbeat and can
 * lag the message times, so the max is used), else created_at, else null.
 */
export function activityMs(session) {
  if (!session) return null
  let best = null
  for (const k of ['last_activity_at', 'latest_message_time', 'last_completion_at']) {
    const t = ms(session[k])
    if (t !== null && (best === null || t > best)) best = t
  }
  return best !== null ? best : ms(session.created_at)
}
