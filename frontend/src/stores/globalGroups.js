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

  return { groups, status, loaded, byId, fetchGroups, setGroups, applyAssignments }
})
