import { apiGet } from '@/utils/api'
import { usePortfolioRunsStore } from '@/stores/portfolioRuns'
import { parseTurnQuery } from '@/utils/portfolioTurns'

// Issue #2709: where a notification leads. Every notification with a session opens the turn view
// (`?panel=<session>[&turn=N][&nrun=R]` on a page that hosts it, else At a Glance). `nrun` is the run
// number the turn belonged to when the notification fired; the router guard turns it into `run=<archive>`
// (an earlier run) or drops `turn` (the run is gone), so a reset never shows another turn with that number.
export const HOST_ROUTES = ['at-a-glance', 'followups', 'portfolio']
const PANEL_KEYS = ['panel', 'turn', 'run', 'nrun']
const RESOLVE_TIMEOUT_MS = 1500
const FINAL = new Set(['done', 'error', 'interrupted', 'continued'])

const positive = (n) => (Number.isInteger(n) && n >= 1 ? n : null)

/** Query of the turn view for a session; `turn` / `run` (a run number) are optional. */
export function notificationQuery({ sessionId, turn = null, run = null } = {}) {
  if (!sessionId) return null
  const q = { panel: sessionId }
  if (positive(turn)) {
    q.turn = String(turn)
    if (positive(run)) q.nrun = String(run)
  }
  return q
}

/** Hash URL a native notification opens (At a Glance when no session is known). */
export function notificationTargetUrl(context = {}) {
  const q = notificationQuery(context)
  return q ? `/#/?${new URLSearchParams(q)}` : '/#/'
}

/** Open the turn view over the current page when it hosts it, else over At a Glance. */
export function openNotificationTarget(router, query) {
  const route = router.currentRoute.value
  const host = HOST_ROUTES.includes(route.name)
  const kept = {}
  if (host) for (const [k, v] of Object.entries(route.query)) if (!PANEL_KEYS.includes(k)) kept[k] = v
  const location = { name: host ? route.name : 'at-a-glance', query: { ...kept, ...query } }
  // an open panel switches in place (no extra history entry), like the panel itself does
  return (host && route.query.panel ? router.replace(location) : router.push(location)).catch(() => {})
}

/** Router guard helper: resolve `nrun` into `run=<archive>` / no turn. Returns the redirect location or null. */
export async function resolveNotificationRun(to) {
  if (!to.query.nrun) return null
  const { nrun, ...rest } = to.query
  const wanted = parseTurnQuery(nrun)
  const id = typeof to.query.panel === 'string' ? to.query.panel : null
  const redirect = { name: to.name, query: rest, replace: true }
  if (!id || !wanted) return redirect
  let list = null
  try { list = await usePortfolioRunsStore().load(id, { force: true }) } catch { list = null }
  if (!list || list.status !== 'ready' || wanted === list.run) return redirect
  const known = wanted < list.run ? list.runs.find((r) => r.number === wanted && r.available) : null
  if (known) return { ...redirect, query: { ...rest, run: known.archiveId } }
  const { turn: _turn, ...noTurn } = rest
  return { ...redirect, query: noTurn }
}

/**
 * The turn (and run number) a notification refers to, from the turns API. Never throws and never waits longer than
 * RESOLVE_TIMEOUT_MS: `{}` means "unknown", which opens the session's latest turn.
 */
export async function resolveNotificationTurn(eventType, sessionId) {
  if (!sessionId) return {}
  const turns = apiGet(`/api/sessions/${encodeURIComponent(sessionId)}/turns`, { params: { view: 'headlines', limit: 3 } })
  const runs = apiGet(`/api/portfolio/sessions/${encodeURIComponent(sessionId)}/runs`).catch(() => null)
  let timer
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), RESOLVE_TIMEOUT_MS) })
  try {
    const [page, runBody] = await Promise.race([Promise.all([turns, runs]), timeout]) || []
    if (!page) return {}
    const latest = positive(page.latest_turn)
    if (!latest) return {}
    let turn = latest
    if (eventType === 'permission_prompt') {
      turn = positive(page.waiting_on_turn) || latest
    } else if (eventType === 'task_complete') {
      // a queued turn may already run: the finished one is the newest turn that has ended
      const done = (page.turns || []).filter((t) => FINAL.has(t.status)).map((t) => t.number)
      turn = positive(Math.max(0, ...done)) || latest
    }
    return { turn, run: positive(runBody?.run) }
  } catch {
    return {}
  } finally {
    clearTimeout(timer)
  }
}
