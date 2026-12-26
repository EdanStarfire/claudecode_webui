// Issue #2593: pure helpers of the turn panel resource/link tray (store + components share them).

/** Lower-cased flat search key of a resource group (title + filename), built once at load. */
export function resourceSearchKey(r) {
  return `${r?.title || ''}\n${r?.original_name || ''}`.toLowerCase()
}

/** Lower-cased flat search key of a link (label + URL). */
export function linkSearchKey(l) {
  return `${l?.label || ''}\n${l?.url || ''}`.toLowerCase()
}

/** First registration time of a link; legacy entries only know their last update (order approximate). */
export function linkFirstTime(l) {
  return l?.first_registered_at || l?.registered_at || ''
}

/** Links newest first by first registration (stable for equal or missing times). */
export function sortLinksNewestFirst(links) {
  return (links || [])
    .map((l, i) => [l, i])
    .sort(([a, i], [b, j]) => {
      const ta = linkFirstTime(a)
      const tb = linkFirstTime(b)
      if (ta !== tb) return ta < tb ? 1 : -1
      return j - i
    })
    .map(([l]) => l)
}

/** Items whose search key contains the (trimmed, case-insensitive) query; all items for an empty query. */
export function filterByKey(items, keyOf, query) {
  const q = (query || '').trim().toLowerCase()
  if (!q) return items
  return items.filter((it) => keyOf(it).includes(q))
}

/** Every resource_id of a group: the latest entry plus all its versions. */
export function groupResourceIds(group) {
  const ids = new Set([group?.resource_id])
  for (const v of group?.versions || []) ids.add(v.resource_id)
  ids.delete(undefined)
  return ids
}

/** True when any version of the group was registered in the viewed turn (`turnResourceIds`: Set of ids). */
export function isThisTurn(group, turnResourceIds) {
  if (!turnResourceIds || !turnResourceIds.size) return false
  for (const id of groupResourceIds(group)) if (turnResourceIds.has(id)) return true
  return false
}

const stripPath = (r) => {
  if (!r || !('original_path' in r)) return r
  const { original_path: _omit, ...rest } = r
  return rest
}

/**
 * Fold a newly registered resource (version) into grouped list entries (newest first, same shape as the
 * `GET /resources` groups) and return a new array. A new filename becomes its own group at the top.
 */
export function mergeRegisteredResource(groups, resource) {
  const res = stripPath(resource)
  if (!res?.resource_id) return groups
  const name = (res.original_name || '').toLowerCase()
  const idx = groups.findIndex((g) => (g.original_name || '').toLowerCase() === name)
  if (idx < 0) return [{ ...res, version_count: 1 }, ...groups]
  const group = groups[idx]
  if (groupResourceIds(group).has(res.resource_id)) return groups
  const prev = group.versions?.length ? group.versions : [{ ...stripPath(group), version_number: 1 }]
  const versions = [{ ...res, version_number: prev.length + 1 }, ...prev]
  const merged = { ...res, version_count: versions.length, versions }
  return [merged, ...groups.slice(0, idx), ...groups.slice(idx + 1)]
}

/** The tray group that holds a resource version (latest entry or any older version), else null. */
export function findGroupFor(groups, resourceId) {
  if (!resourceId) return null
  return (groups || []).find((g) => g.resource_id === resourceId || (g.versions || []).some((v) => v.resource_id === resourceId)) || null
}

/** A version's number inside its group (the live list renumbers after a removal), else the entry's own number. */
export function versionNumberIn(group, resource) {
  const v = (group?.versions || []).find((x) => x.resource_id === resource?.resource_id)
  return v?.version_number ?? resource?.version_number ?? 1
}

/** Short local timestamp "Dec 24 16:40" of a unix-seconds value; '' when unknown. */
export function formatStamp(ts) {
  if (!ts) return ''
  const d = new Date(ts * 1000)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })}`
}

/** Next item to show when the pinned version was deleted: the newest remaining version of its group, else null. */
export function fallbackAfterRemoval(groups, removedId) {
  const g = findGroupFor(groups, removedId)
  if (!g) return null
  const all = g.versions?.length ? g.versions : [g]
  return all.find((v) => v.resource_id !== removedId) || null
}
