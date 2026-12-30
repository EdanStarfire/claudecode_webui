import { computed, ref, watch } from 'vue'
import { api } from '@/utils/api'
import { useFollowUpsStore } from '@/stores/followups'
import { useSessionStore } from '@/stores/session'
import { useAtAGlanceStore } from '@/stores/atAGlance'
import { replyResult } from '@/utils/followups'

// Issue #2673 (H4): the "Answers your reply to <follow-up>" tag of an Unread row. A candidate is the newest reply of the session's
// follow-ups (open or recently closed) whose turn was opened in the session's current run; it is confirmed once per finished turn
// by the turns API (the latest turn has that number and trigger `followup_reply`). The result is read live from the item.
export function useReplyTags(getSessionIds) {
  const store = useFollowUpsStore()
  const sessionStore = useSessionStore()
  const glance = useAtAGlanceStore()
  const confirmed = ref(new Map()) // `${sid}:${finished}:${reply_id}` -> boolean
  const asked = new Set()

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
  const keyOf = (f) => `${f.session_id}:${glance.attention.get(f.session_id)?.unread?.finished_turns ?? ''}:${f.last_reply.reply_id}`

  async function confirm(f) {
    const key = keyOf(f)
    if (asked.has(key)) return
    asked.add(key)
    let ok = false
    try {
      const data = await api.get(`/api/sessions/${f.session_id}/turns?limit=1&view=headlines`)
      const turn = data?.turns?.[0]
      ok = !!turn && turn.number === f.last_reply.turn && turn.trigger === 'followup_reply'
    } catch {
      asked.delete(key) // retried on the next change
    }
    confirmed.value = new Map(confirmed.value).set(key, ok)
  }
  watch(candidates, (map) => { for (const f of map.values()) confirm(f) }, { immediate: true })

  /** `{what, result: {kind, text} | null}` for a session, or null. */
  const tagOf = (sessionId) => {
    const f = candidates.value.get(sessionId)
    if (!f || confirmed.value.get(keyOf(f)) !== true) return null
    return { what: f.what, result: replyResult(f.last_reply) }
  }
  return { tagOf }
}
