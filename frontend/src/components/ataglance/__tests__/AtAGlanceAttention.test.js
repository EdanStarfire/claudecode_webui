import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import AtAGlanceView from '@/components/ataglance/AtAGlanceView.vue'
import { useSessionStore } from '@/stores/session'
import { useProjectStore } from '@/stores/project'
import { useUIStore } from '@/stores/ui'
import { useAtAGlanceStore } from '@/stores/atAGlance'
import { apiGet, api } from '@/utils/api'
import { buildBlockingCards, promptKindLabel, unreadHeadlineText } from '@/utils/atAGlance'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

const stub = { template: '<div />' }
const routes = [
  { path: '/', name: 'home', component: stub },
  { path: '/at-a-glance', name: 'at-a-glance', component: AtAGlanceView },
]
const mk = (id, extra = {}) => ({
  session_id: id, name: id, state: 'active', project_id: 'p1', is_processing: false,
  finished_turn_count: 1, read_up_to: 1, last_completion_at: '2026-01-01T00:00:00Z', ...extra,
})
const prompt = (id, at, extra = {}) => ({ request_id: id, kind: 'permission', tool: 'Bash', summary: `Wants to run Bash: ${id}`, raised_at: at, ...extra })
const att = (id, extra = {}) => ({ session_id: id, project_id: 'p1', state: 'paused', prompts: [], error: null, unread: null, ...extra })

async function setup(sessions, attention) {
  apiGet.mockImplementation(async () => {
    if (attention instanceof Error) throw attention
    return { sessions: attention }
  })
  const r = renderWithStores({ template: '<AtAGlanceView />', components: { AtAGlanceView } }, { routes, initialRoute: '/at-a-glance' })
  await r.router.isReady()
  await r.router.push('/at-a-glance')
  useProjectStore(r.pinia).projects = new Map([['p1', { project_id: 'p1', name: 'Alpha', session_ids: [] }]])
  useSessionStore(r.pinia).sessions = new Map(sessions.map((s) => [s.session_id, s]))
  useUIStore(r.pinia).setAppDataStatus('loaded')
  await flushPromises()
  return { ...r, store: useAtAGlanceStore(r.pinia), ss: useSessionStore(r.pinia) }
}

beforeEach(() => { vi.clearAllMocks(); api.post.mockResolvedValue({ success: true }) })

describe('Blocking cards and headlines, pure (issue #2633)', () => {
  it('labels kinds', () => {
    expect(promptKindLabel({ kind: 'permission', tool: 'Bash' })).toBe('Permission · Bash')
    expect(promptKindLabel({ kind: 'question', tool: 'AskUserQuestion' })).toBe('Question')
    expect(promptKindLabel({ kind: 'relay', tool: 'send' })).toBe('Slack · send')
  })

  it('one card per prompt oldest first, then errors oldest first with unknown times last', () => {
    const blocking = [
      { id: 'e2', kind: 'error', errorText: '', sinceMs: 1 }, { id: 'e1', kind: 'error', errorText: 'x', sinceMs: 2 },
      { id: 'a', kind: 'prompt', sinceMs: 5 }, { id: 'b', kind: 'prompt', sinceMs: 6 },
    ]
    const map = new Map([
      ['a', att('a', { prompts: [prompt('a1', '2026-01-01T03:00:00Z'), prompt('a2', '2026-01-01T01:00:00Z')] })],
      ['b', att('b', { prompts: [prompt('b1', '2026-01-01T02:00:00Z')] })],
      ['e1', att('e1', { error: { message: 'm', at: '2026-01-01T00:00:00Z', at_known: true, resume_at: null } })],
      ['e2', att('e2', { error: { message: 'late', at: null, at_known: false, resume_at: null } })],
    ])
    const cards = buildBlockingCards(blocking, map)
    expect(cards.map((c) => c.key)).toEqual(['a:a2', 'b:b1', 'a:a1', 'e1:e', 'e2:e'])
    expect(cards[4].text).toBe('late')
    expect(cards[4].atMs).toBeNull()
  })

  it('a paused session without details is one plain card timed by its state', () => {
    const cards = buildBlockingCards([{ id: 'a', kind: 'prompt', sinceMs: 5 }], new Map())
    expect(cards).toHaveLength(1)
    expect(cards[0]).toMatchObject({ detailed: false, atMs: 5 })
  })

  it('headline text falls back to neutral lines', () => {
    expect(unreadHeadlineText({ unread: { headline: { text: 'Done' } } }, 'loaded')).toBe('Done')
    expect(unreadHeadlineText({ unread: { headline: null, headline_missing: true } }, 'loaded')).toBe('Summary not available yet')
    expect(unreadHeadlineText(undefined, 'failed')).toBe('Details unavailable')
    expect(unreadHeadlineText(undefined, 'loaded')).toBe('Summary not available yet')
  })
})

describe('At a Glance page with attention data (issue #2633)', () => {
  it('shows prompt cards with kind, summary and waiting time; the card opens the waiting turn', async () => {
    const t = new Date(Date.now() - 2 * 3600 * 1000).toISOString()
    const { getAllByTestId, getByTestId, getByText } = await setup(
      [mk('s1', { state: 'paused' })],
      [att('s1', { prompts: [prompt('r1', t), prompt('r2', new Date().toISOString(), { kind: 'question', summary: '<b>Which?</b>' })] })]
    )
    expect(getAllByTestId('aag-row')).toHaveLength(2)
    expect(getByTestId('aag-section-blocking').querySelector('[data-testid="aag-count"]').textContent).toBe('1')
    expect(getAllByTestId('aag-kind').map((e) => e.textContent)).toEqual(['Permission · Bash', 'Question'])
    expect(getAllByTestId('aag-wait')[0].textContent).toBe('Waiting 2h')
    expect(getByText('<b>Which?</b>').querySelector('b')).toBeNull()
    expect(getAllByTestId('aag-row')[0].querySelectorAll('button').length).toBe(1)
  })

  it('a live event adds, removes and updates cards without a request', async () => {
    const { getAllByTestId, queryAllByTestId, store } = await setup([mk('s1', { state: 'paused' })], [att('s1', { prompts: [prompt('r1', new Date().toISOString())] })])
    expect(apiGet).toHaveBeenCalledTimes(1)
    store.applyAttention({ session_id: 's1', attention: att('s1', { prompts: [prompt('r1', new Date().toISOString()), prompt('r2', new Date().toISOString())] }) })
    await flushPromises()
    expect(getAllByTestId('aag-kind')).toHaveLength(2)
    store.applyAttention({ session_id: 's1', attention: null })
    await flushPromises()
    expect(queryAllByTestId('aag-kind')).toHaveLength(0)
    expect(apiGet).toHaveBeenCalledTimes(1)
  })

  it('error card: text, time since, planned resume, Restart and Open', async () => {
    const resume = new Date(Date.now() + 3600 * 1000).toISOString()
    const { getByTestId } = await setup(
      [mk('e', { state: 'error', error_message: '' })],
      [att('e', { state: 'error', error: { message: 'boom', at: new Date(Date.now() - 90 * 60000).toISOString(), at_known: true, resume_at: resume } })]
    )
    expect(getByTestId('aag-error-text').textContent).toBe('boom')
    expect(getByTestId('aag-wait').textContent).toBe('1h ago')
    expect(getByTestId('aag-resume').textContent).toMatch(/^Resumes /)
    expect(getByTestId('aag-restart')).toBeTruthy()
    expect(getByTestId('aag-open')).toBeTruthy()
  })

  it('Unread rows show the headline, or a neutral line while it is missing', async () => {
    const { getAllByTestId } = await setup(
      [mk('a', { finished_turn_count: 2 }), mk('b', { finished_turn_count: 2, last_completion_at: '2025-12-01T00:00:00Z' })],
      [att('a', { state: 'idle', unread: { headline: { text: 'Fixed the <i>bug</i>', rule: 'x' }, headline_missing: false } }), att('b', { state: 'idle', unread: { headline: null, headline_missing: true } })]
    )
    const lines = getAllByTestId('aag-headline')
    expect(lines.map((l) => l.textContent)).toEqual(['Fixed the <i>bug</i>', 'Summary not available yet'])
    expect(lines[0].querySelector('i')).toBeNull()
  })

  it('Unread rows show a summary headline as plain text with the auto-generated mark; the follow-up starts with it (issue #2732)', async () => {
    const markup = '**bold** <b>x</b> [link](http://example.test)'
    const { getAllByTestId, getByTestId, queryAllByTestId } = await setup(
      [mk('a', { finished_turn_count: 2 }), mk('b', { finished_turn_count: 2, last_completion_at: '2025-12-01T00:00:00Z' })],
      [att('a', { state: 'idle', unread: { headline: { text: 'First sentence of the report.', rule: 'sentence' }, summary: { text: markup }, headline_missing: false } }),
        att('b', { state: 'idle', unread: { headline: { text: 'Second report.', rule: 'sentence' }, summary: null, headline_missing: false } })]
    )
    const lines = getAllByTestId('aag-headline')
    expect(lines[0].textContent).toContain(markup)
    expect(lines[0].querySelector('b, a, strong')).toBeNull()
    expect(lines[0].querySelectorAll('[data-testid="auto-generated-mark"]')).toHaveLength(1)
    const mark = lines[0].querySelector('[data-testid="auto-generated-mark"]')
    expect(mark.getAttribute('aria-label')).toBe('Auto-generated summary. Rule-based headline: First sentence of the report.')
    expect(mark.classList.contains('agm-icon')).toBe(true) // issue #2747: icon only
    expect(lines[0].querySelector('.aag-hl-text').textContent).toBe(markup)
    expect(lines[1].textContent).toBe('Second report.')
    expect(queryAllByTestId('auto-generated-mark')).toHaveLength(1)
    await fireEvent.click(getAllByTestId('aag-follow-up')[0])
    expect(getByTestId('aag-fu-what-input').value).toBe(markup)
  })

  it('a failed attention request keeps the lists, says so and retries', async () => {
    const { getAllByTestId, getAllByText, store } = await setup([mk('s1', { state: 'paused' }), mk('u', { finished_turn_count: 2 })], new Error('down'))
    expect(getAllByTestId('aag-row')).toHaveLength(2)
    expect(getAllByTestId('aag-attention-failed')).toHaveLength(2)
    expect(getAllByText('Details unavailable')).toHaveLength(1)
    apiGet.mockResolvedValue({ sessions: [] })
    await fireEvent.click(getAllByTestId('aag-attention-retry')[0])
    await flushPromises()
    expect(store.attentionStatus).toBe('loaded')
  })

  it('an event during the load wins over the older response', async () => {
    const { store } = await setup([mk('s1', { state: 'paused' })], [att('s1', { prompts: [prompt('old', new Date().toISOString())] })])
    let release
    apiGet.mockImplementation(() => new Promise((res) => { release = () => res({ sessions: [att('s1', { prompts: [prompt('old', new Date().toISOString())] })] }) }))
    const loading = store.loadAttention()
    store.applyAttention({ session_id: 's1', attention: null })
    release()
    await loading
    expect(store.attention.has('s1')).toBe(false)
  })

  it('reloads after the app data was reloaded (reconnect)', async () => {
    const { pinia } = await setup([], [])
    const ui = useUIStore(pinia)
    ui.setAppDataStatus('loading')
    await flushPromises()
    ui.setAppDataStatus('loaded')
    await flushPromises()
    expect(apiGet).toHaveBeenCalledTimes(2)
  })
})
