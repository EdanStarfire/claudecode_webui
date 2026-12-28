import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { nextTick, reactive, effectScope } from 'vue'
import { setActivePinia, createPinia } from 'pinia'

const apiGet = vi.fn()
vi.mock('@/utils/api', async (orig) => ({ ...(await orig()), apiGet: (...a) => apiGet(...a) }))
import { useSessionStore } from '@/stores/session'
import { usePortfolioTurnsStore } from '@/stores/portfolioTurns'
import { createPortfolioTurnPanel } from '../usePortfolioTurnPanel'
import { createPortfolioEsc } from '../usePortfolioEsc'

// issue #2613: the panel follows the turn started by the owner's own "Send when idle" item (exact queue_id match, no deadline)
let latest, meta
function serve() {
  apiGet.mockImplementation(async (url, { params }) => {
    const mk = (n) => ({
      number: n, message_id: `m${n}`, status: 'done', started_at: n * 10, ended_at: n * 10 + 5, headline: { text: `t${n}` },
      trigger: meta[n]?.trigger || 'user', queue_id: meta[n]?.queue_id ?? null,
    })
    const base = { history_id: 'h', total_turns: latest, latest_turn: latest, has_more_before: false, next_before: null }
    if (params.view === 'headlines') return { ...base, turns: Array.from({ length: latest }, (_, i) => mk(latest - i)) }
    const n = (params.before ?? latest + 1) - 1
    return { ...base, turns: [mk(n)] }
  })
}
const flush = async () => { for (let i = 0; i < 6; i++) { await Promise.resolve(); await nextTick() } }
const advance = async (ms) => { await vi.advanceTimersByTimeAsync(ms); await flush() }

let route, router, sessions, panel, esc, toasts, scope, qs, enqueue, nextId
const sess = (extra = {}) => ({ session_id: 's1', name: 'One', state: 'active', is_processing: true, last_completion_at: '2026-01-01T00:00:50Z', ...extra })
beforeEach(() => {
  vi.useFakeTimers()
  setActivePinia(createPinia()); apiGet.mockReset(); latest = 5; meta = {}; serve()
  sessions = useSessionStore()
  sessions.sessions.set('s1', sess())
  sessions.markRead = vi.fn(async () => {})
  route = reactive({ name: 'portfolio', query: {} })
  router = {
    push: vi.fn(async (l) => { route.query = l.query || {} }),
    replace: vi.fn(async (l) => { route.query = l.query || {} }),
    back: vi.fn(() => { route.query = {} }),
  }
  esc = createPortfolioEsc({ isDialogOpen: () => false })
  toasts = { push: vi.fn() }
  nextId = 0
  enqueue = vi.fn(async () => ({ ok: true, status: 200, error: null, queueId: `q${++nextId}` }))
  qs = reactive({
    items: [], paused: false, getPendingCount: () => qs.items.filter((i) => i.status === 'pending').length, isPaused: () => qs.paused,
    getItems: () => qs.items, hasMore: () => false, fetchQueue: vi.fn(async () => qs.items),
  })
  scope = effectScope()
  panel = scope.run(() => createPortfolioTurnPanel({
    router, route, sessionStore: sessions, turnsStore: usePortfolioTurnsStore(), esc, toasts,
    sendMessage: vi.fn(async () => ({ ok: true })), enqueueMessage: (...a) => enqueue(...a), queueStore: qs, openQueuePanel: vi.fn(),
  }))
})
afterEach(() => { scope.stop(); esc.dispose(); vi.useRealTimers() })

const open = async () => { panel.open('s1'); await advance(10) }
const queue = async (text = 'later') => {
  panel.setDraft(text)
  const ok = await panel.sendReply('later')
  const id = `q${nextId}`
  qs.items = [...qs.items, { queue_id: id, status: 'pending' }]
  await flush()
  return { ok, id }
}
const deliver = async (id, opts = {}) => {
  qs.items = qs.items.map((i) => (i.queue_id === id ? { ...i, status: 'sent' } : i))
  latest += 1
  meta[latest] = { trigger: opts.trigger || 'queue', queue_id: opts.queueId ?? id }
  sessions.updateSession('s1', { state: 'active', is_processing: true, latest_message: `x${latest}` })
  await advance(5000)
}

describe('follow the owner queued item (issue #2613)', () => {
  it('busy session: waits with no deadline (minutes), then moves to the turn with the exact queue_id', async () => {
    await open()
    const { ok, id } = await queue()
    expect(ok).toBe(true)
    expect(panel.queuedWaiting.value).toMatchObject({ count: 1, kind: 'idle' })
    await advance(10 * 60 * 1000)
    expect(panel.state.number).toBe(5)
    expect(panel.queuedWaiting.value).not.toBe(null)
    await deliver(id)
    expect(panel.state.number).toBe(6)
    expect(panel.queuedWaiting.value).toBe(null)
  })
  it('stopped session: starting states keep the wait; text kind is "start"', async () => {
    sessions.sessions.set('s1', sess({ state: 'terminated', is_processing: false }))
    await open()
    const { id } = await queue()
    expect(panel.queuedWaiting.value.kind).toBe('start')
    for (const st of ['starting', 'active']) { sessions.updateSession('s1', { state: st }); await advance(3000) }
    expect(panel.queuedWaiting.value).not.toBe(null)
    await deliver(id)
    expect(panel.state.number).toBe(6)
  })
  it('paused queue: kind "paused", follows after the resume', async () => {
    await open()
    qs.paused = true
    const { id } = await queue()
    expect(panel.queuedWaiting.value.kind).toBe('paused')
    await advance(120000)
    expect(panel.state.number).toBe(5)
    qs.paused = false
    expect(panel.queuedWaiting.value.kind).toBe('idle')
    await deliver(id)
    expect(panel.state.number).toBe(6)
  })
  it('cancelled item ends the wait with no move and no toast error', async () => {
    await open()
    const { id } = await queue()
    toasts.push.mockClear()
    qs.items = qs.items.map((i) => (i.queue_id === id ? { ...i, status: 'cancelled' } : i))
    await advance(10)
    expect(panel.queuedWaiting.value).toBe(null)
    latest += 1; meta[latest] = { trigger: 'queue', queue_id: id }
    sessions.updateSession('s1', { latest_message: 'z' }); await advance(5000)
    expect(panel.state.number).toBe(5)
    expect(toasts.push).not.toHaveBeenCalled()
  })
  it('an item missing from the list after it was seen ends the wait', async () => {
    await open()
    await queue()
    qs.items = []
    await advance(10)
    expect(panel.queuedWaiting.value).toBe(null)
  })
  it('foreign producers never match: a scheduled prompt and another queue item start first, then the own item moves the view', async () => {
    await open()
    const { id } = await queue()
    latest += 1; meta[latest] = { trigger: 'schedule', queue_id: 'sched-1' }
    sessions.updateSession('s1', { latest_message: 'a' }); await advance(5000)
    latest += 1; meta[latest] = { trigger: 'queue', queue_id: 'other' }
    sessions.updateSession('s1', { latest_message: 'b' }); await advance(5000)
    expect(panel.state.number).toBe(5)
    expect(panel.state.notice).toBe(7)
    expect(panel.queuedWaiting.value).not.toBe(null)
    await deliver(id)
    expect(panel.state.number).toBe(8)
  })
  it('owner stepped to an older turn: the wait ends, no move', async () => {
    await open()
    const { id } = await queue()
    panel.go(3); await advance(300)
    expect(panel.queuedWaiting.value).toBe(null)
    await deliver(id)
    expect(panel.state.number).toBe(3)
  })
  it('two items: follows the first that starts, clears both, the second only raises the newer-turn signal', async () => {
    await open()
    const a = await queue('a')
    const b = await queue('b')
    expect(panel.queuedWaiting.value.count).toBe(2)
    await deliver(a.id)
    expect(panel.state.number).toBe(6)
    expect(panel.queuedWaiting.value).toBe(null)
    await deliver(b.id)
    expect(panel.state.number).toBe(6)
    expect(panel.state.notice).toBe(7)
  })
  it('panel closed or switched to another session: no wait, no move', async () => {
    await open()
    const { id } = await queue()
    panel.close(); await flush()
    expect(panel.queuedWaiting.value).toBe(null)
    await open()
    expect(panel.queuedWaiting.value).toBe(null)
    await deliver(id)
    expect(panel.state.number).toBe(5) // reopened on the latest turn then: not restored as a follow (newer-turn signal only)
    expect(panel.state.notice).toBe(6)
  })
  it('a turn refresh refetches the queue while items are pending, so the "N queued" chip clears after delivery', async () => {
    await open()
    const { id } = await queue()
    qs.fetchQueue.mockClear()
    await deliver(id)
    expect(qs.fetchQueue).toHaveBeenCalled()
  })
  it('dismiss hides the text but the follow stays', async () => {
    await open()
    const { id } = await queue()
    panel.dismissQueuedWait()
    expect(panel.queuedWaiting.value.dismissed).toBe(true)
    await deliver(id)
    expect(panel.state.number).toBe(6)
  })
  it('without a returned queue id nothing is followed', async () => {
    enqueue.mockResolvedValueOnce({ ok: true, status: 200, error: null })
    await open()
    panel.setDraft('x'); await panel.sendReply('later')
    expect(panel.queuedWaiting.value).toBe(null)
  })
})
