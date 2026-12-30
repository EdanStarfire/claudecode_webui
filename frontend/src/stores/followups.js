import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { api } from '@/utils/api'
import { useProjectStore } from './project'
import { useSessionStore } from './session'
import { buildFollowUpLists } from '@/utils/followups'

// Issue #2636 (At a Glance AG8): follow-ups of the whole fleet, ONE request (`GET /api/followups`, no per-session reads) kept live
// by `followup_updated` (one event per change). `status` is idle | loading | loaded | failed; `fetchFollowups` never throws and
// never takes part in `appDataStatus` (an older Backend without the route only leaves it `failed`). A change that arrives while a
// fetch is in flight wins over the fetched copy of the same item. Items of sessions the app does not know are never listed.
const usable = (f) => f && typeof f.followup_id === 'string' && f.followup_id && typeof f.session_id === 'string'

export const useFollowUpsStore = defineStore('followups', () => {
  const items = ref(new Map()) // followup_id -> item (replaced as a whole, never mutated in place)
  const status = ref('idle')
  const noToolsSessions = ref(new Set()) // running sessions started without the follow-up tools: the agent cannot update an item there
  const offsetMinutes = ref(-new Date().getTimezoneOffset()) // the server's UTC offset once the first fetch answers
  let token = 0
  let touched = new Set()
  let inflight = null

  const sessionStore = useSessionStore()
  const projectStore = useProjectStore()

  // Issue #2673 (H4): recently closed items (Completed section). `closed` is filled by `fetchClosed` and kept live by `upsert`.
  const closed = ref(new Map()) // followup_id -> closed row (replaced as a whole)
  const closedStatus = ref('idle')
  const closedTotal = ref(0)
  const keepDays = ref(3)
  let closedToken = 0
  let closedTouched = new Set()
  let closedInflight = null

  /** A closed row from an event / action payload (the same shape the closed endpoint serves). */
  function closedRowOf(item) {
    const session = sessionStore.sessions.get(item.session_id)
    return {
      ...item,
      session_name: item.session_name || session?.name || item.session_id,
      project_id: item.project_id ?? session?.project_id ?? null,
      project_name: item.project_name || projectStore.projects.get(session?.project_id)?.name || '',
      session_deleted: !!item.session_deleted,
      sent_to_session: !!item.close_sent,
    }
  }
  const lists = (today) => buildFollowUpLists([...items.value.values()], today, (id) => sessionStore.sessions.has(id))

  /** Merge one item (event or action result). An older revision never replaces a newer one; a closed item leaves the map. */
  function upsert(item) {
    if (!usable(item)) return
    touched.add(item.followup_id)
    const have = items.value.get(item.followup_id)
    if (have && Number.isInteger(have.revision) && Number.isInteger(item.revision) && item.revision < have.revision) return
    closedTouched.add(item.followup_id)
    const nextClosed = new Map(closed.value)
    if (item.status === 'done' || item.status === 'ignored') nextClosed.set(item.followup_id, closedRowOf(item))
    else nextClosed.delete(item.followup_id)
    closed.value = nextClosed
    const next = new Map(items.value)
    if ((item.status === 'done' || (item.status === 'ignored' && !item.agent_updated)) && !item.undelivered_reply) next.delete(item.followup_id)
    else next.set(item.followup_id, item)
    items.value = next
  }

  function fetchFollowups() {
    if (inflight) return inflight
    status.value = 'loading'
    const mine = ++token
    touched = new Set()
    inflight = (async () => {
      try {
        const data = await api.get('/api/followups')
        if (mine !== token) return
        const next = new Map()
        for (const f of Array.isArray(data?.followups) ? data.followups : []) if (usable(f)) next.set(f.followup_id, f)
        for (const id of touched) {
          const local = items.value.get(id)
          if (local) next.set(id, local)
          else next.delete(id)
        }
        items.value = next
        if (Number.isFinite(data?.utc_offset_minutes)) offsetMinutes.value = data.utc_offset_minutes
        noToolsSessions.value = new Set(Array.isArray(data?.no_tools_sessions) ? data.no_tools_sessions : [])
        status.value = 'loaded'
      } catch (error) {
        console.error('Failed to fetch follow-ups:', error)
        if (mine === token) status.value = 'failed'
      } finally {
        inflight = null
      }
    })()
    return inflight
  }

  /** Closed items of the last `days` whole local days (default: the stored setting). Never throws. */
  function fetchClosed(days = null) {
    if (closedInflight && days === null) return closedInflight
    closedStatus.value = closedStatus.value === 'loaded' ? 'loaded' : 'loading'
    const mine = ++closedToken
    closedTouched = new Set()
    const query = `limit=200${days ? `&days=${days}` : ''}`
    closedInflight = (async () => {
      try {
        const data = await api.get(`/api/followups/closed?${query}`)
        if (mine !== closedToken) return
        const next = new Map()
        for (const f of Array.isArray(data?.followups) ? data.followups : []) if (usable(f)) next.set(f.followup_id, f)
        for (const id of closedTouched) {
          const local = closed.value.get(id)
          if (local) next.set(id, local)
          else next.delete(id)
        }
        closed.value = next
        closedTotal.value = Number.isInteger(data?.total) ? data.total : next.size
        if ([1, 3, 7, 14].includes(data?.days)) keepDays.value = data.days
        closedStatus.value = 'loaded'
      } catch (error) {
        console.error('Failed to fetch closed follow-ups:', error)
        if (mine === closedToken) closedStatus.value = 'failed'
      } finally {
        if (mine === closedToken) closedInflight = null
      }
    })()
    return closedInflight
  }
  const ensureClosedLoaded = () => (closedStatus.value === 'idle' || closedStatus.value === 'failed' ? fetchClosed() : Promise.resolve())

  /** Persist the keep period (server-side setting), then reload the list for it. Returns an error text or ''. */
  async function setKeepDays(days) {
    try {
      await api.put('/api/config', { followups: { completed_keep_days: days } })
    } catch (error) {
      return error?.message || 'The setting could not be saved.'
    }
    keepDays.value = days
    await fetchClosed(days)
    return ''
  }

  const ensureLoaded = () => (status.value === 'idle' || status.value === 'failed' ? fetchFollowups() : Promise.resolve())
  const count = computed(() => items.value.size)

  return { items, status, closed, closedStatus, closedTotal, keepDays, fetchClosed, ensureClosedLoaded, setKeepDays, offsetMinutes, noToolsSessions, count, lists, upsert, fetchFollowups, ensureLoaded }
})
