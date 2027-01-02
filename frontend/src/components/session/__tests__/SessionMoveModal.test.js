import { describe, it, expect, beforeEach, vi } from 'vitest'
import { screen, fireEvent } from '@testing-library/vue'
import { renderWithStores } from '@/test-utils/render'
import SessionMoveModal from '@/components/session/SessionMoveModal.vue'
import { makeSession } from '@/test-utils/factories'
import { useSessionStore } from '@/stores/session'
import { useProjectStore } from '@/stores/project'
import { useUIStore } from '@/stores/ui'

const apiMock = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() }))
vi.mock('@/utils/api', () => ({ api: apiMock, getAuthToken: vi.fn() }))
vi.mock('bootstrap/js/dist/modal', () => ({ default: class { show() {} hide() {} dispose() {} } }))

const flush = () => new Promise((r) => setTimeout(r, 0))
const entry = (extra = {}) => ({ session_id: 's1', name: 'Boss', status: 'ok', reasons: [], moves: [{ session_id: 's1', name: 'Boss' }, { session_id: 's2', name: 'Ann' }], parent_kept: null, children_kept: [], summaries_warning: false, schedule_count: 2, ...extra })

async function open(ids = ['s1']) {
  const { pinia } = renderWithStores(SessionMoveModal)
  await flush()
  const sessions = useSessionStore(pinia)
  const projects = useProjectStore(pinia)
  sessions.sessions.set('s1', makeSession({ session_id: 's1', name: 'Boss', project_id: 'p1', child_minion_ids: ['s2'] }))
  sessions.sessions.set('s2', makeSession({ session_id: 's2', name: 'Ann', project_id: 'p1' }))
  projects.updateProjectLocal('p1', { project_id: 'p1', name: 'Source', order: 0, session_ids: ['s1', 's2'] })
  projects.updateProjectLocal('p2', { project_id: 'p2', name: 'Target', order: 1, session_ids: [] })
  projects.updateProjectLocal('p3', { project_id: 'p3', name: 'Third', order: 2, session_ids: [] })
  useUIStore(pinia).showModal('move-sessions', { sessionIds: ids })
  await flush()
  return pinia
}
const pick = async (id) => { await fireEvent.update(screen.getByTestId('move-target'), id); await flush() }

beforeEach(() => { Object.values(apiMock).forEach((f) => f.mockReset()) })

describe('SessionMoveModal (#2744)', () => {
  it('asks for a target first and offers every project except the session\'s own', async () => {
    await open()
    expect(screen.getByTestId('move-pick-target')).toBeTruthy()
    const options = [...screen.getByTestId('move-target').querySelectorAll('option')].map((o) => o.textContent.trim())
    expect(options).toEqual(['Choose a project…', 'Target', 'Third'])
    expect(screen.getByTestId('move-confirm').disabled).toBe(true)
    expect(apiMock.post).not.toHaveBeenCalled()
  })

  it('shows what moves, the child option and the records note; confirm sends the real request', async () => {
    apiMock.post.mockImplementation(async (_u, b) => ({ dry_run: b.dry_run, results: [entry(b.dry_run ? {} : { status: 'moved' })], moved: 1, refused: 0 }))
    await open()
    await pick('p2')
    expect(apiMock.post).toHaveBeenCalledWith('/api/sessions/move', expect.objectContaining({ dry_run: true, target_project_id: 'p2', include_children: true, session_ids: ['s1'] }))
    expect(screen.getByTestId('move-will-move').textContent).toContain('with Ann (2 sessions)')
    expect(screen.getByTestId('move-will-move').textContent).toContain('2 schedules move')
    expect(screen.getByTestId('move-records-note').textContent).toContain('keep the old project')
    await fireEvent.click(screen.getByTestId('move-include-children'))
    await flush()
    expect(apiMock.post).toHaveBeenLastCalledWith('/api/sessions/move', expect.objectContaining({ include_children: false, dry_run: true }))
    await fireEvent.click(screen.getByTestId('move-confirm'))
    await flush()
    expect(apiMock.post).toHaveBeenLastCalledWith('/api/sessions/move', expect.objectContaining({ dry_run: false }))
    expect(screen.getByTestId('move-report').textContent).toContain('Moved')
  })

  it('names the refused session and why, and lets a name clash be renamed', async () => {
    apiMock.post.mockImplementation(async (_u, b) => ({
      results: [b.renames?.s1
        ? entry()
        : entry({ status: 'refused', reasons: [{ code: 'working', message: 'is working', session_id: 's2', session_name: 'Ann' }, { code: 'name_clash', message: "'Boss' already exists in the target project", session_id: 's1', session_name: 'Boss', suggestion: 'Boss (moved)' }] })],
    }))
    await open()
    await pick('p2')
    expect(screen.getByTestId('move-problems').textContent).toContain('Ann is working')
    expect(screen.getByTestId('move-confirm').disabled).toBe(true)
    await fireEvent.update(screen.getByTestId('move-rename-s1'), 'Boss Two')
    await new Promise((r) => setTimeout(r, 400))
    expect(apiMock.post).toHaveBeenLastCalledWith('/api/sessions/move', expect.objectContaining({ renames: { s1: 'Boss Two' } }))
    expect(screen.getByTestId('move-confirm').disabled).toBe(false)
  })

  it('warns about summaries and about a parent staying behind', async () => {
    apiMock.post.mockResolvedValue({ results: [entry({ summaries_warning: true, parent_kept: { session_id: 'x', name: 'Lead', project_name: 'Ops' } })] })
    await open()
    await pick('p3')
    expect(screen.getByTestId('move-summary-warning').textContent).toContain('will be summarized from now on')
    expect(screen.getByTestId('move-parent-kept').textContent).toContain('Lead in Ops')
  })

  it('shows a request error instead of a list', async () => {
    apiMock.post.mockRejectedValue({ data: { detail: { message: 'Target project not found' } } })
    await open()
    await pick('p2')
    expect(screen.getByTestId('move-error').textContent).toContain('Target project not found')
  })
})
