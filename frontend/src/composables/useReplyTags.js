import { computed } from 'vue'
import { useFollowUpsStore } from '@/stores/followups'
import { useSessionStore } from '@/stores/session'
import { useAtAGlanceStore } from '@/stores/atAGlance'
import { replyResult } from '@/utils/followups'

// Issue #2673 (H4): the "Answers your reply to <follow-up>" tag of an Unread row. A candidate is the newest reply of the session's
// follow-ups (open or recently closed) whose turn was opened in the session's current run; it is confirmed from the fleet attention
// data (issue #2686): the latest finished turn has that number and trigger `followup_reply`. The result is read live from the item.
export function useReplyTags(getSessionIds) {
  const store = useFollowUpsStore()
  const sessionStore = useSessionStore()
  const glance = useAtAGlanceStore()

  const candidates = computed(() => {
    const out = new Map()
    const want = new Set(getSessionIds())
    for (const f of [...store.items.values(), ...store.closed.values()]) {
      const r = f.last_reply
      if (!want.has(f.session_id) || !r || !Number.isInteger(r.turn)) continue
      const run = sessionStore.sessions.get(f.session_id)?.run_number
      if (Number.isInteger(run) && Number.isInteger(r.run) && r.run !== run) continue
      const have = out.get(f.session_id)
      if (!have || r.turn > have.last_reply.turn) out.set(f.session_id, f)
    }
    return out
  })

  /** `{what, result: {kind, text} | null}` for a session, or null. */
  const tagOf = (sessionId) => {
    const f = candidates.value.get(sessionId)
    const unread = glance.attention.get(sessionId)?.unread
    if (!f || unread?.trigger !== 'followup_reply' || unread.latest_turn !== f.last_reply.turn) return null
    return { what: f.what, result: replyResult(f.last_reply) }
  }
  return { tagOf }
}
