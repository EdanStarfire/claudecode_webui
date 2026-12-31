// Fleet engine (issue #2441, PR-A): the Stop All / Resume algorithms that used to
// live inline in the project overview. Pure of Vue and Pinia: every store is
// injected through `deps` ({legionStore, sessionStore, queueStore, sleep?, now?}),
// and local state (refs, toasts, strings) stays with the caller, which mutates it
// through the callbacks at the same moments as before.

export const RESUME_MESSAGE = "Your session was stopped using an emergency stop feature, and is now being allowed to resume. If you had anything you were mid-progress on, continue it now. Otherwise, you are back online and ready to help."

// Issue #1933: bounded window to let Backend's still-running-in-the-background
// halt-all catch up after the HTTP request itself failed/timed out client-side.
// Aligned with (and a bit above) src/routers/relay.py's 120s halt-all relay
// timeout — in the worst case the HTTP call doesn't fail until that ceiling,
// so the reconciliation window has to be at least that long to have any chance
// of observing Backend actually finish, not just of catching an early network
// blip. The 2s poll interval stays cheap regardless of how long the window is:
// each tick only reads already-live sessionStore state, no extra network calls.
export const STOP_RECONCILE_TOTAL_MS = 130000
export const STOP_RECONCILE_INTERVAL_MS = 2000

const defaultSleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

function upper(state) {
  return state?.toUpperCase?.()
}

function isSessionTerminated(deps, sessionId) {
  return upper(deps.sessionStore.getSession(sessionId)?.state) === 'TERMINATED'
}

/**
 * Snapshot is_processing before termination (sessions may be mid-task) and pick
 * the targets. Already-TERMINATED sessions are excluded — mirrors
 * emergency_halt_all()'s own exclusion (legion_coordinator.py), so a session
 * stopped earlier for unrelated reasons is not folded into this Stop All's
 * fleet snapshot on the failure path.
 */
export function captureStopTargets(sessions) {
  return {
    processingSnapshot: new Map(sessions.map(s => [s.session_id, !!s.is_processing])),
    targetIds: sessions.filter(s => upper(s.state) !== 'TERMINATED').map(s => s.session_id)
  }
}

/**
 * Halt-all request. Resolves `{stopped, failed, total, wasProcessing}`; rejects
 * with the request error (the caller then reconciles). The Backend already
 * persisted the snapshot server-side (issue #2159): no record call here.
 */
export async function runStopAll(deps, projectId, processingSnapshot) {
  const result = await deps.legionStore.haltAll(projectId)
  const stopped = result.stopped_session_ids ?? []
  const failed = result.failed_sessions ?? []
  return {
    stopped,
    failed,
    total: result.total_sessions,
    wasProcessing: stopped.filter(id => processingSnapshot.get(id))
  }
}

/**
 * Failure-path reconciliation: poll live session state for the bounded window.
 * `onConfirmed(confirmedIds)` is awaited on the initial check and on every tick,
 * so Resume reflects newly-confirmed sessions progressively rather than only at
 * the end of the window. Returns the confirmed ids.
 */
export async function reconcileStop(deps, targetIds, { onConfirmed } = {}) {
  const sleep = deps.sleep ?? defaultSleep
  const now = deps.now ?? Date.now
  const deadline = now() + STOP_RECONCILE_TOTAL_MS
  const confirmedOf = () => targetIds.filter(id => isSessionTerminated(deps, id))
  let confirmedStopped = confirmedOf()
  await onConfirmed?.(confirmedStopped)

  while (confirmedStopped.length < targetIds.length && now() < deadline) {
    await sleep(STOP_RECONCILE_INTERVAL_MS)
    confirmedStopped = confirmedOf()
    await onConfirmed?.(confirmedStopped)
  }
  return confirmedStopped
}

/**
 * Merge newly-confirmed stops into the persisted fleet snapshot (merge, not
 * overwrite: Stop Selected can record into the same project concurrently).
 * Returns the processing subset it recorded. Never throws.
 */
export async function recordStopped(deps, projectId, confirmedStopped, processingSnapshot) {
  const wasProcessing = confirmedStopped.filter(id => processingSnapshot.get(id))
  try {
    await deps.legionStore.recordFleetStopped(projectId, confirmedStopped, wasProcessing)
  } catch (err) {
    console.error('Failed to record fleet snapshot:', err)
  }
  return wasProcessing
}

/** Ids of a snapshot's processing subset, among the confirmed ones. */
export function processingAmong(confirmedStopped, processingSnapshot) {
  return confirmedStopped.filter(id => processingSnapshot.get(id))
}

/**
 * Prune the snapshot against the project's live sessions and pick what can be
 * resumed (known, and not already ACTIVE / STARTING).
 */
export function planResume(stoppedIds, sessionStore, projectSessionIds) {
  const allIds = new Set(projectSessionIds)
  const pruned = [...stoppedIds].filter(id => allIds.has(id))
  const toResume = pruned.filter(id => {
    const s = sessionStore.getSession(id)
    if (!s) return false
    const state = upper(s.state) || s.state
    return state !== 'ACTIVE' && state !== 'STARTING'
  })
  return { pruned, toResume }
}

/** Batch size / delay validation; invalid input falls back to the saved prefs. */
export function normalizeBatchPrefs(sizeInput, delayInput, saved) {
  const batchSize = Math.max(1, parseInt(sizeInput, 10) || saved.batchSize)
  const rawDelay = parseInt(delayInput, 10)
  const delaySeconds = Number.isFinite(rawDelay) && rawDelay >= 0
    ? rawDelay
    : saved.delaySeconds
  return { batchSize, delaySeconds }
}

/**
 * Throttle (issue #1733): sequential batches of `batchSize`, each batch settled
 * together; processing sessions get the resume message enqueued, others are
 * started. No delay after the last batch. `onBatch({done, total})` runs after
 * each batch. Returns `{succeeded, failed}` in input order.
 */
export async function dispatchBatches(deps, ids, processingSet, { batchSize, delaySeconds, onBatch } = {}) {
  const sleep = deps.sleep ?? defaultSleep
  const settled = []
  for (let i = 0; i < ids.length; i += batchSize) {
    const chunk = ids.slice(i, i + batchSize)
    const chunkSettled = await Promise.allSettled(
      chunk.map(id =>
        processingSet.has(id)
          ? deps.queueStore.enqueueMessage(id, RESUME_MESSAGE, false)
          : deps.sessionStore.startSession(id)
      )
    )
    settled.push(...chunkSettled)
    onBatch?.({ done: settled.length, total: ids.length })

    const isLastBatch = i + batchSize >= ids.length
    if (delaySeconds > 0 && !isLastBatch) {
      await sleep(delaySeconds * 1000)
    }
  }
  return {
    succeeded: ids.filter((_, i) => settled[i].status === 'fulfilled'),
    failed: ids.filter((_, i) => settled[i].status === 'rejected')
  }
}

/**
 * Resume: dispatch the batches, let the caller drop the successes from its local
 * snapshot (`onSucceeded`), then clear them from the persisted one. Failures stay
 * in the snapshot for retry.
 */
export async function runResumeBatches(deps, projectId, toResume, processingSet, opts = {}) {
  const { succeeded, failed } = await dispatchBatches(deps, toResume, processingSet, opts)
  opts.onSucceeded?.(succeeded)
  if (succeeded.length > 0) {
    try {
      await deps.legionStore.clearFleetStopped(projectId, succeeded)
    } catch (err) {
      console.error('Failed to clear fleet snapshot for resumed sessions:', err)
    }
  }
  return { succeeded, failed }
}

/**
 * Drop sessions that are already ACTIVE from the persisted snapshot.
 * `onReleased(ids)` lets the caller update its local copy first. Returns the ids.
 */
export async function releaseStarted(deps, projectId, ids, { onReleased } = {}) {
  const started = [...ids].filter(id => upper(deps.sessionStore.getSession(id)?.state) === 'ACTIVE')
  if (started.length === 0) return started
  onReleased?.(started)
  try {
    await deps.legionStore.clearFleetStopped(projectId, started)
  } catch (err) {
    console.error('Failed to clear fleet snapshot for released sessions:', err)
  }
  return started
}
