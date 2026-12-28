import { defineStore } from 'pinia'
import { shallowRef } from 'vue'
import { apiGet } from '@/utils/api'
import { retryDelayMs } from '@/utils/retryAfter'
import { turnOffsets, turnOfOffset } from '@/utils/portfolioSearch'

// Issue #2618: history index cache of the turn panel search. One request per viewed session / archived run (the payload is
// O(turns), ~60 bytes each), refetched when a search page answers with another `history_id`. 503 index_building is retried
// like the turns store. Memory only; cleared on panel close and session / run switch.
export const RETRY_TRIES = 4
export const RETRY_DELAY_MS = 2000

const isAbort = (e) => e?.name === 'AbortError' || /abort/i.test(e?.message || '')

export const usePortfolioSearchStore = defineStore('portfolioSearch', () => {
  const entries = shallowRef(new Map()) // key -> {status: 'loading'|'ready'|'error', historyId, offsets, error}
  const flights = new Map() // key -> {promise, ac}

  const entryOf = (key) => entries.value.get(key) || null
  function put(key, entry) {
    const next = new Map(entries.value)
    next.set(key, entry)
    entries.value = next
  }

  async function fetchIndex(url, signal) {
    let lastErr = null
    for (let attempt = 1; attempt <= RETRY_TRIES; attempt++) {
      try {
        return await apiGet(url, { signal })
      } catch (e) {
        lastErr = e
        if (isAbort(e) || e?.status !== 503 || attempt === RETRY_TRIES) throw e
        await new Promise((r) => setTimeout(r, retryDelayMs(e, RETRY_DELAY_MS * attempt)))
        if (signal?.aborted) throw lastErr
      }
    }
    throw lastErr
  }

  /**
   * Loads the index of `key` from `url` unless it is loaded for `historyId` (any id when null) and not older than `maxAgeMs`
   * (new turns of a live session only ever append, so an old index still places every older hit). Resolves to the entry.
   */
  function ensure(key, url, { historyId = null, maxAgeMs = Infinity } = {}) {
    const cur = entryOf(key)
    if (cur?.status === 'ready' && (!historyId || cur.historyId === historyId) && Date.now() - cur.at <= maxAgeMs) return Promise.resolve(cur)
    const flight = flights.get(key)
    if (flight) return flight.promise
    const ac = new AbortController()
    put(key, { status: 'loading', at: 0, historyId: null, offsets: [], error: '' })
    const promise = fetchIndex(url, ac.signal).then((data) => {
      const entry = { status: 'ready', at: Date.now(), historyId: data?.history_id ?? null, offsets: turnOffsets(data?.turns), error: '' }
      if (flights.get(key)?.ac === ac) put(key, entry)
      return entry
    }, (e) => {
      const entry = { status: 'error', at: 0, historyId: null, offsets: [], error: (typeof e?.message === 'string' && e.message) || 'Could not load the history index' }
      if (!isAbort(e) && flights.get(key)?.ac === ac) put(key, entry)
      return entry
    }).finally(() => { if (flights.get(key)?.ac === ac) flights.delete(key) })
    flights.set(key, { promise, ac })
    return promise
  }

  /** Turn number of a hit's cursor offset (see `turnOfOffset`), null while the index is unavailable. */
  const turnOf = (key, offset) => {
    const e = entryOf(key)
    return e?.status === 'ready' ? turnOfOffset(e.offsets, offset) : null
  }

  function clear() {
    for (const f of flights.values()) f.ac.abort()
    flights.clear()
    entries.value = new Map()
  }

  return { entries, entryOf, ensure, turnOf, clear }
})
