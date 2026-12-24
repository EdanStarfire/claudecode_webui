import { defineStore } from 'pinia'
import { reactive } from 'vue'
import {
  MAX_REQUESTS_PER_SESSION, clipMessage, emptyPermissionDraft, emptyQuestionDraft, normalizePermissionDraft, normalizeQuestionDraft,
} from '../utils/drafts'

/**
 * Issue #2520: the one in-memory draft store shared by the Portfolio turn panel and the session view.
 * Per session: the message / steering text, and per REQUEST ID the permission draft (note, checked suggestions) or the
 * question draft (selections, own words, notes). Memory only: never localStorage, a page reload clears everything.
 * Both surfaces read and write it directly (no save step); a surface being edited is the source, so mirroring never
 * moves a cursor. Clearing rules live with their events (submit / resolved elsewhere / session gone), see the callers.
 */
export const useDraftStore = defineStore('drafts', () => {
  const messages = reactive({}) // sessionId -> text
  const requests = reactive({}) // sessionId -> { [requestId]: { kind: 'permission' | 'question', draft } } (insertion order = age)

  // ---- message text (the former sessionStore.inputCache) -------------------------------------------------
  const message = (sid) => (sid ? messages[sid] || '' : '')
  function setMessage(sid, text) {
    if (!sid) return
    const t = clipMessage(text)
    if (t) messages[sid] = t
    else delete messages[sid]
  }
  const hasMessage = (sid) => !!message(sid).trim()

  // ---- per-request drafts -------------------------------------------------------------------------------
  function put(sid, rid, kind, draft) {
    if (!sid || !rid) return
    const bag = requests[sid] || (requests[sid] = {})
    if (!draft) {
      delete bag[rid]
      if (!Object.keys(bag).length) delete requests[sid]
      return
    }
    delete bag[rid] // re-insert so the oldest (least recently written) is evicted first
    bag[rid] = { kind, draft }
    const ids = Object.keys(bag)
    for (let i = 0; i < ids.length - MAX_REQUESTS_PER_SESSION; i++) delete bag[ids[i]]
  }
  const get = (sid, rid, kind) => {
    const e = sid && rid ? requests[sid]?.[rid] : null
    return e && e.kind === kind ? e.draft : null
  }
  /** Always returns a usable draft (a fresh empty one when none is stored); never mutate it, use the setter. */
  const permission = (sid, rid) => get(sid, rid, 'permission') || emptyPermissionDraft()
  const question = (sid, rid) => get(sid, rid, 'question') || emptyQuestionDraft()
  const setPermission = (sid, rid, d) => put(sid, rid, 'permission', normalizePermissionDraft(d))
  const setQuestion = (sid, rid, d) => put(sid, rid, 'question', normalizeQuestionDraft(d))
  const hasRequest = (sid, rid) => !!(sid && rid && requests[sid]?.[rid])

  /** The prompt was answered (here or elsewhere) or is gone: forget its draft. */
  function dropRequest(sid, rid) { put(sid, rid, null, null) }
  /** The session's pending request ids are now `pendingIds`: drop drafts of every other request (AC5). */
  function pruneRequests(sid, pendingIds) {
    const bag = requests[sid]
    if (!bag) return
    const keep = new Set(pendingIds)
    for (const rid of Object.keys(bag)) if (!keep.has(rid)) delete bag[rid]
    if (!Object.keys(bag).length) delete requests[sid]
  }

  // ---- sessions ---------------------------------------------------------------------------------------
  function removeSession(sid) { delete messages[sid]; delete requests[sid] }
  /** Drop drafts of sessions that no longer exist (`existingIds` = every session id the backend knows). */
  function pruneSessions(existingIds) {
    const keep = new Set(existingIds)
    for (const sid of new Set([...Object.keys(messages), ...Object.keys(requests)])) if (!keep.has(sid)) removeSession(sid)
  }
  function clearAll() {
    for (const k of Object.keys(messages)) delete messages[k]
    for (const k of Object.keys(requests)) delete requests[k]
  }

  return {
    message, setMessage, hasMessage,
    permission, setPermission, question, setQuestion, hasRequest,
    dropRequest, pruneRequests, removeSession, pruneSessions, clearAll,
  }
})
