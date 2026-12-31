import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const apiGet = vi.fn()
vi.mock('@/utils/api', () => ({ apiGet: (...a) => apiGet(...a) }))

import { notificationQuery, notificationTargetUrl, openNotificationTarget, resolveNotificationRun, resolveNotificationTurn } from '@/utils/notificationTarget'

const page = (latest, turns, extra = {}) => ({ latest_turn: latest, turns: turns.map(([number, status]) => ({ number, status })), ...extra })
const serve = ({ turns, runs = { run: 1, runs: [] } }) => apiGet.mockImplementation((url) => (url.includes('/runs') ? Promise.resolve(runs) : Promise.resolve(turns)))

beforeEach(() => { apiGet.mockReset(); setActivePinia(createPinia()) })

describe('notification target (#2709)', () => {
  it('builds the turn view address; no session = At a Glance; old entries carry no turn', () => {
    expect(notificationTargetUrl({})).toBe('/#/')
    expect(notificationTargetUrl({ sessionId: 's 1' })).toBe('/#/?panel=s+1')
    expect(notificationQuery({ sessionId: 's1', turn: 5, run: 2 })).toEqual({ panel: 's1', turn: '5', nrun: '2' })
    expect(notificationQuery({ sessionId: 's1', run: 2 })).toEqual({ panel: 's1' })
  })

  it('Permission Required: the turn that raised the request, not the latest', async () => {
    serve({ turns: page(9, [[9, 'running']], { waiting_on_turn: 7 }), runs: { run: 3 } })
    expect(await resolveNotificationTurn('permission_prompt', 's')).toEqual({ turn: 7, run: 3 })
  })

  it('Task Complete: the finished turn even when a queued turn already runs', async () => {
    serve({ turns: page(6, [[6, 'running'], [5, 'done'], [4, 'done']]) })
    expect(await resolveNotificationTurn('task_complete', 's')).toEqual({ turn: 5, run: 1 })
  })

  it.each(['session_error', 'session_restart_error', 'session_self_restart', 'minion_comm'])('%s: the latest turn', async (kind) => {
    serve({ turns: page(4, [[4, 'running'], [3, 'done']]) })
    expect((await resolveNotificationTurn(kind, 's')).turn).toBe(4)
  })

  it('no turns yet, failures: unknown (latest turn), never throws', async () => {
    serve({ turns: page(0, []) })
    expect(await resolveNotificationTurn('session_error', 's')).toEqual({})
    apiGet.mockRejectedValue(new Error('x'))
    expect(await resolveNotificationTurn('session_error', 's')).toEqual({})
    expect(await resolveNotificationTurn('session_error', null)).toEqual({})
  })

  it('a runs failure keeps the turn without a run', async () => {
    apiGet.mockImplementation((url) => (url.includes('/runs') ? Promise.reject(new Error('x')) : Promise.resolve(page(2, [[2, 'done']]))))
    expect(await resolveNotificationTurn('task_complete', 's')).toEqual({ turn: 2, run: null })
  })

  describe('opening', () => {
    const router = (name, query = {}) => ({ push: vi.fn().mockResolvedValue(), replace: vi.fn().mockResolvedValue(), currentRoute: { value: { name, query } } })
    it('stays on a host page and keeps its filters; replaces an open panel', () => {
      const r = router('portfolio', { project: 'p1', q: 'x', panel: 'old', turn: '2' })
      openNotificationTarget(r, { panel: 's1', turn: '4' })
      expect(r.replace).toHaveBeenCalledWith({ name: 'portfolio', query: { project: 'p1', q: 'x', panel: 's1', turn: '4' } })
      const f = router('followups', { view: 'all' })
      openNotificationTarget(f, { panel: 's1' })
      expect(f.push).toHaveBeenCalledWith({ name: 'followups', query: { view: 'all', panel: 's1' } })
    })
    it('any other page opens over At a Glance', () => {
      const r = router('session', {})
      openNotificationTarget(r, { panel: 's1' })
      expect(r.push).toHaveBeenCalledWith({ name: 'at-a-glance', query: { panel: 's1' } })
    })
  })

  describe('run resolution (AC7)', () => {
    const to = (query) => ({ name: 'at-a-glance', query })
    it('same run: plain turn; no nrun: nothing to do', async () => {
      expect(await resolveNotificationRun(to({ panel: 's' }))).toBeNull()
      serve({ runs: { run: 2, runs: [{ number: 1, archive_id: 'a1', available: true }] } })
      expect((await resolveNotificationRun(to({ panel: 's', turn: '3', nrun: '2' }))).query).toEqual({ panel: 's', turn: '3' })
    })
    it('reset since: the earlier run when archived, else the latest turn', async () => {
      serve({ runs: { run: 3, runs: [{ number: 2, archive_id: 'a2', available: true }, { number: 1, archive_id: null, available: false }] } })
      expect((await resolveNotificationRun(to({ panel: 's', turn: '3', nrun: '2' }))).query).toEqual({ panel: 's', turn: '3', run: 'a2' })
      expect((await resolveNotificationRun(to({ panel: 's', turn: '3', nrun: '1' }))).query).toEqual({ panel: 's' })
    })
    it('unknown session / failure: drops the marker only', async () => {
      apiGet.mockRejectedValue(Object.assign(new Error('nf'), { status: 404 }))
      expect((await resolveNotificationRun(to({ panel: 's', turn: '3', nrun: '2' }))).query).toEqual({ panel: 's', turn: '3' })
    })
  })
})
