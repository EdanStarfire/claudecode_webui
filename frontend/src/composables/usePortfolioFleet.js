import { shallowRef } from 'vue'
import { plural, pluralOf } from '@/utils/portfolioPlural'
import {
  captureStopTargets, normalizeBatchPrefs, planResume, reconcileStop, recordStopped,
  releaseStarted, runResumeBatches, runStopAll,
} from '@/utils/fleetEngine'

// Portfolio fleet operations (issue #2441, P8): Stop all / Resume per project and across projects,
// on the shared engine (utils/fleetEngine.js). Instance state, provided by PortfolioView through
// providePortfolioActions. The persisted fleet snapshot (backend) is the only cross-surface state: it is
// read per project (concurrency 4), re-read just before a confirm opens, and re-read after every operation.
const CONCURRENCY = 4
const isMidTurn = (s) => !!s && (!!s.is_processing || String(s.state).toLowerCase() === 'paused')

export function createPortfolioFleet({ legionStore, sessionStore, queueStore, projectStore, uiStore, toasts, confirm }) {
  const deps = { legionStore, sessionStore, queueStore }
  // projectId -> {status: 'ok' | 'unknown', stopped: Set, processing: Set}
  const snapshots = shallowRef(new Map())
  const busy = shallowRef(new Set())
  const touch = (map) => { snapshots.value = new Map(map) }

  const projectName = (pid) => projectStore.getProject(pid)?.name || 'this project'
  const sessionIds = (pid) => projectStore.getProject(pid)?.session_ids ?? []
  const sessionsOf = (pid) => sessionIds(pid).map((id) => sessionStore.getSession(id)).filter(Boolean)
  const nameOf = (id) => sessionStore.getSession(id)?.name || id

  function setBusy(pid, on) {
    const next = new Set(busy.value)
    if (on) next.add(pid); else next.delete(pid)
    busy.value = next
  }
  const isBusy = (pid) => busy.value.has(pid)

  /** Sessions a Stop all would act on (the engine's target rule, one copy). */
  function stopTargets(pid) {
    const sessions = sessionsOf(pid)
    const { targetIds } = captureStopTargets(sessions)
    const ids = new Set(targetIds)
    return sessions.filter((s) => ids.has(s.session_id))
  }
  const stopCount = (pid) => stopTargets(pid).length
  const midTurnCount = (pid) => stopTargets(pid).filter(isMidTurn).length

  /** Resumable count from the snapshot, or null when it is not (yet) known: never a silent 0. */
  function resumeCount(pid) {
    const snap = snapshots.value.get(pid)
    if (!snap || snap.status !== 'ok') return null
    return planResume(snap.stopped, sessionStore, sessionIds(pid)).toResume.length
  }

  // `release`: also drop sessions that are already ACTIVE (done on page loads / before a confirm; NOT right after
  // a stop, when the live poll may not have flipped the sessions to TERMINATED yet and the backend's entries are valid).
  async function loadSnapshot(pid, { release = true } = {}) {
    const map = snapshots.value
    try {
      const data = await legionStore.getFleetSnapshot(pid)
      const snap = {
        status: 'ok',
        stopped: new Set(data?.stopped_session_ids || []),
        processing: new Set(data?.processing_session_ids || []),
      }
      map.set(pid, snap)
      touch(map)
      // sessions another surface already started leave the snapshot (same as the Overview on mount)
      if (release) await releaseStarted(deps, pid, [...snap.stopped], {
        onReleased: (ids) => { ids.forEach((id) => { snap.stopped.delete(id); snap.processing.delete(id) }); touch(map) },
      })
    } catch (err) {
      console.error('Failed to load fleet snapshot:', err)
      map.set(pid, { status: 'unknown', stopped: new Set(), processing: new Set() })
      touch(map)
    }
  }

  async function loadSnapshots(pids) {
    const queue = [...new Set(pids)]
    const worker = async () => { while (queue.length) await loadSnapshot(queue.shift()) }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker))
  }

  // ---- Stop all -------------------------------------------------------------------------------
  async function stopOne(pid, setProgress) {
    const { processingSnapshot, targetIds } = captureStopTargets(sessionsOf(pid))
    const out = { pid, name: projectName(pid), total: targetIds.length, stopped: 0, failed: [], timedOut: false, error: null }
    try {
      const r = await runStopAll(deps, pid, processingSnapshot)
      out.stopped = r.stopped.length
      out.total = r.total ?? targetIds.length
      out.failed = r.failed.map(([id, err]) => ({ name: nameOf(id), err }))
    } catch (err) {
      out.timedOut = true
      out.error = err?.message || String(err)
      setProgress?.(`Checking which sessions stopped… 0 of ${targetIds.length}`)
      const confirmed = await reconcileStop(deps, targetIds, {
        onConfirmed: async (ids) => {
          if (ids.length > 0) await recordStopped(deps, pid, ids, processingSnapshot)
          setProgress?.(`Checking which sessions stopped… ${ids.length} of ${targetIds.length}`)
        },
      })
      out.stopped = confirmed.length
    }
    await loadSnapshot(pid, { release: false })
    return out
  }

  function stopToast(o) {
    if (o.timedOut) {
      if (o.total > 0 && o.stopped === o.total) {
        return { kind: 'warning', text: `Stop request for ${o.name} timed out, but all ${plural(o.total, 'session')} were confirmed stopped.` }
      }
      if (o.stopped > 0) {
        return { kind: 'warning', text: `Stop request for ${o.name} timed out, but ${pluralOf(o.stopped, o.total, 'session')} were confirmed stopped.` }
      }
      return { kind: 'danger', text: `Stop all failed for ${o.name}: ${o.error}` }
    }
    if (o.failed.length > 0) {
      const names = o.failed.map((f) => `${f.name} (${f.err})`).join(', ')
      return { kind: 'danger', text: `Stopped ${pluralOf(o.stopped, o.total, 'session')} in ${o.name}. Failed: ${names}.` }
    }
    return { kind: 'success', text: `Stopped ${plural(o.stopped, 'session')} in ${o.name}.` }
  }

  function aggregateStopToast(outcomes) {
    const bad = outcomes.filter((o) => o.failed.length > 0 || o.timedOut)
    const fullyOk = outcomes.filter((o) => !bad.includes(o))
    const sessions = outcomes.reduce((n, o) => n + o.stopped, 0)
    if (bad.length === 0) return { kind: 'success', text: `Stopped ${plural(sessions, 'session')} in ${plural(outcomes.length, 'project')}.` }
    const detail = bad.map((o) => {
      if (o.timedOut && o.stopped === o.total && o.total > 0) return `${o.name} (timed out, all ${o.total} confirmed)`
      if (o.timedOut) return `${o.name} (timed out, ${o.stopped} of ${o.total} confirmed${o.stopped === 0 ? `: ${o.error}` : ''})`
      return `${o.name} (${plural(o.failed.length, 'session')}: ${o.failed.map((f) => f.name).join(', ')})`
    }).join('; ')
    const allConfirmed = bad.every((o) => o.timedOut && o.stopped === o.total && o.total > 0)
    return {
      kind: allConfirmed ? 'warning' : 'danger',
      text: `${pluralOf(fullyOk.length + (allConfirmed ? bad.length : 0), outcomes.length, 'project')} stopped${allConfirmed ? '' : '; failed'}: ${detail}.`,
    }
  }

  const midSentence = (m) => (m > 0 ? ` ${m} mid-turn will be interrupted.` : '')

  /** Ask, then stop one project (pids.length === 1) or several in turn. */
  function askStop(pids, { returnFocus = null } = {}) {
    const list = pids.filter((pid) => stopCount(pid) > 0 && !isBusy(pid))
    if (list.length === 0) { toasts.push({ kind: 'info', text: 'Nothing to stop.' }); return false }
    const n = list.reduce((a, pid) => a + stopCount(pid), 0)
    const m = list.reduce((a, pid) => a + midTurnCount(pid), 0)
    const multi = list.length > 1
    return confirm.ask({
      id: `stop:${list.join(',')}`,
      kind: 'stop',
      context: multi ? null : projectName(list[0]),
      text: multi ? `Stop ${plural(n, 'session')} in ${plural(list.length, 'project')}?${midSentence(m)}` : `Stop ${plural(n, 'session')}?${midSentence(m)}`,
      confirmLabel: 'Stop all',
      danger: true,
      onConfirm: async (_v, { setProgress }) => {
        const outcomes = []
        list.forEach((pid) => setBusy(pid, true))
        try {
          for (let i = 0; i < list.length; i++) {
            const pid = list[i]
            setProgress(multi ? `Project ${i + 1} of ${list.length}: ${projectName(pid)}…` : 'Stopping…')
            outcomes.push(await stopOne(pid, (t) => setProgress(multi ? `Project ${i + 1} of ${list.length}: ${t}` : t)))
          }
        } finally {
          list.forEach((pid) => setBusy(pid, false))
        }
        toasts.push(multi ? aggregateStopToast(outcomes) : stopToast(outcomes[0]))
      },
    }, { returnFocus })
  }

  // ---- Resume ---------------------------------------------------------------------------------
  function parsePrefs(values) {
    const size = String(values.batchSize ?? '').trim()
    const delay = String(values.delay ?? '').trim()
    if (!/^\d+$/.test(size) || Number(size) < 1) return { error: 'Batch size must be a whole number of at least 1.' }
    if (!/^\d+$/.test(delay)) return { error: 'Delay must be a whole number of seconds (0 or more).' }
    return { error: null }
  }

  async function resumeOne(pid, prefs, onBatch) {
    const snap = snapshots.value.get(pid)
    const out = { pid, name: projectName(pid), total: 0, succeeded: 0, failed: [] }
    if (!snap || snap.status !== 'ok') return out
    const { toResume } = planResume(snap.stopped, sessionStore, sessionIds(pid))
    out.total = toResume.length
    if (toResume.length === 0) return out
    const r = await runResumeBatches(deps, pid, toResume, snap.processing, {
      ...prefs,
      onBatch: ({ done, total }) => onBatch?.(done, total),
      onSucceeded: (ids) => { ids.forEach((id) => { snap.stopped.delete(id); snap.processing.delete(id) }); touch(snapshots.value) },
    })
    out.succeeded = r.succeeded.length
    out.failed = r.failed.map(nameOf)
    await loadSnapshot(pid)
    return out
  }

  /** Re-read the snapshots, then ask and resume (one project, or several in turn). */
  async function askResume(pids, { returnFocus = null } = {}) {
    await loadSnapshots(pids)
    if (pids.some((pid) => snapshots.value.get(pid)?.status === 'unknown')) {
      toasts.push({ kind: 'warning', text: 'The stopped-session snapshot could not be read. Try again.' })
      return false
    }
    const list = pids.filter((pid) => resumeCount(pid) > 0 && !isBusy(pid))
    if (list.length === 0) { toasts.push({ kind: 'info', text: 'Nothing to resume.' }); return false }
    const n = list.reduce((a, pid) => a + resumeCount(pid), 0)
    const multi = list.length > 1
    return confirm.ask({
      id: `resume:${list.join(',')}`,
      kind: 'resume',
      context: multi ? null : projectName(list[0]),
      text: multi ? `Resume ${plural(n, 'session')} in ${plural(list.length, 'project')} in batches of` : `Resume ${plural(n, 'session')} in batches of`,
      confirmLabel: 'Resume',
      fields: [
        { key: 'batchSize', label: 'batch size', type: 'number', initial: String(uiStore.resumeBatchSize), min: 1 },
        { key: 'delay', label: 'delay (s)', type: 'number', initial: String(uiStore.resumeBatchDelaySeconds), min: 0 },
      ],
      validate: (values) => parsePrefs(values).error,
      onConfirm: async (values, { setProgress }) => {
        const prefs = normalizeBatchPrefs(values.batchSize, values.delay, {
          batchSize: uiStore.resumeBatchSize, delaySeconds: uiStore.resumeBatchDelaySeconds,
        })
        const outcomes = []
        list.forEach((pid) => setBusy(pid, true))
        try {
          for (let i = 0; i < list.length; i++) {
            const pid = list[i]
            const label = multi ? `Project ${i + 1} of ${list.length}: ${projectName(pid)}` : projectName(pid)
            setProgress(`${label}…`)
            outcomes.push(await resumeOne(pid, prefs, (done, total) => {
              setProgress(`${label}: resumed ${done} of ${total}`)
              if (!multi) toasts.push({ kind: 'info', key: `resume:${pid}`, text: `Resumed ${done} of ${total} in ${projectName(pid)}.` })
            }))
          }
        } finally {
          list.forEach((pid) => setBusy(pid, false))
        }
        toasts.push({ ...resumeToast(outcomes, multi), key: multi ? null : `resume:${list[0]}` })
      },
    }, { returnFocus })
  }

  function resumeToast(outcomes, multi) {
    const total = outcomes.reduce((n, o) => n + o.total, 0)
    const ok = outcomes.reduce((n, o) => n + o.succeeded, 0)
    const failed = outcomes.flatMap((o) => o.failed.map((name) => ({ name, project: o.name })))
    if (failed.length === 0) {
      return { kind: 'success', text: multi ? `Resumed ${plural(ok, 'session')} in ${plural(outcomes.length, 'project')}.` : `Resumed ${plural(ok, 'session')} in ${outcomes[0].name}.` }
    }
    const names = multi ? failed.map((f) => `${f.name} (${f.project})`).join(', ') : failed.map((f) => f.name).join(', ')
    return { kind: 'danger', text: `Resumed ${pluralOf(ok, total, 'session')}; ${failed.length} failed: ${names}.` }
  }

  return {
    snapshots, busy, isBusy, setBusy, loadSnapshot, loadSnapshots, stopCount, midTurnCount, resumeCount,
    askStop, askResume, parsePrefs,
  }
}
