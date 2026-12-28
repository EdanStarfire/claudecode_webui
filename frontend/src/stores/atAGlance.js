import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { useSessionStore } from './session'
import { useProjectStore } from './project'
import { apiGet } from '@/utils/api'
import { buildAtAGlance, buildBlockingCards } from '@/utils/atAGlance'

// Issue #2632: At a Glance membership + badge count, derived from the session / project stores only (no requests).
// The header badge and the page read the same computed, so they always agree.
export const useAtAGlanceStore = defineStore('atAGlance', () => {
  const sessionStore = useSessionStore()
  const projectStore = useProjectStore()
  const lists = computed(() =>
    buildAtAGlance({
      projects: Array.from(projectStore.projects.values()),
      sessions: Array.from(sessionStore.sessions.values()),
      isUnreviewed: (id) => sessionStore.isUnreviewed(id),
    })
  )
  const blocking = computed(() => lists.value.blocking)
  const unread = computed(() => lists.value.unread)
  const count = computed(() => blocking.value.length + unread.value.length)

  // Issue #2633 (AG4): fleet attention detail (prompts, error times, headlines). One request, then `attention_changed` events.
  // Membership and the badge never depend on it.
  const attention = ref(new Map()) // session id -> entry
  const attentionStatus = ref('idle') // 'idle' | 'loading' | 'loaded' | 'failed'
  let loadSeq = 0
  let during = new Map() // events that arrived while a load was in flight: they are newer than its response

  function applyAttention(data) {
    const id = data?.session_id
    if (!id) return
    const next = new Map(attention.value)
    if (data.attention) next.set(id, data.attention)
    else next.delete(id)
    attention.value = next
    if (attentionStatus.value === 'loading') during.set(id, data.attention || null)
  }

  async function loadAttention() {
    const seq = ++loadSeq
    during = new Map()
    attentionStatus.value = 'loading'
    try {
      const res = await apiGet('/api/attention')
      if (seq !== loadSeq) return
      const next = new Map((res?.sessions || []).map((e) => [e.session_id, e]))
      for (const [id, entry] of during) {
        if (entry) next.set(id, entry)
        else next.delete(id)
      }
      attention.value = next
      attentionStatus.value = 'loaded'
    } catch {
      if (seq === loadSeq) attentionStatus.value = 'failed'
    }
  }

  const blockingCards = computed(() => buildBlockingCards(blocking.value, attention.value))
  return { blocking, unread, count, attention, attentionStatus, blockingCards, applyAttention, loadAttention }
})
