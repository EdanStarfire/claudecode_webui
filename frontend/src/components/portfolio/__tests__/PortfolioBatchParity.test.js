import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { cleanup, fireEvent, screen } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioView from '@/components/portfolio/PortfolioView.vue'
import ProjectOverview from '@/components/project/ProjectOverview.vue'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { api, apiGet } from '@/utils/api'
import { makeProject, makeSession } from '@/test-utils/factories'
import { __resetPortfolioViewOptions } from '@/composables/usePortfolioViewOptions'
import { RESUME_MESSAGE } from '@/utils/fleetEngine'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

// Issue #2458 (Portfolio P9, PR-B): Stop N / Start N on the Portfolio give the same results and fleet-snapshot
// effects as the overview's Stop Selected / Start Selected on the SAME fixture (mixed running, stopped,
// error). The one named difference: Start never targets ERROR sessions (D3, backend STARTABLE_STATES).
const IDS = ['run', 'pau', 'idle', 'cre', 'term', 'err', 'sta']
const STATES = { run: 'active', pau: 'paused', idle: 'active', cre: 'created', term: 'terminated', err: 'error', sta: 'starting' }
const fixture = () => IDS.map((id) => makeSession({ session_id: id, name: id, project_id: 'p1', state: STATES[id], is_processing: id === 'run' }))
const flush = () => new Promise((r) => setTimeout(r, 0))
const routes = [
  { path: '/', name: 'home', component: { template: '<div />' } },
  { path: '/portfolio', name: 'portfolio', component: PortfolioView },
  { path: '/project/:projectId', name: 'project', component: ProjectOverview, props: true },
  { path: '/session/:sessionId', name: 'session', component: { template: '<div />' } },
]

let backend
beforeEach(() => {
  localStorage.clear()
  __resetPortfolioViewOptions()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  Object.values(api).forEach((fn) => fn.mockReset())
  apiGet.mockReset()
  apiGet.mockResolvedValue({ server_time: Date.now() / 1000, since: 1, until: 2, sessions: [] })
  backend = { stopped: new Set(['pau', 'term']), processing: new Set(['pau']) }
  api.get.mockImplementation(async (url) => {
    if (url.includes('/fleet-snapshot')) return { stopped_session_ids: [...backend.stopped], processing_session_ids: [...backend.processing] }
    return { id: 'root', name: 'User', children: [] }
  })
  api.post.mockImplementation(async (url, body) => {
    if (url.endsWith('/fleet-snapshot/record')) {
      body.session_ids.forEach((id) => backend.stopped.add(id))
      body.processing_session_ids.forEach((id) => backend.processing.add(id))
    } else if (url.endsWith('/fleet-snapshot/clear')) {
      body.session_ids.forEach((id) => { backend.stopped.delete(id); backend.processing.delete(id) })
    }
    return {}
  })
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

const sessionOf = (url) => url.split('/')[3]
// what one surface sent to the backend, normalised for comparison
function sent() {
  const posts = api.post.mock.calls
  const of = (suffix) => posts.filter(([u]) => u.endsWith(suffix)).map(([u]) => sessionOf(u)).sort()
  const rec = posts.find(([u]) => u.endsWith('/fleet-snapshot/record'))?.[1]
  const clr = posts.find(([u]) => u.endsWith('/fleet-snapshot/clear'))?.[1]
  const queued = posts.filter(([u]) => u.endsWith('/queue-message'))
  return {
    terminate: of('/terminate'), start: of('/start'),
    queue: queued.map(([u]) => sessionOf(u)).sort(),
    queueContent: [...new Set(queued.map(([, b]) => b.content))],
    record: rec && { ids: [...rec.session_ids].sort(), processing: [...rec.processing_session_ids].sort() },
    clear: clr && [...clr.session_ids].sort(),
  }
}
const numbers = (text) => text.replace(/^[✓✗]\s*/, '').replace(/\.$/, '')

async function overview(op) {
  const r = renderWithStores(ProjectOverview, { props: { projectId: 'p1' }, routes })
  useProjectStore(r.pinia).projects.set('p1', makeProject({ project_id: 'p1', session_ids: IDS }))
  const ss = useSessionStore(r.pinia)
  fixture().forEach((s) => ss.sessions.set(s.session_id, s))
  await flush()
  const ui = useUIStore(r.pinia)
  ui.resumeBatchDelaySeconds = 0
  IDS.forEach((id) => ui.toggleSessionSelection(id))
  await flush()
  if (op === 'stop') {
    await fireEvent.click(screen.getByText('⏹ Stop Selected'))
    await fireEvent.click(screen.getByText('Confirm Stop Selected'))
  } else {
    await fireEvent.click(screen.getByText('↻ Start Selected'))
    await fireEvent.update(screen.getByLabelText('Start selected batch delay in seconds'), '0')
    await fireEvent.click(screen.getByText('Confirm Start Selected'))
  }
  await flush(); await flush()
  const toast = document.querySelector('.alert')?.textContent.trim()
  return { sent: sent(), toast: numbers(toast), snapshot: { stopped: [...backend.stopped].sort(), processing: [...backend.processing].sort() } }
}

async function portfolio(op) {
  const r = renderWithStores({ template: '<router-view />' }, { routes, initialRoute: '/portfolio' })
  await r.router.isReady()
  await r.router.push('/portfolio')
  useProjectStore(r.pinia).projects.set('p1', makeProject({ project_id: 'p1', name: 'Alpha', session_ids: IDS }))
  const ss = useSessionStore(r.pinia)
  fixture().forEach((s) => ss.sessions.set(s.session_id, s))
  const ui = useUIStore(r.pinia)
  ui.setAppDataStatus('loaded')
  ui.resumeBatchDelaySeconds = 0
  await flushPromises()
  const q = (id) => document.querySelector(`[data-testid="${id}"]`)
  await fireEvent.click(q('portfolio-options-button')); await flushPromises()
  await fireEvent.click(q('portfolio-action-select')); await flushPromises()
  await fireEvent.click(q('portfolio-selection-all')); await flushPromises()
  await fireEvent.click(q(`portfolio-selection-${op}`)); await flushPromises()
  if (op === 'start') await fireEvent.update(q('portfolio-confirm-field-delay'), '0')
  await fireEvent.click(q('portfolio-confirm-go'))
  await flushPromises(); await flush(); await flushPromises()
  const toasts = [...document.querySelectorAll('[data-testid="portfolio-toast"] .pf-toast-text')].map((t) => t.textContent.trim())
  return { sent: sent(), toast: toasts.find((t) => /^(Stopped|Started)/.test(t) && !/ of \d+$/.test(t)), snapshot: { stopped: [...backend.stopped].sort(), processing: [...backend.processing].sort() } }
}

describe('Stop N parity with the overview Stop Selected', () => {
  it('same terminate set, same fleet snapshot record, same persisted snapshot, same numbers', async () => {
    const o = await overview('stop')
    cleanup(); Object.values(api).forEach((fn) => fn.mockClear())
    backend = { stopped: new Set(['pau', 'term']), processing: new Set(['pau']) }
    const p = await portfolio('stop')
    expect(p.sent.terminate).toEqual(o.sent.terminate)
    expect(p.sent.terminate).toEqual(['cre', 'err', 'idle', 'pau', 'run', 'sta'])
    expect(p.sent.record).toEqual(o.sent.record)
    expect(p.sent.record.processing).toEqual(['run'])
    expect(p.snapshot).toEqual(o.snapshot)
    expect(p.toast).toBe(o.toast)
    expect(p.toast).toBe('Stopped 6 of 7 selected (1 already stopped)')
  })
})

describe('Start N parity with the overview Start Selected', () => {
  it('same start / resume-message split and snapshot clear; ERROR is the one named difference (D3)', async () => {
    const o = await overview('start')
    cleanup(); Object.values(api).forEach((fn) => fn.mockClear())
    backend = { stopped: new Set(['pau', 'term']), processing: new Set(['pau']) }
    const p = await portfolio('start')
    // overview: every non-active, non-starting session including the ERROR one
    expect(o.sent.start).toEqual(['cre', 'err', 'term'])
    expect(o.sent.queue).toEqual(['pau'])
    // Portfolio: the same without 'err'
    expect(p.sent.start).toEqual(o.sent.start.filter((id) => id !== 'err'))
    expect(p.sent.queue).toEqual(o.sent.queue)
    expect(p.sent.queueContent).toEqual([RESUME_MESSAGE])
    expect(p.sent.queueContent).toEqual(o.sent.queueContent)
    // snapshot: the same ids leave it (the overview also clears err, which was never in it)
    expect(p.sent.clear).toEqual(o.sent.clear.filter((id) => id !== 'err'))
    expect(p.snapshot).toEqual(o.snapshot)
    expect(o.toast).toBe('Started 4 of 7 selected (3 already active)')
    expect(p.toast).toBe('Started 3 of 7 selected (3 already active, 1 in error, use Restart)')
  })
})

describe('cross-surface snapshot', () => {
  it('Stop N in the Portfolio is the overview Resume count', async () => {
    backend = { stopped: new Set(), processing: new Set() }
    await portfolio('stop')
    cleanup()
    // the stopped sessions are TERMINATED as the poll would show them
    const r = renderWithStores(ProjectOverview, { props: { projectId: 'p1' }, routes: [{ path: '/', component: { template: '<div/>' } }] })
    useProjectStore(r.pinia).projects.set('p1', makeProject({ project_id: 'p1', session_ids: IDS }))
    const ss = useSessionStore(r.pinia)
    IDS.forEach((id) => ss.sessions.set(id, makeSession({ session_id: id, project_id: 'p1', state: 'TERMINATED' })))
    await flush(); await flush()
    expect(screen.getByTitle('Resume 6 stopped sessions')).toBeTruthy()
  })
})
