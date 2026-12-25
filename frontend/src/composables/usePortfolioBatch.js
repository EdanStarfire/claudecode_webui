import { NO_PROJECT_ID } from '@/utils/portfolioScope'
import { plural } from '@/utils/portfolioPlural'
import { captureStopTargets, dispatchBatches, normalizeBatchPrefs, recordStopped, runResumeBatches } from '@/utils/fleetEngine'

// Portfolio batch Start / Stop / Reset on the selection (issue #2458, P9 PR-B). They act on the selected AND
// shown sessions (D2) through the single P8 confirm slot and the shared fleet engine, so the results and the
// persisted fleet snapshot match the overview's Stop Selected / Start Selected (Resume stays the single undo).
//  - targets are read from the live selection when the confirm opens AND again at Confirm (a session may have
//    changed state meanwhile); 0 targets then does nothing but toast;
//  - the touched projects are marked busy for the run (☰ Actions and project menus show "In progress");
//  - the selection is cleared after a completed run (overview parity); it is untouched by Cancel / Esc.
// Deliberate difference from the overview: Start never targets ERROR sessions (the backend's startable states
// are created / paused / terminated; Restart is the recovery), they count as not applicable (D3).
export const RESET_CONCURRENCY = 3

/** Run `fn` over `list` with at most `limit` in flight. */
export async function pool(list, limit, fn) {
  const queue = [...list]
  const worker = async () => { while (queue.length) await fn(queue.shift()) }
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, worker))
}

const midSentence = (m) => (m > 0 ? ` ${m} mid-turn will be interrupted.` : '')
/**
 * Issue #2540: the Reset confirmation sentence for the targets' effective archiving (`flags`: id -> true | false | null).
 * All archived: the plain sentence; none: no archive kept; otherwise the counts and the sessions that are not archived.
 */
export function resetArchiveSentence(ids, flags, nameOf = (id) => id) {
  const off = ids.filter((id) => flags(id) === false)
  const unknown = ids.filter((id) => flags(id) === null)
  const listed = (list) => {
    const shown = list.slice(0, 5).map(nameOf).join(', ')
    return list.length > 5 ? `${shown} +${list.length - 5} more` : shown
  }
  if (off.length === 0 && unknown.length === 0) return 'the previous run is archived.'
  if (off.length === ids.length) return 'no archive is kept.'
  if (unknown.length === ids.length) return 'the previous run may not be archived.'
  const archived = ids.length - off.length - unknown.length
  const parts = [`${archived} of ${ids.length} will be archived`]
  if (off.length > 0) parts.push(`${off.length} cleared without an archive (${listed(off)})`)
  if (unknown.length > 0) parts.push(`${unknown.length} may not be archived (${listed(unknown)})`)
  return `${parts.join('; ')}.`
}
const lower = (v) => String(v ?? '').toLowerCase()

export function createPortfolioBatch({ selection, fleet, sessionStore, queueStore, legionStore, uiStore, toasts, confirm, busyFlag = null }) {
  const deps = { legionStore, sessionStore, queueStore }
  const nameOf = (id) => sessionStore.getSession(id)?.name || id
  const names = (list) => list.map(nameOf).join(', ')
  const projectOf = (id) => selection.model.projectOf.get(id) ?? sessionStore.getSession(id)?.project_id ?? NO_PROJECT_ID
  const realProject = (pid) => (pid && pid !== NO_PROJECT_ID ? pid : null)

  const selectedCount = () => selection.selectedShown.length
  const startIds = () => selection.info.start
  const stopIds = () => selection.info.stop
  const resetIds = () => selection.info.reset

  /** Counts for the bar (live: they follow a session's state change at once). */
  const counts = () => ({ start: startIds().length, stop: stopIds().length, reset: resetIds().length })

  const byProject = (ids) => {
    const map = new Map()
    for (const id of ids) {
      const pid = projectOf(id)
      if (!map.has(pid)) map.set(pid, [])
      map.get(pid).push(id)
    }
    return map
  }
  const busyProjects = (ids) => [...byProject(ids).keys()].filter((pid) => realProject(pid) && fleet.isBusy(pid))

  async function run(ids, fn) {
    const pids = [...byProject(ids).keys()].map(realProject).filter(Boolean)
    pids.forEach((pid) => fleet.setBusy(pid, true))
    if (busyFlag) busyFlag.value = true
    try { return await fn() } finally {
      pids.forEach((pid) => fleet.setBusy(pid, false))
      if (busyFlag) busyFlag.value = false
    }
  }

  /** Common guards before a confirm opens. */
  function guard(ids, verb) {
    if (ids.length === 0) { toasts.push({ kind: 'info', text: `Nothing to ${verb}.` }); return false }
    if (busyProjects(ids).length > 0) {
      toasts.push({ kind: 'warning', text: 'An operation is already in progress. Wait for it to finish.' })
      return false
    }
    return true
  }

  // ---- Stop ---------------------------------------------------------------------------------------
  function askStop({ returnFocus = null } = {}) {
    const ids = stopIds()
    if (!guard(ids, 'stop')) return false
    const m = selection.info.midTurn.length
    return confirm.ask({
      id: 'batch-stop',
      kind: 'stop',
      text: `Stop ${plural(ids.length, 'session')}?${midSentence(m)}`,
      confirmLabel: 'Confirm stop',
      danger: true,
      onConfirm: (_v, { setProgress }) => runStop(setProgress),
    }, { returnFocus })
  }

  async function runStop(setProgress) {
    const total = selectedCount()
    const targets = stopIds().filter((id) => lower(sessionStore.getSession(id)?.state) !== 'terminated')
    if (targets.length === 0) { toasts.push({ kind: 'info', text: 'Nothing to stop.' }); return }
    const skipped = total - targets.length
    const { processingSnapshot } = captureStopTargets(targets.map((id) => sessionStore.getSession(id)))
    setProgress('Stopping…')
    const failed = []
    const succeededIds = []
    await run(targets, async () => {
      const settled = await Promise.allSettled(targets.map((id) => sessionStore.terminateSession(id)))
      targets.forEach((id, i) => (settled[i].status === 'fulfilled' ? succeededIds : failed).push(id))
      // fold into the same fleet snapshot Stop all uses: Resume stays the single undo
      for (const [pid, ids] of byProject(succeededIds)) {
        const real = realProject(pid)
        if (!real) continue
        await recordStopped(deps, real, ids, processingSnapshot)
        await fleet.loadSnapshot(real, { release: false })
      }
    })
    selection.clear()
    const notes = []
    if (skipped > 0) notes.push(`${skipped} already stopped`)
    if (failed.length > 0) notes.push(`${failed.length} failed: ${names(failed)}`)
    toasts.push({
      kind: failed.length > 0 ? 'danger' : 'success',
      text: `Stopped ${succeededIds.length} of ${total} selected${notes.length ? ` (${notes.join(', ')})` : ''}`,
    })
  }

  // ---- Start --------------------------------------------------------------------------------------
  function askStart({ returnFocus = null } = {}) {
    const ids = startIds()
    if (!guard(ids, 'start')) return false
    return confirm.ask({
      id: 'batch-start',
      kind: 'start',
      text: `Start ${plural(ids.length, 'session')} in batches of`,
      confirmLabel: 'Confirm start',
      fields: [
        { key: 'batchSize', label: 'batch size', type: 'number', initial: String(uiStore.resumeBatchSize), min: 1 },
        { key: 'delay', label: 'delay (s)', type: 'number', initial: String(uiStore.resumeBatchDelaySeconds), min: 0 },
      ],
      validate: (values) => fleet.parsePrefs(values).error,
      onConfirm: (values, { setProgress }) => runStart(values, setProgress),
    }, { returnFocus })
  }

  async function runStart(values, setProgress) {
    const prefs = normalizeBatchPrefs(values.batchSize, values.delay, {
      batchSize: uiStore.resumeBatchSize, delaySeconds: uiStore.resumeBatchDelaySeconds,
    })
    const total = selectedCount()
    const targets = startIds()
    if (targets.length === 0) { toasts.push({ kind: 'info', text: 'Nothing to start.' }); return }
    const inError = selection.selectedShown.filter((id) => lower(sessionStore.getSession(id)?.state) === 'error').length
    const alreadyActive = total - targets.length - inError
    const groups = byProject(targets)
    // the persisted snapshot says which stopped sessions were mid-turn: those get the resume message instead of a plain start
    await Promise.all([...groups.keys()].map((pid) => realProject(pid) && fleet.loadSnapshot(pid, { release: false })))
    let done = 0
    const succeeded = []
    const failed = []
    const progress = (n) => {
      setProgress(`Started ${n} of ${targets.length}`)
      toasts.push({ kind: 'info', key: 'batch-start', text: `Started ${n} of ${targets.length}` })
    }
    setProgress(`Started 0 of ${targets.length}`)
    await run(targets, async () => {
      for (const [pid, ids] of groups) {
        const real = realProject(pid)
        const snap = real ? fleet.snapshots.value.get(real) : null
        const processing = snap?.status === 'ok' ? snap.processing : new Set()
        const base = done
        const opts = {
          ...prefs,
          onBatch: ({ done: d }) => progress(base + d),
          onSucceeded: (okIds) => { okIds.forEach((id) => { snap?.stopped.delete(id); snap?.processing.delete(id) }) },
        }
        let r
        if (real) r = await runResumeBatches(deps, real, ids, processing, opts)
        else r = await dispatchBatches(deps, ids, processing, opts)
        done = base + ids.length
        succeeded.push(...r.succeeded)
        failed.push(...r.failed)
        if (real) await fleet.loadSnapshot(real)
      }
    })
    selection.clear()
    const notes = []
    if (alreadyActive > 0) notes.push(`${alreadyActive} already active`)
    if (inError > 0) notes.push(`${inError} in error, use Restart`)
    if (failed.length > 0) notes.push(`${failed.length} failed: ${names(failed)}`)
    toasts.push({
      kind: failed.length > 0 ? 'danger' : 'success',
      key: 'batch-start', // replaces the progress toast in place
      text: `Started ${succeeded.length} of ${total} selected${notes.length ? ` (${notes.join(', ')})` : ''}`,
    })
  }

  // ---- Reset --------------------------------------------------------------------------------------
  function askReset({ returnFocus = null } = {}) {
    const ids = resetIds()
    if (!guard(ids, 'reset')) return false
    // live getter: follows the targets as they are re-evaluated (AC3), archiving read from the store's effective config
    const flags = (id) => sessionStore.archiveOnResetDelete(id)
    return confirm.ask({
      id: 'batch-reset',
      kind: 'reset',
      get text() {
        const now = resetIds()
        const mid = selection.info.resetMidTurn.length
        return `Reset ${plural(now.length, 'session')}? Each conversation is cleared and restarted; ${resetArchiveSentence(now, flags, nameOf)}${midSentence(mid)}`
      },
      confirmLabel: 'Confirm reset',
      danger: true,
      onConfirm: (_v, { setProgress }) => runReset(setProgress),
    }, { returnFocus })
  }

  async function runReset(setProgress) {
    const total = selectedCount()
    const targets = resetIds()
    if (targets.length === 0) { toasts.push({ kind: 'info', text: 'Nothing to reset.' }); return }
    const skipped = total - targets.length
    let finished = 0
    const failed = []
    const report = () => {
      setProgress(`Reset ${finished} of ${targets.length}`)
      toasts.push({ kind: 'info', key: 'batch-reset', text: `Reset ${finished} of ${targets.length}` })
    }
    setProgress(`Reset 0 of ${targets.length}`)
    await run(targets, () => pool(targets, RESET_CONCURRENCY, async (id) => {
      try {
        const res = await sessionStore.resetSession(id)
        if (res?.success === false) failed.push(id)
      } catch (e) {
        console.error('Reset failed for', id, e)
        failed.push(id)
      }
      finished++
      report()
    }))
    selection.clear()
    const ok = targets.length - failed.length
    const notes = []
    if (skipped > 0) notes.push(`${skipped} starting or stopping`)
    if (failed.length > 0) notes.push(`${failed.length} failed: ${names(failed)}`)
    toasts.push({
      kind: failed.length > 0 ? 'danger' : 'success',
      key: 'batch-reset',
      text: `Reset ${ok} of ${total} selected${notes.length ? ` (${notes.join(', ')})` : ''}`,
    })
  }

  return { counts, askStop, askStart, askReset }
}
