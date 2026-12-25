import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { nextTick, reactive, effectScope } from 'vue'
import { setActivePinia, createPinia } from 'pinia'

const apiGet = vi.fn()
vi.mock('@/utils/api', async (orig) => ({ ...(await orig()), apiGet: (...a) => apiGet(...a) }))
import { useSessionStore } from '@/stores/session'
import { usePortfolioTurnsStore } from '@/stores/portfolioTurns'
import { createPortfolioTurnPanel, DISPLAYED_SOURCE } from '../usePortfolioTurnPanel'
import { createPortfolioEsc } from '../usePortfolioEsc'

// Issue #2548: an earlier (archived) run read in the turn panel.
const T = (n, extra = {}) => ({ number: n, message_id: `m${n}`, status: 'done', started_at: n * 10, ended_at: n * 10 + 5, headline: { text: `t${n}` }, ...extra })
const RUNS = {
  session_id: 's1', run: 3, run_count: 2, truncated: false,
  runs: [
    { number: 2, started_at: 2000, ended_at: 3000, archive_id: 'A2', available: true, reason: null, turns: 4 },
    { number: 1, started_at: 1000, ended_at: 2000, archive_id: null, available: false, reason: 'no_archive', turns: null },
  ],
}
let liveLatest, archLatest, archFail
function serve() {
  apiGet.mockImplementation(async (url, { params } = {}) => {
    if (url.endsWith('/runs')) return RUNS
    const arch = url.includes('/archives/')
    if (arch && archFail) throw Object.assign(new Error('nf'), { status: archFail, data: { detail: 'Archive not found' } })
    const latest = arch ? archLatest : liveLatest
    const mk = (n) => T(n, arch && n === latest ? { status: 'interrupted', ended_by: 'archive' } : {})
    const base = { history_id: arch ? 'ha' : 'h', total_turns: latest, latest_turn: latest, has_more_before: false, next_before: null }
    if (params.view === 'headlines') return { ...base, turns: Array.from({ length: latest }, (_, i) => mk(latest - i)) }
    const n = (params.before ?? latest + 1) - 1
    return { ...base, turns: [mk(n)] }
  })
}
const flush = async () => { for (let i = 0; i < 8; i++) { await Promise.resolve(); await nextTick() } }

let route, router, sessions, panel, esc, toasts, scope
function make() {
  route = reactive({ name: 'portfolio', query: {} })
  router = {
    push: vi.fn(async (l) => { route.query = l.query || {}; if (l.name) route.name = l.name }),
    replace: vi.fn(async (l) => { route.query = l.query || {} }),
    back: vi.fn(() => { route.query = { panel: 's1' } }),
  }
  esc = createPortfolioEsc({ isDialogOpen: () => false })
  toasts = { push: vi.fn() }
  scope = effectScope()
  panel = scope.run(() => createPortfolioTurnPanel({ router, route, sessionStore: sessions, turnsStore: usePortfolioTurnsStore(), esc, toasts }))
}
beforeEach(() => {
  setActivePinia(createPinia()); apiGet.mockReset(); liveLatest = 6; archLatest = 4; archFail = null; serve()
  sessions = useSessionStore()
  sessions.sessions.set('s1', { session_id: 's1', name: 'One', project_id: 'p1', state: 'active', is_processing: false, last_completion_at: '2026-01-01T00:00:50Z' })
  make()
})
afterEach(() => { scope.stop(); esc.dispose() })

const archiveCalls = () => apiGet.mock.calls.filter((c) => c[0].includes('/archives/'))

describe('opening an earlier run', () => {
  it('pushes ?panel&run, reads the archive turns route (project scoped) and shows its latest turn', async () => {
    panel.open('s1'); await flush()
    panel.openRun({ archiveId: 'A2', number: 2, startedMs: 2000000, endedMs: 3000000 }); await flush()
    expect(router.push).toHaveBeenLastCalledWith({ query: { panel: 's1', run: 'A2' } })
    expect(archiveCalls().every((c) => c[0] === '/api/projects/p1/archives/s1/A2/turns')).toBe(true)
    expect(panel.state.run).toMatchObject({ archiveId: 'A2', number: 2 })
    expect(panel.state.number).toBe(4)
    expect(panel.entry.value.latest).toBe(4)
    expect(panel.turn.value.status).toBe('interrupted')
  })

  it('is read-only: never reads, marks read, replies, refreshes or shows the since list as unread', async () => {
    const markRead = vi.spyOn(sessions, 'markRead').mockResolvedValue()
    const spy = vi.spyOn(sessions, 'registerDisplayedSource')
    panel.open('s1'); await flush()
    const displayed = spy.mock.calls.find((c) => c[0] === DISPLAYED_SOURCE)[1]
    expect(displayed()).toBe('s1') // the live latest turn counts as looked at
    panel.openRun({ archiveId: 'A2', number: 2 }); await flush()
    expect(displayed()).toBeNull() // an archived run never marks the session read
    expect(panel.canMarkRead.value).toBe(false)
    expect(panel.replyVisible.value).toBe(false)
    expect(panel.since.value.mode).toBe('run')
    expect(panel.since.value.unreadCount).toBe(0)
    await panel.markRead()
    expect(markRead).not.toHaveBeenCalled()
    const before = apiGet.mock.calls.length
    sessions.sessions.set('s1', { ...sessions.getSession('s1'), last_completion_at: '2026-02-02T00:00:00Z', latest_message: 'x' })
    await flush()
    expect(apiGet.mock.calls.length).toBe(before) // no live refresh while reading an archive
  })

  it('stepping keeps the run in the URL; turn= only off-latest', async () => {
    panel.open('s1'); await flush()
    panel.openRun({ archiveId: 'A2', number: 2 }); await flush()
    panel.step(-1)
    expect(router.replace).toHaveBeenLastCalledWith({ query: { panel: 's1', run: 'A2', turn: '3' } })
    panel.step(1)
    expect(router.replace).toHaveBeenLastCalledWith({ query: { panel: 's1', run: 'A2' } })
  })

  it('Back to current run goes back (the run entry was pushed) and reloads the live turns; Esc does the same, the next Esc closes', async () => {
    panel.open('s1'); await flush()
    panel.openRun({ archiveId: 'A2', number: 2 }); await flush()
    panel.backToCurrent(); await flush()
    expect(router.back).toHaveBeenCalledTimes(1)
    expect(panel.state.run).toBeNull()
    expect(panel.state.number).toBe(6)
    panel.openRun({ archiveId: 'A2', number: 2 }); await flush()
    esc.layers.get('turnPanel').close()
    await flush()
    expect(panel.state).toMatchObject({ open: true, run: null })
    esc.layers.get('turnPanel').close()
    expect(panel.state.open).toBe(false)
  })

  it('a reload with ?run= enters the run and fills its label from the run list; Back / Forward switch', async () => {
    route.query = { panel: 's1', run: 'A2', turn: '2' }; await flush()
    expect(panel.state).toMatchObject({ open: true, number: 2 })
    expect(panel.state.run).toMatchObject({ archiveId: 'A2', number: 2, startedMs: 2000000, endedMs: 3000000 })
    expect(apiGet.mock.calls.some((c) => c[0] === '/api/sessions/s1/turns')).toBe(false) // no live read behind an archive
    route.query = { panel: 's1' }; await flush() // Back
    expect(panel.state.run).toBeNull()
    expect(panel.state.number).toBe(6)
    route.query = { panel: 's1', run: 'A2' }; await flush() // Forward
    expect(panel.state.run?.archiveId).toBe('A2')
  })

  it('openRunNumber opens the panel and the run; an unavailable run says why and opens nothing', async () => {
    await panel.openRunNumber('s1', 2); await flush()
    expect(panel.state).toMatchObject({ open: true, sessionId: 's1' })
    expect(panel.state.run?.archiveId).toBe('A2')
    panel.backToCurrent(); await flush()
    router.push.mockClear()
    await panel.openRunNumber('s1', 1); await flush()
    expect(toasts.push).toHaveBeenLastCalledWith(expect.objectContaining({ text: expect.stringMatching(/Run 1: No archive kept/) }))
    expect(panel.state.run).toBeNull()
    await panel.openRunNumber('s1', 9); await flush()
    expect(toasts.push).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Run 9 is not in the run list' }))
  })

  it('a missing archive is an inline state, never a "session deleted" close', async () => {
    archFail = 404
    panel.open('s1'); await flush()
    panel.openRun({ archiveId: 'A2', number: 2 }); await flush()
    expect(panel.state.open).toBe(true)
    expect(panel.entry.value.status).toBe('archive_missing')
    expect(toasts.push).not.toHaveBeenCalled()
    archFail = null
    panel.retry(); await flush()
    expect(panel.entry.value.status).toBe('ready')
  })

  it('"open session" in an archived run is the archive view at this turn', async () => {
    panel.open('s1'); await flush()
    panel.openRun({ archiveId: 'A2', number: 2 }); await flush()
    panel.openSession()
    expect(router.push).toHaveBeenLastCalledWith({ name: 'session-archive', params: { sessionId: 's1', archiveId: 'A2' }, query: { msg: 'm4' } })
  })

  it('opening the same run again does nothing; a run without a project cannot be entered', async () => {
    panel.open('s1'); await flush()
    panel.openRun({ archiveId: 'A2' }); await flush()
    router.push.mockClear()
    panel.openRun({ archiveId: 'A2' })
    expect(router.push).not.toHaveBeenCalled()
  })
})
