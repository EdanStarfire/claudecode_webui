import { defineStore } from 'pinia'
import { shallowRef } from 'vue'
import { apiGet, apiDelete } from '@/utils/api'
import { resourceSearchKey, linkSearchKey, sortLinksNewestFirst, mergeRegisteredResource } from '@/utils/portfolioTray'

// Issue #2593: data of the turn panel resource/link tray. Memory only, its own state: it never touches the
// gallery store (`resource.js`: currentFilter, resourcesBySession, archiveContext), and archived runs use
// URLs built from explicit ids. One entry per live session or archived run, loaded when the panel opens.
export const RESOURCE_LIMIT = 500

/** Entry key: the live session, or an archived run. */
export function trayKey(sessionId, archive = null) {
  return archive ? `archive:${archive.projectId}:${sessionId}:${archive.archiveId}` : `session:${sessionId}`
}

const blank = () => ({
  status: 'idle', error: null, groups: [], total: 0, hasMore: false, links: [], loadedAt: 0, tried: 0,
  resourceKeys: new Map(), linkKeys: new Map(), readOnly: false, search: null,
})

export const usePortfolioTrayStore = defineStore('portfolioTray', () => {
  const entries = shallowRef(new Map()) // key -> entry (replaced wholesale on every change)
  const targets = new Map() // key -> {sessionId, archive}
  const loads = new Map() // key -> in-flight load token
  const inflight = new Map() // key -> in-flight load promise

  const entryOf = (key) => entries.value.get(key) || null
  function put(key, entry) {
    const next = new Map(entries.value)
    next.set(key, entry)
    entries.value = next
  }
  const withKeys = (e) => {
    const resourceKeys = new Map()
    for (const g of e.groups) resourceKeys.set(g.resource_id, resourceSearchKey(g))
    const linkKeys = new Map()
    for (const l of e.links) linkKeys.set(l.label, linkSearchKey(l))
    return { ...e, resourceKeys, linkKeys }
  }

  const resourcesUrl = (t) => (t.archive
    ? `/api/projects/${t.archive.projectId}/archives/${t.sessionId}/${t.archive.archiveId}/resources`
    : `/api/sessions/${t.sessionId}/resources`)

  /** Load resources and links in parallel (links are live sessions only). A later load supersedes an earlier one. */
  async function load(sessionId, archive = null, { reuse = false } = {}) {
    if (!sessionId) return null
    const key = trayKey(sessionId, archive)
    // `reuse`: join a load already running for this key (several blocks of one panel ask at once)
    if (reuse && inflight.has(key)) return inflight.get(key)
    const p = run(sessionId, archive, key)
    inflight.set(key, p)
    p.finally(() => { if (inflight.get(key) === p) inflight.delete(key) })
    return p
  }
  async function run(sessionId, archive, key) {
    const target = { sessionId, archive }
    targets.set(key, target)
    const token = {}
    loads.set(key, token)
    const prev = entryOf(key) || blank()
    put(key, { ...prev, status: prev.loadedAt ? prev.status : 'loading', error: null, readOnly: !!archive, tried: Date.now() })
    try {
      const [res, links] = await Promise.all([
        apiGet(resourcesUrl(target), { params: { limit: RESOURCE_LIMIT, sort: 'newest' } }),
        archive ? Promise.resolve(null) : apiGet(`/api/sessions/${sessionId}/links`),
      ])
      if (loads.get(key) !== token) return key
      const groups = res.resources || []
      put(key, withKeys({
        ...blank(), status: 'ready', readOnly: !!archive, groups, total: res.total ?? groups.length,
        hasMore: !!res.has_more, links: sortLinksNewestFirst(links?.links || []), loadedAt: Date.now(), tried: Date.now(),
      }))
    } catch (e) {
      if (loads.get(key) !== token) return key
      put(key, { ...(entryOf(key) || blank()), status: 'error', error: e?.message || String(e) })
    }
    return key
  }

  /** Reload an already known entry (removals shift version numbers, so they refetch). */
  function refresh(key) {
    const t = targets.get(key)
    return t ? load(t.sessionId, t.archive) : Promise.resolve(null)
  }

  /** Count shown by the row menu: files + links of a loaded live session, else null (unknown). */
  function countOf(sessionId) {
    const e = entryOf(trayKey(sessionId))
    return e?.status === 'ready' ? (e.hasMore ? e.total : e.groups.length) + e.links.length : null
  }
  /** Reload unless a load is running or the entry is younger than `maxAgeMs` (menus ask on every open). */
  function ensureFresh(sessionId, maxAgeMs = 5000) {
    const key = trayKey(sessionId)
    if (inflight.has(key)) return inflight.get(key)
    const e = entryOf(key)
    // a failed load counts too (`tried`): a failing endpoint must not be hammered by every menu recompute
    if (e && Date.now() - e.tried < maxAgeMs) return Promise.resolve(key)
    return load(sessionId, null, { reuse: true })
  }

  function clear(key) {
    loads.delete(key)
    targets.delete(key)
    const next = new Map(entries.value)
    next.delete(key)
    entries.value = next
  }

  // ----- live events (live session entries only; ignored when the session was never loaded) -----
  function onResourceRegistered(sessionId, resource) {
    const key = trayKey(sessionId)
    const e = entryOf(key)
    if (!e || e.status !== 'ready' || !resource) return
    const groups = mergeRegisteredResource(e.groups, resource)
    if (groups === e.groups) return
    const isNewGroup = groups.length > e.groups.length
    put(key, withKeys({ ...e, groups, total: isNewGroup ? e.total + 1 : e.total }))
  }
  function onResourceRemoved(sessionId) {
    const key = trayKey(sessionId)
    if (entryOf(key)) return refresh(key)
    return null
  }
  function onLinkRegistered(sessionId, link) {
    const key = trayKey(sessionId)
    const e = entryOf(key)
    if (!e || !link) return
    const rest = e.links.filter((l) => l.label !== link.label)
    const old = e.links.find((l) => l.label === link.label)
    const merged = old ? { ...link, first_registered_at: link.first_registered_at || old.first_registered_at } : link
    put(key, withKeys({ ...e, links: sortLinksNewestFirst([...rest, merged]) }))
  }
  function onLinkRemoved(sessionId, label) {
    const key = trayKey(sessionId)
    const e = entryOf(key)
    if (!e) return
    put(key, withKeys({ ...e, links: e.links.filter((l) => l.label !== label) }))
  }

  // ----- actions (live sessions only; archived runs are read-only) -----
  /** Soft-remove one resource version, then refetch (later version numbers shift). */
  async function removeResource(sessionId, resourceId) {
    await apiDelete(`/api/sessions/${sessionId}/resources/${resourceId}`)
    await onResourceRemoved(sessionId)
  }
  /** Delete a link by exact label; updates locally right away (the link_removed event is idempotent). */
  async function removeLink(sessionId, label) {
    await apiDelete(`/api/sessions/${sessionId}/links`, { params: { label } })
    onLinkRemoved(sessionId, label)
  }

  /** Server-side search, for lists beyond the 500 loaded items (`hasMore`). Result lands in `entry.search`. */
  async function searchRemote(key, text) {
    const t = targets.get(key)
    const e = entryOf(key)
    const q = (text || '').trim()
    if (!t || !e) return
    if (!q) { put(key, { ...e, search: null }); return }
    const res = await apiGet(resourcesUrl(t), { params: { limit: RESOURCE_LIMIT, sort: 'newest', search: q } })
    const cur = entryOf(key)
    if (!cur) return
    put(key, { ...cur, search: { query: q, groups: res.resources || [], total: res.total ?? 0 } })
  }

  return {
    entries, entryOf, load, refresh, clear, searchRemote, countOf, ensureFresh,
    onResourceRegistered, onResourceRemoved, onLinkRegistered, onLinkRemoved,
    removeResource, removeLink,
  }
})
