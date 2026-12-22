import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { nextTick, reactive, effectScope } from 'vue'
import { setActivePinia, createPinia } from 'pinia'

const apiGet = vi.fn()
vi.mock('@/utils/api', async (orig) => ({ ...(await orig()), apiGet: (...a) => apiGet(...a) }))
import { useSessionStore } from '@/stores/session'
import { usePortfolioTurnsStore } from '@/stores/portfolioTurns'
import { createPortfolioTurnPanel, DISPLAYED_SOURCE, REFRESH_DEBOUNCE_MS, STEP_COALESCE_MS } from '../usePortfolioTurnPanel'
import { createPortfolioEsc } from '../usePortfolioEsc'

const T = (n, extra = {}) => ({ number: n, message_id: `m${n}`, status: 'done', started_at: n * 10, ended_at: n * 10 + 5, headline: { text: `t${n}` }, ...extra })
let latest, statusOf
function serve() {
  apiGet.mockImplementation(async (url, { params }) => {
    const mk = (n) => T(n, { status: n === latest ? statusOf : 'done' })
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
  setActivePinia(createPinia()); apiGet.mockReset(); latest = 5; statusOf = 'done'; serve()
  sessions = useSessionStore()
  sessions.sessions.set('s1', sess())
  make()
})
afterEach(() => { scope.stop(); vi.useRealTimers() })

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
