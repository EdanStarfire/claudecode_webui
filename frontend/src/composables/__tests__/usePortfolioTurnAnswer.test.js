import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { nextTick, reactive, effectScope } from 'vue'
import { setActivePinia, createPinia } from 'pinia'

const apiGet = vi.fn()
vi.mock('@/utils/api', async (orig) => ({ ...(await orig()), apiGet: (...a) => apiGet(...a), api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() } }))
import { useSessionStore } from '@/stores/session'
import { usePortfolioTurnsStore } from '@/stores/portfolioTurns'
import { createPortfolioTurnPanel } from '../usePortfolioTurnPanel'
import { createPortfolioEsc } from '../usePortfolioEsc'

// Issue #2461 (P12): the answer() controller guards, with a stub sender (no network at all).
const perm = (id, over = {}) => ({ kind: 'permission', request_id: id, tool: 'Bash', input: { command: 'ls' }, suggestions: [], answerable: true, ...over })
let pending, status
const T = (n, extra = {}) => ({ number: n, message_id: `m${n}`, status: 'done', started_at: n * 10, ended_at: n * 10 + 5, headline: { text: `t${n}` }, pending_prompts: [], ...extra })
function serve() {
  apiGet.mockImplementation(async (url, { params }) => {
    const mk = (n) => (n === 2 ? T(2, { status, pending_prompts: pending, ended_at: null }) : T(n))
    const base = { history_id: 'h', total_turns: 2, latest_turn: 2, has_more_before: false, next_before: null }
    if (params.view === 'headlines') return { ...base, turns: [mk(2), mk(1)] }
    const n = (params.before ?? 3) - 1
    return { ...base, turns: [mk(n)] }
  })
}
const flush = async () => { for (let i = 0; i < 8; i++) { await Promise.resolve(); await nextTick() } }
let panel, sessions, sender, scope, router, route

function make() {
  route = reactive({ name: 'portfolio', query: {} })
  router = { push: vi.fn(async (l) => { route.query = l.query || {} }), replace: vi.fn(async (l) => { route.query = l.query || {} }), back: vi.fn(() => { route.query = {} }) }
  sender = { answerPermission: vi.fn(async () => ({ ok: true, status: 200, error: null })) }
  scope = effectScope()
  panel = scope.run(() => createPortfolioTurnPanel({ router, route, sessionStore: sessions, turnsStore: usePortfolioTurnsStore(), esc: createPortfolioEsc({ isDialogOpen: () => false }), toasts: { push: vi.fn() }, pollingStore: sender }))
}
const model = (id) => panel.shownPrompts.value.find((p) => p.requestId === id)
beforeEach(async () => {
  setActivePinia(createPinia()); apiGet.mockReset(); status = 'waiting_on_you'; pending = [perm('a'), perm('b')]; serve()
  sessions = useSessionStore()
  sessions.sessions.set('s1', { session_id: 's1', name: 'One', state: 'paused', is_processing: false })
  make(); panel.open('s1'); await flush()
})
afterEach(() => scope.stop())

describe('answer() guards', () => {
  it('sends the given body for the first prompt only', async () => {
    expect(await panel.answer(model('b'), { decision: 'allow' })).toBe('blocked')
    expect(sender.answerPermission).not.toHaveBeenCalled()
    expect(panel.answers.b.phase).toBe('gone')
    expect(await panel.answer(model('a'), { decision: 'allow' })).not.toBe('blocked')
    expect(sender.answerPermission).toHaveBeenCalledWith('s1', 'a', { decision: 'allow' })
  })
  it('live recheck: a session that left paused after render sends nothing', async () => {
    sessions.updateSession('s1', { state: 'active' })
    expect(await panel.answer(model('a'), { decision: 'allow' })).toBe('blocked')
    expect(sender.answerPermission).not.toHaveBeenCalled()
  })
  it('live recheck: answerable false sends nothing', async () => {
    pending = [perm('a', { answerable: false })]
    const turnsStore = usePortfolioTurnsStore()
    await turnsStore.refresh('s1'); await flush()
    expect(await panel.answer(model('a'), { decision: 'allow' })).toBe('blocked')
    expect(sender.answerPermission).not.toHaveBeenCalled()
  })
  it('live recheck: a turn that stopped waiting sends nothing', async () => {
    const m = model('a')
    status = 'running'; pending = []
    await usePortfolioTurnsStore().refresh('s1'); await flush()
    expect(await panel.answer(m, { decision: 'allow' })).toBe('blocked')
    expect(sender.answerPermission).not.toHaveBeenCalled()
  })
  it('single flight per request id: the lock is taken before the first await', async () => {
    let release
    sender.answerPermission.mockImplementation(() => new Promise((r) => { release = r }))
    const first = panel.answer(model('a'), { decision: 'allow' })
    const second = await panel.answer(model('a'), { decision: 'deny' })
    expect(second).toBe('busy')
    expect(sender.answerPermission).toHaveBeenCalledTimes(1)
    release({ ok: true, status: 200 }); await first
  })
  it('a missing request id or session is blocked', async () => {
    expect(await panel.answer({ requestId: null }, {})).toBe('blocked')
    expect(await panel.answer(undefined, {})).toBe('blocked')
  })
  it('drafts persist per request id until it is answered', async () => {
    panel.draftFor('a').note = 'keep'
    expect(panel.draftFor('a').note).toBe('keep')
    pending = [perm('b')]
    await panel.answer(model('a'), { decision: 'deny' })
    expect(panel.draftFor('a').note).toBe('')
  })
})
