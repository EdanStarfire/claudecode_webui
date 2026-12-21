// Issue #2441 (PR-A): characterization tests for the fleet operations in
// ProjectOverview. Written against the code BEFORE the fleet engine extraction
// and kept unchanged afterwards: they pin the exact calls, strings and timing.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { screen, fireEvent } from '@testing-library/vue'
import { renderWithStores } from '@/test-utils/render'
import ProjectOverview from '@/components/project/ProjectOverview.vue'
import { makeProject, makeSession } from '@/test-utils/factories'

const apiMock = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn()
}))
vi.mock('@/utils/api', () => ({ api: apiMock, getAuthToken: vi.fn() }))

const RESUME_TEXT = "Your session was stopped using an emergency stop feature, and is now being allowed to resume. If you had anything you were mid-progress on, continue it now. Otherwise, you are back online and ready to help."

beforeEach(() => {
  setActivePinia(createPinia())
  Object.values(apiMock).forEach(fn => fn.mockReset())
})

async function flush() {
  await new Promise(r => setTimeout(r, 0))
}

function calls(endpoint) {
  return apiMock.post.mock.calls.filter(([url]) => url.includes(endpoint))
}

async function mount(project, sessions, { stoppedIds = [], processingIds = [], snapshotError = false } = {}) {
  const { useProjectStore } = await import('@/stores/project')
  const { useSessionStore } = await import('@/stores/session')
  const { useUIStore } = await import('@/stores/ui')
  apiMock.get.mockImplementation((url) => {
    if (url.includes('/fleet-snapshot')) {
      if (snapshotError) return Promise.reject(new Error('boom'))
      return Promise.resolve({ stopped_session_ids: stoppedIds, processing_session_ids: processingIds })
    }
    return Promise.resolve({ id: 'root', name: 'User', children: [] })
  })
  const rendered = renderWithStores(ProjectOverview, {
    props: { projectId: project.project_id },
    routes: [{ path: '/', component: { template: '<div/>' } }]
  })
  const projectStore = useProjectStore(rendered.pinia)
  const sessionStore = useSessionStore(rendered.pinia)
  const uiStore = useUIStore(rendered.pinia)
  projectStore.projects.set(project.project_id, project)
  for (const s of sessions) sessionStore.sessions.set(s.session_id, s)
  await flush()
  return { ...rendered, projectStore, sessionStore, uiStore }
}

function setup(ids, state, extra = {}) {
  const project = makeProject({ project_id: 'p1', session_ids: ids })
  const sessions = ids.map(id => makeSession({ session_id: id, project_id: 'p1', state, ...(extra[id] || {}) }))
  return { project, sessions }
}

describe('Overview fleet characterization - Stop All success path', () => {
  it('mirrors stopped ids into the Resume count with no fleet-snapshot call and the success toast', async () => {
    const { project, sessions } = setup(['s1', 's2'], 'ACTIVE')
    apiMock.post.mockResolvedValue({ stopped_session_ids: ['s1', 's2'], failed_sessions: [], total_sessions: 2 })
    await mount(project, sessions)
    await fireEvent.click(screen.getByText('⏹ Stop All'))
    await fireEvent.click(screen.getByText('Confirm Stop All'))
    await flush()

    expect(apiMock.post).toHaveBeenCalledTimes(1)
    expect(apiMock.post).toHaveBeenCalledWith('/api/legions/p1/halt-all')
    expect(calls('/fleet-snapshot/')).toHaveLength(0)
    expect(screen.getByTitle('Resume 2 stopped sessions')).toBeTruthy()
    expect(screen.getByText('✓ Stopped 2 sessions. Click "Resume Sessions" to bring them back online.')).toBeTruthy()
  })

  it('singular wording for one stopped session', async () => {
    const { project, sessions } = setup(['s1'], 'ACTIVE')
    apiMock.post.mockResolvedValue({ stopped_session_ids: ['s1'], failed_sessions: [], total_sessions: 1 })
    await mount(project, sessions)
    await fireEvent.click(screen.getByText('⏹ Stop All'))
    await fireEvent.click(screen.getByText('Confirm Stop All'))
    await flush()
    expect(screen.getByText('✓ Stopped 1 session. Click "Resume Sessions" to bring them back online.')).toBeTruthy()
  })

  it('partial failure shows a non-dismissing danger toast naming failures and mirrors only stopped ids', async () => {
    const ids = ['s1', 's2']
    const { project, sessions } = setup(ids, 'ACTIVE', { s2: { name: 'Beta' } })
    apiMock.post.mockResolvedValue({
      stopped_session_ids: ['s1'], failed_sessions: [['s2', 'timeout']], total_sessions: 2
    })
    await mount(project, sessions)
    vi.useFakeTimers()
    try {
      await fireEvent.click(screen.getByText('⏹ Stop All'))
      await fireEvent.click(screen.getByText('Confirm Stop All'))
      await vi.advanceTimersByTimeAsync(0)
      const toast = screen.getByRole('alert')
      expect(toast.textContent.trim()).toBe('✗ Stopped 1 of 2 sessions. Failed: Beta (timeout). You can retry Stop All for remaining sessions.')
      expect(toast.className).toContain('alert-danger')
      await vi.advanceTimersByTimeAsync(60000)
      expect(screen.getByRole('alert')).toBeTruthy()
      expect(screen.getByTitle('Resume 1 stopped session')).toBeTruthy()
      expect(calls('/fleet-snapshot/')).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('success toast auto-dismisses after 8 s', async () => {
    const { project, sessions } = setup(['s1'], 'ACTIVE')
    apiMock.post.mockResolvedValue({ stopped_session_ids: ['s1'], failed_sessions: [], total_sessions: 1 })
    await mount(project, sessions)
    vi.useFakeTimers()
    try {
      await fireEvent.click(screen.getByText('⏹ Stop All'))
      await fireEvent.click(screen.getByText('Confirm Stop All'))
      await vi.advanceTimersByTimeAsync(0)
      expect(screen.queryByRole('alert')).toBeTruthy()
      await vi.advanceTimersByTimeAsync(7999)
      expect(screen.queryByRole('alert')).toBeTruthy()
      await vi.advanceTimersByTimeAsync(2)
      expect(screen.queryByRole('alert')).toBeFalsy()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Overview fleet characterization - Stop All failure path', () => {
  it('records progressively: only non-TERMINATED targets, with the processing subset', async () => {
    const ids = ['s1', 's2', 's3']
    const { project, sessions } = setup(ids, 'ACTIVE', {
      s1: { is_processing: true }, s3: { state: 'TERMINATED' }
    })
    apiMock.post.mockRejectedValue(new Error('timed out'))
    const { sessionStore } = await mount(project, sessions)
    vi.useFakeTimers()
    try {
      await fireEvent.click(screen.getByText('⏹ Stop All'))
      await fireEvent.click(screen.getByText('Confirm Stop All'))
      await vi.advanceTimersByTimeAsync(0)

      expect(screen.getByText('Stop All request failed (timed out) — checking which sessions actually stopped...')).toBeTruthy()
      expect(screen.getByText('⏹ Stop All')).toBeTruthy() // unlocked immediately
      // Initial check (nothing terminated among targets): record call with empty ids is skipped
      expect(calls('/fleet-snapshot/record')).toHaveLength(0)

      sessionStore.sessions.set('s1', { ...sessionStore.getSession('s1'), state: 'TERMINATED' })
      await vi.advanceTimersByTimeAsync(1999)
      expect(calls('/fleet-snapshot/record')).toHaveLength(0) // exact 2 s tick
      await vi.advanceTimersByTimeAsync(1)
      expect(calls('/fleet-snapshot/record')).toHaveLength(1)
      expect(calls('/fleet-snapshot/record')[0][1]).toEqual({ session_ids: ['s1'], processing_session_ids: ['s1'] })

      sessionStore.sessions.set('s2', { ...sessionStore.getSession('s2'), state: 'TERMINATED' })
      await vi.advanceTimersByTimeAsync(2000)
      const last = calls('/fleet-snapshot/record').at(-1)[1]
      expect(last.session_ids.sort()).toEqual(['s1', 's2'])
      expect(last.processing_session_ids).toEqual(['s1'])
      // all targets confirmed -> loop ends with the warning toast, denominator = 2 targets
      expect(screen.getByText('⚠ Stop All request timed out, but 2 of 2 sessions were confirmed stopped. Click "Resume Sessions" to bring them back online.')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops polling after the 130 s window', async () => {
    const { project, sessions } = setup(['s1'], 'ACTIVE')
    apiMock.post.mockRejectedValue(new Error('x'))
    await mount(project, sessions)
    vi.useFakeTimers()
    try {
      await fireEvent.click(screen.getByText('⏹ Stop All'))
      await fireEvent.click(screen.getByText('Confirm Stop All'))
      await vi.advanceTimersByTimeAsync(129000)
      expect(screen.getByText(/checking which sessions actually stopped/)).toBeTruthy()
      await vi.advanceTimersByTimeAsync(3000)
      expect(screen.getByText('✗ Stop All failed: x')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Overview fleet characterization - Resume', () => {
  async function confirmResume(batch, delay) {
    await fireEvent.click(screen.getByText(/Resume Sessions/))
    await flush()
    if (batch !== undefined) await fireEvent.update(screen.getByLabelText('Resume batch size'), String(batch))
    if (delay !== undefined) await fireEvent.update(screen.getByLabelText('Resume batch delay in seconds'), String(delay))
    await fireEvent.click(screen.getByText('Confirm Resume'))
  }

  it('processing sessions enqueue the exact resume message; fresh ones start', async () => {
    const ids = ['s1', 's2']
    const { project, sessions } = setup(ids, 'TERMINATED')
    apiMock.post.mockResolvedValue({})
    await mount(project, sessions, { stoppedIds: ids, processingIds: ['s1'] })
    await confirmResume(10, 0)
    await flush()
    expect(apiMock.post).toHaveBeenCalledWith('/api/sessions/s1/queue-message', { content: RESUME_TEXT, reset_session: false })
    expect(apiMock.post).toHaveBeenCalledWith('/api/sessions/s2/start')
    expect(calls('/fleet-snapshot/clear').at(-1)[1].session_ids.sort()).toEqual(['s1', 's2'])
    expect(screen.getByText('✓ Resumed 2 sessions. They will restart shortly.')).toBeTruthy()
    expect(screen.getByTitle('No stopped sessions to resume')).toBeTruthy()
  })

  it('skips ACTIVE / STARTING sessions and ids no longer in the project', async () => {
    const { project, sessions } = setup(['s1', 's2', 's3'], 'TERMINATED', {
      s2: { state: 'ACTIVE' }, s3: { state: 'STARTING' }
    })
    apiMock.post.mockResolvedValue({})
    await mount(project, sessions, { stoppedIds: ['s1', 's2', 's3', 'gone'] })
    await confirmResume(10, 0)
    await flush()
    const starts = calls('/start').map(([u]) => u)
    expect(starts).toEqual(['/api/sessions/s1/start'])
    expect(screen.getByText('✓ Resumed 1 session. They will restart shortly.')).toBeTruthy()
  })

  it('no delay after the last batch; delay between batches', async () => {
    const ids = ['s1', 's2', 's3']
    const { project, sessions } = setup(ids, 'TERMINATED')
    apiMock.post.mockResolvedValue({})
    await mount(project, sessions, { stoppedIds: ids })
    vi.useFakeTimers()
    try {
      await fireEvent.click(screen.getByText(/Resume Sessions/))
      await vi.advanceTimersByTimeAsync(0)
      await fireEvent.update(screen.getByLabelText('Resume batch size'), '2')
      await fireEvent.update(screen.getByLabelText('Resume batch delay in seconds'), '3')
      await fireEvent.click(screen.getByText('Confirm Resume'))
      await vi.advanceTimersByTimeAsync(0)
      expect(calls('/start')).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(2999)
      expect(calls('/start')).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(calls('/start')).toHaveLength(3)
      // the last batch is not followed by a delay: the toast is already there
      await vi.advanceTimersByTimeAsync(0)
      expect(screen.getByText('✓ Resumed 3 sessions. They will restart shortly.')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('falls back to the saved prefs for invalid input; delay 0 and size clamp', async () => {
    const ids = ['s1', 's2', 's3']
    const { project, sessions } = setup(ids, 'TERMINATED')
    apiMock.post.mockResolvedValue({})
    const { uiStore } = await mount(project, sessions, { stoppedIds: ids })
    uiStore.setResumeBatchSize(2)
    uiStore.setResumeBatchDelaySeconds(7)
    vi.useFakeTimers()
    try {
      await fireEvent.click(screen.getByText(/Resume Sessions/))
      await vi.advanceTimersByTimeAsync(0)
      await fireEvent.update(screen.getByLabelText('Resume batch size'), '0') // 0 -> || saved (2)
      await fireEvent.update(screen.getByLabelText('Resume batch delay in seconds'), '-4') // negative -> saved (7)
      await fireEvent.click(screen.getByText('Confirm Resume'))
      await vi.advanceTimersByTimeAsync(0)
      expect(calls('/start')).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(6999)
      expect(calls('/start')).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(calls('/start')).toHaveLength(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('failures stay in the snapshot, successes are cleared, danger toast', async () => {
    const ids = ['s1', 's2']
    const { project, sessions } = setup(ids, 'TERMINATED')
    apiMock.post.mockImplementation((url) =>
      url.includes('s1/start') ? Promise.reject(new Error('no')) : Promise.resolve({}))
    await mount(project, sessions, { stoppedIds: ids })
    await confirmResume(10, 0)
    await flush()
    expect(calls('/fleet-snapshot/clear').at(-1)[1]).toEqual({ session_ids: ['s2'] })
    const toast = screen.getByRole('alert')
    expect(toast.textContent.trim()).toBe('✗ Resumed 1 session; 1 failed. You can retry Resume for the remaining sessions.')
    expect(toast.className).toContain('alert-danger')
    expect(screen.getByTitle('Resume 1 stopped session')).toBeTruthy()
  })

  it('rejected enqueue counts as failure like a rejected start', async () => {
    const ids = ['s1', 's2']
    const { project, sessions } = setup(ids, 'TERMINATED')
    apiMock.post.mockImplementation((url) =>
      url.includes('queue-message') ? Promise.reject(new Error('q')) : Promise.resolve({}))
    await mount(project, sessions, { stoppedIds: ids, processingIds: ['s1'] })
    await confirmResume(10, 0)
    await flush()
    expect(calls('/fleet-snapshot/clear').at(-1)[1]).toEqual({ session_ids: ['s2'] })
    expect(screen.getByText('✗ Resumed 1 session; 1 failed. You can retry Resume for the remaining sessions.')).toBeTruthy()
  })
})

describe('Overview fleet characterization - restore on mount', () => {
  it('shows the pending info toast and the Resume count from the snapshot', async () => {
    const ids = ['s1', 's2']
    const { project, sessions } = setup(ids, 'TERMINATED')
    await mount(project, sessions, { stoppedIds: ids })
    const toast = screen.getByRole('alert')
    expect(toast.textContent.trim()).toBe('ⓘ Stop All from earlier still pending — Resume is available for 2 sessions.')
    expect(toast.className).toContain('alert-info')
    expect(screen.getByTitle('Resume 2 stopped sessions')).toBeTruthy()
  })

  it('releases ACTIVE sessions from the snapshot and clears them on the backend', async () => {
    const { project, sessions } = setup(['s1', 's2'], 'TERMINATED', { s1: { state: 'ACTIVE' } })
    apiMock.post.mockResolvedValue({})
    await mount(project, sessions, { stoppedIds: ['s1', 's2'] })
    expect(calls('/fleet-snapshot/clear').at(-1)[1]).toEqual({ session_ids: ['s1'] })
    expect(screen.getByTitle('Resume 1 stopped session')).toBeTruthy()
    expect(screen.getByText('ⓘ Stop All from earlier still pending — Resume is available for 1 session.')).toBeTruthy()
  })

  it('no toast when the snapshot is empty or fails to load', async () => {
    const { project, sessions } = setup(['s1'], 'TERMINATED')
    await mount(project, sessions, { stoppedIds: [] })
    expect(screen.queryByRole('alert')).toBeFalsy()
  })

  it('a snapshot load failure leaves Resume disabled', async () => {
    const { project, sessions } = setup(['s1'], 'TERMINATED')
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await mount(project, sessions, { snapshotError: true })
    expect(screen.queryByRole('alert')).toBeFalsy()
    expect(screen.getByTitle('No stopped sessions to resume')).toBeTruthy()
    spy.mockRestore()
  })
})

describe('Overview fleet characterization - Stop/Start Selected share the snapshot', () => {
  it('Stop Selected records into the snapshot; Start Selected clears from it', async () => {
    const ids = ['s1', 's2']
    const { project, sessions } = setup(ids, 'ACTIVE', { s1: { is_processing: true } })
    apiMock.post.mockResolvedValue({})
    const { uiStore, sessionStore } = await mount(project, sessions)
    uiStore.toggleSessionSelection('s1')
    uiStore.toggleSessionSelection('s2')
    await flush()
    await fireEvent.click(screen.getByText('⏹ Stop Selected'))
    await fireEvent.click(screen.getByText('Confirm Stop Selected'))
    await flush()
    const rec = calls('/fleet-snapshot/record').at(-1)[1]
    expect(rec.session_ids.sort()).toEqual(['s1', 's2'])
    expect(rec.processing_session_ids).toEqual(['s1'])
    expect(screen.getByTitle('Resume 2 stopped sessions')).toBeTruthy()

    for (const id of ids) sessionStore.sessions.set(id, { ...sessionStore.getSession(id), state: 'TERMINATED' })
    uiStore.toggleSessionSelection('s1')
    await flush()
    await fireEvent.click(screen.getByText('↻ Start Selected'))
    await fireEvent.click(screen.getByText('Confirm Start Selected'))
    await flush()
    expect(apiMock.post).toHaveBeenCalledWith('/api/sessions/s1/queue-message', { content: RESUME_TEXT, reset_session: false })
    expect(calls('/fleet-snapshot/clear').at(-1)[1]).toEqual({ session_ids: ['s1'] })
    expect(screen.getByTitle('Resume 1 stopped session')).toBeTruthy()
  })
})
