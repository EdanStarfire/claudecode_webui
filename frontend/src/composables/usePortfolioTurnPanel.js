import { computed, getCurrentInstance, onBeforeUnmount, reactive, watch } from 'vue'
import { usePollingStore } from '@/stores/polling'
import { useDraftStore } from '@/stores/drafts'
import { usePortfolioRunsStore } from '@/stores/portfolioRuns'
import { ESC_PRIORITY, ESC_PRIORITY_NONMODAL } from './usePortfolioEsc'
import { panelIsModal } from './usePortfolioPanelMode'
import { displayStatus } from '@/utils/portfolioStatus'
import { findQueuedTurn, findStartedTurn, openQuery, parseTurnQuery, promptModels, runUnavailableText, sinceList, stepTarget, waitsElsewhere } from '@/utils/portfolioTurns'
import { outcomeOf } from '@/utils/portfolioAnswer'
import { entryFromBody, isShownEntry } from '@/utils/portfolioAnswered'
import { replyState } from '@/utils/portfolioReply'

// Issue #2460 (Portfolio P11): the turn panel controller. Created by createPortfolioActions (so rows, the row menu
// and P12 share it through usePortfolioActionsInject). It owns {open, sessionId, number, lookedAt, notice}, the URL
// state (/portfolio?panel=<id>[&turn=N], `turn` only off-latest), the live refresh (no polling: it watches the session
// record's signature), the displayed-source registration that makes viewing the latest finished turn mark the session
// read, and the Esc layer. The panel component is a pure view over `state` + the turns store.
export const REFRESH_DEBOUNCE_MS = 800
export const REFRESH_MIN_GAP_MS = 2000
export const STEP_COALESCE_MS = 150
export const PENDING_TIMEOUT_MS = 30000
export const PENDING_POLL_MS = 2000
export const DISPLAYED_SOURCE = 'portfolio-turn-panel'
const FINAL = new Set(['done', 'error', 'interrupted', 'continued'])

// `sendMessage(sessionId, text, metadata)` -> {ok, status, error} (polling.sendMessageTo); `replyEnv()` -> {connected, backendBlocking} (#2461).
// Issue #2520: reply text and answer drafts live in the shared draft store (stores/drafts.js, also read by the session view), so
// they survive closing the panel, stepping turns and switching session; `isPhone()` opens the reply bar expanded when a draft exists.
// Issue #2532: `attachments` is the shared attachment API (composables/useAttachments.js `createAttachments`): the reply bar and the session
// message box read and write the same per-session list, a message may be attachments only, and `sendMessage` / `enqueueMessage` receive
// the built content + `{attachments}` metadata. Without it (older mounts) the bar stays text only.
// Issue #2521: `enqueueMessage(sessionId, text, metadata)` -> {ok, status, error} (the session queue, "Send when idle"); `queueStore` supplies
// the pending count / pause state / refetch for the "N queued" indicator; `openQueuePanel()` expands the session view's Queue panel.
export function createPortfolioTurnPanel({
  router, route, sessionStore, turnsStore, esc = null, toasts = null, isLoaded = () => true,
  pollingStore = null, sendMessage = null, replyEnv = () => ({ connected: true, backendBlocking: false }),
  enqueueMessage = null, queueStore = null, openQueuePanel = null,
  draftStore = null, isPhone = () => false, attachments = null, runsStore = null,
  // issue #2629 (At a Glance AG1): the host seam. `hostRoute` = the route name whose query carries panel / turn / run (any other
  // route closes the panel); `rootSelector` = the host page element the docked panel measures and the modal panel makes inert.
  hostRoute = 'portfolio', rootSelector = '[data-testid="portfolio-view"]',
}) {
  const state = reactive({
    open: false, sessionId: null, number: null, lookedAt: 0, notice: null, stale: false, turnLoading: false, name: '', stopped: false,
    replyOpen: false, replySending: false, replyError: '', pending: null,
    // issue #2613: owner's own "Send when idle" items waiting for their turn: {items: [{queueId, sentOn}], count, dismissed} or null
    queuedWait: null,
    // issue #2548: the archived run being read ({archiveId, number, startedMs, endedMs, key}) or null = the current run
    run: null,
    // issue #2593: {token, kind, focusFilter}: a request to open the resource / link tray (the row menu); the token makes a repeat count
    trayRequest: null,
    searchRequest: null,
  })
  let trayToken = 0
  let searchToken = 0
  // issue #2618: the panel's "Search session…" menu entry asks the open panel to show its search bar
  const requestSearch = () => { state.searchRequest = { token: ++searchToken } }
  const requestTray = (tray, focusFilter, extra = null) => { state.trayRequest = tray ? { token: ++trayToken, kind: tray, focusFilter: !!focusFilter, ...(extra || {}) } : null }
  const runs = runsStore || usePortfolioRunsStore()
  let runPushed = false
  // issue #2461 (P12): per request id, what became of the owner's answer in this panel:
  // sending | answered | gone (404/409, "answered elsewhere or no longer pending") | stopped | error
  const answers = reactive({})
  const drafts = draftStore || useDraftStore()
  // issue #2520: what the owner had typed for a prompt that stopped being pending, kept visible read-only for copying until the panel moves on
  const kept = reactive({})
  const locks = new Set()
  const remembered = reactive({})
  const rememberedAt = reactive({}) // request id -> the turn number it was shown on (issue 2599: prompts live on their own turn)
  // issue #2568: the answered view of a question this panel just answered, until the refetched turn carries `answered_questions` for it
  const optimistic = reactive({})
  let opener = null
  let fallback = null
  let pushedEntry = false
  let unregisterSource = null
  let stepTimer = null
  let refreshTimer = null
  let inflight = false
  let rerun = false
  let lastRun = 0
  let openToken = 0
  let pendingTimer = null
  let pendingDeadline = null

  // the turns-store key of what the panel shows: the session, or its archived run (issue #2548)
  const storeKey = () => (state.run ? state.run.key : state.sessionId)
  const entry = computed(() => (storeKey() ? turnsStore.entryOf(storeKey()) : null))
  const turn = computed(() => entry.value?.turns.get(state.number) ?? null)
  const session = computed(() => (state.sessionId ? sessionStore.getSession(state.sessionId) : null))
  const since = computed(() => sinceList([...(entry.value?.headlines.values() ?? [])], state.lookedAt, { archived: !!state.run }))
  const isLatest = computed(() => !!entry.value && state.number === entry.value.latest)
  const waiting = computed(() => turn.value?.status === 'waiting_on_you')
  // issue 2599: the turn (any turn of this session) that owns the open request, and whether it is not the viewed one
  const waitingOn = computed(() => (state.run ? null : entry.value?.waitingOn ?? null))
  const pointsElsewhere = computed(() => waitingOn.value !== null && waitingOn.value !== state.number)
  // the viewed turn owns the answer controls (a latest turn that only points at an earlier waiting turn does not)
  const ownsPrompt = computed(() => waiting.value && !waitsElsewhere(turn.value))
  const reply = computed(() => replyState(session.value, { ...replyEnv(), promptShown: waiting.value || waitingOn.value !== null || answerBlockShown() }))
  /** The bar shows only on the latest turn that is not waiting on the owner (a waiting turn owns the answer block). */
  // (a prompt kept on screen with its notice, e.g. "Answered elsewhere", also owns the slot: the answer block and the bar never render together)
  // a prompt we answered ourselves stays visible as "Answer sent" (issue 2484) but no longer owns the slot: the bar is usable again
  const answerBlockShown = () => shownPrompts.value.some((p) => answers[p.requestId]?.phase !== 'answered')
  // Issue #2723: a system (summarizer) session takes no reply; the debug view is read-only.
  const replyVisible = computed(() => !state.run && !!turn.value && isLatest.value && !ownsPrompt.value && !answerBlockShown() && !sessionStore.getSession(state.sessionId)?.system_kind)
  const replyExpanded = computed(() => state.replyOpen && replyVisible.value && reply.value.enabled)
  const canMarkRead = computed(() => !state.run && !!state.sessionId && !waiting.value && sessionStore.isUnreviewed(state.sessionId))
  const previousTurn = computed(() => {
    const n = (state.number ?? 0) - 1
    return entry.value?.turns.get(n) ?? entry.value?.headlines.get(n) ?? null
  })

  // ---- URL -----------------------------------------------------------------------------------------
  const queryWith = (panel, turnNo, run = null) => {
    const q = { ...route.query }
    delete q.panel
    delete q.turn
    delete q.run
    if (panel) q.panel = panel
    // issue #2548: ?panel=<id>&run=<archive_id>&turn=N
    if (panel && run) q.run = run
    if (panel && turnNo) q.turn = String(turnNo)
    return q
  }
  function syncUrl({ push = false } = {}) {
    if (!state.open) return
    const off = entry.value && state.number !== entry.value.latest ? state.number : null
    const query = queryWith(state.sessionId, off, state.run?.archiveId ?? null)
    const same = route.query.panel === query.panel && (route.query.turn ?? null) === (query.turn ?? null) && (route.query.run ?? null) === (query.run ?? null)
    if (same && !push) return
    if (push) { router.push({ query }); pushedEntry = true } else router.replace({ query })
  }

  // ---- displayed source ------------------------------------------------------------------------------
  // Only the latest, settled, non-waiting turn of a non-paused session counts as "being looked at". A pending
  // refetch (stale) or a notice for a newer turn blocks it, so turn N+1 is never marked read before it is shown.
  const displayedId = () => {
    if (!state.open || state.run || state.stale || state.notice) return null
    const e = entry.value
    if (!e || e.status !== 'ready' || state.number !== e.latest) return null
    if (turn.value?.status === 'waiting_on_you') return null
    if (session.value?.state === 'paused') return null
    return state.sessionId
  }

  // ---- loading ---------------------------------------------------------------------------------------
  async function ensureTurn(number, { force = false } = {}) {
    const id = storeKey()
    const e = turnsStore.entryOf(id)
    if (!e) return
    if (!force && e.turns.has(number) && FINAL.has(e.turns.get(number).status)) { state.turnLoading = false; prefetchNeighbours(number); return }
    if (!e.turns.has(number) || force) state.turnLoading = !e.turns.has(number)
    const t = await turnsStore.loadTurn(id, number, { force })
    if (storeKey() === id && state.number === number) {
      state.turnLoading = false
      if (t) prefetchNeighbours(number)
    }
  }
  function prefetchNeighbours(number) {
    const id = storeKey()
    if (number > 1) turnsStore.prefetch(id, number - 1)
    if (entry.value && number < entry.value.latest) turnsStore.prefetch(id, number + 1)
  }

  async function startLoad(id, wantTurn) {
    const token = ++openToken
    const e = await turnsStore.open(id)
    if (token !== openToken || storeKey() !== id) return
    if (e?.status === 'gone' && !state.run) { goneClose(); return }
    if (e?.status !== 'ready') return
    // 'waiting' (issue #2633): the turn that owns the open request, else the latest
    const wanted = wantTurn === 'waiting' ? e.waitingOn : wantTurn
    const target = wanted && wanted >= 1 && wanted <= e.latest ? wanted : e.latest
    state.number = target
    if (e.latest === 0) return
    if (target !== e.latest) await ensureTurn(target)
    syncUrl()
  }

  // ---- open / close ----------------------------------------------------------------------------------
  function open(sessionId, { opener: el = null, fallback: fb = null, turn: wantTurn = null, fromUrl = false, run: wantRun = null, tray = null, focusFilter = false, followup = null } = {}) {
    if (!sessionId || !sessionStore.getSession(sessionId)) return
    // already open for this session: a tray request (row menu) still opens the tray
    if (state.open && state.sessionId === sessionId) { if (tray) requestTray(tray, focusFilter, followup && { followup }); return }
    clearTimers()
    resetAnswers()
    opener = el
    fallback = fb
    const wasOpen = state.open
    Object.assign(state, {
      open: true, sessionId, number: null, notice: null, stopped: false, stale: false, turnLoading: false, run: null,
      replyOpen: !!isPhone() && (drafts.hasMessage(sessionId) || (attachments?.list(sessionId).length ?? 0) > 0), replySending: false, replyError: '', pending: null,
      lookedAt: sessionStore.readThroughMs(sessionId), name: sessionStore.getSession(sessionId)?.name || sessionId,
    })
    if (!unregisterSource) unregisterSource = sessionStore.registerDisplayedSource(DISPLAYED_SOURCE, displayedId)
    if (!fromUrl) {
      if (wasOpen) router.replace({ query: queryWith(sessionId, null) })
      else { router.push({ query: queryWith(sessionId, null) }); pushedEntry = true }
    }
    runPushed = false
    requestTray(tray, focusFilter, followup && { followup })
    if (wantRun) openRunFromUrl(wantRun, wantTurn)
    else startLoad(sessionId, wantTurn)
  }

  function teardown() {
    clearTimers()
    resetAnswers()
    openToken++
    unregisterSource?.()
    unregisterSource = null
    runPushed = false
    Object.assign(state, { open: false, sessionId: null, number: null, notice: null, stale: false, turnLoading: false, run: null, trayRequest: null, searchRequest: null, replyOpen: false, replySending: false, replyError: '', pending: null })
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
    // issue 2510: the owner stepping to a turn older than the one they sent from abandons the follow (the notice applies)
    if (state.pending && number < state.pending.sentOn) clearPending()
    if (state.queuedWait) {
      const kept = state.queuedWait.items.filter((i) => number >= i.sentOn)
      state.queuedWait = kept.length ? { ...state.queuedWait, items: kept, count: kept.length } : null
    }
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
  function retry() { if (state.sessionId) startLoad(storeKey(), state.number) }

  // ---- actions ---------------------------------------------------------------------------------------
  async function markRead() {
    const id = state.sessionId
    if (!id || waiting.value || state.run) return
    try {
      await sessionStore.markRead(id)
      toasts?.push({ kind: 'success', text: 'Marked read' })
    } catch (e) {
      toasts?.push({ kind: 'danger', text: `Could not mark read ${state.name}: ${e?.data?.detail || e?.message || e}` })
    }
  }
  /** "Open session at the start of this turn": the existing ?msg=<message_id> deep link of the session route. */
  function openSession({ queue = false, msg = null } = {}) {
    const id = state.sessionId
    if (!id) return
    if (queue) openQueuePanel?.() // issue 2521: the Queue panel is expanded before the session view mounts
    // `msg`: a tool call's own id (issue #2563): the session route lands on the message that launched it
    const query = queue ? {} : msg ? { msg } : openQuery(turn.value || entry.value?.headlines.get(state.number))
    const archiveId = state.run?.archiveId
    pushedEntry = false
    teardown()
    // issue #2548: "View in archive" opens the existing archive session view at this turn
    if (archiveId) router.push({ name: 'session-archive', params: { sessionId: id, archiveId }, query })
    else router.push({ name: 'session', params: { sessionId: id }, query })
  }

  // ---- earlier runs (issue #2548) ----------------------------------------------------------------------
  const runList = computed(() => (state.sessionId ? runs.entryOf(state.sessionId) : null))
  const loadRuns = (opts) => (state.sessionId ? runs.load(state.sessionId, opts) : Promise.resolve(null))
  function enterRun(info) {
    const id = state.sessionId
    const projectId = session.value?.project_id
    if (!projectId) return false
    const key = turnsStore.registerRun(projectId, id, info.archiveId)
    clearTimers()
    resetAnswers()
    Object.assign(state, {
      run: { archiveId: info.archiveId, number: info.number ?? null, startedMs: info.startedMs ?? null, endedMs: info.endedMs ?? null, key },
      number: null, notice: null, stale: false, turnLoading: false, stopped: false, replyOpen: false, replySending: false, replyError: '', pending: null,
    })
    return true
  }
  /** Read one earlier run in the panel (read-only). A new history entry, so Back returns to the current run. */
  function openRun(info, { turn: wantTurn = null } = {}) {
    if (!state.open || !state.sessionId || !info?.archiveId || state.run?.archiveId === info.archiveId) return
    if (!enterRun(info)) return
    router.push({ query: queryWith(state.sessionId, null, info.archiveId) })
    runPushed = true
    startLoad(state.run.key, wantTurn)
  }
  /** The URL names a run (reload, Back / Forward, a pasted link): enter it, then fill the label and dates from the run list. */
  async function openRunFromUrl(archiveId, wantTurn) {
    const id = state.sessionId
    if (!enterRun({ archiveId })) { leaveRunState(wantTurn); return }
    const key = state.run.key
    startLoad(key, wantTurn)
    const list = await runs.load(id)
    const known = list?.runs.find((r) => r.archiveId === archiveId)
    if (known && state.run?.key === key) Object.assign(state.run, { number: known.number, startedMs: known.startedMs, endedMs: known.endedMs })
  }
  function leaveRunState(wantTurn = null) {
    clearTimers()
    state.run = null
    state.number = null
    state.turnLoading = false
    if (state.sessionId) startLoad(state.sessionId, wantTurn)
  }
  /** "Back to current run": Back when the run was pushed by this panel, else drop the param. */
  function backToCurrent({ turn: wantTurn = null } = {}) {
    if (!state.run) return
    if (runPushed) { runPushed = false; router.back() } else router.replace({ query: queryWith(state.sessionId, null) })
    leaveRunState(wantTurn)
  }
  /** Issue #2674: open a turn of the current run (`archive` null) or of an earlier run (`archive` = its run-list entry), from wherever the panel is. */
  function openTurnAt({ turn, archive = null }) {
    if (!state.open || !Number.isInteger(turn)) return
    if (archive && state.run?.archiveId !== archive.archiveId) openRun(archive, { turn })
    else if (!archive && state.run) backToCurrent({ turn })
    else go(turn)
  }
  /** Route prefix of the tool call detail of the viewed turn (live or archived run); null until a turn is shown. */
  const detailBase = computed(() => {
    const id = state.sessionId
    const n = state.number
    if (!id || !n) return null
    if (!state.run) return `/api/sessions/${encodeURIComponent(id)}/turns/${n}/tool-calls`
    const pid = session.value?.project_id
    return pid ? `/api/projects/${encodeURIComponent(pid)}/archives/${encodeURIComponent(id)}/${encodeURIComponent(state.run.archiveId)}/turns/${n}/tool-calls` : null
  })
  /** Open run N of a session in the panel (the timeline segment path): opens the panel when needed. */
  async function openRunNumber(sessionId, number, { opener: el = null } = {}) {
    if (!sessionId || !sessionStore.getSession(sessionId)) return
    const list = await runs.load(sessionId, { force: true })
    const r = list?.runs.find((x) => x.number === number)
    if (!r) { toasts?.push({ kind: 'info', text: `Run ${number} is not in the run list` }); return }
    if (!r.available) { toasts?.push({ kind: 'info', text: `Run ${number}: ${runUnavailableText(r.reason)}` }); return }
    if (!state.open || state.sessionId !== sessionId) open(sessionId, { opener: el })
    openRun(r)
  }

  // ---- answering (issue #2461, P12) ---------------------------------------------------------------------
  function resetAnswers() {
    for (const k of Object.keys(answers)) delete answers[k]
    for (const k of Object.keys(kept)) delete kept[k]
    for (const k of Object.keys(remembered)) delete remembered[k]
    for (const k of Object.keys(optimistic)) delete optimistic[k]
    locks.clear()
  }
  /** Per-prompt drafts (note + checked suggestions / question selections, own words, notes) live in the shared draft store (issue #2520). */
  const permissionDraft = (requestId) => drafts.permission(state.sessionId, requestId)
  const setPermissionDraft = (requestId, d) => drafts.setPermission(state.sessionId, requestId, d)
  const questionDraft = (requestId) => drafts.question(state.sessionId, requestId)
  const setQuestionDraft = (requestId, d) => drafts.setQuestion(state.sessionId, requestId, d)
  /** Read-only copy of the draft of a prompt that is no longer pending (null when it had none). */
  const keptDraft = (requestId) => kept[requestId] || null
  const pollingOf = () => pollingStore || usePollingStore()
  const livePrompts = () => (turn.value?.status === 'waiting_on_you' ? promptModels(turn.value) : [])
  // A prompt that stopped being pending (answered elsewhere, stopped, restarted) stays in the block with its notice
  // instead of vanishing with the refetched turn; prompts we answered ourselves are not kept.
  const remember = (prompt, { keep = false } = {}) => {
    remembered[prompt.requestId] = prompt
    rememberedAt[prompt.requestId] = state.number
    if (keep) keepDraft(prompt)
  }
  // A prompt that is no longer pending loses its draft (AC4); the text stays visible, read-only, until the panel moves on (edge case).
  function keepDraft(prompt) {
    const id = state.sessionId
    const rid = prompt?.requestId
    if (!id || !rid) return
    const q = prompt.kind === 'question'
    const d = q ? drafts.question(id, rid) : drafts.permission(id, rid)
    const text = q
      ? [...Object.values(d.otherTexts || {}), ...Object.values(d.notes || {})].filter(Boolean)
      : [d.note].filter(Boolean)
    if (text.length) kept[rid] = text
    drafts.dropRequest(id, rid)
  }
  /** Persisted entries (`answered_questions`) that are settled, i.e. not the interactive prompt and not in flight. */
  const persistedAnswered = computed(() => (Array.isArray(turn.value?.answered_questions) ? turn.value.answered_questions : []).filter(isShownEntry))
  /** What the panel renders as answered questions: persisted entries plus the optimistic ones the refetch has not replaced yet. */
  const answeredEntries = computed(() => {
    const ids = new Set(persistedAnswered.value.map((e) => e.tool_use_id))
    const mine = !state.run ? Object.values(optimistic).filter((e) => e.turn === state.number && !ids.has(e.tool_use_id)) : []
    return [...persistedAnswered.value, ...mine]
  })
  const shownPrompts = computed(() => {
    // an answered question is the answered view now (issue #2568); a prompt that resolved elsewhere keeps its notice until the turn carries its entry
    const settled = new Set(persistedAnswered.value.map((e) => e.tool_use_id))
    const live = livePrompts().filter((p) => answers[p.requestId]?.phase !== 'answered' && !(p.toolUseId && settled.has(p.toolUseId)))
    const ids = new Set(live.map((p) => p.requestId))
    const extra = !state.run ? Object.values(remembered).filter((p) => rememberedAt[p.requestId] === state.number && !ids.has(p.requestId) && !(p.toolUseId && settled.has(p.toolUseId))) : []
    return [...live, ...extra]
  })
  /** Issue 2599: go to the turn that owns the open request (the pointer note's link). */
  const goToWaiting = () => { if (waitingOn.value !== null) go(waitingOn.value) }
  /** The first prompt still open (API order, oldest first): the only one that can be answered. */
  function activePrompt() {
    return livePrompts().find((p) => p.kind !== 'relay' && p.requestId && p.answerable === true && answers[p.requestId]?.phase !== 'answered' && answers[p.requestId]?.phase !== 'gone') || null
  }
  const sessionStopped = () => {
    const st = session.value?.state
    return !session.value || st === 'terminated' || st === 'terminating' || st === 'error' || st === 'created'
  }
  async function refetchLatest() {
    const id = state.sessionId
    const r = await turnsStore.refresh(id)
    if (state.open && state.sessionId === id) applyRefresh(r)
  }
  /**
   * Send one answer for `prompt`. `body` is built by utils/permissionAnswer / portfolioAnswer (never here).
   * Single flight per request id (the lock is taken before the first await); the live recheck sends nothing unless the
   * latest turn is waiting_on_you, the prompt is the active one, answerable === true and the session is paused.
   * Returns 'ok' | 'busy' | 'blocked' | 'gone' | 'stopped' | 'error'.
   */
  async function answer(prompt, body) {
    const rid = prompt?.requestId
    const id = state.sessionId
    if (!rid || !id) return 'blocked'
    if (locks.has(rid)) return 'busy'
    locks.add(rid)
    try {
      const active = activePrompt()
      const live = state.open && !state.run && ownsPrompt.value && session.value?.state === 'paused' && active?.requestId === rid
      if (!live) {
        answers[rid] = { phase: 'gone', error: null }
        remember(prompt, { keep: true })
        refetchLatest()
        return 'blocked'
      }
      answers[rid] = { phase: 'sending', error: null }
      const result = await pollingOf().answerPermission(id, rid, body)
      const outcome = outcomeOf(result)
      if (state.sessionId !== id || !state.open) return outcome === 'ok' ? 'ok' : outcome
      if (outcome === 'ok') {
        if (prompt.kind === 'question') optimistic[prompt.toolUseId || rid] = { ...entryFromBody(prompt, body), turn: state.number }
        answers[rid] = { phase: 'answered', error: null }
        drafts.dropRequest(id, rid)
        await refetchLatest()
        if (state.sessionId === id && state.open) {
          if (!activePrompt() && !livePrompts().some((p) => p.kind === 'relay')) finishAnswered(id)
        }
        return 'ok'
      }
      if (sessionStopped()) {
        answers[rid] = { phase: 'stopped', error: null }
        remember(prompt, { keep: true })
        return 'stopped'
      }
      if (outcome === 'gone') {
        answers[rid] = { phase: 'gone', error: null }
        remember(prompt, { keep: true })
        await refetchLatest()
        return 'gone'
      }
      // network / 5xx: keep the draft, refetch before re-enabling so a retry cannot double-answer
      answers[rid] = { phase: 'sending', error: null }
      await refetchLatest()
      const still = livePrompts().find((p) => p.requestId === rid)
      answers[rid] = still && still.answerable === true && state.open && session.value?.state === 'paused'
        ? { phase: 'error', error: result?.error || 'Could not send the answer' }
        : { phase: 'gone', error: null }
      if (answers[rid].phase === 'gone') remember(prompt, { keep: true })
      return 'error'
    } finally {
      locks.delete(rid)
    }
  }
  /** Nothing left to answer: optimistic row patch (the stream corrects it), mark read; the panel stays open (issue 2484). */
  function finishAnswered(id) {
    sessionStore.updateSession(id, { state: 'active', is_processing: true })
    if (isLatest.value) sessionStore.markRead(id).catch(() => {})  // the server no-ops a session without a completion; an earlier turn never marks anything
  }

  // ---- reply / steer (#2461 PR-B) ---------------------------------------------------------------------
  const draft = computed(() => drafts.message(state.sessionId))
  function setDraft(text) { if (state.sessionId) { drafts.setMessage(state.sessionId, text); state.replyError = '' } }
  // ---- attachments (issue 2532): the same per-session list the session message box shows ----------------
  const attachmentItems = computed(() => (attachments && state.sessionId ? attachments.list(state.sessionId) : []))
  const attachmentState = computed(() => ({
    items: attachmentItems.value,
    valid: attachmentItems.value.filter((a) => !a.error).length,
    failed: attachmentItems.value.filter((a) => !!a.error).length,
    uploading: !!state.sessionId && !!attachments?.isUploading(state.sessionId),
  }))
  /** Add picked / dropped / pasted files; expands the bar so the owner sees them. */
  function attachFiles(files) {
    const id = state.sessionId
    if (!attachments || !id || state.replySending || !reply.value.enabled || !replyVisible.value) return 0 // never while a send is uploading: the success clear would drop a late chip
    const n = attachments.addFiles(id, files)
    if (n > 0) { state.replyOpen = true; state.replyError = '' }
    return n
  }
  function removeAttachment(index) { if (attachments && state.sessionId && !state.replySending && !attachmentState.value.uploading) attachments.remove(state.sessionId, index) }
  /** "Add to chat" of the resources block: 'added' | 'duplicate' | 'invalid' */
  const attachResource = (resource) => (attachments && state.sessionId ? attachments.addResource(state.sessionId, resource) : 'invalid')
  function expandReply() { if (reply.value.enabled && replyVisible.value) state.replyOpen = true }
  function collapseReply() { state.replyOpen = false }
  // issue 2521: the session's pending queue items (any producer), shown as "N queued" in the bar; refetched on open and whenever the
  // session changes state / busy flag (delivery moves items out of pending), also after our own enqueue.
  const queued = computed(() => {
    const id = state.sessionId
    if (!id || !queueStore) return { count: 0, paused: false }
    return { count: queueStore.getPendingCount(id) || 0, paused: !!queueStore.isPaused(id) }
  })
  const refetchQueue = () => { if (queueStore && state.open && state.sessionId) Promise.resolve(queueStore.fetchQueue(state.sessionId)).catch(() => {}) }
  watch(() => [state.open, state.sessionId, session.value?.state, session.value?.is_processing], refetchQueue, { immediate: true })
  /**
   * Send the draft through the existing message endpoint (busy = queued by the backend, nothing new). One send at a
   * time. Success: clear the draft, optimistic row update, mark read, collapse the bar, panel stays open (issue 2484). Failure: inline error, draft
   * kept, panel stays open. A 409 means the session is not active.
   */
  async function sendReply(mode = 'now') {
    const id = state.sessionId
    if (!id || state.replySending) return false
    const text = drafts.message(id).trim()
    const nAtt = attachments ? attachments.validCount(id) : 0
    if (!text && !nAtt) return false // a message may be attachments only (issue 2532)
    if (attachments?.isUploading(id)) return false
    const rs = reply.value // re-evaluated against the live session at click time
    if (!rs.enabled || !replyVisible.value) { state.replyError = rs.text || rs.reason || 'This session cannot take a reply right now'; return false }
    const later = mode === 'later'
    if (later ? !rs.delayed : !rs.immediate) { state.replyError = later ? 'Send when idle is not available for this session right now' : 'This session cannot take an immediate reply right now'; return false }
    const send = later ? enqueueMessage : sendMessage
    if (!send) { state.replyError = 'Sending is not available here'; return false }
    const base = entry.value?.latest ?? 0 // latest turn known at send time (issue 2510)
    const sentOn = state.number
    state.replySending = true
    state.replyError = ''
    let res
    try {
      let content = text
      let metadata
      if (nAtt) {
        // upload the pending files, then build the same text + metadata the session view sends; a failed upload keeps text and chips
        const prep = await attachments.prepare(id, text)
        if (!prep.ok) {
          if (state.sessionId === id) { state.replySending = false; state.replyError = prep.error }
          return false
        }
        content = prep.content
        metadata = prep.metadata
      }
      res = metadata ? await send(id, content, metadata) : await send(id, content) // text-only calls keep the two-argument shape
    } catch (e) { res = { ok: false, status: 0, error: e?.message || (later ? 'Failed to queue message' : 'Failed to send message') } }
    if (res?.ok) { drafts.setMessage(id, ''); attachments?.clear(id) } // only a delivered message clears the draft and its attachments (AC4)
    if (state.sessionId !== id) { return false }
    state.replySending = false
    if (!res?.ok) {
      state.replyError = res?.status === 409 ? 'Session is not active' : res?.status === 404 && later ? 'Session not found' : `Could not ${later ? 'queue' : 'send'}: ${res?.error || 'unknown error'}`
      return false
    }
    const name = state.name || id
    state.replyOpen = false
    if (later) {
      // issue 2521: a delayed message starts its turn whenever the queue delivers it (possibly much later), so there is NO 2510 follow
      // wait (no 30 s timer); issue 2613: it is followed by queue item id (startQueuedWait), with no deadline.
      refetchQueue()
      if (res.queueId) startQueuedWait({ queueId: res.queueId, sentOn })
      const stopped = rs.kind === 'later'
      const text = queueStore?.isPaused(id)
        ? `Queued for ${name}, the queue is paused: it stays pending until the queue is resumed`
        : stopped ? `Queued for ${name}, the session will be started to deliver it` : 'Queued, will be sent when the session is idle'
      toasts?.push({ kind: 'success', text })
      return true
    }
    const steered = rs.kind === 'queue'
    if (session.value?.state === 'active') sessionStore.updateSession(id, { is_processing: true })
    Promise.resolve(sessionStore.markRead(id)).catch((e) => toasts?.push({ kind: 'danger', text: `Could not mark read ${name}: ${e?.data?.detail || e?.message || e}` }))
    toasts?.push({ kind: 'success', text: steered ? `Sent now to ${name}` : `Sent to ${name}` })
    startPending({ base, sentOn, queued: steered })
    return true
  }

  // ---- follow the owner's own turn (issue 2510) -----------------------------------------------------
  // After a successful send the panel waits (bounded) for the turn the message starts and moves to it. Matching is by
  // turn number + trigger (findStartedTurn): the first `user` turn above the latest known at send time; comm, schedule
  // and queue turns, continued turns and idle-started activity never match. A second send while waiting only raises the
  // count: the view follows the first started turn once and then clears (it never chases later turns).
  function clearPending() {
    clearTimeout(pendingTimer)
    clearTimeout(pendingDeadline)
    pendingTimer = null
    pendingDeadline = null
    if (state.pending) state.pending = null
  }
  function startPending({ base, sentOn, queued }) {
    if (state.pending) { state.pending = { ...state.pending, count: state.pending.count + 1, queued: state.pending.queued || queued }; return }
    state.pending = { base, sentOn, queued, count: 1 }
    const tick = () => { if (!state.pending) return; scheduleRefresh(); pendingTimer = setTimeout(tick, PENDING_POLL_MS) }
    pendingTimer = setTimeout(tick, PENDING_POLL_MS)
    pendingDeadline = setTimeout(() => { clearPending(); scheduleRefresh() }, PENDING_TIMEOUT_MS)
  }
  // ---- follow the owner's own queued message (issue 2613) ------------------------------------------
  // The turn a delivered queue item starts carries `queue_id` (turns API); matching is by that exact id, so scheduled prompts, other
  // queue items and comm turns never match and the wait needs no deadline. It ends on a match, a cancelled / failed / removed item, a
  // reset, closing the panel or switching session, or the owner stepping to a turn older than the one they sent from. Not restored on reload.
  function clearQueuedWait() { if (state.queuedWait) state.queuedWait = null }
  function startQueuedWait({ queueId, sentOn }) {
    const w = state.queuedWait
    state.queuedWait = w
      ? { ...w, items: [...w.items, { queueId, sentOn }], count: w.count + 1, dismissed: false }
      : { items: [{ queueId, sentOn }], count: 1, dismissed: false }
  }
  function dismissQueuedWait() { if (state.queuedWait) state.queuedWait = { ...state.queuedWait, dismissed: true } }
  function resolveQueuedWait(e, reset) {
    const w = state.queuedWait
    if (!w) return
    if (reset) { clearQueuedWait(); return }
    const match = findQueuedTurn(e, w.items.map((i) => i.queueId))
    if (!match) return
    const item = w.items.find((i) => i.queueId === match.queueId)
    const eligible = state.number >= item.sentOn && state.number < match.number
    clearQueuedWait() // the first started item wins; later ones raise the normal newer-turn signal
    if (eligible) go(match.number)
  }
  // an item that was cancelled / failed / removed ends its own wait; a delivered one waits for its turn (refresh now)
  watch(() => {
    const w = state.queuedWait
    if (!w || !queueStore || !state.sessionId) return null
    const byId = new Map(queueStore.getItems?.(state.sessionId)?.map((i) => [i.queue_id, i.status]) ?? [])
    return w.items.map((i) => `${i.queueId}:${byId.get(i.queueId) ?? ''}`).join('|')
  }, (sig) => {
    const w = state.queuedWait
    if (!sig || !w) return
    const byId = new Map(queueStore.getItems(state.sessionId).map((i) => [i.queue_id, i.status]))
    const more = queueStore.hasMore?.(state.sessionId)
    // an item not listed yet (the enqueue refetch is in flight) is kept until it has been seen once; seen then gone = removed
    const live = w.items.map((i) => {
      const st = byId.get(i.queueId)
      if (st === 'pending' || st === 'sent') return i.seen ? i : { ...i, seen: true }
      return st === undefined && (!i.seen || more) ? i : null
    }).filter(Boolean)
    if (!live.length) clearQueuedWait()
    else if (live.length !== w.items.length || live.some((i, k) => i !== w.items[k])) state.queuedWait = { ...w, items: live, count: live.length }
    if (live.some((i) => byId.get(i.queueId) === 'sent')) scheduleRefresh()
  })
  /** What the waiting text says: 'paused' | 'start' (stopped session) | 'idle' (busy session). */
  const queuedWaiting = computed(() => {
    const w = state.queuedWait
    if (!w || !state.open) return null
    const kind = queueStore?.isPaused(state.sessionId) || session.value?.queue_paused ? 'paused' : session.value?.state === 'active' ? 'idle' : 'start'
    return { count: w.count, kind, dismissed: w.dismissed }
  })

  /** Called with a fresh entry: follow the matching turn when the owner is still where they sent from, else drop the wait. */
  function resolvePending(e, reset) {
    const p = state.pending
    if (!p) return
    if (reset || sessionStopped()) { clearPending(); return }
    const match = findStartedTurn(e, p.base)
    if (match === null) return
    const eligible = state.number >= p.sentOn && state.number < match
    clearPending()
    if (eligible) go(match)
  }

  // ---- live refresh ----------------------------------------------------------------------------------
  function clearTimers() { clearTimeout(stepTimer); clearTimeout(refreshTimer); clearPending(); clearQueuedWait(); inflight = false; rerun = false }
  function scheduleRefresh(delay = REFRESH_DEBOUNCE_MS) {
    if (!state.open || state.run || !entry.value || entry.value.status !== 'ready') return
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
    resolvePending(e, r.reset)
    const hadQueuedWait = !!state.queuedWait
    resolveQueuedWait(e, r.reset)
    if (queued.value.count > 0 || hadQueuedWait) refetchQueue() // delivery moves items out of pending after the state flip: keep the chip exact
    pruneDrafts(e)
    if (r.newLatest && state.number !== e.latest) state.notice = e.latest
    else if (state.number === e.latest) state.notice = null
    const viewed = e.turns.get(state.number)
    // a turn that was running when cached and is no longer the latest has settled: refetch it once
    if (viewed && !FINAL.has(viewed.status) && state.number !== e.latest) ensureTurn(state.number, { force: true })
    // issue #2531: the viewed turn's stale full entry was dropped by the refresh (it was continued): load it again
    else if (!viewed && state.number !== e.latest && e.headlines.has(state.number)) ensureTurn(state.number, { force: true })
  }
  /** AC5: a fresh latest turn names the prompts still pending; drafts of any other request of this session are dropped. */
  function pruneDrafts(e) {
    const id = state.sessionId
    if (!id || !e?.turns.get(e.latest)) return
    // issue 2599: a request is owned by the turn that raised it, not necessarily the latest one
    const pending = [...e.turns.values()].filter((t) => t.status === 'waiting_on_you').flatMap((t) => promptModels(t).map((p) => p.requestId)).filter(Boolean)
    const keep = new Set([...pending, ...Object.keys(remembered)])
    drafts.pruneRequests(id, keep)
  }
  const signature = () => {
    const s = session.value
    return state.open && s ? [s.state, s.is_processing, s.last_completion_at, s.finished_turn_count, s.latest_message].join('|') : null
  }
  // issue #2732: the "Use summary headlines" setting flipped: the open session reloads its headlines at once
  watch(() => turnsStore.settingEpoch, () => { if (state.open) scheduleRefresh() })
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
    () => [route.name, route.query.panel, route.query.turn, isLoaded(), route.query.run],
    ([name, panel, turnQ, loaded, runQ]) => {
      if (name !== hostRoute) { if (state.open) closeFromRoute(); return }
      const id = typeof panel === 'string' ? panel : null
      if (!id) { if (state.open) closeFromRoute(); return }
      if (!loaded) return
      if (!state.open || state.sessionId !== id) {
        if (!sessionStore.getSession(id)) {
          router.replace({ query: queryWith(null, null) })
          toasts?.push({ kind: 'warning', text: 'That session no longer exists' })
          return
        }
        open(id, { fromUrl: true, turn: parseTurnQuery(turnQ), run: typeof runQ === 'string' && runQ ? runQ : null })
        return
      }
      const wantRun = typeof runQ === 'string' && runQ ? runQ : null
      if (wantRun !== (state.run?.archiveId ?? null)) {
        // Back / Forward / a pasted link changed the run (issue #2548)
        runPushed = false
        if (wantRun) openRunFromUrl(wantRun, parseTurnQuery(turnQ))
        else leaveRunState(parseTurnQuery(turnQ))
        return
      }
      const want = parseTurnQuery(turnQ) ?? entry.value?.latest
      if (want && want !== state.number && entry.value) go(want)
    },
    { immediate: true },
  )

  // ---- Esc ---------------------------------------------------------------------------------------------
  // issue #2538: getter priorities, so a window resize across the desktop threshold re-orders them on the spot
  esc?.register({ id: 'turnReply', get priority() { return panelIsModal() ? ESC_PRIORITY.turnReply : ESC_PRIORITY_NONMODAL.turnReply }, isOpen: () => replyExpanded.value, close: collapseReply })
  // issue #2548: Esc in an archived run goes back to the current run first, the next Esc closes the panel
  esc?.register({ id: 'turnPanel', get priority() { return panelIsModal() ? ESC_PRIORITY.turnPanel : ESC_PRIORITY_NONMODAL.turnPanel }, isOpen: () => state.open, close: () => (state.run ? backToCurrent() : close()) })
  if (getCurrentInstance()) {
    onBeforeUnmount(() => {
      esc?.unregister('turnPanel')
      esc?.unregister('turnReply')
      if (state.open) closeFromRoute()
      clearTimers()
      unregisterSource?.()
      unregisterSource = null
    })
  }

  return {
    state, entry, turn, since, isLatest, waiting, ownsPrompt, waitingOn, pointsElsewhere, goToWaiting, canMarkRead, previousTurn,
    open, close, step, go, requestSearch, showNew, retry, markRead, openSession, detailBase, openRun, openRunNumber, openTurnAt, backToCurrent, runList, loadRuns, openQueue: () => openSession({ queue: true }),
    answers, answeredEntries, permissionDraft, setPermissionDraft, questionDraft, setQuestionDraft, keptDraft, answer, activePrompt, shownPrompts,
    reply, replyVisible, replyExpanded, draft, setDraft, attachmentState, attachFiles, removeAttachment, attachResource, expandReply, collapseReply, sendReply, queued, queuedWaiting, dismissQueuedWait,
    getOpener: () => opener,
    rootSelector,
    /** Selector of the row the panel returns focus to when the opener is gone. */
    fallbackRow: () => (typeof fallback === 'function' ? fallback() : fallback) ?? (state.sessionId ? `[data-pf-row][data-session-id="${CSS.escape(state.sessionId)}"]` : null),
  }
}

// Inert stand-in for standalone mounts (rows without a provider).
export const INERT_TURN_PANEL = Object.freeze({ state: Object.freeze({ open: false, sessionId: null }), open() {}, close() {} })
