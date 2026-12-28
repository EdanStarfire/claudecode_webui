import { defineStore } from 'pinia'
import { computed } from 'vue'
import { useSessionStore } from './session'
import { useProjectStore } from './project'
import { buildAtAGlance } from '@/utils/atAGlance'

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
  return { blocking, unread, count }
})
