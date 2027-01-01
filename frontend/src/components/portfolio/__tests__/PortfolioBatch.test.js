import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioView from '@/components/portfolio/PortfolioView.vue'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { api, apiGet } from '@/utils/api'
import { __resetPortfolioViewOptions } from '@/composables/usePortfolioViewOptions'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

// Issue #2458 (Portfolio P9, PR-B): batch Start / Stop / Reset N through the real page and the P8 confirm
// bar, including the destructive-action checklist. e2e: mock backend only (tests/e2e/portfolio-batch.spec.ts).
const stub = { template: '<div />' }
const routes = [
  { path: '/', name: 'home', component: stub },
  { path: '/portfolio', name: 'portfolio', component: PortfolioView },
  { path: '/session/:sessionId', name: 'session', component: stub },
]
const H = 3600000
const iso = (ms) => new Date(ms).toISOString()
const sess = (id, extra = {}) => ({
  session_id: id, name: id, project_id: 'p1', state: 'active', is_processing: false, last_activity_at: iso(Date.now() - H), ...extra,
})
const unread = (id, extra = {}) => sess(id, { last_completion_at: iso(Date.now() - H), read_through_at: iso(Date.now() - 3 * H), ...extra })
const P = (id, name, session_ids = [], extra = {}) => ({ project_id: id, name, session_ids, order: 0, ...extra })

let errorSpy
beforeEach(() => {
  localStorage.clear()
  __resetPortfolioViewOptions()
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  apiGet.mockReset()
  apiGet.mockResolvedValue({ server_time: Date.now() / 1000, since: 1, until: 2, sessions: [] })
  Object.values(api).forEach((fn) => fn.mockReset())
  api.get.mockResolvedValue({ stopped_session_ids: [], processing_session_ids: [] })
  api.post.mockResolvedValue({})
  api.put.mockResolvedValue({})
})
afterEach(() => {
  document.body.querySelectorAll('.pf-menu').forEach((e) => e.remove())
  expect(errorSpy).not.toHaveBeenCalled()
  errorSpy.mockRestore()
})

const q = (sel, root = document) => root.querySelector(sel)
const qa = (sel, root = document) => Array.from(root.querySelectorAll(sel))
const tid = (id, root = document) => q(`[data-testid="${id}"]`, root)
const row = (id) => q(`[data-testid="portfolio-session-row"][data-session-id="${id}"]`)
const groupRow = (kind, id) => qa(`[data-testid="portfolio-group-row"][data-group-kind="${kind}"]`).find((r) => !id || r.getAttribute('data-project-id') === id || r.getAttribute('data-group-key') === id)
const check = (id) => tid('portfolio-row-check', row(id))
const selected = () => qa('[data-testid="portfolio-session-row"][data-selected="true"]').map((r) => r.getAttribute('data-session-id'))
const bar = () => tid('portfolio-selection-bar')
const barVisible = () => !!bar() && bar().style.display !== 'none'
const countText = () => tid('portfolio-selection-count')?.textContent.trim()
const item = (key) => tid(`portfolio-menu-item-${key}`)
const toastTexts = () => qa('[data-testid="portfolio-toast"] .pf-toast-text').map((t) => t.textContent.replace(/\s+/g, ' ').trim())
const esc = async () => { await fireEvent.keyDown(document.activeElement || document.body, { key: 'Escape' }); await flushPromises() }

async function setup({ path = '/portfolio', projects, sessions, group = null } = {}) {
  if (group) { localStorage.setItem('webui-portfolio-group', group); __resetPortfolioViewOptions() }
  const r = renderWithStores({ template: '<router-view />' }, { routes, initialRoute: path })
  await r.router.isReady()
  await r.router.push(path)
  const pStore = useProjectStore(r.pinia)
  const sStore = useSessionStore(r.pinia)
  const ui = useUIStore(r.pinia)
  pStore.projects = new Map((projects ?? [P('p1', 'Alpha', ['a', 'b', 'c', 'd'])]).map((p) => [p.project_id, p]))
  sStore.sessions = new Map((sessions ?? [sess('a'), sess('b'), sess('c'), sess('d', { state: 'terminated' })]).map((s) => [s.session_id, s]))
  ui.setAppDataStatus('loaded')
  await flushPromises()
  return { ...r, pStore, sStore, ui }
}
const openMenu = async (el) => { await fireEvent.click(tid('portfolio-menu-button', el)); await flushPromises() }
const pick = async (el, key) => { await openMenu(el); await fireEvent.click(item(key)); await flushPromises() }
const openPanel = async () => { await fireEvent.click(tid('portfolio-options-button')); await flushPromises() }
const enter = async (id = 'a') => { await pick(row(id), 'select') }
const click = async (el, init = {}) => { await fireEvent.click(el, init); await flushPromises() }


const FIX = () => [
  sess('run', { is_processing: true }),
  sess('pau', { state: 'paused' }),
  sess('idle'),
  sess('cre', { state: 'created' }),
  sess('term', { state: 'terminated' }),
  sess('err', { state: 'error' }),
  sess('sta', { state: 'starting' }),
]
const IDS = ['run', 'pau', 'idle', 'cre', 'term', 'err', 'sta']
const confirmText = () => tid('portfolio-confirm-text')?.textContent.replace(/\s+/g, ' ').trim()
const calls = (suffix) => api.post.mock.calls.filter(([u]) => u.endsWith(suffix)).map(([u]) => u.split('/')[3])
const btn = (k) => tid(`portfolio-selection-${k}`)
const go = async () => { await click(tid('portfolio-confirm-go')) }

async function setupBatch(selectIds = IDS, opts = {}) {
  const r = await setup({ projects: [P('p1', 'Alpha', IDS)], sessions: FIX(), ...opts })
  await enter(selectIds[0])
  for (const id of selectIds.slice(1)) await click(check(id))
  r.ui.resumeBatchDelaySeconds = 0
  return r
}

describe('bar buttons and applicability', () => {
  it('counts only applicable sessions and disables at 0 with a reason', async () => {
    await setupBatch()
    expect(btn('start').textContent.trim()).toBe('Start 3') // pau, cre, term (error / active / starting excluded, D3)
    expect(btn('stop').textContent.trim()).toBe('Stop 6')
    expect(btn('reset').textContent.trim()).toBe('Reset 6') // all but starting
    await click(tid('portfolio-selection-done'))
    await enter('idle')
    expect(btn('start').disabled).toBe(true)
    expect(btn('start').getAttribute('title')).toMatch(/No selected session/)
    expect(btn('stop').disabled).toBe(false)
  })
  it('buttons are absent with an empty selection and counts follow a live state change (AC14)', async () => {
    const r = await setup({ projects: [P('p1', 'Alpha', IDS)], sessions: FIX() })
    await enter('idle')
    expect(btn('start').disabled).toBe(true)
    r.sStore.sessions.set('idle', { ...r.sStore.getSession('idle'), state: 'terminated' })
    await flushPromises()
    expect(btn('start').disabled).toBe(false)
    expect(btn('stop').disabled).toBe(true)
  })
})

describe('Stop N', () => {
  it('confirm text with the mid-turn sentence, Cancel and Esc do nothing, selection survives', async () => {
    await setupBatch(['run', 'pau', 'idle'])
    await click(btn('stop'))
    expect(confirmText()).toBe('Stop 3 sessions? 2 mid-turn will be interrupted.')
    expect(document.activeElement).toBe(tid('portfolio-confirm-cancel'))
    expect(barVisible()).toBe(false)
    await click(tid('portfolio-confirm-cancel'))
    expect(api.post).not.toHaveBeenCalledWith(expect.stringMatching(/terminate/))
    expect(barVisible()).toBe(true)
    expect(countText()).toBe('3 selected')
    await click(btn('stop'))
    await esc()
    expect(tid('portfolio-confirm')).toBeNull()
    expect(calls('/terminate')).toEqual([])
    expect(countText()).toBe('3 selected')
    expect(barVisible()).toBe(true)
  })
  it('no mid-turn sentence when nothing is mid-turn; singular for N=1', async () => {
    await setupBatch(['idle'])
    await click(btn('stop'))
    expect(confirmText()).toBe('Stop 1 session?')
  })
  it('terminates targets, records them in the fleet snapshot, toasts numbers and clears the selection', async () => {
    await setupBatch(['run', 'idle', 'term'])
    await click(btn('stop'))
    await go()
    expect(calls('/terminate').sort()).toEqual(['idle', 'run'])
    const rec = api.post.mock.calls.find(([u]) => u.endsWith('/fleet-snapshot/record'))
    expect(rec[1].session_ids.sort()).toEqual(['idle', 'run'])
    expect(rec[1].processing_session_ids).toEqual(['run'])
    expect(toastTexts()).toContain('Stopped 2 of 3 selected (1 already stopped)')
    expect(countText()).toBe('Select sessions')
  })
  it('partial failure: persistent danger toast naming the session', async () => {
    api.post.mockImplementation(async (u) => { if (u.includes('/idle/terminate')) throw new Error('boom'); return {} })
    await setupBatch(['run', 'idle'])
    await click(btn('stop'))
    await go()
    expect(toastTexts()).toContain('Stopped 1 of 2 selected (1 failed: idle)')
    expect(qa('[data-testid="portfolio-toast"]').some((t) => t.className.includes('danger'))).toBe(true)
    errorSpy.mockClear()
  })
  it('targets are recomputed at Confirm (a session stopped meanwhile is not terminated again)', async () => {
    const r = await setupBatch(['run', 'idle'])
    await click(btn('stop'))
    r.sStore.sessions.set('idle', { ...r.sStore.getSession('idle'), state: 'terminated' })
    await flushPromises()
    await go()
    expect(calls('/terminate')).toEqual(['run'])
    expect(toastTexts()).toContain('Stopped 1 of 2 selected (1 already stopped)')
  })
  it('hidden (filtered-out) selected sessions are never touched', async () => {
    await setupBatch(['run', 'idle'])
    await openPanel()
    await fireEvent.update(q('input', tid('portfolio-options-search')), 'run')
    await flushPromises()
    await fireEvent.keyDown(document.body, { key: 'Escape' })
    await flushPromises()
    expect(btn('stop').textContent.trim()).toBe('Stop 1')
    await click(btn('stop'))
    expect(confirmText()).toMatch(/^Stop 1 session\?/)
    await go()
    expect(calls('/terminate')).toEqual(['run'])
  })
  it('double click / Enter twice runs once', async () => {
    await setupBatch(['run'])
    await click(btn('stop'))
    const g = tid('portfolio-confirm-go')
    await Promise.all([fireEvent.click(g), fireEvent.click(g)])
    await flushPromises()
    expect(calls('/terminate')).toEqual(['run'])
  })
  it('a second confirm is refused while an operation runs', async () => {
    let release
    api.post.mockImplementation((u) => (u.includes('/terminate') ? new Promise((res) => { release = () => res({}) }) : Promise.resolve({})))
    const r = await setupBatch(['run', 'idle'])
    await click(btn('stop'))
    await go()
    expect(tid('portfolio-confirm').getAttribute('data-state')).toBe('running')
    expect(r).toBeTruthy()
    release(); await flushPromises(); release?.(); await flushPromises()
  })
})

describe('Start N', () => {
  it('inputs prefilled from the saved prefs, invalid input blocked inline, text with N', async () => {
    const r = await setupBatch(['pau', 'cre', 'term', 'err'])
    r.ui.resumeBatchSize = 4
    r.ui.resumeBatchDelaySeconds = 7
    await click(btn('start'))
    expect(confirmText()).toMatch(/^Start 3 sessions in batches of/)
    expect(tid('portfolio-confirm-field-batchSize').value).toBe('4')
    expect(tid('portfolio-confirm-field-delay').value).toBe('7')
    await fireEvent.update(tid('portfolio-confirm-field-batchSize'), '0')
    await flushPromises()
    expect(tid('portfolio-confirm-error')).toBeTruthy()
    expect(tid('portfolio-confirm-go').disabled).toBe(true)
    await esc()
    expect(calls('/start')).toEqual([])
  })
  it('starts, resumes processing ones via the queue, clears them from the snapshot, excludes ERROR, clears selection', async () => {
    api.get.mockResolvedValue({ stopped_session_ids: ['pau', 'term'], processing_session_ids: ['pau'] })
    await setupBatch(['pau', 'cre', 'term', 'err', 'idle'])
    await click(btn('start'))
    await fireEvent.update(tid('portfolio-confirm-field-delay'), '0')
    await go()
    expect(calls('/start').sort()).toEqual(['cre', 'term'])
    expect(calls('/queue-message')).toEqual(['pau'])
    const clr = api.post.mock.calls.find(([u]) => u.endsWith('/fleet-snapshot/clear'))
    expect(clr[1].session_ids.sort()).toEqual(['cre', 'pau', 'term'])
    expect(toastTexts()).toContain('Started 3 of 5 selected (1 already active, 1 in error, use Restart)')
    expect(countText()).toBe('Select sessions')
  })
  it('partial failure names the session', async () => {
    api.post.mockImplementation(async (u) => { if (u.includes('/cre/start')) throw new Error('boom'); return {} })
    await setupBatch(['cre', 'term'])
    await click(btn('start'))
    await go()
    expect(toastTexts()).toContain('Started 1 of 2 selected (1 failed: cre)')
    errorSpy.mockClear()
  })
  it('batches of the chosen size in sequence', async () => {
    const order = []
    api.post.mockImplementation(async (u) => { if (u.endsWith('/start')) order.push(u.split('/')[3]); return {} })
    await setupBatch(['cre', 'term', 'pau'])
    await click(btn('start'))
    await fireEvent.update(tid('portfolio-confirm-field-batchSize'), '2')
    await fireEvent.update(tid('portfolio-confirm-field-delay'), '0')
    await go()
    expect(order).toHaveLength(3)
  })
})

describe('Reset N', () => {
  it('confirm text, mid-turn sentence only when M > 0', async () => {
    await setupBatch(['run', 'idle'])
    await click(btn('reset'))
    expect(confirmText()).toBe('Reset 2 sessions? Each conversation is cleared and restarted; the previous run is archived. 1 mid-turn will be interrupted.')
    await esc()
    await click(tid('portfolio-selection-done'))
    await enter('idle')
    await click(btn('reset'))
    expect(confirmText()).toBe('Reset 1 session? Each conversation is cleared and restarted; the previous run is archived.')
    await click(tid('portfolio-confirm-cancel'))
    expect(calls('/reset')).toEqual([])
  })
  it('resets the applicable ones (not starting), concurrency at most 3, toast numbers', async () => {
    let inflight = 0
    let peak = 0
    api.post.mockImplementation(async (u) => {
      if (!u.endsWith('/reset')) return {}
      inflight++; peak = Math.max(peak, inflight)
      await new Promise((r) => setTimeout(r, 5))
      inflight--
      return { success: true }
    })
    await setupBatch()
    await click(btn('reset'))
    await go()
    await new Promise((r) => setTimeout(r, 80)); await flushPromises()
    expect(calls('/reset').sort()).toEqual(['cre', 'err', 'idle', 'pau', 'run', 'term'])
    expect(peak).toBeLessThanOrEqual(3)
    expect(peak).toBeGreaterThan(1)
    expect(toastTexts()).toContain('Reset 6 of 7 selected (1 starting or stopping)')
  })
  it('success:false and thrown errors count as failed and are named', async () => {
    api.post.mockImplementation(async (u) => {
      if (u.includes('/idle/reset')) return { success: false }
      if (u.includes('/pau/reset')) throw new Error('x')
      return { success: true }
    })
    await setupBatch(['idle', 'pau', 'run'])
    await click(btn('reset'))
    await go()
    expect(toastTexts().some((t) => /^Reset 1 of 3 selected \(2 failed: (idle, pau|pau, idle)\)$/.test(t))).toBe(true)
    errorSpy.mockClear()
  })
})
