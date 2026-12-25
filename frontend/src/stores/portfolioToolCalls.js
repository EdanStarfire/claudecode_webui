import { defineStore } from 'pinia'
import { shallowRef } from 'vue'
import { apiGet } from '@/utils/api'
import { retryDelayMs } from '@/utils/retryAfter'

// Issue #2563: tool call detail of the turn panel (GET .../turns/{n}/tool-calls/{tool_use_id}). Memory only, never persisted:
// a bounded LRU (MAX_ENTRIES entries / MAX_BYTES of estimated content), at most CONCURRENCY requests in flight (the rest
// queue), one AbortController per entry, cleared on session switch and panel close. A detail is fetched on first expand
// and again only when the call's revision (`status|completed_at`) changed, so a call that finishes while its detail is
// open refreshes itself without any polling.
export const MAX_ENTRIES = 20
export const MAX_BYTES = 2 * 1024 * 1024
export const CONCURRENCY = 3
export const RETRY_TRIES = 3
export const RETRY_DELAY_MS = 2000
const RETRYABLE = new Set(['index_building', 'turns_busy'])

const errCode = (e) => {
  const d = e?.data?.detail
  return (d && typeof d === 'object' ? d.code : null) ?? null
}
const isAbort = (e) => e?.name === 'AbortError' || /abort/i.test(e?.message || '')

/** Rough size of a detail payload in bytes (text, image data and the serialized input). */
export function estimateBytes(data) {
  if (!data) return 0
  let n = 256
  try { n += JSON.stringify(data.input ?? null).length } catch { /* unserializable input counts as nothing */ }
  for (const b of data.result?.blocks || []) n += (b.text?.length || 0) + (b.data?.length || 0)
  return n + (data.error?.length || 0)
}

export const usePortfolioToolCallsStore = defineStore('portfolioToolCalls', () => {
  const entries = shallowRef(new Map()) // key -> {key, status, data, error, retryAfter, rev, bytes}
  const aborts = new Map()
  const queue = []
  let active = 0

  const entryOf = (key) => entries.value.get(key) || null
  function put(key, entry) {
    const next = new Map(entries.value)
    next.delete(key) // re-insert = most recently used
    next.set(key, entry)
    let bytes = 0
    for (const e of next.values()) bytes += e.bytes || 0
    for (const k of next.keys()) {
      if (next.size <= MAX_ENTRIES && bytes <= MAX_BYTES) break
      if (k === key || next.get(k).status === 'loading') continue
      bytes -= next.get(k).bytes || 0
      next.delete(k)
      aborts.get(k)?.abort()
      aborts.delete(k)
    }
    entries.value = next
  }
  const touch = (key) => { const e = entryOf(key); if (e) put(key, e) }

  async function run(job) {
    const { key, url, rev, ac } = job
    let lastErr = null
    for (let attempt = 1; attempt <= RETRY_TRIES; attempt++) {
      try {
        const data = await apiGet(url, { signal: ac.signal })
        if (aborts.get(key) !== ac) return
        put(key, { key, status: 'ready', data, error: null, retryAfter: null, rev, bytes: estimateBytes(data) })
        return
      } catch (e) {
        if (isAbort(e) || aborts.get(key) !== ac) return
        lastErr = e
        const retry = e?.status === 503 && RETRYABLE.has(errCode(e) ?? e?.data?.detail ?? 'index_building')
        if (!retry || attempt === RETRY_TRIES) break
        await new Promise((r) => setTimeout(r, retryDelayMs(e, RETRY_DELAY_MS * attempt)))
        if (ac.signal.aborted || aborts.get(key) !== ac) return
      }
    }
    const e = lastErr
    if (e?.status === 404 && ['turn_not_found', 'tool_call_not_found'].includes(errCode(e))) {
      put(key, { key, status: 'not_found', data: null, error: null, retryAfter: null, rev, bytes: 0 })
    } else {
      put(key, {
        key, status: 'error', data: entryOf(key)?.data ?? null, retryAfter: typeof e?.retryAfter === 'number' ? e.retryAfter : null, rev, bytes: 0,
        error: (typeof e?.message === 'string' && e.message) || 'Could not load the tool call',
      })
    }
  }
  function pump() {
    while (active < CONCURRENCY && queue.length) {
      const job = queue.shift()
      if (aborts.get(job.key) !== job.ac) continue // superseded or cleared while queued
      active++
      run(job).finally(() => { active--; pump() })
    }
  }

  /**
   * Make sure `key` is loaded (or loading) for revision `rev`. A ready entry of the same revision is only touched (LRU);
   * a different revision or a failed one is fetched again, keeping the old data on screen meanwhile.
   */
  function request(key, url, rev = '') {
    const cur = entryOf(key)
    if (cur && cur.rev === rev && (cur.status === 'ready' || cur.status === 'loading' || cur.status === 'not_found')) { touch(key); return }
    aborts.get(key)?.abort()
    const ac = new AbortController()
    aborts.set(key, ac)
    put(key, { key, status: 'loading', data: cur?.data ?? null, error: null, retryAfter: null, rev, bytes: cur?.bytes || 0 })
    queue.push({ key, url, rev, ac })
    pump()
  }
  const retry = (key, url) => request(key, url, `${entryOf(key)?.rev ?? ''}#retry${Date.now()}`)

  /** Drop everything (session switch, panel close): in-flight requests are aborted, queued ones never start. */
  function clear() {
    for (const ac of aborts.values()) ac.abort()
    aborts.clear()
    queue.length = 0
    entries.value = new Map()
  }
  const $reset = () => { clear(); active = 0 }

  return { entries, entryOf, request, retry, clear, $reset }
})
