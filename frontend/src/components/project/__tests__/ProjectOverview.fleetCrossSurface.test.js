// Issue #2441 (PR-A): the engine and the Overview share ONE persisted fleet
// snapshot. A fake backend keeps it in memory behind the mocked api so each side
// sees what the other wrote.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { screen, fireEvent } from '@testing-library/vue'
import { renderWithStores } from '@/test-utils/render'
import ProjectOverview from '@/components/project/ProjectOverview.vue'
import { makeProject, makeSession } from '@/test-utils/factories'
import * as fleetEngine from '@/utils/fleetEngine'

const apiMock = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn()
}))
vi.mock('@/utils/api', () => ({ api: apiMock, getAuthToken: vi.fn() }))

let backend
beforeEach(() => {
  setActivePinia(createPinia())
  Object.values(apiMock).forEach(fn => fn.mockReset())
  backend = { stopped: new Set(), processing: new Set() }
  apiMock.get.mockImplementation(async (url) => {
    if (url.includes('/fleet-snapshot')) {
      return { stopped_session_ids: [...backend.stopped], processing_session_ids: [...backend.processing] }
    }
    return { id: 'root', name: 'User', children: [] }
  })
  apiMock.post.mockImplementation(async (url, body) => {
    if (url.endsWith('/fleet-snapshot/record')) {
      body.session_ids.forEach(id => backend.stopped.add(id))
      body.processing_session_ids.forEach(id => backend.processing.add(id))
    } else if (url.endsWith('/fleet-snapshot/clear')) {
      body.session_ids.forEach(id => { backend.stopped.delete(id); backend.processing.delete(id) })
    }
    return {}
  })
})

const flush = () => new Promise(r => setTimeout(r, 0))

// The engine side: its own Pinia instance, like another surface would have.
async function engineSide(ids, state) {
  const { createPinia: create } = await import('pinia')
  const pinia = create()
  const { useSessionStore } = await import('@/stores/session')
  const { useLegionStore } = await import('@/stores/legion')
  const { useQueueStore } = await import('@/stores/queue')
  const sessionStore = useSessionStore(pinia)
  ids.forEach(id => sessionStore.sessions.set(id, makeSession({ session_id: id, project_id: 'p1', state })))
  return {
    sessionStore,
    deps: { legionStore: useLegionStore(pinia), sessionStore, queueStore: useQueueStore(pinia) }
  }
}

// The Overview side, with its own session data.
async function mountOverview(ids, state, overrides = {}) {
  const { useProjectStore } = await import('@/stores/project')
  const { useSessionStore } = await import('@/stores/session')
  const rendered = renderWithStores(ProjectOverview, {
    props: { projectId: 'p1' },
    routes: [{ path: '/', component: { template: '<div/>' } }]
  })
  useProjectStore(rendered.pinia).projects.set('p1', makeProject({ project_id: 'p1', session_ids: ids }))
  const sessionStore = useSessionStore(rendered.pinia)
  ids.forEach(id => sessionStore.sessions.set(id, makeSession({
    session_id: id, project_id: 'p1', state, ...(overrides[id] || {})
  })))
  await flush()
  return { ...rendered, sessionStore }
}

describe('fleet snapshot shared between the engine and the Overview', () => {
  it('a stop recorded through the engine is the Overview Resume count, and Resume acts on it', async () => {
    const ids = ['s1', 's2', 's3']
    const { deps } = await engineSide(ids, 'TERMINATED')
    const snap = new Map([['s1', true], ['s2', false], ['s3', false]])
    await fleetEngine.recordStopped(deps, 'p1', ids, snap)
    expect([...backend.stopped].sort()).toEqual(ids)

    await mountOverview(ids, 'TERMINATED')
    expect(screen.getByTitle('Resume 3 stopped sessions')).toBeTruthy()

    await fireEvent.click(screen.getByText(/Resume Sessions/))
    await flush()
    await fireEvent.update(screen.getByLabelText('Resume batch delay in seconds'), '0')
    await fireEvent.click(screen.getByText('Confirm Resume'))
    await flush()
    await flush()

    expect(apiMock.post).toHaveBeenCalledWith('/api/sessions/s1/queue-message', expect.objectContaining({ content: fleetEngine.RESUME_MESSAGE }))
    expect(apiMock.post).toHaveBeenCalledWith('/api/sessions/s2/start')
    // the engine-side loader (a plain snapshot read) now sees nothing left
    const after = await deps.legionStore.getFleetSnapshot('p1')
    expect(after.stopped_session_ids).toEqual([])
  })

  it('Stop Selected in the Overview is visible to the engine loader', async () => {
    const ids = ['s1', 's2']
    const { deps } = await engineSide(ids, 'ACTIVE')
    const { useUIStore } = await import('@/stores/ui')
    const { pinia } = await mountOverview(ids, 'ACTIVE')
    const ui = useUIStore(pinia)
    ui.toggleSessionSelection('s1')
    await flush()
    await fireEvent.click(screen.getByText('⏹ Stop Selected'))
    await fireEvent.click(screen.getByText('Confirm Stop Selected'))
    await flush()
    const snapshot = await deps.legionStore.getFleetSnapshot('p1')
    expect(snapshot.stopped_session_ids).toEqual(['s1'])
  })

  it('releaseStarted through the engine drops a session another surface started', async () => {
    const { deps, sessionStore } = await engineSide(['s1', 's2'], 'TERMINATED')
    backend.stopped = new Set(['s1', 's2'])
    sessionStore.sessions.set('s1', { ...sessionStore.getSession('s1'), state: 'ACTIVE' })
    const released = await fleetEngine.releaseStarted(deps, 'p1', ['s1', 's2'])
    expect(released).toEqual(['s1'])
    expect([...backend.stopped]).toEqual(['s2'])
    await mountOverview(['s1', 's2'], 'TERMINATED')
    expect(screen.getByTitle('Resume 1 stopped session')).toBeTruthy()
  })
})
