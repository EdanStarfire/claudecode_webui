// Issue #2472: reports the DISPLAYED session to the server (POST /api/sessions/{id}/viewed).
// Triggers: (a) a session becomes displayed, (b) the document becomes visible while one is
// displayed (both via the displayedSessionId watch), (c) a turn finishes on the displayed
// session (its finished_turn_count changes; issue #2488: the report carries that count). Never periodic, so nothing can re-mark a session after Mark unread.
import { computed, onMounted, onUnmounted, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useSessionStore } from '../stores/session'

export function useViewedReporting() {
  const sessionStore = useSessionStore()
  const route = useRoute()

  const unregister = sessionStore.registerDisplayedSource('session-route', () =>
    route.name === 'session' && route.params.sessionId === sessionStore.currentSessionId
      ? route.params.sessionId
      : null
  )

  const onVisibility = () => sessionStore.setDocumentVisible(document.visibilityState !== 'hidden')

  onMounted(() => {
    onVisibility()
    document.addEventListener('visibilitychange', onVisibility)
  })
  onUnmounted(() => {
    document.removeEventListener('visibilitychange', onVisibility)
    unregister()
  })

  const displayedTurnCount = computed(() => {
    const id = sessionStore.displayedSessionId
    return id ? sessionStore.sessions.get(id)?.finished_turn_count ?? null : null
  })
  // One watch for (a)/(b) (displayed id changes) and (c) (finished_turn_count of the displayed
  // session changes), so a switch never fires twice. The result message (session stream) and the
  // counter (UI stream) can land in either order: a stale N is corrected when the counter lands.
  watch(
    [() => sessionStore.displayedSessionId, displayedTurnCount],
    ([id]) => { if (id) sessionStore.reportViewed(id) },
    { immediate: true }
  )
}
