import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { api } from '@/utils/api'
import { useSessionStore } from '@/stores/session'

// Issue #2551 (global groups G2): definitions of the groups that span projects (GET /api/global-groups, list order =
// display order). Membership is `session.global_group_id` on the session payload; a dangling id reads as ungrouped.
// `status` is idle | loading | loaded | failed: consumers that prune by group id (collapse keys) wait for `loaded`.
// `fetchGroups` never throws (a failure keeps the previous list); it runs with the app data and on every resync.
const normalize = (list) =>
  (Array.isArray(list) ? list : [])
    .filter((g) => g && typeof g.group_id === 'string' && g.group_id)
    .map((g) => ({
      group_id: g.group_id,
      name: typeof g.name === 'string' && g.name ? g.name : 'Untitled',
      created_at: g.created_at ?? null,
      promoted_from: g.promoted_from ?? null,
      member_count: Number.isInteger(g.member_count) ? g.member_count : null,
    }))

export const useGlobalGroupsStore = defineStore('globalGroups', () => {
  const groups = ref([])
  const status = ref('idle')
  const loaded = computed(() => status.value === 'loaded')
  const byId = computed(() => new Map(groups.value.map((g) => [g.group_id, g])))
  let token = 0

  async function fetchGroups() {
    const mine = ++token
    status.value = 'loading'
    try {
      const data = await api.get('/api/global-groups')
      if (mine !== token) return groups.value
      groups.value = normalize(data?.groups)
      status.value = 'loaded'
    } catch (error) {
      if (mine !== token) return groups.value
      console.error('Failed to fetch global groups:', error)
      status.value = 'failed'
    }
    return groups.value
  }

  /** `global_groups_updated`: the event carries the authoritative full list (no member counts). */
  function setGroups(list) {
    token++ // a fetch started before this event would overwrite the newer list
    const counts = new Map(groups.value.map((g) => [g.group_id, g.member_count]))
    groups.value = normalize(list).map((g) => ({ ...g, member_count: g.member_count ?? counts.get(g.group_id) ?? null }))
    status.value = 'loaded'
  }

  /** `global_group_assignment`: patch `session.global_group_id` locally; unknown sessions are ignored. */
  function applyAssignments(changes) {
    if (!Array.isArray(changes)) return
    const sessions = useSessionStore().sessions
    for (const c of changes) {
      const s = c && sessions.get(c.session_id)
      if (s) s.global_group_id = typeof c.group_id === 'string' && c.group_id ? c.group_id : null
    }
  }

  // ---- writes (issue #2552). Every call throws the APIError (callers toast it and `fetchGroups()`); the
  // local state is patched from the response so the UI does not wait for the events (which then agree). ----
  const MAX_MEMBERS_PER_REQUEST = 200 // backend cap of PUT /members
  const nameKey = (v) => String(v ?? '').trim().toLowerCase()
  /** The group whose name equals `name` (trimmed, case-insensitive), optionally ignoring one id. */
  const findByName = (name, exceptId = null) => groups.value.find((g) => g.group_id !== exceptId && nameKey(g.name) === nameKey(name)) || null

  /** Inline validation text of a name (create / rename), or null: non-empty and not taken (case-insensitive). */
  function nameError(name, exceptId = null) {
    const next = String(name ?? '').trim()
    if (!next) return 'Name cannot be empty.'
    const taken = findByName(next, exceptId)
    return taken ? `A global group named "${taken.name}" already exists.` : null
  }

  /** Create a group; resolves the new `{group_id, name, ...}` (also the create path of promote). */
  async function createGroup(name) {
    const data = await api.post('/api/global-groups', { name })
    if (Array.isArray(data?.groups)) setGroups(data.groups)
    else if (data?.group) setGroups([...groups.value, data.group])
    return byId.value.get(data.group.group_id) || normalize([data.group])[0]
  }
  async function renameGroup(groupId, name) {
    const data = await api.put(`/api/global-groups/${encodeURIComponent(groupId)}`, { name })
    const next = typeof data?.group?.name === 'string' ? data.group.name : name
    setGroups(groups.value.map((g) => (g.group_id === groupId ? { ...g, name: next } : g)))
    return next
  }
  /** Move a group one step (`delta` -1 / +1) in the display order. */
  async function moveGroup(groupId, delta) {
    const ids = groups.value.map((g) => g.group_id)
    const from = ids.indexOf(groupId)
    const to = from + delta
    if (from < 0 || to < 0 || to >= ids.length) return false
    ids.splice(to, 0, ids.splice(from, 1)[0])
    const data = await api.put('/api/global-groups/reorder', { group_ids: ids })
    setGroups(Array.isArray(data?.groups) ? data.groups : ids.map((id) => byId.value.get(id)))
    return true
  }
  /** Delete a group; its members lose it (sessions are never deleted). */
  async function deleteGroup(groupId) {
    const data = await api.delete(`/api/global-groups/${encodeURIComponent(groupId)}`)
    const sessions = useSessionStore().sessions
    applyAssignments([...sessions.values()].filter((s) => s.global_group_id === groupId).map((s) => ({ session_id: s.session_id, group_id: null })))
    setGroups(groups.value.filter((g) => g.group_id !== groupId))
    return data?.cleared ?? 0
  }
  /**
   * Assign sessions (`groupId` null = remove) with ONE request per 200 ids. Resolves the merged
   * `{updated, unchanged, missing, rejected}` (partial success is a normal result, not an error).
   */
  async function assignMembers(sessionIds, groupId) {
    const out = { updated: [], unchanged: [], missing: [], rejected: [] }
    for (let i = 0; i < sessionIds.length; i += MAX_MEMBERS_PER_REQUEST) {
      const r = await api.put('/api/global-groups/members', { session_ids: sessionIds.slice(i, i + MAX_MEMBERS_PER_REQUEST), group_id: groupId })
      for (const k of Object.keys(out)) if (Array.isArray(r?.[k])) out[k].push(...r[k])
    }
    applyAssignments(out.updated.map((id) => ({ session_id: id, group_id: groupId })))
    return out
  }

  /**
   * Issue #2554: promote a project group. `mode` 'create' (reuses the group promoted from it; `name` overrides the name) or
   * 'merge' into `groupId`. Resolves `{created, group, added, skipped, alreadyMembers, missing}`; a name collision rejects
   * with the APIError (status 409, `data.detail.code === 'name_taken'`, `existing_group_id`). Project data is never written.
   */
  async function promote({ projectId, projectGroupId, mode, groupId = null, name = null }) {
    const body = { project_id: projectId, project_group_id: projectGroupId, mode, ...(name ? { name } : {}) }
    const path = mode === 'merge' ? `/api/global-groups/${encodeURIComponent(groupId)}/promote` : '/api/global-groups/promote'
    const data = await api.post(path, body)
    if (Array.isArray(data?.groups)) setGroups(data.groups)
    applyAssignments((data?.added_session_ids || []).map((id) => ({ session_id: id, group_id: data.group.group_id })))
    return {
      created: !!data?.created, group: data?.group ?? null, added: data?.added ?? 0, skipped: data?.skipped ?? 0,
      alreadyMembers: data?.already_members ?? 0, missing: data?.missing ?? 0,
    }
  }

  return {
    promote, groups, status, loaded, byId, fetchGroups, setGroups, applyAssignments,
    findByName, nameError, createGroup, renameGroup, moveGroup, deleteGroup, assignMembers,
  }
})
