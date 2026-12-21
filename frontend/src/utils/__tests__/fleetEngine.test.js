import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  RESUME_MESSAGE, STOP_RECONCILE_TOTAL_MS, STOP_RECONCILE_INTERVAL_MS,
  captureStopTargets, runStopAll, reconcileStop, recordStopped, processingAmong,
  planResume, normalizeBatchPrefs, dispatchBatches, runResumeBatches, releaseStarted
} from '@/utils/fleetEngine'

function makeDeps({ sessions = {}, haltAll, enqueue, start } = {}) {
  const map = new Map(Object.entries(sessions))
  return {
    map,
    legionStore: {
      haltAll: haltAll ?? vi.fn(),
      recordFleetStopped: vi.fn().mockResolvedValue({}),
      clearFleetStopped: vi.fn().mockResolvedValue({})
    },
    sessionStore: {
      getSession: (id) => map.get(id),
      startSession: start ?? vi.fn().mockResolvedValue(undefined)
    },
    queueStore: { enqueueMessage: enqueue ?? vi.fn().mockResolvedValue({}) }
  }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('constants', () => {
  it('keeps the reconcile window / tick and the exact resume text', () => {
    expect(STOP_RECONCILE_TOTAL_MS).toBe(130000)
    expect(STOP_RECONCILE_INTERVAL_MS).toBe(2000)
    expect(RESUME_MESSAGE.startsWith('Your session was stopped using an emergency stop feature')).toBe(true)
    expect(RESUME_MESSAGE.endsWith('you are back online and ready to help.')).toBe(true)
  })
})

describe('captureStopTargets', () => {
  it('snapshots processing and excludes TERMINATED targets (case-insensitive)', () => {
    const { processingSnapshot, targetIds } = captureStopTargets([
      { session_id: 'a', state: 'ACTIVE', is_processing: true },
      { session_id: 'b', state: 'terminated' },
      { session_id: 'c', state: 'ERROR' },
      { session_id: 'd' }
    ])
    expect(targetIds).toEqual(['a', 'c', 'd'])
    expect(processingSnapshot.get('a')).toBe(true)
    expect(processingSnapshot.get('b')).toBe(false)
  })
})

describe('runStopAll', () => {
  it('returns stopped / failed / total and the processing subset, with no snapshot call', async () => {
    const deps = makeDeps({ haltAll: vi.fn().mockResolvedValue({
      stopped_session_ids: ['a', 'b'], failed_sessions: [['c', 'x']], total_sessions: 3
    }) })
    const snap = new Map([['a', true], ['b', false], ['c', true]])
    const r = await runStopAll(deps, 'p1', snap)
    expect(r).toEqual({ stopped: ['a', 'b'], failed: [['c', 'x']], total: 3, wasProcessing: ['a'] })
    expect(deps.legionStore.haltAll).toHaveBeenCalledWith('p1')
    expect(deps.legionStore.recordFleetStopped).not.toHaveBeenCalled()
  })

  it('defaults missing arrays and rejects with the request error', async () => {
    const ok = makeDeps({ haltAll: vi.fn().mockResolvedValue({ total_sessions: 0 }) })
    expect(await runStopAll(ok, 'p1', new Map())).toMatchObject({ stopped: [], failed: [] })
    const bad = makeDeps({ haltAll: vi.fn().mockRejectedValue(new Error('t/o')) })
    await expect(runStopAll(bad, 'p1', new Map())).rejects.toThrow('t/o')
  })
})

describe('reconcileStop', () => {
  it('reports progressively on each 2 s tick and stops once everything is confirmed', async () => {
    const deps = makeDeps({ sessions: { a: { state: 'ACTIVE' }, b: { state: 'ACTIVE' } } })
    const onConfirmed = vi.fn()
    const p = reconcileStop(deps, ['a', 'b'], { onConfirmed })
    await vi.advanceTimersByTimeAsync(0)
    expect(onConfirmed).toHaveBeenLastCalledWith([])
    deps.map.set('a', { state: 'TERMINATED' })
    await vi.advanceTimersByTimeAsync(1999)
    expect(onConfirmed).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(onConfirmed).toHaveBeenLastCalledWith(['a'])
    deps.map.set('b', { state: 'terminated' })
    await vi.advanceTimersByTimeAsync(2000)
    expect(await p).toEqual(['a', 'b'])
    expect(onConfirmed).toHaveBeenLastCalledWith(['a', 'b'])
  })

  it('gives up after the window with nothing confirmed', async () => {
    const deps = makeDeps({ sessions: { a: { state: 'ACTIVE' } } })
    const onConfirmed = vi.fn()
    const p = reconcileStop(deps, ['a'], { onConfirmed })
    await vi.advanceTimersByTimeAsync(STOP_RECONCILE_TOTAL_MS + STOP_RECONCILE_INTERVAL_MS)
    expect(await p).toEqual([])
    expect(onConfirmed.mock.calls.every(([ids]) => ids.length === 0)).toBe(true)
    // initial check + one per tick until the deadline
    expect(onConfirmed.mock.calls.length).toBe(1 + STOP_RECONCILE_TOTAL_MS / STOP_RECONCILE_INTERVAL_MS)
  })

  it('handles an empty target list and a missing session', async () => {
    const deps = makeDeps()
    expect(await reconcileStop(deps, [], {})).toEqual([])
    const p = reconcileStop(deps, ['ghost'], {})
    await vi.advanceTimersByTimeAsync(STOP_RECONCILE_TOTAL_MS + 2000)
    expect(await p).toEqual([])
  })

  it('uses injected sleep / now when given', async () => {
    const deps = makeDeps({ sessions: { a: { state: 'ACTIVE' } } })
    let t = 0
    deps.now = () => t
    deps.sleep = vi.fn(async () => { t += 60000 })
    expect(await reconcileStop(deps, ['a'], {})).toEqual([])
    expect(deps.sleep).toHaveBeenCalledTimes(3) // 0 -> 60k -> 120k -> 180k (>130k)
  })
})

describe('recordStopped / processingAmong', () => {
  it('records ids and the processing subset', async () => {
    const deps = makeDeps()
    const snap = new Map([['a', true], ['b', false]])
    expect(processingAmong(['a', 'b'], snap)).toEqual(['a'])
    expect(await recordStopped(deps, 'p1', ['a', 'b'], snap)).toEqual(['a'])
    expect(deps.legionStore.recordFleetStopped).toHaveBeenCalledWith('p1', ['a', 'b'], ['a'])
  })

  it('swallows a failed record call', async () => {
    const deps = makeDeps()
    deps.legionStore.recordFleetStopped.mockRejectedValue(new Error('x'))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(recordStopped(deps, 'p1', ['a'], new Map())).resolves.toEqual([])
    spy.mockRestore()
  })
})

describe('planResume', () => {
  it('prunes unknown ids and skips ACTIVE / STARTING / deleted sessions', () => {
    const deps = makeDeps({ sessions: {
      a: { state: 'TERMINATED' }, b: { state: 'ACTIVE' }, c: { state: 'starting' }, d: { state: 'ERROR' }
    } })
    const r = planResume(new Set(['a', 'b', 'c', 'd', 'gone', 'other']), deps.sessionStore, ['a', 'b', 'c', 'd', 'e'])
    expect(r.pruned).toEqual(['a', 'b', 'c', 'd'])
    expect(r.toResume).toEqual(['a', 'd'])
  })

  it('an id in the project but absent from the session store is not resumable', () => {
    const deps = makeDeps()
    const r = planResume(['x'], deps.sessionStore, ['x'])
    expect(r).toEqual({ pruned: ['x'], toResume: [] })
  })
})

describe('normalizeBatchPrefs', () => {
  const saved = { batchSize: 10, delaySeconds: 5 }
  it.each([
    [3, 2, { batchSize: 3, delaySeconds: 2 }],
    ['4', '0', { batchSize: 4, delaySeconds: 0 }],
    [0, -1, { batchSize: 10, delaySeconds: 5 }],
    ['', '', { batchSize: 10, delaySeconds: 5 }],
    ['abc', 'x', { batchSize: 10, delaySeconds: 5 }],
    [-3, 1, { batchSize: 1, delaySeconds: 1 }],
    [2.9, 1.9, { batchSize: 2, delaySeconds: 1 }],
    [null, undefined, { batchSize: 10, delaySeconds: 5 }]
  ])('(%s, %s)', (size, delay, expected) => {
    expect(normalizeBatchPrefs(size, delay, saved)).toEqual(expected)
  })
})

describe('dispatchBatches', () => {
  const ids = (n) => Array.from({ length: n }, (_, i) => `s${i + 1}`)

  it.each([
    [0, 3, []],
    [1, 3, [1]],
    [3, 3, [3]],
    [4, 3, [3, 1]],
    [7, 1, [1, 1, 1, 1, 1, 1, 1]]
  ])('%i ids with batch size %i -> batches %j', async (n, size, expected) => {
    const deps = makeDeps()
    const seen = []
    const p = dispatchBatches(deps, ids(n), new Set(), {
      batchSize: size, delaySeconds: 0, onBatch: ({ done }) => seen.push(done)
    })
    await vi.advanceTimersByTimeAsync(0)
    const r = await p
    expect(r.succeeded).toEqual(ids(n))
    const sizes = seen.map((d, i) => d - (seen[i - 1] ?? 0))
    expect(sizes).toEqual(expected)
  })

  it('waits delaySeconds between batches but not after the last', async () => {
    const deps = makeDeps()
    const p = dispatchBatches(deps, ids(3), new Set(), { batchSize: 1, delaySeconds: 2 })
    await vi.advanceTimersByTimeAsync(0)
    expect(deps.sessionStore.startSession).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1999)
    expect(deps.sessionStore.startSession).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(deps.sessionStore.startSession).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(2000)
    expect(deps.sessionStore.startSession).toHaveBeenCalledTimes(3)
    let done = false
    p.then(() => { done = true })
    await vi.advanceTimersByTimeAsync(0) // no trailing delay
    expect(done).toBe(true)
  })

  it('delay 0 never sleeps and a batch is dispatched concurrently', async () => {
    let release
    const gate = new Promise(r => { release = r })
    const deps = makeDeps({ start: vi.fn(() => gate) })
    const p = dispatchBatches(deps, ids(3), new Set(), { batchSize: 3, delaySeconds: 0 })
    await vi.advanceTimersByTimeAsync(0)
    expect(deps.sessionStore.startSession).toHaveBeenCalledTimes(3) // all in flight at once
    release()
    expect((await p).succeeded).toHaveLength(3)
  })

  it('processing ids enqueue the resume message, others start; rejections split by id', async () => {
    const deps = makeDeps({
      enqueue: vi.fn().mockRejectedValue(new Error('q')),
      start: vi.fn().mockImplementation(async (id) => { if (id === 's3') throw new Error('s') })
    })
    const r = await dispatchBatches(deps, ids(3), new Set(['s1']), { batchSize: 10, delaySeconds: 0 })
    expect(deps.queueStore.enqueueMessage).toHaveBeenCalledWith('s1', RESUME_MESSAGE, false)
    expect(deps.sessionStore.startSession).toHaveBeenCalledWith('s2')
    expect(r).toEqual({ succeeded: ['s2'], failed: ['s1', 's3'] })
  })
})

describe('runResumeBatches', () => {
  it('lets the caller drop successes first, then clears them in the snapshot', async () => {
    const order = []
    const deps = makeDeps({ start: vi.fn().mockImplementation(async (id) => { if (id === 's2') throw new Error('x') }) })
    deps.legionStore.clearFleetStopped.mockImplementation(async () => { order.push('clear') })
    const r = await runResumeBatches(deps, 'p1', ['s1', 's2'], new Set(), {
      batchSize: 5, delaySeconds: 0, onSucceeded: () => order.push('local')
    })
    expect(order).toEqual(['local', 'clear'])
    expect(deps.legionStore.clearFleetStopped).toHaveBeenCalledWith('p1', ['s1'])
    expect(r).toEqual({ succeeded: ['s1'], failed: ['s2'] })
  })

  it('does not call clear when nothing succeeded, and tolerates a failing clear', async () => {
    const deps = makeDeps({ start: vi.fn().mockRejectedValue(new Error('x')) })
    await runResumeBatches(deps, 'p1', ['s1'], new Set(), { batchSize: 1, delaySeconds: 0 })
    expect(deps.legionStore.clearFleetStopped).not.toHaveBeenCalled()

    const deps2 = makeDeps()
    deps2.legionStore.clearFleetStopped.mockRejectedValue(new Error('x'))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(runResumeBatches(deps2, 'p1', ['s1'], new Set(), { batchSize: 1, delaySeconds: 0 }))
      .resolves.toMatchObject({ succeeded: ['s1'] })
    spy.mockRestore()
  })

  it('0 ids is a no-op', async () => {
    const deps = makeDeps()
    expect(await runResumeBatches(deps, 'p1', [], new Set(), { batchSize: 3, delaySeconds: 1 }))
      .toEqual({ succeeded: [], failed: [] })
    expect(deps.legionStore.clearFleetStopped).not.toHaveBeenCalled()
  })
})

describe('releaseStarted', () => {
  it('clears only ACTIVE sessions and reports them to the caller first', async () => {
    const deps = makeDeps({ sessions: { a: { state: 'ACTIVE' }, b: { state: 'TERMINATED' }, c: { state: 'active' } } })
    const onReleased = vi.fn()
    const r = await releaseStarted(deps, 'p1', ['a', 'b', 'c', 'gone'], { onReleased })
    expect(r).toEqual(['a', 'c'])
    expect(onReleased).toHaveBeenCalledWith(['a', 'c'])
    expect(deps.legionStore.clearFleetStopped).toHaveBeenCalledWith('p1', ['a', 'c'])
  })

  it('does nothing when none started', async () => {
    const deps = makeDeps({ sessions: { b: { state: 'TERMINATED' } } })
    expect(await releaseStarted(deps, 'p1', ['b'])).toEqual([])
    expect(deps.legionStore.clearFleetStopped).not.toHaveBeenCalled()
  })
})
