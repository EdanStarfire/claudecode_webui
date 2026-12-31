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
    expect(rows[0].textContent).toContain('nothing is sent to the session')
    await fireEvent.update(rows[0].querySelector('[data-testid="aag-fu-reply-text"]'), 'shipped')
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
    expect(r.getByTestId('aag-snoozed').textContent).toContain('Snoozed (1)')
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
    await fireEvent.update(r.getByTestId('aag-fu-reply-text'), 'typed')
    api.post.mockRejectedValue(new Error('offline'))
    await fireEvent.click(r.getByTestId('aag-fu-submit'))
    await flushPromises()
    expect(r.getByTestId('aag-fu-error').textContent).toContain('offline')
    expect(r.getByTestId('aag-fu-reply-text').value).toBe('typed')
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

describe('Reply to a follow-up (issue #2637)', () => {
  const refusal = (code, message, extra = {}) => Object.assign(new Error(message), { status: 409, data: { detail: { code, message, ...extra } } })
  const open = async (r) => fireEvent.click(r.getByTestId('aag-fu-respond'))

  it('offers three outcomes; Send reply posts the text and the revision and leaves a queued row', async () => {
    const it1 = mkFu({ what: 'Review the PR', revision: 3 })
    const r = await setup([it1], [mkSession('s1', { is_processing: true })])
    await open(r)
    // issue #2691: the form does not repeat the text; the row above shows it, and the field is described for screen readers
    expect(r.getByTestId('aag-fu-what').textContent).toBe('Review the PR')
    expect(r.getByTestId('aag-fu-editor-done').textContent).not.toMatch(/Reply to .* about:/)
    expect(r.getByTestId('aag-fu-editor-done').querySelectorAll('.aag-fu-hint')).toHaveLength(1) // only the caption
    expect(r.getByTestId('aag-fu-reply-target').className).toContain('visually-hidden')
    const describedBy = r.getByTestId('aag-fu-reply-text').getAttribute('aria-describedby').split(' ')
    expect(describedBy).toContain(r.getByTestId('aag-fu-reply-target').id)
    expect(r.getByTestId('aag-fu-delivery').textContent).toContain('working')
    await fireEvent.click(r.getByTestId('aag-fu-send-reply'))
    expect(r.getByTestId('aag-fu-field-error').textContent).toContain('Write the reply first') // text is required
    expect(api.post).not.toHaveBeenCalled()
    await fireEvent.update(r.getByTestId('aag-fu-reply-text'), 'Dana confirmed EU-only')
    api.post.mockResolvedValue({ success: true, followup: { ...it1, status: 'replied', revision: 4, reply: { state: 'queued', queue_id: 'q' } } })
    await fireEvent.click(r.getByTestId('aag-fu-send-reply'))
    await flushPromises()
    expect(api.post).toHaveBeenCalledWith('/api/sessions/s1/followups/f1/reply', { text: 'Dana confirmed EU-only', mark_done: false, send_anyway: false, expected_revision: 3 })
    expect(r.getByTestId('aag-fu-reply-state').textContent).toBe('Reply queued')
    expect(r.getByTestId('aag-row').className).toContain('aag-fu-replied')
    expect(r.queryByTestId('aag-fu-snooze')).toBeNull() // other actions return when the item is open again
    expect(r.getByTestId('aag-fu-respond').getAttribute('title')).toBe('Mark done')
  })

  it('has ONE text box: required for the two reply buttons, an optional reason for Mark done (nothing sent)', async () => {
    const it1 = mkFu({ revision: 2 })
    const r = await setup([it1])
    await open(r)
    expect(r.getAllByRole('textbox')).toHaveLength(1)
    expect(r.getByLabelText('Your reply or reason')).toBeTruthy()
    expect(r.getByTestId('aag-fu-caption').textContent).toContain('nothing is sent to the session')
    await fireEvent.focusIn(r.getByTestId('aag-fu-submit'))
    expect(r.getByTestId('aag-fu-caption').textContent).toContain('nothing is sent to the session')
    await fireEvent.click(r.getByTestId('aag-fu-reply-done'))
    expect(r.getByTestId('aag-fu-field-error')).toBeTruthy() // empty text: required for the reply buttons
    api.post.mockResolvedValue({ success: true, followup: { ...it1, status: 'done', revision: 3 } })
    await fireEvent.click(r.getByTestId('aag-fu-submit')) // Mark done without text: allowed
    await flushPromises()
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(api.post).toHaveBeenCalledWith('/api/sessions/s1/followups/f1/done', { reason: undefined, expected_revision: 2 })
  })

  it('Reply and mark done sends mark_done and the row leaves', async () => {
    const it1 = mkFu({})
    const r = await setup([it1])
    await open(r)
    await fireEvent.update(r.getByTestId('aag-fu-reply-text'), 'approved')
    api.post.mockResolvedValue({ success: true, followup: { ...it1, status: 'done', revision: 2 } })
    await fireEvent.click(r.getByTestId('aag-fu-reply-done'))
    await flushPromises()
    expect(api.post.mock.calls[0][1]).toMatchObject({ text: 'approved', mark_done: true })
    expect(r.queryByTestId('aag-fu-what')).toBeNull()
  })

  it('a delivered reply says it is waiting for the agent; a paused queue says so', async () => {
    const r = await setup([mkFu({ status: 'replied', reply: { state: 'queued' } }), mkFu({ status: 'replied', reply: { state: 'delivered' } })], [mkSession('s1', { queue_paused: true })])
    const states = r.getAllByTestId('aag-fu-reply-state').map((n) => n.textContent)
    expect(states).toEqual(['Reply queued; the session queue is paused', 'Reply delivered, waiting for the agent'])
  })

  it('a session in error cannot receive: Restart is offered and nothing can be sent', async () => {
    const r = await setup([mkFu()], [mkSession('s1', { state: 'error' })])
    await open(r)
    expect(r.getByTestId('aag-fu-delivery').textContent).toContain('cannot receive')
    expect(r.getByTestId('aag-fu-send-reply').disabled).toBe(true)
    expect(r.getByTestId('aag-fu-reply-done').disabled).toBe(true)
    expect(r.getByTestId('aag-fu-restart')).toBeTruthy()
    expect(r.getByTestId('aag-fu-submit').disabled).toBe(false) // Mark done stays available
  })

  it('warns when the session was started before the follow-up tools existed', async () => {
    api.get.mockResolvedValue({ followups: [mkFu()], utc_offset_minutes: -new Date().getTimezoneOffset(), no_tools_sessions: ['s1'] })
    const r = await setup([mkFu()])
    r.fu.noToolsSessions = new Set(['s1'])
    await open(r)
    expect(r.getByTestId('aag-fu-no-tools').textContent).toContain('cannot update or close the item')
  })

  it('an item closed elsewhere meanwhile: says so and offers Send anyway; text is kept', async () => {
    const it1 = mkFu()
    const r = await setup([it1])
    await open(r)
    await fireEvent.update(r.getByTestId('aag-fu-reply-text'), 'late answer')
    api.post.mockRejectedValue(refusal('closed', 'This follow-up is already done, closed by owner.'))
    await fireEvent.click(r.getByTestId('aag-fu-send-reply'))
    await flushPromises()
    expect(r.getByTestId('aag-fu-closed-notice').textContent).toContain('already done')
    expect(r.getByTestId('aag-fu-reply-text').value).toBe('late answer')
    api.post.mockResolvedValue({ success: true, followup: { ...it1, status: 'done', reply: { state: 'queued' } } })
    await fireEvent.click(r.getByTestId('aag-fu-send-anyway'))
    await flushPromises()
    expect(api.post).toHaveBeenLastCalledWith('/api/sessions/s1/followups/f1/reply', { text: 'late answer', mark_done: false, send_anyway: true })
  })

  it('an item that leaves the list while the reply is typed keeps its composer', async () => {
    const it1 = mkFu({ what: 'vanishing' })
    const r = await setup([it1])
    await open(r)
    await fireEvent.update(r.getByTestId('aag-fu-reply-text'), 'do not lose me')
    r.fu.upsert({ ...it1, status: 'done', revision: 2 })
    await flushPromises()
    expect(r.getByTestId('aag-fu-gone')).toBeTruthy()
    expect(r.getByTestId('aag-fu-what').textContent).toBe('vanishing') // the row with its text stays above the form
    expect(r.getByTestId('aag-fu-reply-text').value).toBe('do not lose me')
    expect(r.getByTestId('aag-fu-send-anyway')).toBeTruthy()
  })

  it('a returned reply shows the reason and its text is back in the composer', async () => {
    const it1 = mkFu({ undelivered_reply: { text: 'first try', reason: 'The reply was cancelled before it was delivered.', mark_done: false } })
    const r = await setup([it1])
    expect(r.getByTestId('aag-fu-undelivered-reason').textContent).toContain('cancelled')
    await open(r)
    expect(r.getByTestId('aag-fu-reply-text').value).toBe('first try')
  })

  it('a reply+done that never arrived is listed, with Send again and Dismiss', async () => {
    const it1 = mkFu({ status: 'done', undelivered_reply: { text: 'approved', reason: 'boom', mark_done: true } })
    const r = await setup([it1])
    expect(r.getByTestId('aag-fu-undelivered-text').textContent).toBe('approved')
    api.post.mockResolvedValue({ success: true, followup: { ...it1, undelivered_reply: null, reply: { state: 'queued' } } })
    await fireEvent.click(r.getByTestId('aag-fu-resend'))
    await flushPromises()
    expect(api.post).toHaveBeenCalledWith('/api/sessions/s1/followups/f1/reply', { text: 'approved', send_anyway: true })
    expect(r.queryByTestId('aag-fu-undelivered')).toBeNull()
  })
})

describe('Agent update note (issue #2667)', () => {
  it('shows the latest note as plain text with its age, only on items that have one', async () => {
    const at = new Date(Date.now() - 3 * 3600 * 1000).toISOString()
    const r = await setup([
      mkFu({ what: 'with note', agent_updated: true, agent_note: { text: '<b>vendor</b> answers Friday', at } }),
      mkFu({ what: 'snoozed', status: 'snoozed', due: addDays(today, 2), agent_note: { text: 'moved', at } }),
      mkFu({ what: 'never updated', agent_note: null }),
      mkFu({ what: 'ignored', status: 'ignored', agent_updated: true, agent_note: { text: 'still needed', at } }),
    ])
    const notes = [...r.container.querySelectorAll('[data-testid="aag-fu-agent-note"]')]
    expect(notes.map((n) => n.textContent.trim())).toEqual(expect.arrayContaining([
      'Updated by agent: <b>vendor</b> answers Friday · 3h ago',
      'Updated by agent: moved · 3h ago',
    ]))
    expect(notes.every((n) => !n.querySelector('b'))).toBe(true)
    const rows = [...r.container.querySelectorAll('[data-testid="aag-fu-what"]')]
    const never = rows.find((n) => n.textContent === 'never updated').closest('.aag-row')
    expect(never.querySelector('[data-testid="aag-fu-agent-note"]')).toBeNull()
  })
})

describe('Open in turn panel and the shared icon set (issue #2666)', () => {
  it('every follow-up row has the Open action and uses the shared icon buttons', async () => {
    const r = await setup([
      mkFu({ what: 'open one', due: addDays(today, 3) }),
      mkFu({ what: 'waiting one', direction: 'others', who: 'Dana', due: today }),
      mkFu({ what: 'replied one', status: 'replied', reply: { state: 'queued' } }),
      mkFu({ what: 'snoozed one', status: 'snoozed', due: addDays(today, 4) }),
    ])
    await flushPromises()
    const rows = r.getAllByTestId('aag-row')
    expect(rows).toHaveLength(4)
    for (const row of rows) {
      const open = row.querySelector('[data-testid="aag-open"]')
      expect(open.getAttribute('aria-label')).toMatch(/^Open in turn panel: /)
      expect(open.getAttribute('title')).toBe('Open in turn panel')
      expect(open.hasAttribute('data-aag-open')).toBe(true)
      expect(row.querySelectorAll('.aag-ib')).toHaveLength(0)
      row.querySelectorAll('.aag-row-actions button, .aag-row-actions a').forEach((b) => {
        if (b.querySelector('svg')) expect(b.classList.contains('pf-icb')).toBe(true)
      })
    }
    const respond = rows[0].querySelector('[data-testid="aag-fu-respond"]')
    expect(respond.getAttribute('aria-label')).toBe('Respond to: open one')
    expect(respond.getAttribute('title')).toBe('Respond')
    expect(rows[0].querySelector('[data-testid="aag-fu-snooze"]').getAttribute('title')).toBe('Snooze')
    expect(rows[0].querySelector('[data-testid="aag-fu-ignore"]').getAttribute('title')).toBe('Ignore')
  })
})

describe('Edit a follow-up in place (issue #2703)', () => {
  const nextSection = (r) => sectionOf(r, 'next-actions')
  const patchOk = (item) => api.patch.mockResolvedValue({ success: true, changed: true, followup: item })

  it('is offered on open and snoozed items only, not while a reply is pending, with a tooltip and accessible name', async () => {
    const r = await setup([
      mkFu({ what: 'open one' }),
      mkFu({ what: 'snoozed one', status: 'snoozed', due: addDays(today, 3) }),
      mkFu({ what: 'replied one', status: 'replied', reply: { state: 'queued' } }),
      mkFu({ what: 'pending reply', reply: { state: 'queued' } }),
      mkFu({ what: 'ignored one', status: 'ignored', agent_updated: true }),
    ])
    const buttons = r.getAllByTestId('aag-fu-edit')
    expect(buttons).toHaveLength(2)
    expect(buttons[0].getAttribute('aria-label')).toBe('Edit: open one')
    expect(buttons[0].getAttribute('title')).toBe('Edit')
  })

  it('moves a next action with a past date to the top (overdue), without sending anything to the session', async () => {
    const a = mkFu({ what: 'A', due: addDays(today, 2) })
    const b = mkFu({ what: 'B', due: addDays(today, 5) })
    const r = await setup([a, b])
    await fireEvent.click(r.getAllByTestId('aag-fu-edit')[1])
    await fireEvent.update(r.getByTestId('aag-fu-due-input'), addDays(today, -1))
    patchOk({ ...b, due: addDays(today, -1), revision: 2 })
    await fireEvent.click(r.getByTestId('aag-fu-edit-submit'))
    await flushPromises()
    expect(api.patch).toHaveBeenCalledWith(`/api/sessions/s1/followups/${b.followup_id}`, { due: addDays(today, -1), expected_revision: 1 })
    expect(api.post).not.toHaveBeenCalled()
    expect(whats(nextSection(r))).toEqual(['B', 'A'])
    expect(r.queryByTestId('aag-fu-editor-edit')).toBeNull()
  })

  it('changes to Waiting on someone: requires who and a date at the field, keeps text, then moves to Not due yet', async () => {
    const a = mkFu({ what: 'A' })
    const r = await setup([a])
    await fireEvent.click(r.getByTestId('aag-fu-edit'))
    expect(r.getByTestId('aag-fu-what-input').value).toBe('A')
    await fireEvent.click(r.getByTestId('aag-fu-dir-others'))
    await fireEvent.update(r.getByTestId('aag-fu-what-input'), 'A changed')
    await fireEvent.click(r.getByTestId('aag-fu-edit-submit'))
    expect(r.getAllByTestId('aag-fu-field-error')).toHaveLength(2)
    expect(api.patch).not.toHaveBeenCalled()
    expect(r.getByTestId('aag-fu-what-input').value).toBe('A changed')
    await fireEvent.update(r.getByTestId('aag-fu-who-input'), 'Dana')
    await fireEvent.update(r.getByTestId('aag-fu-due-input'), addDays(today, 7))
    patchOk({ ...a, what: 'A changed', direction: 'others', who: 'Dana', due: addDays(today, 7), revision: 2 })
    await fireEvent.click(r.getByTestId('aag-fu-edit-submit'))
    await flushPromises()
    expect(api.patch.mock.calls[0][1]).toEqual({ what: 'A changed', direction: 'others', who: 'Dana', due: addDays(today, 7), expected_revision: 1 })
    expect(whats(nextSection(r))).toEqual([])
    expect(whats(sectionOf(r, 'waiting'))).toContain('A changed')
  })

  it('clears why; saving without a change sends nothing; Escape and Cancel close without saving', async () => {
    const a = mkFu({ what: 'A', why: 'because' })
    const r = await setup([a])
    await fireEvent.click(r.getByTestId('aag-fu-edit'))
    await fireEvent.click(r.getByTestId('aag-fu-edit-submit'))
    await flushPromises()
    expect(api.patch).not.toHaveBeenCalled()
    expect(r.queryByTestId('aag-fu-editor-edit')).toBeNull()
    await fireEvent.click(r.getByTestId('aag-fu-edit'))
    await fireEvent.update(r.getByTestId('aag-fu-why-input'), '')
    patchOk({ ...a, why: null, revision: 2 })
    await fireEvent.click(r.getByTestId('aag-fu-edit-submit'))
    await flushPromises()
    expect(api.patch.mock.calls[0][1]).toEqual({ why: null, expected_revision: 1 })
    await fireEvent.click(r.getByTestId('aag-fu-edit'))
    await fireEvent.keyDown(document, { key: 'Escape' })
    expect(r.queryByTestId('aag-fu-editor-edit')).toBeNull()
    await fireEvent.click(r.getByTestId('aag-fu-edit'))
    await fireEvent.click(r.getByTestId('aag-fu-cancel'))
    expect(r.queryByTestId('aag-fu-editor-edit')).toBeNull()
  })

  it('a snoozed item needs a date after today and says that clearing the date returns it to open', async () => {
    const s = mkFu({ what: 'S', status: 'snoozed', due: addDays(today, 3) })
    const r = await setup([s])
    await fireEvent.click(r.getByTestId('aag-fu-edit'))
    await fireEvent.update(r.getByTestId('aag-fu-due-input'), today)
    await fireEvent.click(r.getByTestId('aag-fu-edit-submit'))
    expect(r.getByTestId('aag-fu-field-error').textContent).toContain('after today')
    expect(api.patch).not.toHaveBeenCalled()
    await fireEvent.click(r.getByTestId('aag-fu-due-clear'))
    expect(r.getByTestId('aag-fu-edit-clears-snooze')).toBeTruthy()
    patchOk({ ...s, due: null, status: 'open', revision: 2 })
    await fireEvent.click(r.getByTestId('aag-fu-edit-submit'))
    await flushPromises()
    expect(api.patch.mock.calls[0][1]).toEqual({ due: null, expected_revision: 1 })
    expect(whats(nextSection(r))).toEqual(['S'])
  })

  it('an agent change while the form is open is reported, the text is kept and nothing is overwritten', async () => {
    const a = mkFu({ what: 'A' })
    const r = await setup([a])
    await fireEvent.click(r.getByTestId('aag-fu-edit'))
    await fireEvent.update(r.getByTestId('aag-fu-what-input'), 'my text')
    r.fu.upsert({ ...a, what: 'agent text', revision: 2, agent_updated: true })
    await flushPromises()
    expect(r.getByTestId('aag-fu-edit-stale')).toBeTruthy()
    expect(r.getByTestId('aag-fu-what-input').value).toBe('my text')
    await fireEvent.click(r.getByTestId('aag-fu-edit-submit'))
    await flushPromises()
    expect(api.patch).not.toHaveBeenCalled()
    expect(r.getByTestId('aag-fu-error').textContent).toContain('changed elsewhere')
    expect(r.getByTestId('aag-fu-what-input').value).toBe('my text')
  })

  it('a server revision conflict keeps the form and text and takes the current item', async () => {
    const a = mkFu({ what: 'A' })
    const r = await setup([a])
    await fireEvent.click(r.getByTestId('aag-fu-edit'))
    await fireEvent.update(r.getByTestId('aag-fu-what-input'), 'my text')
    api.patch.mockRejectedValue(Object.assign(new Error('x'), { status: 409, data: { detail: { code: 'revision_conflict', message: 'changed', current: { ...a, what: 'agent text', revision: 2 } } } }))
    await fireEvent.click(r.getByTestId('aag-fu-edit-submit'))
    await flushPromises()
    expect(r.getByTestId('aag-fu-error').textContent).toContain('changed elsewhere')
    expect(r.getByTestId('aag-fu-what-input').value).toBe('my text')
    expect(whats(nextSection(r))).toEqual(['agent text'])
  })

  it('an item the agent closes while the form is open stays closed; the form says so and keeps the text', async () => {
    const a = mkFu({ what: 'A' })
    const r = await setup([a])
    await fireEvent.click(r.getByTestId('aag-fu-edit'))
    await fireEvent.update(r.getByTestId('aag-fu-what-input'), 'my text')
    r.fu.upsert({ ...a, status: 'done', closed_by: 'agent', revision: 2 })
    await flushPromises()
    expect(r.getByTestId('aag-fu-edit-gone')).toBeTruthy()
    expect(r.getByTestId('aag-fu-what-input').value).toBe('my text')
    expect(r.getByTestId('aag-fu-edit-submit').disabled).toBe(true)
    expect(r.fu.items.has(a.followup_id)).toBe(false)
    await fireEvent.click(r.getByTestId('aag-fu-cancel'))
    expect(r.queryByTestId('aag-fu-editor-edit')).toBeNull()
  })

  it('a live update does not close the form or clear typed text; one form per row', async () => {
    const a = mkFu({ what: 'A' })
    const r = await setup([a])
    await fireEvent.click(r.getByTestId('aag-fu-edit'))
    await fireEvent.update(r.getByTestId('aag-fu-what-input'), 'typing')
    r.fu.upsert({ ...a, revision: 1, agent_updated: false })
    await flushPromises()
    expect(r.getByTestId('aag-fu-what-input').value).toBe('typing')
    await fireEvent.click(r.getByTestId('aag-fu-ignore'))
    expect(r.queryByTestId('aag-fu-editor-edit')).toBeNull()
  })
})
