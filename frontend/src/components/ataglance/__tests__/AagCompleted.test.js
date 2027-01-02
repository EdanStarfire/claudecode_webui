import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import AtAGlanceView from '@/components/ataglance/AtAGlanceView.vue'
import { useSessionStore } from '@/stores/session'
import { useProjectStore } from '@/stores/project'
import { useUIStore } from '@/stores/ui'
import { useFollowUpsStore } from '@/stores/followups'
import { useAtAGlanceStore } from '@/stores/atAGlance'
import { api, apiGet } from '@/utils/api'
import { addDays, serverToday } from '@/utils/followups'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

const routes = [
  { path: '/', name: 'home', component: { template: '<div />' } },
  { path: '/at-a-glance', name: 'at-a-glance', component: AtAGlanceView },
]
const today = serverToday(Date.now(), -new Date().getTimezoneOffset())
const mkSession = (id, extra = {}) => ({
  session_id: id, name: `Session ${id}`, state: 'active', project_id: 'p1', is_processing: false, run_number: 2,
  finished_turn_count: 1, read_up_to: 1, last_completion_at: '2026-01-01T00:00:00Z', ...extra,
})
let seq = 0
const mkFu = (extra = {}) => ({
  followup_id: `f${++seq}`, session_id: 's1', direction: 'you', who: null, what: 'Review the PR', why: null, due: null, status: 'open',
  source: 'owner', agent_updated: false, revision: 1, created_at: '2026-12-01T10:00:00Z', closed_how: null, closed_after_reply: false,
  last_reply: null, ...extra,
})
const mkClosed = (extra = {}) => mkFu({
  status: 'done', closed_by: 'owner', closed_how: 'owner', close_reason: null, sent_to_session: false,
  closed_at: new Date(Date.now() - 3600000).toISOString(), session_name: 'Session s1', project_name: 'Alpha', ...extra,
})

async function setup({ open = [], closed = [], sessions = [mkSession('s1')], attention = [] } = {}) {
  apiGet.mockImplementation(async (url) => (url === '/api/attention' ? { schema_version: 1, sessions: attention } : {}))
  api.get.mockImplementation(async (url) => {
    if (url.startsWith('/api/followups/closed')) return { followups: closed, total: closed.length, days: 3, keep_days: 3 }
    if (url.startsWith('/api/followups')) return { followups: open, utc_offset_minutes: -new Date().getTimezoneOffset() }
    if (url.includes('/history')) return { history: [] }
    return {}
  })
  const r = renderWithStores({ template: '<AtAGlanceView />', components: { AtAGlanceView } }, { routes, initialRoute: '/at-a-glance' })
  await r.router.isReady()
  await r.router.push('/at-a-glance')
  useProjectStore(r.pinia).projects = new Map([['p1', { project_id: 'p1', name: 'Alpha', session_ids: [] }]])
  useSessionStore(r.pinia).sessions = new Map(sessions.map((s) => [s.session_id, s]))
  useAtAGlanceStore(r.pinia).attention = new Map(attention.map((a) => [a.session_id, a]))
  useUIStore(r.pinia).setAppDataStatus('loaded')
  await flushPromises()
  return { ...r, fu: useFollowUpsStore(r.pinia) }
}
const completed = (r) => r.getByTestId('aag-section-completed')

beforeEach(() => { vi.clearAllMocks(); seq = 0 })

describe('Completed section (issue #2673)', () => {
  it('lists each close kind newest first, five shown and Show N more', async () => {
    const t = (m) => new Date(Date.now() - m * 60000).toISOString()
    const closed = [
      mkClosed({ what: 'a', closed_at: t(10), closed_how: 'reply', closed_by: 'owner' }),
      mkClosed({ what: 'b', closed_at: t(20), closed_how: 'agent', closed_by: 'agent', closed_after_reply: true, close_reason: 'Done in PR 4' }),
      mkClosed({ what: 'c', closed_at: t(30), closed_how: 'agent', closed_by: 'agent' }),
      mkClosed({ what: 'd', closed_at: t(40) }),
      mkClosed({ what: 'e', closed_at: t(50), status: 'ignored' }),
      mkClosed({ what: 'f', closed_at: t(60) }),
      mkClosed({ what: 'g', closed_at: t(70) }),
    ]
    const r = await setup({ closed: [closed[3], closed[0], closed[6], closed[1], closed[2], closed[4], closed[5]] })
    const section = completed(r)
    expect([...section.querySelectorAll('[data-testid="aag-done-what"]')].map((n) => n.textContent)).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect([...section.querySelectorAll('[data-testid="aag-done-how"]')].map((n) => n.textContent)).toEqual([
      'You replied and closed it', 'Agent acted on your reply and closed it', 'Agent closed it', 'You closed it', 'You ignored it',
    ])
    expect(section.textContent).toContain('Reason, from the agent: Done in PR 4')
    await fireEvent.click(r.getByTestId('aag-completed-more'))
    expect(section.querySelectorAll('[data-testid="aag-done-what"]')).toHaveLength(7)
  })

  it('a live close moves the item here at once and Reopen brings it back', async () => {
    const it1 = mkFu({ what: 'live' })
    const r = await setup({ open: [it1] })
    expect(r.queryAllByTestId('aag-done-what')).toHaveLength(0)
    r.fu.upsert({ ...it1, status: 'done', closed_by: 'agent', closed_how: 'agent', closed_at: new Date().toISOString(), revision: 2 })
    await flushPromises()
    expect(r.getAllByTestId('aag-done-what').map((n) => n.textContent)).toEqual(['live'])
    expect(r.getByTestId('aag-section-next-actions').textContent).not.toContain('live')
    api.post.mockResolvedValue({ success: true, followup: { ...it1, status: 'open', revision: 3 } })
    await fireEvent.click(r.getByTestId('aag-done-reopen'))
    await flushPromises()
    expect(api.post).toHaveBeenCalledWith('/api/sessions/s1/followups/f1/reopen', expect.any(Object))
    expect(r.queryAllByTestId('aag-done-what')).toHaveLength(0)
    expect(r.getByTestId('aag-section-next-actions').textContent).toContain('live')
  })

  it('History expands in place and says an owner close was not sent to the session', async () => {
    const closed = mkClosed({ what: 'h', close_reason: 'my reason', sent_to_session: false })
    const r = await setup({ closed: [closed] })
    api.get.mockImplementation(async () => ({ history: [
      { at: closed.closed_at, actor: 'owner', from: 'open', to: 'done', reason: 'my reason', turn: 3, run: 2 },
    ] }))
    await fireEvent.click(r.getByTestId('aag-done-history-toggle'))
    await flushPromises()
    expect(r.getByTestId('aag-done-history').textContent).toContain('You closed it')
    expect(r.getByTestId('aag-done-not-sent').textContent).toContain('Not sent to the session')
  })

  it('Open in turn panel goes to the latest turn with an action; deleted sessions have no Open or Reopen', async () => {
    const closed = mkClosed({ what: 'o' })
    const gone = mkClosed({ what: 'gone', session_id: 'dead', session_deleted: true })
    const r = await setup({ closed: [closed, gone] })
    expect(r.getAllByTestId('aag-done-reopen')).toHaveLength(1)
    expect(r.getAllByTestId('aag-open')).toHaveLength(1)
  })

  it('the keep period is saved to the setting and the list reloaded for it', async () => {
    const r = await setup({ closed: [mkClosed()] })
    api.put.mockResolvedValue({})
    await fireEvent.update(r.getByTestId('aag-keep-days'), '7')
    await flushPromises()
    expect(api.put).toHaveBeenCalledWith('/api/config', { followups: { completed_keep_days: 7 } })
    expect(api.get).toHaveBeenCalledWith('/api/followups/closed?limit=200&days=7')
  })

  it('an ignored item the agent updated is listed once, in its own list', async () => {
    const both = mkFu({ what: 'dup', status: 'ignored', agent_updated: true, closed_how: 'owner', closed_at: new Date().toISOString() })
    const r = await setup({ open: [both], closed: [{ ...both, sent_to_session: false }] })
    expect(r.queryAllByTestId('aag-done-what')).toHaveLength(0)
  })
})

describe('Snoozed items (issue #2673)', () => {
  it('stay visible with the return date and Bring back now', async () => {
    const s = mkFu({ what: 'later', status: 'snoozed', due: addDays(today, 3) })
    const r = await setup({ open: [s] })
    const block = r.getByTestId('aag-snoozed')
    expect(block.textContent).toContain('later')
    expect(r.getByTestId('aag-fu-snoozed-until').textContent).toContain('returns')
    api.post.mockResolvedValue({ success: true, followup: { ...s, status: 'open', revision: 2 } })
    await fireEvent.click(r.getByText('Bring back now'))
    await flushPromises()
    expect(api.post).toHaveBeenCalledWith('/api/sessions/s1/followups/f1/reopen', expect.any(Object))
  })
})

describe('Reply tag on Unread (issue #2673)', () => {
  const attention = (turn, trigger) => [{ session_id: 's1', unread: { finished_turns: turn, headline: { text: 'Finished the work' }, latest_turn: turn, trigger } }]
  const unreadSession = mkSession('s1', { finished_turn_count: 4, read_up_to: 3 })
  const cases = [
    ['agent_done', 'The agent closed it'],
    ['agent_update', 'The agent updated it (still open)'],
    ['no_update', 'No update to it'],
  ]
  for (const [outcome, text] of cases) {
    it(`shows "${outcome}" as "${text}"`, async () => {
      const item = mkFu({ what: 'Ship it', last_reply: { reply_id: 'r1', turn: 4, run: 2, mark_done: false, outcome } })
      const r = await setup({ open: [item], sessions: [unreadSession], attention: attention(4, 'followup_reply') })
      expect(api.get.mock.calls.some(([u]) => u.includes('/turns'))).toBe(false)
      expect(r.getByTestId('aag-reply-tag').textContent).toContain('Answers your reply to “Ship it”')
      expect(r.getByTestId('aag-reply-result').textContent).toContain(text)
    })
  }
  it('no tag when the latest turn was not started by the reply', async () => {
    const item = mkFu({ last_reply: { reply_id: 'r1', turn: 4, run: 2, mark_done: false, outcome: 'no_update' } })
    const r = await setup({ open: [item], sessions: [unreadSession], attention: attention(5, 'user') })
    expect(r.queryByTestId('aag-reply-tag')).toBeNull()
  })
  it('cold load makes the same requests with 0 and with 100 reply-tagged Unread sessions', async () => {
    const run = async (n) => {
      vi.clearAllMocks()
      const ids = Array.from({ length: n }, (_, i) => `r${i}`)
      const sessions = ids.map((id) => mkSession(id, { finished_turn_count: 4, read_up_to: 3 }))
      const open = ids.map((id) => mkFu({ session_id: id, last_reply: { reply_id: `rp${id}`, turn: 4, run: 2, mark_done: false, outcome: 'no_update' } }))
      const att = ids.map((id) => ({ session_id: id, unread: { finished_turns: 4, headline: { text: 'x' }, latest_turn: 4, trigger: 'followup_reply' } }))
      const r = await setup({ open, sessions, attention: att })
      expect(r.queryAllByTestId('aag-reply-tag')).toHaveLength(n)
      return [...api.get.mock.calls, ...apiGet.mock.calls].map(([u]) => u).sort()
    }
    const zero = await run(0)
    const many = await run(100)
    expect(many.some((u) => u.includes('/turns'))).toBe(false)
    expect(many).toEqual(zero)
  })
})

describe('Completed section collapsed (issue #2698)', () => {
  const fold = (r) => r.getByTestId('aag-fold')
  const body = (r) => completed(r).querySelector('.aag-section-body')
  const hiddenNow = (el) => el.style.display === 'none'

  it('starts collapsed with title and count only; the toggle opens and closes it and announces the state', async () => {
    const r = await setup({ closed: [mkClosed({ what: 'a' }), mkClosed({ what: 'b' }), mkClosed({ what: 'c' })] })
    expect(fold(r).getAttribute('aria-expanded')).toBe('false')
    expect(fold(r).getAttribute('aria-controls')).toBe(body(r).id)
    expect(completed(r).querySelector('[data-testid="aag-count"]').textContent).toBe('3')
    expect(hiddenNow(body(r))).toBe(true)
    expect(hiddenNow(completed(r).querySelector('.aag-section-actions'))).toBe(true)
    await fireEvent.click(fold(r))
    expect(fold(r).getAttribute('aria-expanded')).toBe('true')
    expect(hiddenNow(body(r))).toBe(false)
    await fireEvent.click(fold(r))
    expect(hiddenNow(body(r))).toBe(true)
  })

  it('an empty section stays visible with count 0 and its empty text once opened', async () => {
    const r = await setup({ closed: [] })
    expect(completed(r).querySelector('[data-testid="aag-count"]').textContent).toBe('0')
    await fireEvent.click(fold(r))
    expect(completed(r).querySelector('[data-testid="aag-empty"]').textContent).toContain('Nothing was completed recently.')
  })

  it('the count follows a live close without opening the section; an opened section stays open', async () => {
    const r = await setup({ open: [mkFu({ followup_id: 'live', what: 'Live item' })], closed: [mkClosed({ what: 'a' })] })
    expect(completed(r).querySelector('[data-testid="aag-count"]').textContent).toBe('1')
    r.fu.upsert(mkClosed({ followup_id: 'live', what: 'Live item' }))
    await flushPromises()
    expect(completed(r).querySelector('[data-testid="aag-count"]').textContent).toBe('2')
    expect(fold(r).getAttribute('aria-expanded')).toBe('false')
    await fireEvent.click(fold(r))
    r.fu.upsert(mkClosed({ followup_id: 'live2', what: 'Second live' }))
    await flushPromises()
    expect(fold(r).getAttribute('aria-expanded')).toBe('true')
    expect(completed(r).textContent).toContain('Second live')
  })

  it('a failed load shows a note instead of a count; Retry is inside the opened section', async () => {
    const r = await setup({ closed: [] })
    r.fu.closedStatus = 'failed'
    await flushPromises()
    expect(completed(r).querySelector('[data-testid="aag-count"]')).toBeNull()
    expect(completed(r).querySelector('[data-testid="aag-fold-note"]').textContent).toBe('Could not be loaded')
    await fireEvent.click(fold(r))
    expect(completed(r).querySelector('[data-testid="aag-fold-note"]')).toBeNull()
    expect(hiddenNow(body(r))).toBe(false)
    expect(completed(r).querySelector('[data-testid="aag-failed"]')).not.toBeNull()
  })

  it('DOM order is Blocking, Your next actions, Unread, Waiting, Schedule health, Completed with one column', async () => {
    // jsdom >= 27 implements matchMedia (innerWidth 1024 matches the two-column query): force the narrow layout
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }))
    const r = await setup({})
    const kinds = [...r.container.querySelectorAll('[data-testid^="aag-section-"]')].map((n) => n.getAttribute('data-testid').slice(12))
    expect(kinds).toEqual(['blocking', 'next-actions', 'unread', 'waiting', 'schedule-health', 'completed'])
  })
})
