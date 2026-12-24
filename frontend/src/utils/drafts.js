import { NOTE_MAX, OTHER } from './permissionAnswer'

// Issue #2520: pure shapes and limits of the shared in-memory draft store (stores/drafts.js). No Vue, no stores.
// Limits mirror the inputs of both surfaces: the panel's own-words textarea (4000), deny note (2000), question note
// (NOTE_MAX). The message text had no limit before; MAX_MESSAGE_CHARS bounds it so the store stays bounded.
export const MAX_MESSAGE_CHARS = 100000
export const MAX_NOTE_CHARS = 2000
export const MAX_OTHER_CHARS = 4000
export const MAX_QUESTIONS = 4 // AskUserQuestion allows at most 4 questions
export const MAX_REQUESTS_PER_SESSION = 20

const clip = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '')

/** The empty question draft: selections / otherTexts / notes keyed by question INDEX (both UIs use this shape). */
export const emptyQuestionDraft = () => ({ selections: {}, otherTexts: {}, notes: {} })
export const emptyPermissionDraft = () => ({ note: '', checked: null })

function cleanSelection(v) {
  if (Array.isArray(v)) return v.filter((s) => typeof s === 'string').slice(0, 50).map((s) => s.slice(0, 500))
  return typeof v === 'string' && v ? v.slice(0, 500) : null
}
const hasSelection = (v) => (Array.isArray(v) ? v.length > 0 : !!v)

/**
 * Canonical question draft: `selections[qi]` = label | string[] (multi) | null, OTHER (`__OTHER__`) marks "own words";
 * `otherTexts[qi]` = the own-words text; `notes[qi]` = the per-question note (#2483). Unknown indexes, empty entries and
 * wrong types are dropped; returns null when nothing is left (an empty draft is not stored).
 */
export function normalizeQuestionDraft(d) {
  if (!d || typeof d !== 'object') return null
  const out = emptyQuestionDraft()
  for (const [k, v] of Object.entries(d.selections || {})) {
    const i = Number(k)
    if (!Number.isInteger(i) || i < 0 || i >= MAX_QUESTIONS) continue
    const s = cleanSelection(v)
    if (hasSelection(s)) out.selections[i] = s
  }
  for (const [k, v] of Object.entries(d.otherTexts || {})) {
    const i = Number(k)
    if (!Number.isInteger(i) || i < 0 || i >= MAX_QUESTIONS) continue
    const t = clip(v, MAX_OTHER_CHARS)
    if (t) out.otherTexts[i] = t
  }
  for (const [k, v] of Object.entries(d.notes || {})) {
    const i = Number(k)
    if (!Number.isInteger(i) || i < 0 || i >= MAX_QUESTIONS) continue
    const t = clip(v, NOTE_MAX)
    if (t) out.notes[i] = t
  }
  const empty = !Object.keys(out.selections).length && !Object.keys(out.otherTexts).length && !Object.keys(out.notes).length
  return empty ? null : out
}

/**
 * Canonical permission draft: `note` (Deny note / guidance message) and `checked` = the owner's suggestion checkboxes
 * (`{"<sg>-<item>": bool}`, null while untouched = all default-checked). Null when there is nothing to keep.
 */
export function normalizePermissionDraft(d) {
  if (!d || typeof d !== 'object') return null
  const note = clip(d.note, MAX_NOTE_CHARS)
  let checked = null
  if (d.checked && typeof d.checked === 'object') {
    const entries = Object.entries(d.checked).slice(0, 200).map(([k, v]) => [String(k).slice(0, 20), !!v])
    if (entries.length) checked = Object.fromEntries(entries)
  }
  return note || checked ? { note, checked } : null
}

export const clipMessage = (text) => clip(text, MAX_MESSAGE_CHARS)
export { OTHER }
