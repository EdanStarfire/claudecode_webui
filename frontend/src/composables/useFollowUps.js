import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { api } from '@/utils/api'
import { useSessionStore } from '@/stores/session'
import { useFollowUpsStore } from '@/stores/followups'
import { usePortfolioNow } from '@/composables/usePortfolioNow'
import { addDays, errorText, refusalOf, serverToday, validateFollowUpForm } from '@/utils/followups'

// Issue #2636 (At a Glance AG8): the follow-up actions of the page, created once by `provideAtAGlanceActions` (exposed as
// `actions.followUps`) and shared by Your next actions, Waiting on others and the Follow up form of Unread rows.
//  - Inline editors (Respond, Snooze, Ignore, Follow up) are state here, not in the rows, so typed text survives a re-render and a
//    failed request. One Esc layer closes the newest editor before the turn panel.
//  - Every change sends `expected_revision`; a 409 `revision_conflict` takes the server's `current` copy, tells the user and keeps
//    the editor. Nothing here sends anything to a session.
const SEND_CONFLICT = 'This item was changed elsewhere. The current state is shown; your action was not applied.'
export const FOLLOWUP_ESC_PRIORITY = 135 // above the turn panel (100 / 55) and the panel's own layers

export const DUE_CHOICES = Object.freeze([
  { key: 'today', label: 'Today' },
  { key: 'tomorrow', label: 'Tomorrow' },
  { key: 'week', label: 'Next week' },
  { key: 'none', label: 'No date' },
])
export function dueOfChoice(choice, today) {
  if (choice === 'today') return today
  if (choice === 'tomorrow') return addDays(today, 1)
  if (choice === 'week') return addDays(today, 7)
  return null
}

/** The server-local date as a computed, updated by the shared 60 s tick (so chips change at the server's midnight). */
export function useServerToday() {
  const store = useFollowUpsStore()
  const { now } = usePortfolioNow()
  const today = computed(() => serverToday(now.value, store.offsetMinutes))
  return { today, now }
}

const rowOf = (id) => document.querySelector(`[data-aag-row="${CSS.escape(id)}"]`)

export function provideFollowUpActions({ host, toast, markRead }) {
  const store = useFollowUpsStore()
  const sessionStore = useSessionStore()
  const editors = ref([]) // reactive editor objects, oldest first
  const notes = ref(new Map()) // followup_id -> note shown on the row ("changed elsewhere")
  const busyIds = ref(new Set())
  const { today } = useServerToday()
  const closeStamp = ref(0)

  const keyOf = (kind, id) => `${kind}:${id}`
  const editorOf = (kind, id) => editors.value.find((e) => e.key === keyOf(kind, id)) || null
  const createEditors = computed(() => editors.value.filter((e) => e.kind === 'create'))
  const nameOf = (sessionId) => sessionStore.sessions.get(sessionId)?.name || sessionId

  /** Focus target for "the row is gone": the next (else previous) row's first control, else the section heading. */
  function focusFallback(id) {
    const row = rowOf(id)
    const neighbour = row?.nextElementSibling || row?.previousElementSibling
    const heading = row?.closest('section')?.querySelector('[data-aag-heading]')
    return { neighbour, heading }
  }
  async function refocus(id, opener, fallback) {
    await nextTick()
    if (opener?.isConnected && rowOf(id)) return opener.focus()
    const next = fallback?.neighbour?.isConnected ? fallback.neighbour.querySelector('button, input, textarea') : null
    if (next) return next.focus()
    fallback?.heading?.isConnected && fallback.heading.focus()
  }

  function openEditor(kind, id, opener, init = {}) {
    const key = keyOf(kind, id)
    const have = editors.value.find((e) => e.key === key)
    if (have) {
      editors.value = [...editors.value.filter((e) => e !== have), have] // newest = last: the one Esc closes
      return have
    }
    const editor = reactive({ key, kind, id, opener, busy: false, error: '', errors: {}, createdId: null, ...init })
    editors.value = [...editors.value, editor]
    return editor
  }
  function closeEditor(key, { restoreFocus = true } = {}) {
    const editor = editors.value.find((e) => e.key === key)
    if (!editor) return
    const fallback = focusFallback(editor.id)
    editors.value = editors.value.filter((e) => e !== editor)
    closeStamp.value++
    if (restoreFocus) refocus(editor.id, editor.opener, fallback)
  }
  const toggleEditor = (kind, id, opener, init) => (editorOf(kind, id) ? closeEditor(keyOf(kind, id)) : openEditor(kind, id, opener, init))

  const unregister = host.esc.register({
    id: 'aag-followup-editor',
    priority: FOLLOWUP_ESC_PRIORITY,
    isOpen: () => editors.value.length > 0,
    close: () => closeEditor(editors.value[editors.value.length - 1].key),
  })

  // An editor of an item that is gone (closed elsewhere, session deleted) or of a deleted session closes with a notice.
  watch(
    () => [store.items, sessionStore.sessions.size],
    () => {
      for (const e of [...editors.value]) {
        if (e.kind === 'create') {
          if (!sessionStore.sessions.has(e.id)) {
            toast('info', 'The session was deleted, so its Follow up form was closed.')
            closeEditor(e.key, { restoreFocus: false })
          }
        } else if (!store.items.has(e.id)) closeEditor(e.key, { restoreFocus: false })
      }
    }
  )
  // Due chips follow the server's date; a new server day also refetches (it covers a DST change of the offset).
  watch(today, (now, before) => before && store.fetchFollowups())
  onBeforeUnmount(unregister)

  const setNote = (id, text) => {
    const next = new Map(notes.value)
    if (text) next.set(id, text)
    else next.delete(id)
    notes.value = next
  }

  /** Shared failure path of every change. Returns the message shown by the caller (editor or row). */
  function failure(f, error) {
    const refusal = refusalOf(error)
    if (refusal?.code === 'revision_conflict') {
      if (refusal.current) store.upsert(refusal.current)
      setNote(f.followup_id, SEND_CONFLICT)
      toast('warning', `${SEND_CONFLICT} (${nameOf(f.session_id)})`)
      return SEND_CONFLICT
    }
    if (refusal?.code === 'invalid_transition' || refusal?.code === 'not_found' || refusal?.code === 'session_not_found') {
      store.fetchFollowups()
      const text = 'This item can no longer be changed that way; the list was refreshed.'
      setNote(f.followup_id, text)
      toast('warning', text)
      return text
    }
    const text = errorText(error, 'The request failed.')
    toast('danger', `Could not update the follow-up: ${text}`)
    return text
  }

  const busy = (id) => busyIds.value.has(id)
  const setBusy = (id, on) => {
    const next = new Set(busyIds.value)
    if (on) next.add(id)
    else next.delete(id)
    busyIds.value = next
  }

  /** verb: done | ignore | snooze | reopen. Closes the matching editor on success; keeps it (and its text) on failure. */
  async function change(f, verb, body = {}, editor = null) {
    const id = f.followup_id
    if (busy(id)) return false
    setBusy(id, true)
    if (editor) editor.error = ''
    const fallback = focusFallback(id)
    const opener = editor?.opener || null
    try {
      const res = await api.post(`/api/sessions/${f.session_id}/followups/${id}/${verb}`, { ...body, expected_revision: f.revision })
      setNote(id, '')
      if (res?.followup) store.upsert(res.followup)
      if (editor) closeEditor(editor.key, { restoreFocus: false })
      refocus(id, opener, fallback)
      return true
    } catch (error) {
      const text = failure(f, error)
      if (editor) editor.error = text
      return false
    } finally {
      setBusy(id, false)
    }
  }

  const clean = (text) => text.trim() || undefined
  const done = (f, editor) => change(f, 'done', { reason: clean(editor.reason) }, editor)
  const ignore = (f, editor) => change(f, 'ignore', { reason: clean(editor.reason) }, editor)
  const reopen = (f) => change(f, 'reopen')
  /** `until` is a date after today (the caller offers only such dates; the server refuses anything else). */
  const snooze = (f, until, editor) => change(f, 'snooze', { until }, editor)

  function openSession(f, opener) {
    const fallback = () => {
      const { neighbour, heading } = focusFallback(f.followup_id)
      return neighbour?.querySelector('button') || heading
    }
    host.openPanel(f.session_id, { opener, fallback })
  }

  /** Follow up form: create the follow-up, then mark the session read. A retry after a failed mark-read never creates twice. */
  async function submitCreate(editor) {
    if (editor.busy) return false
    editor.error = ''
    if (!editor.createdId) {
      const due = dueOfChoice(editor.dueChoice, today.value)
      const errors = validateFollowUpForm({ what: editor.what, direction: editor.direction, who: editor.who, due }, today.value)
      editor.errors = errors
      if (Object.keys(errors).length) return false
      editor.busy = true
      try {
        const body = { what: editor.what.trim(), direction: editor.direction, due }
        if (editor.direction === 'others') body.who = editor.who.trim()
        const res = await api.post(`/api/sessions/${editor.id}/followups`, body)
        editor.createdId = res?.followup?.followup_id || 'created'
        if (res?.followup) store.upsert(res.followup)
      } catch (error) {
        const refusal = refusalOf(error)
        if (refusal?.code === 'validation' && refusal.field) editor.errors = { [refusal.field]: refusal.message }
        editor.error = errorText(error, 'The follow-up could not be saved.')
        editor.busy = false
        return false
      }
    } else editor.busy = true
    const fallback = focusFallback(editor.id)
    const ok = await markRead(editor.id)
    editor.busy = false
    if (!ok) {
      editor.error = 'The follow-up was saved, but the session could not be marked read. Try again to mark it read.'
      return false
    }
    closeEditor(editor.key, { restoreFocus: false })
    refocus(editor.id, editor.opener, fallback)
    return true
  }

  return {
    today, editors, createEditors, notes, busy, editorOf, openEditor, closeEditor, toggleEditor,
    done, ignore, snooze, reopen, openSession, submitCreate, setNote, closeStamp,
  }
}
