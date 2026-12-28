import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { nextTick, reactive, effectScope } from 'vue'
import { setActivePinia, createPinia } from 'pinia'

const apiGet = vi.fn()
vi.mock('@/utils/api', async (orig) => ({ ...(await orig()), apiGet: (...a) => apiGet(...a), api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() } }))
import { useSessionStore } from '@/stores/session'
import { usePortfolioTurnsStore } from '@/stores/portfolioTurns'
import { createPortfolioTurnPanel } from '../usePortfolioTurnPanel'
import { createPortfolioEsc } from '../usePortfolioEsc'
import { turnNotes } from '@/utils/portfolioTurns'

// Issue 2599: the open request stays on the turn that raised it; the later turn only points at it.
const perm = (id) => ({ kind: 'permission', request_id: id, tool: 'Bash', input: { command: 'ls' }, suggestions: [], answerable: true })
const base = (n, extra = {}) => ({ number: n, message_id: `m${n}`, status: 'done', started_at: n * 10, ended_at: n * 10 + 5, headline: { text: `t${n}` }, pending_prompts: [], ...extra })
let waitingTurn // number of the turn that owns the open request, or null once answered
const turnOf = (n) => {
  if (waitingTurn === null) return base(n, n === 1 ? { status: 'continued', continued_in: 2 } : { status: 'running', ended_at: null })
  if (n === 1) return base(1, { status: 'waiting_on_you', ended_at: null, pending_prompts: [perm('a')], pending_kinds: ['permission'] })
  return base(n, { status: 'waiting_on_you', ended_at: null, waiting_on_turn: 1, headline: { text: 'Waiting on you in turn 1', rule: 'waiting_elsewhere' } })
}
function serve() {
  apiGet.mockImplementation(async (url, { params }) => {
    const page = { history_id: 'h', total_turns: 3, latest_turn: 3, waiting_on_turn: waitingTurn, has_more_before: false, next_before: null }
    if (params.view === 'headlines') return { ...page, turns: [turnOf(3), base(2, { status: 'continued', continued_in: 3 }), turnOf(1)] }
    const n = params.before ? params.before - 1 : 3
    return { ...page, turns: [n === 2 ? base(2, { status: 'continued', continued_in: 3 }) : turnOf(n)] }
  })
}
const flush = async () => { for (let i = 0; i < 10; i++) { await Promise.resolve(); await nextTick() } }
let panel, sessions, sender, scope, route, router

beforeEach(async () => {
  setActivePinia(createPinia()); apiGet.mockReset(); waitingTurn = 1; serve()
  sessions = useSessionStore()
  sessions.sessions.set('s1', { session_id: 's1', name: 'One', state: 'paused', is_processing: false })
  route = reactive({ name: 'portfolio', query: {} })
  router = { push: vi.fn(async (l) => { route.query = l.query || {} }), replace: vi.fn(async (l) => { route.query = l.query || {} }), back: vi.fn() }
  sender = { answerPermission: vi.fn(async () => ({ ok: true, status: 200, error: null })) }
  scope = effectScope()
  panel = scope.run(() => createPortfolioTurnPanel({ router, route, sessionStore: sessions, turnsStore: usePortfolioTurnsStore(), esc: createPortfolioEsc({ isDialogOpen: () => false }), toasts: { push: vi.fn() }, pollingStore: sender, replyEnv: () => ({ connected: true, backendBlocking: false }) }))
  panel.open('s1'); await flush()
})
afterEach(() => scope.stop())

describe('a request left open when a later turn started (issue 2599)', () => {
  it('the latest turn points at the waiting turn, does not own the prompt and keeps the reply bar with both actions', () => {
    expect(panel.state.number).toBe(3)
    expect(panel.waitingOn.value).toBe(1)
    expect(panel.pointsElsewhere.value).toBe(true)
    expect(panel.ownsPrompt.value).toBe(false)
    expect(panel.shownPrompts.value).toEqual([])
    expect(panel.replyVisible.value).toBe(true)
    expect(panel.reply.value).toMatchObject({ enabled: true, immediate: true, delayed: true })
    expect(panel.reply.value.note).toContain('Waiting on a request')
    expect(turnNotes(panel.turn.value, null, () => null, panel.waitingOn.value)[0]).toMatchObject({ key: 'waiting', text: 'Waiting on you in turn 1', target: 1 })
  })
  it('the since list counts one waiting prompt, on turn 1 (the later turn is not a second one)', () => {
    expect(panel.since.value.waitingNumbers).toEqual([1])
    expect(panel.since.value.waitingCount).toBe(1)
  })
  it('the pointer link goes to the turn, which shows the prompt answerable; answering reaches the endpoint', async () => {
    panel.goToWaiting(); await vi.waitFor(() => expect(panel.turn.value?.number).toBe(1))
    expect(panel.state.number).toBe(1)
    expect(panel.ownsPrompt.value).toBe(true)
    expect(panel.replyVisible.value).toBe(false)
    expect(panel.shownPrompts.value.map((p) => p.requestId)).toEqual(['a'])
    expect(await panel.answer(panel.shownPrompts.value[0], { decision: 'allow' })).toBe('ok')
    expect(sender.answerPermission).toHaveBeenCalledWith('s1', 'a', { decision: 'allow' })
  })
  it('reload (open on ?turn=1) shows the same result', async () => {
    panel.close(); await flush()
    panel.open('s1', { turn: 1 }); await vi.waitFor(() => expect(panel.turn.value?.number).toBe(1))
    expect(panel.state.number).toBe(1)
    expect(panel.shownPrompts.value.map((p) => p.requestId)).toEqual(['a'])
  })
  it("open with turn 'waiting' lands on the turn that owns the request, else on the latest (issue #2633)", async () => {
    panel.close(); await flush()
    panel.open('s1', { turn: 'waiting' }); await vi.waitFor(() => expect(panel.turn.value?.number).toBe(1))
    expect(panel.state.number).toBe(1)
    expect(panel.ownsPrompt.value).toBe(true)
    panel.close(); await flush()
    waitingTurn = null
    panel.open('s1', { turn: 'waiting' }); await flush()
    expect(panel.state.number).toBe(3)
  })
  it('once the request is resolved the pointer, prompt and waiting state clear', async () => {
    panel.goToWaiting(); await vi.waitFor(() => expect(panel.turn.value?.number).toBe(1))
    waitingTurn = null
    sessions.updateSession('s1', { state: 'active', is_processing: true }) // the live refresh follows the session record
    await vi.waitFor(() => expect(panel.turn.value?.status).toBe('continued'), { timeout: 5000 })
    expect(panel.waitingOn.value).toBe(null)
    expect(panel.turn.value.status).not.toBe('waiting_on_you')
    expect(panel.shownPrompts.value).toEqual([])
  })
  it('a stale request (answerable false) never shows controls', async () => {
    const t1 = turnOf(1)
    t1.pending_prompts[0].answerable = false
    apiGet.mockImplementation(async (url, { params }) => ({ history_id: 'h', total_turns: 3, latest_turn: 3, waiting_on_turn: 1, has_more_before: false, next_before: null, turns: params.view === 'headlines' ? [turnOf(3), base(2), t1] : [params.before === 2 ? t1 : turnOf(3)] }))
    panel.goToWaiting(); await vi.waitFor(() => expect(panel.turn.value?.number).toBe(1))
    expect(await panel.answer(panel.shownPrompts.value[0], { decision: 'allow' })).toBe('blocked')
    expect(sender.answerPermission).not.toHaveBeenCalled()
  })
})
