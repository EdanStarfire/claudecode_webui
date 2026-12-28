import { inject, onBeforeUnmount, provide, ref } from 'vue'
import { useSessionStore } from '@/stores/session'
import { useAtAGlanceStore } from '@/stores/atAGlance'
import { provideFollowUpActions } from './useFollowUps'

// Issue #2632 (At a Glance AG2): the page's shared actions, created once by AtAGlanceView and injected into every section
// (each section is its own component so later stages never touch the same file). Sections get: `open` (turn panel), `restart`,
// `markRead` / `markAllRead` with the one Undo, and `toast`. Everything works on the existing per-session endpoints; the page
// itself loads nothing.
const KEY = Symbol('atAGlanceActions')
export const UNDO_MS = 15000
export const MARK_CONCURRENCY = 4

async function pool(items, limit, fn) {
  const results = new Array(items.length)
  let next = 0
  async function worker() {
    while (next < items.length) {
      const i = next++
      try { results[i] = { ok: true, value: await fn(items[i]) } } catch (error) { results[i] = { ok: false, error } }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`

export function provideAtAGlanceActions(host) {
  const sessionStore = useSessionStore()
  const store = useAtAGlanceStore()
  const undo = ref(null) // { ids: string[], text: string } | null
  const busyIds = ref(new Set())
  const restartErrors = ref(new Map())
  let undoTimer = null
  const toast = (kind, text) => host.actions.toasts?.push({ kind, text })

  function clearUndo() {
    clearTimeout(undoTimer)
    undoTimer = null
    undo.value = null
  }
  function offerUndo(ids, text) {
    clearTimeout(undoTimer)
    undo.value = { ids, text }
    undoTimer = setTimeout(clearUndo, UNDO_MS)
  }
  onBeforeUnmount(() => clearTimeout(undoTimer))

  const nameOf = (id) => sessionStore.sessions.get(id)?.name || id

  /** Open the turn panel (`turn`: a number, or 'waiting' for the turn that owns the open request); closing returns focus to `opener`, else to the neighbouring row, else the section heading. */
  function open(entry, opener, listKind, turn = null) {
    const list = listKind === 'unread' ? store.unread : store.blocking
    const i = list.findIndex((e) => e.id === entry.id)
    const neighbour = list[i + 1]?.id ?? list[i - 1]?.id ?? null
    host.openPanel(entry.id, {
      opener,
      turn,
      fallback: () =>
        (neighbour && document.querySelector(`[data-aag-row="${CSS.escape(neighbour)}"] [data-aag-open]`)) ||
        document.querySelector(`[data-aag-heading="${listKind}"]`),
    })
  }

  async function restart(id) {
    if (busyIds.value.has(id)) return
    busyIds.value = new Set(busyIds.value).add(id)
    restartErrors.value = new Map([...restartErrors.value].filter(([k]) => k !== id))
    try {
      const res = await sessionStore.restartSession(id)
      if (res?.success === false) throw new Error(res.error || res.detail || 'Restart refused')
    } catch (e) {
      const message = e?.message || 'Restart failed'
      restartErrors.value = new Map(restartErrors.value).set(id, message)
      toast('danger', `Could not restart ${nameOf(id)}: ${message}`)
    } finally {
      const next = new Set(busyIds.value)
      next.delete(id)
      busyIds.value = next
    }
  }

  async function markRead(id) {
    const name = nameOf(id)
    try {
      await sessionStore.markRead(id)
      offerUndo([id], `Marked ${name} read.`)
      return true
    } catch (e) {
      toast('danger', `Could not mark ${name} read: ${e?.message || 'request failed'}`)
      return false
    }
  }

  /** Marks exactly `ids` (the rows listed at the click). Partial failures are reported; failed sessions stay listed. */
  async function markAllRead(ids) {
    if (!ids.length) return
    const results = await pool(ids, MARK_CONCURRENCY, (id) => sessionStore.markRead(id))
    const done = ids.filter((_, i) => results[i].ok)
    const failed = ids.length - done.length
    if (failed) toast('danger', `Marked ${done.length} read; ${plural(failed, 'session', 'sessions')} could not be marked and stay listed.`)
    if (done.length) offerUndo(done, `Marked ${plural(done.length, 'session', 'sessions')} read.`)
  }

  /** Makes the sessions of the last mark-read unread again (not the exact earlier read position). */
  async function undoLast() {
    const current = undo.value
    if (!current) return
    clearUndo()
    const results = await pool(current.ids, MARK_CONCURRENCY, (id) => sessionStore.markUnread(id))
    const failed = results.filter((r) => !r.ok).length
    if (failed) toast('danger', `Could not restore ${plural(failed, 'session', 'sessions')} to unread.`)
  }

  // AG8: Your next actions, Waiting on others and the Follow up form
  const followUps = provideFollowUpActions({ host, toast, markRead })
  const api = { host, followUps, undo, busyIds, restartErrors, open, restart, markRead, markAllRead, undoLast, dismissUndo: clearUndo }
  provide(KEY, api)
  return api
}

export function useAtAGlanceActions() {
  return inject(KEY)
}
