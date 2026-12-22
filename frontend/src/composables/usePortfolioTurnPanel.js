import { computed, getCurrentInstance, onBeforeUnmount, reactive, watch } from 'vue'
import { ESC_PRIORITY } from './usePortfolioEsc'
import { displayStatus } from '@/utils/portfolioStatus'
import { openQuery, parseTurnQuery, sinceList, stepTarget } from '@/utils/portfolioTurns'
import { replyState } from '@/utils/portfolioReply'

// Issue #2460 (Portfolio P11): the turn panel controller. Created by createPortfolioActions (so rows, the row menu
// and P12 share it through usePortfolioActionsInject). It owns {open, sessionId, number, lookedAt, notice}, the URL
// state (/portfolio?panel=<id>[&turn=N], `turn` only off-latest), the live refresh (no polling: it watches the session
// record's signature), the displayed-source registration that makes viewing the latest finished turn mark the session
// read, and the Esc layer. The panel component is a pure view over `state` + the turns store.
export const REFRESH_DEBOUNCE_MS = 800
export const REFRESH_MIN_GAP_MS = 2000
export const STEP_COALESCE_MS = 150
export const DISPLAYED_SOURCE = 'portfolio-turn-panel'
const FINAL = new Set(['done', 'error', 'interrupted', 'continued'])

// `sendMessage(sessionId, text)` -> {ok, status, error} (polling.sendMessageTo); `replyEnv()` -> {connected, backendBlocking} (#2461).
export function createPortfolioTurnPanel({
  router, route, sessionStore, turnsStore, esc = null, toasts = null, isLoaded = () => true,
  sendMessage = null, replyEnv = () => ({ connected: true, backendBlocking: false }),
}) {
  const state = reactive({
    open: false, sessionId: null, number: null, lookedAt: 0, notice: null, stale: false, turnLoading: false, name: '', stopped: false,
    replyOpen: false, replySending: false, replyError: '',
  })
  // issue #2461: reply drafts, per session, in memory only while the panel stays open (never auto-sent)
  const drafts = reactive({})
  let opener = null
  let pushedEntry = false
  let unregisterSource = null
  let stepTimer = null
  let refreshTimer = null
  let inflight = false
  let rerun = false
  let lastRun = 0
  let openToken = 0

  const entry = computed(() => (state.sessionId ? turnsStore.entryOf(state.sessionId) : null))
  const turn = computed(() => entry.value?.turns.get(state.number) ?? null)
  const session = computed(() => (state.sessionId ? sessionStore.getSession(state.sessionId) : null))
  const since = computed(() => sinceList([...(entry.value?.headlines.values() ?? [])], state.lookedAt))
  const isLatest = computed(() => !!entry.value && state.number === entry.value.latest)
  const waiting = computed(() => turn.value?.status === 'waiting_on_you')
  const reply = computed(() => replyState(session.value, { ...replyEnv(), promptShown: waiting.value }))
  /** The bar shows only on the latest turn that is not waiting on the owner (a waiting turn owns the answer block). */
  const replyVisible = computed(() => !!turn.value && isLatest.value && !waiting.value)
  const replyExpanded = computed(() => state.replyOpen && replyVisible.value && reply.value.enabled)
  const canMarkRead = computed(() => !!state.sessionId && !waiting.value && sessionStore.isUnreviewed(state.sessionId))
  const previousTurn = computed(() => {
    const n = (state.number ?? 0) - 1
    return entry.value?.turns.get(n) ?? entry.value?.headlines.get(n) ?? null
  })

  // ---- URL -----------------------------------------------------------------------------------------
  const queryWith = (panel, turnNo) => {
    const q = { ...route.query }
    delete q.panel
    delete q.turn
    if (panel) q.panel = panel
    if (panel && turnNo) q.turn = String(turnNo)
    return q
  }
  function syncUrl({ push = false } = {}) {
    if (!state.open) return
    const off = entry.value && state.number !== entry.value.latest ? state.number : null
    const query = queryWith(state.sessionId, off)
    const same = route.query.panel === query.panel && (route.query.turn ?? null) === (query.turn ?? null)
    if (same && !push) return
    if (push) { router.push({ query }); pushedEntry = true } else router.replace({ query })
  }

  // ---- displayed source ------------------------------------------------------------------------------
  // Only the latest, settled, non-waiting turn of a non-paused session counts as "being looked at". A pending
  // refetch (stale) or a notice for a newer turn blocks it, so turn N+1 is never marked read before it is shown.
  const displayedId = () => {
    if (!state.open || state.stale || state.notice) return null
    const e = entry.value
    if (!e || e.status !== 'ready' || state.number !== e.latest) return null
    if (turn.value?.status === 'waiting_on_you') return null
    if (session.value?.state === 'paused') return null
    return state.sessionId
  }

  // ---- loading ---------------------------------------------------------------------------------------
  async function ensureTurn(number, { force = false } = {}) {
    const id = state.sessionId
    const e = turnsStore.entryOf(id)
    if (!e) return
    if (!force && e.turns.has(number) && FINAL.has(e.turns.get(number).status)) { state.turnLoading = false; prefetchNeighbours(number); return }
    if (!e.turns.has(number) || force) state.turnLoading = !e.turns.has(number)
    const t = await turnsStore.loadTurn(id, number, { force })
    if (state.sessionId === id && state.number === number) {
      state.turnLoading = false
      if (t) prefetchNeighbours(number)
    }
  }
  function prefetchNeighbours(number) {
    const id = state.sessionId
    if (number > 1) turnsStore.prefetch(id, number - 1)
    if (entry.value && number < entry.value.latest) turnsStore.prefetch(id, number + 1)
  }

  async function startLoad(id, wantTurn) {
    const token = ++openToken
    const e = await turnsStore.open(id)
    if (token !== openToken || state.sessionId !== id) return
    if (e?.status === 'gone') { goneClose(); return }
    if (e?.status !== 'ready') return
    const target = wantTurn && wantTurn >= 1 && wantTurn <= e.latest ? wantTurn : e.latest
    state.number = target
    if (e.latest === 0) return
    if (target !== e.latest) await ensureTurn(target)
    syncUrl()
  }

  // ---- open / close ----------------------------------------------------------------------------------
  function open(sessionId, { opener: el = null, turn: wantTurn = null, fromUrl = false } = {}) {
    if (!sessionId || !sessionStore.getSession(sessionId)) return
    if (state.open && state.sessionId === sessionId) return
    clearTimers()
    opener = el
    const wasOpen = state.open
    Object.assign(state, {
      open: true, sessionId, number: null, notice: null, stopped: false, stale: false, turnLoading: false,
      replyOpen: false, replySending: false, replyError: '',
      lookedAt: sessionStore.readThroughMs(sessionId), name: sessionStore.getSession(sessionId)?.name || sessionId,
    })
    if (!unregisterSource) unregisterSource = sessionStore.registerDisplayedSource(DISPLAYED_SOURCE, displayedId)
    if (!fromUrl) {
      if (wasOpen) router.replace({ query: queryWith(sessionId, null) })
      else { router.push({ query: queryWith(sessionId, null) }); pushedEntry = true }
    }
    startLoad(sessionId, wantTurn)
  }

  function teardown() {
    clearTimers()
    openToken++
    unregisterSource?.()
    unregisterSource = null
    Object.assign(state, { open: false, sessionId: null, number: null, notice: null, stale: false, turnLoading: false, replyOpen: false, replySending: false, replyError: '' })
    for (const k of Object.keys(drafts)) delete drafts[k]
  }
  /** Close from the panel (Esc, ×, backdrop): history.back when the panel pushed its own entry, else drop the params. */
  function close() {
    if (!state.open) return
    const hadEntry = pushedEntry
    pushedEntry = false
    teardown()
    if (hadEntry) router.back()
    else if (route.query.panel || route.query.turn) router.replace({ query: queryWith(null, null) })
  }
  /** Close because the route no longer carries the panel / left the page. */
  function closeFromRoute() { pushedEntry = false; teardown() }
  function goneClose() {
    const name = state.name
    const id = state.sessionId
    pushedEntry = false
    teardown()
    if (route.query.panel) router.replace({ query: queryWith(null, null) })
    toasts?.push({ kind: 'warning', text: `${name || id} was deleted` })
  }

  // ---- stepping --------------------------------------------------------------------------------------
  function go(number) {
    const e = entry.value
    if (!state.open || !e || !Number.isFinite(number) || number < 1 || number > e.latest || number === state.number) return
    state.number = number
    if (state.notice && number === e.latest) state.notice = null
    syncUrl()
    clearTimeout(stepTimer)
    const cached = e.turns.get(number)
    if (cached && FINAL.has(cached.status)) { state.turnLoading = false; prefetchNeighbours(number); return }
    state.turnLoading = !cached
    stepTimer = setTimeout(() => ensureTurn(number), STEP_COALESCE_MS)
  }
  const step = (dir) => { const t = stepTarget(state.number, entry.value?.latest, dir); if (t) go(t) }
  function showNew() { if (state.notice) go(state.notice) }
  function retry() { if (state.sessionId) { const id = state.sessionId; startLoad(id, state.number) } }

  // ---- actions ---------------------------------------------------------------------------------------
  async function markRead() {
    const id = state.sessionId
    if (!id || waiting.value) return
    try {
      await sessionStore.markRead(id)
      toasts?.push({ kind: 'success', text: 'Marked read' })
    } catch (e) {
      toasts?.push({ kind: 'danger', text: `Could not mark read ${state.name}: ${e?.data?.detail || e?.message || e}` })
    }
  }
  /** "Open session at this turn": the existing ?msg=<message_id> deep link of the session route. */
  function openSession() {
    const id = state.sessionId
    if (!id) return
    const query = openQuery(turn.value || entry.value?.headlines.get(state.number))
    pushedEntry = false
    teardown()
    router.push({ name: 'session', params: { sessionId: id }, query })
  }

  // ---- reply / steer (#2461 PR-B) ---------------------------------------------------------------------
  const draft = computed(() => drafts[state.sessionId] ?? '')
  function setDraft(text) { if (state.sessionId) { drafts[state.sessionId] = text; state.replyError = '' } }
  function expandReply() { if (reply.value.enabled && replyVisible.value) state.replyOpen = true }
  function collapseReply() { state.replyOpen = false }
  /**
   * Send the draft through the existing message endpoint (busy = queued by the backend, nothing new). One send at a
   * time. Success: clear the draft, optimistic row update, mark read, close (spec 13.3). Failure: inline error, draft
   * kept, panel stays open. A 409 means the session is not active.
   */
  async function sendReply() {
    const id = state.sessionId
    if (!id || state.replySending) return false
    const text = (drafts[id] ?? '').trim()
    if (!text) return false
    const rs = reply.value // re-evaluated against the live session at click time
    if (!rs.enabled || !replyVisible.value) { state.replyError = rs.text || rs.reason || 'This session cannot take a reply right now'; return false }
    if (!sendMessage) { state.replyError = 'Sending is not available here'; return false }
    state.replySending = true
    state.replyError = ''
    let res
    try { res = await sendMessage(id, text) } catch (e) { res = { ok: false, status: 0, error: e?.message || 'Failed to send message' } }
    if (state.sessionId !== id) { return false }
    state.replySending = false
    if (!res?.ok) {
      state.replyError = res?.status === 409 ? 'Session is not active' : `Could not send: ${res?.error || 'unknown error'}`
      return false
    }
    delete drafts[id]
    const name = state.name || id
    const queued = rs.kind === 'queue'
    if (session.value?.state === 'active') sessionStore.updateSession(id, { is_processing: true })
    Promise.resolve(sessionStore.markRead(id)).catch((e) => toasts?.push({ kind: 'danger', text: `Could not mark read ${name}: ${e?.data?.detail || e?.message || e}` }))
    toasts?.push({ kind: 'success', text: queued ? `Queued for ${name}` : `Sent to ${name}` })
    close()
    return true
  }

  // ---- live refresh ----------------------------------------------------------------------------------
  function clearTimers() { clearTimeout(stepTimer); clearTimeout(refreshTimer); inflight = false; rerun = false }
  function scheduleRefresh(delay = REFRESH_DEBOUNCE_MS) {
    if (!state.open || !entry.value || entry.value.status !== 'ready') return
    state.stale = true
    clearTimeout(refreshTimer)
    refreshTimer = setTimeout(runRefresh, delay)
  }
  async function runRefresh() {
    if (!state.open) return
    if (inflight) { rerun = true; return }
    const wait = REFRESH_MIN_GAP_MS - (Date.now() - lastRun)
    if (wait > 0) { refreshTimer = setTimeout(runRefresh, wait); return }
    inflight = true
    lastRun = Date.now()
    const id = state.sessionId
    const r = await turnsStore.refresh(id)
    inflight = false
    if (!state.open || state.sessionId !== id) return
    applyRefresh(r)
    if (rerun) { rerun = false; scheduleRefresh() } else state.stale = false
  }
  function applyRefresh(r) {
    const e = r?.entry
    if (!e) return
    if (e.status === 'gone') { goneClose(); return }
    if (state.number > e.latest || r.reset) { state.number = e.latest; syncUrl() }
    if (r.newLatest && state.number !== e.latest) state.notice = e.latest
    else if (state.number === e.latest) state.notice = null
    const viewed = e.turns.get(state.number)
    // a turn that was running when cached and is no longer the latest has settled: refetch it once
    if (viewed && !FINAL.has(viewed.status) && state.number !== e.latest) ensureTurn(state.number, { force: true })
  }
  const signature = () => {
    const s = session.value
    return state.open && s ? [s.state, s.is_processing, s.last_completion_at, s.latest_message].join('|') : null
  }
  watch(signature, (sig, prev) => { if (sig !== null && prev !== null && sig !== prev) scheduleRefresh() })
  // issue #2460: a live session that stops while the panel is open gets a small neutral banner (the data stays)
  watch(() => (state.open && session.value ? displayStatus(session.value).key : null), (now, prev) => {
    if (now === 'stopped' && prev && prev !== 'stopped') state.stopped = true
    else if (now && now !== 'stopped') state.stopped = false
  })
  // the session disappeared while the panel was open
  watch(() => state.open && state.sessionId && !sessionStore.getSession(state.sessionId), (gone) => { if (gone) goneClose() })

  // ---- route -> state --------------------------------------------------------------------------------
  watch(
    () => [route.name, route.query.panel, route.query.turn, isLoaded()],
    ([name, panel, turnQ, loaded]) => {
      if (name !== 'portfolio') { if (state.open) closeFromRoute(); return }
      const id = typeof panel === 'string' ? panel : null
      if (!id) { if (state.open) closeFromRoute(); return }
      if (!loaded) return
      if (!state.open || state.sessionId !== id) {
        if (!sessionStore.getSession(id)) {
          router.replace({ query: queryWith(null, null) })
          toasts?.push({ kind: 'warning', text: 'That session no longer exists' })
          return
        }
        open(id, { fromUrl: true, turn: parseTurnQuery(turnQ) })
        return
      }
      const want = parseTurnQuery(turnQ) ?? entry.value?.latest
      if (want && want !== state.number && entry.value) go(want)
    },
    { immediate: true },
  )

  // ---- Esc ---------------------------------------------------------------------------------------------
  esc?.register({ id: 'turnReply', priority: ESC_PRIORITY.turnReply, isOpen: () => replyExpanded.value, close: collapseReply })
  esc?.register({ id: 'turnPanel', priority: ESC_PRIORITY.turnPanel, isOpen: () => state.open, close })
  if (getCurrentInstance()) {
    onBeforeUnmount(() => {
      esc?.unregister('turnPanel')
      esc?.unregister('turnReply')
      clearTimers()
      unregisterSource?.()
      unregisterSource = null
    })
  }

  return {
    state, entry, turn, since, isLatest, waiting, canMarkRead, previousTurn,
    open, close, step, go, showNew, retry, markRead, openSession,
    reply, replyVisible, replyExpanded, draft, setDraft, expandReply, collapseReply, sendReply,
    getOpener: () => opener,
    /** Selector of the row the panel returns focus to when the opener is gone. */
    fallbackRow: () => (state.sessionId ? `[data-pf-row][data-session-id="${CSS.escape(state.sessionId)}"]` : null),
  }
}

// Inert stand-in for standalone mounts (rows without a provider).
export const INERT_TURN_PANEL = Object.freeze({ state: Object.freeze({ open: false, sessionId: null }), open() {}, close() {} })
