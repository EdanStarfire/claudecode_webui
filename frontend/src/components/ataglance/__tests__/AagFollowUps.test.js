import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import AtAGlanceView from '@/components/ataglance/AtAGlanceView.vue'
import { useSessionStore } from '@/stores/session'
import { useProjectStore } from '@/stores/project'
import { useUIStore } from '@/stores/ui'
import { useFollowUpsStore } from '@/stores/followups'
import { api } from '@/utils/api'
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
  session_id: id, name: `Session ${id}`, state: 'active', project_id: 'p1', is_processing: false,
  finished_turn_count: 1, read_up_to: 1, last_completion_at: '2026-01-01T00:00:00Z', ...extra,
})
let seq = 0
const mkFu = (extra = {}) => ({
  followup_id: `f${++seq}`, session_id: 's1', direction: 'you', who: null, what: 'Review the PR', why: null, due: null, status: 'open',
  source: 'owner', agent_updated: false, revision: 1, created_at: '2026-12-01T10:00:00Z', ...extra,
})

async function setup(followups, sessions = [mkSession('s1')]) {
  api.get.mockResolvedValue({ followups, utc_offset_minutes: -new Date().getTimezoneOffset() })
  const r = renderWithStores({ template: '<AtAGlanceView />', components: { AtAGlanceView } }, { routes, initialRoute: '/at-a-glance' })
  await r.router.isReady()
  await r.router.push('/at-a-glance')
  useProjectStore(r.pinia).projects = new Map([['p1', { project_id: 'p1', name: 'Alpha', session_ids: [] }]])
  useSessionStore(r.pinia).sessions = new Map(sessions.map((s) => [s.session_id, s]))
  useUIStore(r.pinia).setAppDataStatus('loaded')
  await flushPromises()
  return { ...r, fu: useFollowUpsStore(r.pinia) }
}
const sectionOf = (r, kind) => r.getByTestId(`aag-section-${kind}`)
const whats = (el) => [...el.querySelectorAll('[data-testid="aag-fu-what"]')].map((n) => n.textContent)

beforeEach(() => { vi.clearAllMocks(); seq = 0 })

describe('Your next actions / Waiting on others (issue #2636)', () => {
  it('orders by urgency, shows chips, and renders agent text as plain text', async () => {
    const r = await setup([
      mkFu({ what: 'later', due: addDays(today, 3) }),
      mkFu({ what: '<b>overdue</b>', due: addDays(today, -2), source: 'agent', why: '<i>why</i>' }),
      mkFu({ what: 'undated' }),
      mkFu({ what: 'due other', direction: 'others', who: 'Dana', due: today }),
      mkFu({ what: 'not yet', direction: 'others', who: 'Lee', due: addDays(today, 5) }),
    ])
    const next = sectionOf(r, 'next-actions')
    expect(whats(next)).toEqual(['<b>overdue</b>', 'later', 'undated'])
    expect([...next.querySelectorAll('[data-testid="aag-fu-chip"]')].map((n) => n.textContent)).toEqual(['Overdue 2d', 'In 3d', 'No date'])
    expect(next.querySelector('[data-testid="aag-fu-what"] b')).toBeNull()
    expect(next.textContent).toContain('Asked by the agent')
    const waiting = sectionOf(r, 'waiting')
    expect(whats(waiting).slice(0, 1)).toEqual(['due other'])
    expect(waiting.textContent).toContain('Waiting on Dana')
    // later items are behind the disclosure
    expect(waiting.querySelector('[data-testid="aag-disclose"]').textContent).toContain('Not due yet (1)')
    expect(sectionOf(r, 'next-actions').querySelector('[data-testid="aag-count"]').textContent).toBe('3')
  })

  it('Mark done sends the reason and expected revision; Snooze offers only dated items', async () => {
    const dated = mkFu({ what: 'dated', due: addDays(today, 1), revision: 4 })
    const undated = mkFu({ what: 'undated' })
    const r = await setup([dated, undated])
    const rows = sectionOf(r, 'next-actions').querySelectorAll('[data-testid="aag-row"]')
    expect(rows[0].querySelector('[data-testid="aag-fu-snooze"]')).toBeTruthy()
    expect(rows[1].querySelector('[data-testid="aag-fu-snooze"]')).toBeNull()
    api.post.mockResolvedValue({ success: true, followup: { ...dated, status: 'done', revision: 5 } })
    await fireEvent.click(rows[0].querySelector('[data-testid="aag-fu-respond"]'))
    expect(rows[0].textContent).toContain('Nothing is sent to the session')
    await fireEvent.update(rows[0].querySelector('[data-testid="aag-fu-reason"]'), 'shipped')
    await fireEvent.click(rows[0].querySelector('[data-testid="aag-fu-submit"]'))
    await flushPromises()
    expect(api.post).toHaveBeenCalledWith('/api/sessions/s1/followups/f1/done', { reason: 'shipped', expected_revision: 4 })
    expect(whats(sectionOf(r, 'next-actions'))).toEqual(['undated'])
  })

  it('Snooze Tomorrow posts the date after today', async () => {
    const it1 = mkFu({ due: addDays(today, 2) })
    const r = await setup([it1])
    await fireEvent.click(r.getByTestId('aag-fu-snooze'))
    api.post.mockResolvedValue({ success: true, followup: { ...it1, status: 'snoozed', due: addDays(today, 1), revision: 2 } })
    await fireEvent.click(r.getByTestId('aag-fu-snooze-tomorrow'))
    await flushPromises()
    expect(api.post).toHaveBeenCalledWith('/api/sessions/s1/followups/f1/snooze', { until: addDays(today, 1), expected_revision: 1 })
    expect(r.getByTestId('aag-disclosure-snoozed').textContent).toContain('Snoozed (1)')
  })

  it('a revision conflict shows the current state, tells the user and keeps the typed text', async () => {
    const it1 = mkFu({ what: 'old text' })
    const r = await setup([it1])
    await fireEvent.click(r.getByTestId('aag-fu-ignore'))
    await fireEvent.update(r.getByTestId('aag-fu-reason'), 'my reason')
    const err = Object.assign(new Error('x'), { status: 409, data: { detail: { code: 'revision_conflict', message: 'changed', current: { ...it1, what: 'agent text', revision: 2, agent_updated: true } } } })
    api.post.mockRejectedValue(err)
    await fireEvent.click(r.getByTestId('aag-fu-submit'))
    await flushPromises()
    expect(r.getByTestId('aag-fu-what').textContent).toBe('agent text')
    expect(r.getByTestId('aag-fu-note').textContent).toContain('changed elsewhere')
    expect(r.getByTestId('aag-fu-reason').value).toBe('my reason')
  })

  it('a failed action keeps the row and the text, and Esc closes the form before anything else', async () => {
    const r = await setup([mkFu()])
    await fireEvent.click(r.getByTestId('aag-fu-respond'))
    await fireEvent.update(r.getByTestId('aag-fu-reason'), 'typed')
    api.post.mockRejectedValue(new Error('offline'))
    await fireEvent.click(r.getByTestId('aag-fu-submit'))
    await flushPromises()
    expect(r.getByTestId('aag-fu-error').textContent).toContain('offline')
    expect(r.getByTestId('aag-fu-reason').value).toBe('typed')
    await fireEvent.keyDown(document, { key: 'Escape' })
    expect(r.queryByTestId('aag-fu-editor-done')).toBeNull()
    expect(r.getAllByTestId('aag-fu-what')).toHaveLength(1)
  })

  it('live events add, update and remove items; items of unknown sessions never show', async () => {
    const r = await setup([mkFu({ what: 'one' })])
    r.fu.upsert(mkFu({ what: 'agent added', source: 'agent' }))
    r.fu.upsert(mkFu({ what: 'ghost', session_id: 'gone' }))
    await flushPromises()
    expect(whats(sectionOf(r, 'next-actions'))).toEqual(['one', 'agent added'])
    r.fu.upsert({ ...mkFu(), followup_id: 'f1', what: 'one', status: 'done', revision: 3 })
    await flushPromises()
    expect(whats(sectionOf(r, 'next-actions'))).toEqual(['agent added'])
  })
})

describe('Follow up form on Unread rows', () => {
  const unread = () => mkSession('u1', { finished_turn_count: 2 })

  it('validates, creates, then marks read; a mark-read failure retry does not create twice', async () => {
    const r = await setup([], [unread()])
    await fireEvent.click(r.getByTestId('aag-follow-up'))
    await fireEvent.click(r.getByTestId('aag-fu-dir-others'))
    await fireEvent.update(r.getByTestId('aag-fu-what-input'), 'check the migration')
    await fireEvent.click(r.getByTestId('aag-fu-create-submit'))
    expect(r.getAllByTestId('aag-fu-field-error').length).toBe(2) // who and date
    expect(api.post).not.toHaveBeenCalled()
    await fireEvent.update(r.getByTestId('aag-fu-who-input'), 'Dana')
    await fireEvent.click(r.getByTestId('aag-fu-due-tomorrow'))
    const created = mkFu({ session_id: 'u1', direction: 'others', who: 'Dana', what: 'check the migration', due: addDays(today, 1) })
    api.post.mockImplementation(async (url) => {
      if (url.endsWith('/followups')) return { success: true, followup: created }
      throw new Error('mark failed')
    })
    await fireEvent.click(r.getByTestId('aag-fu-create-submit'))
    await flushPromises()
    expect(api.post).toHaveBeenCalledWith('/api/sessions/u1/followups', { what: 'check the migration', direction: 'others', due: addDays(today, 1), who: 'Dana' })
    expect(r.getByTestId('aag-fu-error').textContent).toContain('could not be marked read')
    const creates = () => api.post.mock.calls.filter(([u]) => u.endsWith('/followups')).length
    expect(creates()).toBe(1)
    api.post.mockImplementation(async () => ({ success: true }))
    await fireEvent.click(r.getByTestId('aag-fu-create-submit'))
    await flushPromises()
    expect(creates()).toBe(1)
    expect(r.queryByTestId('aag-fu-create-form')).toBeNull()
  })

  it('a failed creation keeps the form and leaves the session unread', async () => {
    const r = await setup([], [unread()])
    await fireEvent.click(r.getByTestId('aag-follow-up'))
    await fireEvent.update(r.getByTestId('aag-fu-what-input'), 'x')
    api.post.mockRejectedValue(new Error('down'))
    await fireEvent.click(r.getByTestId('aag-fu-create-submit'))
    await flushPromises()
    expect(r.getByTestId('aag-fu-error').textContent).toContain('down')
    expect(r.getByTestId('aag-fu-what-input').value).toBe('x')
    expect(api.post).toHaveBeenCalledTimes(1)
  })
})
