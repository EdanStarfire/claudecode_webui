import { defineStore } from 'pinia'
import { shallowRef } from 'vue'
import { apiGet } from '@/utils/api'
import { buildTrayItem, sortTrayItems } from '@/utils/portfolioFollowups'

// Issue #2674: the follow-ups of the session shown in the turn panel, WITH their actions, from ONE bounded read
// (`GET /api/sessions/{id}/followups/with-actions`). Memory only, one entry per session, loaded when the panel opens and dropped when
// it moves on. `followup_updated` carries no history, so an event for a loaded session reloads it (coalesced, 250 ms). `load` never throws.
// Entry: {status: loading|ready|error, rows (sorted tray rows), total, truncated, loadedAt}.
const REFRESH_MS = 250

export const usePortfolioFollowupsStore = defineStore('portfolioFollowups', () => {
  const entries = shallowRef(new Map())
  const tokens = new Map()
  const timers = new Map()
  const dirty = new Set() // an event arrived while a load was running

  const entryOf = (id) => entries.value.get(id) || null
  function put(id, entry) {
    const next = new Map(entries.value)
    next.set(id, entry)
    entries.value = next
  }

  async function load(id) {
    if (!id) return null
    const token = (tokens.get(id) || 0) + 1
    tokens.set(id, token)
    const prev = entryOf(id)
    put(id, { ...(prev || { rows: [], total: 0, truncated: false, loadedAt: 0 }), status: prev?.status === 'ready' ? 'ready' : 'loading' })
    try {
      const body = await apiGet(`/api/sessions/${encodeURIComponent(id)}/followups/with-actions`)
      if (tokens.get(id) !== token) return entryOf(id)
      const list = Array.isArray(body?.followups) ? body.followups.filter((f) => f && typeof f.followup_id === 'string') : []
      put(id, { status: 'ready', rows: sortTrayItems(list.map(buildTrayItem)), total: body?.total ?? list.length, truncated: body?.truncated === true, loadedAt: Date.now() })
    } catch {
      if (tokens.get(id) !== token) return entryOf(id)
      put(id, { ...(entryOf(id) || { rows: [], total: 0, truncated: false, loadedAt: 0 }), status: 'error' })
    }
    if (dirty.delete(id)) schedule(id)
    return entryOf(id)
  }

  function schedule(id) {
    clearTimeout(timers.get(id))
    timers.set(id, setTimeout(() => { timers.delete(id); load(id) }, REFRESH_MS))
  }

  /** A follow-up of `followup.session_id` changed: reload when that session is the one shown. */
  function onUpdated(followup) {
    const id = followup?.session_id
    const e = id ? entryOf(id) : null
    if (!e) return
    if (e.status === 'loading') { dirty.add(id); return }
    schedule(id)
  }

  function clear(id) {
    tokens.delete(id)
    dirty.delete(id)
    clearTimeout(timers.get(id))
    timers.delete(id)
    if (!entries.value.has(id)) return
    const next = new Map(entries.value)
    next.delete(id)
    entries.value = next
  }

  function $reset() {
    for (const t of timers.values()) clearTimeout(t)
    timers.clear(); tokens.clear(); dirty.clear()
    entries.value = new Map()
  }

  return { entries, entryOf, load, onUpdated, clear, $reset }
})
