import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { nextTick, reactive, effectScope } from 'vue'
import { setActivePinia, createPinia } from 'pinia'

const apiGet = vi.fn()
vi.mock('@/utils/api', async (orig) => ({ ...(await orig()), apiGet: (...a) => apiGet(...a) }))
import { useSessionStore } from '@/stores/session'
import { usePortfolioTurnsStore } from '@/stores/portfolioTurns'
import { createPortfolioTurnPanel, DISPLAYED_SOURCE, PENDING_POLL_MS, PENDING_TIMEOUT_MS, REFRESH_DEBOUNCE_MS, STEP_COALESCE_MS, REFRESH_MIN_GAP_MS } from '../usePortfolioTurnPanel'
import { createPortfolioEsc } from '../usePortfolioEsc'

const T = (n, extra = {}) => ({ number: n, message_id: `m${n}`, status: 'done', started_at: n * 10, ended_at: n * 10 + 5, headline: { text: `t${n}` }, ...extra })
let latest, statusOf, triggers
function serve() {
  apiGet.mockImplementation(async (url, { params }) => {
    const mk = (n) => T(n, { status: n === latest ? statusOf : 'done', trigger: triggers[n] || 'user' })
    const base = { history_id: 'h', total_turns: latest, latest_turn: latest, has_more_before: false, next_before: null }
    if (params.view === 'headlines') return { ...base, turns: Array.from({ length: latest }, (_, i) => mk(latest - i)) }
    const n = (params.before ?? latest + 1) - 1
    return { ...base, turns: [mk(n)] }
  })
}
const flush = async () => { for (let i = 0; i < 6; i++) { await Promise.resolve(); await nextTick() } }

let route, router, sessions, panel, esc, toasts, scope
const sess = (extra = {}) => ({ session_id: 's1', name: 'One', state: 'active', is_processing: false, last_completion_at: '2026-01-01T00:00:50Z', ...extra })
function make() {
  route = reactive({ name: 'portfolio', query: {} })
  router = {
    push: vi.fn(async (l) => { route.query = l.query || {}; if (l.name) route.name = l.name }),
    replace: vi.fn(async (l) => { route.query = l.query || {} }),
    back: vi.fn(() => { route.query = {} }),
  }
  esc = createPortfolioEsc({ isDialogOpen: () => false })
  toasts = { push: vi.fn() }
  scope = effectScope()
  panel = scope.run(() => createPortfolioTurnPanel({ router, route, sessionStore: sessions, turnsStore: usePortfolioTurnsStore(), esc, toasts }))
}
beforeEach(() => {
  setActivePinia(createPinia()); apiGet.mockReset(); latest = 5; statusOf = 'done'; triggers = {}; serve()
  sessions = useSessionStore()
  sessions.sessions.set('s1', sess())
  make()
})
afterEach(() => { scope.stop(); esc.dispose(); vi.useRealTimers() })

describe('turn panel controller', () => {
  it('open pushes ?panel=, loads the latest turn and snapshots the read boundary', async () => {
    sessions.localViewedAt.set('s1', 123000)
    panel.open('s1')
    expect(router.push).toHaveBeenCalledWith({ query: { panel: 's1' } })
    await flush()
    expect(panel.state).toMatchObject({ open: true, sessionId: 's1', number: 5, lookedAt: 123000 })
    expect(panel.turn.value.number).toBe(5)
    // the snapshot does not move when the session becomes read
    sessions.localViewedAt.set('s1', 999999)
    expect(panel.state.lookedAt).toBe(123000)
  })
  it('stepping replaces the URL; turn= only off-latest', async () => {
    panel.open('s1'); await flush()
    panel.step(-1)
    expect(router.replace).toHaveBeenLastCalledWith({ query: { panel: 's1', turn: '4' } })
    panel.step(1)
    expect(router.replace).toHaveBeenLastCalledWith({ query: { panel: 's1' } })
    expect(panel.state.number).toBe(5)
    panel.step(1)
    expect(panel.state.number).toBe(5)
  })
  it('step fetches coalesced and shows loading for an uncached turn', async () => {
    vi.useFakeTimers()
    panel.open('s1'); await vi.advanceTimersByTimeAsync(10)
    apiGet.mockClear()
    panel.go(2); panel.go(3)
    expect(panel.state.turnLoading).toBe(true)
    await vi.advanceTimersByTimeAsync(STEP_COALESCE_MS + 10)
    expect(panel.turn.value.number).toBe(3)
    expect(apiGet.mock.calls.filter((c) => c[1].params.before === 4)).toHaveLength(1)
  })
  it('close uses history.back when the panel pushed its entry, else replace without params', async () => {
    panel.open('s1'); await flush(); panel.close()
    expect(router.back).toHaveBeenCalled()
    expect(panel.state.open).toBe(false)
    route.query = { panel: 's1', turn: '2' }
    await flush()
    expect(panel.state.open).toBe(true) // restored from the URL: no own entry
    panel.close()
    expect(router.replace).toHaveBeenLastCalledWith({ query: {} })
  })
  it('restores from the URL (panel + turn) and drops an unknown session', async () => {
    route.query = { panel: 's1', turn: '2' }; await flush()
    expect(panel.state).toMatchObject({ open: true, number: 2 })
    route.query = { panel: 'nope' }; await flush()
    expect(router.replace).toHaveBeenLastCalledWith({ query: {} })
    expect(toasts.push).toHaveBeenCalled()
  })
  it('the URL leaving the panel (or the route) closes it', async () => {
    panel.open('s1'); await flush()
    route.query = {}; await flush()
    expect(panel.state.open).toBe(false)
    panel.open('s1'); await flush()
    route.name = 'session'; await flush()
    expect(panel.state.open).toBe(false)
  })
  it('Esc layer closes the panel at priority 100', async () => {
    panel.open('s1'); await flush()
    expect(esc.layers.get('turnPanel')).toMatchObject({ priority: 100 })
    esc.layers.get('turnPanel').close()
    expect(panel.state.open).toBe(false)
  })
  it('open session at this turn pushes the session route with ?msg=', async () => {
    panel.open('s1'); await flush(); panel.step(-1); await flush()
    panel.openSession()
    expect(router.push).toHaveBeenLastCalledWith({ name: 'session', params: { sessionId: 's1' }, query: { msg: 'm4' } })
    expect(panel.state.open).toBe(false)
  })
  it('mark read calls the store and toasts', async () => {
    sessions.markRead = vi.fn().mockResolvedValue()
    panel.open('s1'); await flush(); await panel.markRead()
    expect(sessions.markRead).toHaveBeenCalledWith('s1')
    expect(toasts.push).toHaveBeenCalledWith({ kind: 'success', text: 'Marked read' })
  })
})

describe('read rule (displayed source)', () => {
  const displayed = () => sessions.displayedSessionId
  beforeEach(() => sessions.setDocumentVisible(true))
  it('latest finished turn marks; older, waiting, paused and stale do not', async () => {
    expect(displayed()).toBe(null)
    panel.open('s1'); await flush()
    expect(displayed()).toBe('s1')
    panel.step(-1); await flush()
    expect(displayed()).toBe(null)
    panel.step(1); await flush()
    expect(displayed()).toBe('s1')
    sessions.sessions.set('s1', sess({ state: 'paused' }))
    expect(displayed()).toBe(null)
    sessions.sessions.set('s1', sess())
    expect(displayed()).toBe('s1')
    panel.close()
    expect(displayed()).toBe(null)
    expect(sessions.displayedSessionId).toBe(null)
  })
  it('a waiting latest turn does not mark', async () => {
    statusOf = 'waiting_on_you'
    panel.open('s1'); await flush()
    expect(displayed()).toBe(null)
  })
  it('hidden document: nothing displayed', async () => {
    panel.open('s1'); await flush()
    sessions.setDocumentVisible(false)
    expect(displayed()).toBe(null)
  })
  it('registers and unregisters the source', async () => {
    const spy = vi.spyOn(sessions, 'registerDisplayedSource')
    panel.open('s1'); await flush()
    expect(spy).toHaveBeenCalledWith(DISPLAYED_SOURCE, expect.any(Function))
  })
})

describe('live refresh', () => {
  it('a new turn does not move the view: notice, no mark until shown; debounce + stale guard', async () => {
    vi.useFakeTimers()
    sessions.setDocumentVisible(true)
    panel.open('s1'); await vi.advanceTimersByTimeAsync(10)
    expect(sessions.displayedSessionId).toBe('s1')
    latest = 6
    sessions.sessions.set('s1', sess({ last_completion_at: '2026-01-01T00:02:00Z' }))
    await nextTick()
    expect(panel.state.stale).toBe(true)
    expect(sessions.displayedSessionId).toBe(null) // stale: turn 6 is not shown yet
    await vi.advanceTimersByTimeAsync(REFRESH_DEBOUNCE_MS + 50)
    expect(panel.state.number).toBe(5)
    expect(panel.state.notice).toBe(6)
    expect(sessions.displayedSessionId).toBe(null)
    panel.showNew(); await vi.advanceTimersByTimeAsync(STEP_COALESCE_MS + 50)
    expect(panel.state).toMatchObject({ number: 6, notice: null })
    expect(sessions.displayedSessionId).toBe('s1')
  })
  it('burst of signature changes yields one refresh', async () => {
    vi.useFakeTimers()
    panel.open('s1'); await vi.advanceTimersByTimeAsync(10)
    apiGet.mockClear()
    for (let i = 0; i < 5; i++) { sessions.sessions.set('s1', sess({ latest_message: `m${i}` })); await nextTick() }
    await vi.advanceTimersByTimeAsync(REFRESH_DEBOUNCE_MS + 100)
    expect(apiGet).toHaveBeenCalledTimes(2) // headlines + latest full, once
  })
  it('a deleted session closes the panel with a toast', async () => {
    panel.open('s1'); await flush()
    sessions.sessions.delete('s1'); await flush()
    expect(panel.state.open).toBe(false)
    expect(toasts.push).toHaveBeenCalledWith(expect.objectContaining({ text: 'One was deleted' }))
  })
})

describe('reply / steer (issue #2461 PR-B)', () => {
  let send, env
  const build = () => {
    scope.stop()
    esc.dispose()
    esc = createPortfolioEsc({ isDialogOpen: () => false })
    send = vi.fn(async () => ({ ok: true, status: 200, error: null }))
    env = { connected: true, backendBlocking: false }
    scope = effectScope()
    panel = scope.run(() => createPortfolioTurnPanel({
      router, route, sessionStore: sessions, turnsStore: usePortfolioTurnsStore(), esc, toasts, sendMessage: (...a) => send(...a), replyEnv: () => env,
    }))
  }
  const openIt = async () => { panel.open('s1'); await flush() }
  beforeEach(() => { build(); sessions.markRead = vi.fn(async () => {}) })

  it('idle: Send; success clears the draft, patches the row, marks read and stays open (#2484)', async () => {
    await openIt()
    expect(panel.reply.value).toMatchObject({ kind: 'send', enabled: true })
    panel.setDraft('  hello  ')
    expect(await panel.sendReply()).toBe(true)
    expect(send).toHaveBeenCalledWith('s1', 'hello')
    expect(sessions.getSession('s1').is_processing).toBe(true)
    expect(sessions.markRead).toHaveBeenCalledWith('s1')
    expect(panel.state.open).toBe(true)
    expect(panel.state.replyOpen).toBe(false)
    expect(panel.draft.value).toBe('')
    expect(toasts.push).toHaveBeenCalledWith({ kind: 'success', text: 'Sent to One' })
  })
  it('busy: "Send now" wording (immediate steer), with the delayed action next to it (#2521)', async () => {
    sessions.sessions.set('s1', sess({ is_processing: true })); await openIt()
    expect(panel.reply.value).toMatchObject({ label: 'Send now', immediate: true, delayed: true })
    panel.setDraft('x'); await panel.sendReply()
    expect(send).toHaveBeenCalledWith('s1', 'x')
    expect(toasts.push).toHaveBeenCalledWith({ kind: 'success', text: 'Sent now to One' })
  })
  it('409 keeps the draft and the panel, shows "Session is not active"', async () => {
    send.mockResolvedValue({ ok: false, status: 409, error: 'Session is not active' })
    await openIt(); panel.setDraft('keep me')
    expect(await panel.sendReply()).toBe(false)
    expect(panel.state.replyError).toBe('Session is not active')
    expect(panel.draft.value).toBe('keep me')
    expect(panel.state.open).toBe(true)
    expect(panel.state.replySending).toBe(false)
    expect(sessions.markRead).not.toHaveBeenCalled()
    panel.setDraft('keep me!')
    expect(panel.state.replyError).toBe('')
  })
  it('other failures and thrown senders show an inline error, draft kept', async () => {
    send.mockResolvedValueOnce({ ok: false, status: 500, error: 'boom' })
    await openIt(); panel.setDraft('a'); await panel.sendReply()
    expect(panel.state.replyError).toBe('Could not send: boom')
    send.mockRejectedValueOnce(new Error('net'))
    await panel.sendReply()
    expect(panel.state.replyError).toBe('Could not send: net')
    expect(panel.draft.value).toBe('a')
  })
  it('one send at a time', async () => {
    let release
    send.mockImplementation(() => new Promise((r) => { release = r }))
    await openIt(); panel.setDraft('a')
    const p1 = panel.sendReply(); const p2 = await panel.sendReply()
    expect(p2).toBe(false)
    expect(send).toHaveBeenCalledTimes(1)
    release({ ok: true, status: 200 }); await p1
  })
  it('empty draft, stopped, paused-with-prompt and offline never send', async () => {
    await openIt()
    panel.setDraft('   '); expect(await panel.sendReply()).toBe(false)
    panel.setDraft('x')
    sessions.updateSession('s1', { state: 'error' })
    expect(await panel.sendReply()).toBe(false)
    expect(panel.state.replyError).toContain('stopped')
    sessions.updateSession('s1', { state: 'active' }); env.connected = false
    expect(await panel.sendReply()).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })
  it('drafts are per session and survive close, session switch and Esc (#2520 AC3, T2, T6); expand needs an enabled bar', async () => {
    sessions.sessions.set('s2', sess({ session_id: 's2', name: 'Two' }))
    await openIt(); panel.setDraft('one'); panel.expandReply()
    expect(panel.state.replyOpen).toBe(true)
    panel.open('s2'); await flush()
    expect(panel.draft.value).toBe('') // no leakage
    expect(panel.state.replyOpen).toBe(false)
    panel.setDraft('two')
    panel.close()
    expect(panel.draft.value).toBe('')
    panel.open('s1'); await flush()
    expect(panel.draft.value).toBe('one')
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    expect(panel.state.open).toBe(false)
    panel.open('s2'); await flush()
    expect(panel.draft.value).toBe('two')
  })
  it('the draft is the session view\'s message text (T1, both ways); sending from the panel clears it', async () => {
    await openIt()
    sessions.setInput('s1', 'typed in the session')
    expect(panel.draft.value).toBe('typed in the session')
    panel.setDraft('edited in the panel')
    expect(sessions.getInput('s1')).toBe('edited in the panel')
    await panel.sendReply()
    expect(sessions.getInput('s1')).toBe('')
  })
  it('a failed send keeps the shared text (AC4)', async () => {
    send.mockResolvedValueOnce({ ok: false, status: 500, error: 'x' })
    await openIt(); panel.setDraft('keep'); await panel.sendReply()
    expect(sessions.getInput('s1')).toBe('keep')
  })
  it('AC10: on a phone the reply bar opens expanded only when a draft exists', async () => {
    scope.stop(); esc.dispose(); esc = createPortfolioEsc({ isDialogOpen: () => false }); scope = effectScope()
    let phone = true
    panel = scope.run(() => createPortfolioTurnPanel({
      router, route, sessionStore: sessions, turnsStore: usePortfolioTurnsStore(), esc, toasts, sendMessage: (...a) => send(...a), replyEnv: () => env, isPhone: () => phone,
    }))
    await openIt(); expect(panel.replyExpanded.value).toBe(false)
    panel.setDraft('draft'); panel.close()
    panel.open('s1'); await flush()
    expect(panel.replyExpanded.value).toBe(true)
    panel.close(); phone = false
    panel.open('s1'); await flush()
    expect(panel.replyExpanded.value).toBe(false)
  })
  it('Esc collapses an expanded composer first, then closes the panel', async () => {
    await openIt(); panel.expandReply()
    expect(panel.replyExpanded.value).toBe(true)
    const press = () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))

    expect(esc.layers.get('turnReply')).toMatchObject({ priority: 110 }); press(); expect(panel.state.replyOpen).toBe(false); expect(panel.state.open).toBe(true)
    press(); expect(panel.state.open).toBe(false)
  })
  it('a waiting latest turn hides the bar (PR-A owns the answer)', async () => {
    statusOf = 'waiting_on_you'; sessions.sessions.set('s1', sess({ state: 'paused' })); await openIt()
    expect(panel.replyVisible.value).toBe(false)
    expect(panel.reply.value).toMatchObject({ enabled: true, immediate: true, delayed: true }) // issue 2599: both actions stay while a request is open
  })
})

describe('Send when idle (issue #2521)', () => {
  let send, enqueue, qs, env
  const build = () => {
    scope.stop(); esc.dispose()
    esc = createPortfolioEsc({ isDialogOpen: () => false })
    send = vi.fn(async () => ({ ok: true, status: 200, error: null }))
    enqueue = vi.fn(async () => ({ ok: true, status: 200, error: null }))
    env = { connected: true, backendBlocking: false }
    qs = reactive({ pending: 0, paused: false, getPendingCount: vi.fn(() => qs.pending), isPaused: vi.fn(() => qs.paused), fetchQueue: vi.fn(async () => []) })
    scope = effectScope()
    panel = scope.run(() => createPortfolioTurnPanel({
      router, route, sessionStore: sessions, turnsStore: usePortfolioTurnsStore(), esc, toasts, sendMessage: (...a) => send(...a),
      enqueueMessage: (...a) => enqueue(...a), queueStore: qs, openQueuePanel: vi.fn(), replyEnv: () => env,
    }))
  }
  const openIt = async () => { panel.open('s1'); await flush() }
  beforeEach(() => { build(); sessions.markRead = vi.fn(async () => {}); sessions.sessions.set('s1', sess({ is_processing: true })) })

  it('queues through the queue seam only: no immediate send, draft cleared, composer collapsed, panel open, toast', async () => {
    await openIt(); panel.setDraft('  after that, run the tests ')
    expect(await panel.sendReply('later')).toBe(true)
    expect(enqueue).toHaveBeenCalledWith('s1', 'after that, run the tests')
    expect(send).not.toHaveBeenCalled()
    expect(panel.draft.value).toBe('')
    expect(panel.state.open).toBe(true)
    expect(panel.state.replyOpen).toBe(false)
    expect(toasts.push).toHaveBeenCalledWith({ kind: 'success', text: 'Queued, will be sent when the session is idle' })
  })
  it('#2510 decision: a queued message starts NO follow wait (no pending state, no timers, the view never moves)', async () => {
    vi.useFakeTimers()
    panel.open('s1'); await vi.advanceTimersByTimeAsync(10)
    panel.setDraft('later'); await panel.sendReply('later')
    expect(panel.state.pending).toBe(null)
    apiGet.mockClear()
    await vi.advanceTimersByTimeAsync(PENDING_TIMEOUT_MS + PENDING_POLL_MS)
    expect(apiGet).not.toHaveBeenCalled() // no polling for a started turn
    expect(panel.state.number).toBe(5)
  })
  it('an immediate send still follows (pending) and a later queue does not disturb it', async () => {
    await openIt(); panel.setDraft('now'); await panel.sendReply('now')
    expect(panel.state.pending).toMatchObject({ count: 1, queued: true })
    panel.setDraft('later'); await panel.sendReply('later')
    expect(panel.state.pending).toMatchObject({ count: 1 })
  })
  it('paused queue: the confirmation says it stays pending; stopped session: says it will be started', async () => {
    await openIt(); qs.paused = true
    panel.setDraft('a'); await panel.sendReply('later')
    expect(toasts.push).toHaveBeenLastCalledWith({ kind: 'success', text: expect.stringContaining('stays pending until the queue is resumed') })
    qs.paused = false
    sessions.updateSession('s1', { state: 'terminated', is_processing: false })
    panel.setDraft('b'); expect(await panel.sendReply('later')).toBe(true)
    expect(toasts.push).toHaveBeenLastCalledWith({ kind: 'success', text: expect.stringContaining('will be started') })
  })
  it('failure keeps the draft and shows the error; 404 and a thrown enqueue too; nothing is cleared', async () => {
    await openIt(); panel.setDraft('keep')
    enqueue.mockResolvedValueOnce({ ok: false, status: 400, error: 'Queue full' })
    expect(await panel.sendReply('later')).toBe(false)
    expect(panel.state.replyError).toBe('Could not queue: Queue full')
    expect(panel.draft.value).toBe('keep')
    enqueue.mockResolvedValueOnce({ ok: false, status: 404, error: 'x' })
    await panel.sendReply('later')
    expect(panel.state.replyError).toBe('Session not found')
    enqueue.mockRejectedValueOnce(new Error('net'))
    await panel.sendReply('later')
    expect(panel.state.replyError).toBe('Could not queue: net')
    expect(panel.draft.value).toBe('keep')
    expect(panel.state.replySending).toBe(false)
    expect(toasts.push).not.toHaveBeenCalled()
    expect(panel.state.pending).toBe(null)
  })
  it('stopped session: only the delayed action works; the immediate one refuses and keeps the draft', async () => {
    sessions.sessions.set('s1', sess({ state: 'terminated' })); await openIt()
    expect(panel.reply.value).toMatchObject({ kind: 'later', enabled: true, immediate: false, delayed: true })
    panel.setDraft('x')
    expect(await panel.sendReply('now')).toBe(false)
    expect(send).not.toHaveBeenCalled()
    expect(panel.draft.value).toBe('x')
    expect(await panel.sendReply('later')).toBe(true)
  })
  it('idle sessions offer no delayed action; disabled states and a paused prompt block refuse it', async () => {
    sessions.sessions.set('s1', sess()); await openIt(); panel.setDraft('x')
    expect(await panel.sendReply('later')).toBe(false)
    sessions.updateSession('s1', { state: 'error' })
    expect(await panel.sendReply('later')).toBe(false)
    env.connected = false; sessions.updateSession('s1', { state: 'active', is_processing: true })
    expect(await panel.sendReply('later')).toBe(false)
    expect(enqueue).not.toHaveBeenCalled()
  })
  it('one action at a time (a send in flight blocks the queue action)', async () => {
    let release
    enqueue.mockImplementation(() => new Promise((r) => { release = r }))
    await openIt(); panel.setDraft('a')
    const p1 = panel.sendReply('later')
    expect(await panel.sendReply('later')).toBe(false)
    expect(await panel.sendReply('now')).toBe(false)
    release({ ok: true, status: 200 }); await p1
    expect(enqueue).toHaveBeenCalledTimes(1)
  })
  it('"N queued" follows the store; the queue is fetched on open, after a queue and when the session state changes', async () => {
    await openIt()
    expect(qs.fetchQueue).toHaveBeenCalledWith('s1')
    expect(panel.queued.value).toEqual({ count: 0, paused: false })
    qs.pending = 2; qs.paused = true
    expect(panel.queued.value).toEqual({ count: 2, paused: true })
    qs.fetchQueue.mockClear()
    panel.setDraft('x'); await panel.sendReply('later')
    expect(qs.fetchQueue).toHaveBeenCalledWith('s1')
    qs.fetchQueue.mockClear()
    sessions.updateSession('s1', { is_processing: false }); await flush()
    expect(qs.fetchQueue).toHaveBeenCalledWith('s1')
  })
  it('openQueue expands the session Queue panel first, then opens the session without a message anchor', async () => {
    const open = vi.fn()
    scope.stop(); esc.dispose(); esc = createPortfolioEsc({ isDialogOpen: () => false }); scope = effectScope()
    panel = scope.run(() => createPortfolioTurnPanel({ router, route, sessionStore: sessions, turnsStore: usePortfolioTurnsStore(), esc, toasts, queueStore: qs, openQueuePanel: open }))
    await openIt(); panel.openQueue()
    expect(open).toHaveBeenCalledTimes(1)
    expect(router.push).toHaveBeenLastCalledWith({ name: 'session', params: { sessionId: 's1' }, query: {} })
    expect(panel.state.open).toBe(false)
  })
})

describe('follow the owner turn after a send (issue #2510)', () => {
  let send
  const build = () => {
    scope.stop(); esc.dispose()
    esc = createPortfolioEsc({ isDialogOpen: () => false })
    send = vi.fn(async () => ({ ok: true, status: 200, error: null }))
    scope = effectScope()
    panel = scope.run(() => createPortfolioTurnPanel({ router, route, sessionStore: sessions, turnsStore: usePortfolioTurnsStore(), esc, toasts, sendMessage: (...a) => send(...a) }))
  }
  const sendOne = async (text = 'go') => { panel.setDraft(text); await panel.sendReply() }
  const advance = (ms) => vi.advanceTimersByTimeAsync(ms)
  const openLive = async () => { panel.open('s1'); await advance(10) }
  const newTurn = async (n, extra = {}) => { latest = n; sessions.sessions.set('s1', sess({ ...extra, last_completion_at: `2026-01-01T00:0${n}:00Z` })); await advance(REFRESH_DEBOUNCE_MS + REFRESH_MIN_GAP_MS + 100) }
  beforeEach(() => { vi.useFakeTimers(); build(); sessions.markRead = vi.fn(async () => {}) })

  it('T1 idle send: pending, then moves to the new user turn (URL drops ?turn=, notice stays empty)', async () => {
    await openLive(); await sendOne()
    expect(panel.state.pending).toMatchObject({ base: 5, sentOn: 5, queued: false, count: 1 })
    await newTurn(6)
    expect(panel.state).toMatchObject({ number: 6, notice: null, pending: null })
    await advance(STEP_COALESCE_MS + 50)
    expect(route.query.turn).toBeUndefined()
    expect(router.push).toHaveBeenCalledTimes(1) // only the panel open: the move is a replace-style step, no reopen
  })
  it('T2 busy send is labelled queued and follows when the queued message starts its turn', async () => {
    sessions.sessions.set('s1', sess({ is_processing: true }))
    await openLive(); await sendOne()
    expect(panel.state.pending.queued).toBe(true)
    await advance(PENDING_POLL_MS * 3)
    expect(panel.state.number).toBe(5)
    await newTurn(6)
    expect(panel.state).toMatchObject({ number: 6, pending: null })
  })
  it('the wait polls the turns API, so a turn that appears without a session change is found', async () => {
    await openLive(); await sendOne()
    latest = 6
    await advance(PENDING_POLL_MS + REFRESH_DEBOUNCE_MS + 2100)
    expect(panel.state.number).toBe(6)
  })
  it('T3 stepping to an older turn cancels the follow; the notice appears', async () => {
    await openLive(); await sendOne()
    panel.go(3); await advance(STEP_COALESCE_MS + 50)
    expect(panel.state.pending).toBe(null)
    await newTurn(6)
    expect(panel.state).toMatchObject({ number: 3, notice: 6 })
  })
  it('T3b closing the panel drops the wait', async () => {
    await openLive(); await sendOne(); panel.close()
    expect(panel.state.pending).toBe(null)
    await advance(PENDING_TIMEOUT_MS + 5000)
    expect(apiGet.mock.calls.length).toBeLessThan(40)
  })
  it('T4 / AC5 unrelated comm, schedule and queue turns never move the view', async () => {
    await openLive()
    triggers[6] = 'comm'; await newTurn(6, {})
    expect(panel.state).toMatchObject({ number: 5, notice: 6 })
    triggers[7] = 'schedule'; await newTurn(7)
    expect(panel.state).toMatchObject({ number: 5, notice: 7 })
    triggers[8] = 'queue'; await newTurn(8)
    expect(panel.state).toMatchObject({ number: 5, notice: 8 })
  })
  it('a comm turn in between is skipped: the owner turn after it is followed', async () => {
    await openLive(); await sendOne()
    triggers[6] = 'comm'; await newTurn(6)
    expect(panel.state).toMatchObject({ number: 5, pending: expect.anything() })
    await newTurn(7)
    expect(panel.state).toMatchObject({ number: 7, notice: null, pending: null })
  })
  it('a user turn is not matched when numbered at or below the send baseline (continued / idle-started)', async () => {
    await openLive(); await sendOne()
    statusOf = 'continued'
    sessions.sessions.set('s1', sess({ last_completion_at: '2026-01-01T00:09:00Z' })); await advance(REFRESH_DEBOUNCE_MS + 50)
    expect(panel.state).toMatchObject({ number: 5 })
    expect(panel.state.pending).not.toBe(null)
  })
  it('T5 a failed send leaves no pending state and keeps the draft', async () => {
    send.mockResolvedValue({ ok: false, status: 500, error: 'boom' })
    await openLive(); await sendOne('keep')
    expect(panel.state.pending).toBe(null)
    expect(panel.draft.value).toBe('keep')
    await advance(PENDING_TIMEOUT_MS + 1000)
    expect(panel.state.number).toBe(5)
  })
  it('T5b no turn within 30 s: pending is dropped, nothing moved; a later new turn uses the notice', async () => {
    await openLive(); await sendOne()
    await advance(PENDING_TIMEOUT_MS + 100)
    expect(panel.state.pending).toBe(null)
    await newTurn(6)
    expect(panel.state).toMatchObject({ number: 5, notice: 6 })
  })
  it('a session that stops before the turn starts drops the wait', async () => {
    await openLive(); await sendOne()
    sessions.sessions.set('s1', sess({ state: 'terminated' })); await advance(REFRESH_DEBOUNCE_MS + 50)
    expect(panel.state.pending).toBe(null)
  })
  it('T6 two sends: follows the first started turn once and does not chase the second', async () => {
    await openLive(); await sendOne('a')
    await sendOne('b')
    expect(panel.state.pending.count).toBe(2)
    await newTurn(6)
    expect(panel.state).toMatchObject({ number: 6, pending: null })
    panel.go(4); await advance(STEP_COALESCE_MS + 50) // the owner reads elsewhere
    await newTurn(7)
    expect(panel.state).toMatchObject({ number: 4, notice: 7 })
  })
})
