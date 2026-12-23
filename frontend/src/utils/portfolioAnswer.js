import { buildApplyPayload, buildQuestionAnnotations, buildQuestionAnswer, buildQuestionPayload, deduplicateSuggestions, OTHER, ruleText } from './permissionAnswer'

// Issue #2461 (Portfolio P12, PR-A): pure rules for answering a waiting turn from the turn panel.
// No Vue, no stores, no colours. The panel UI and the controller both read these.

export const ANSWER_STATES = Object.freeze(['actionable', 'answered', 'stale', 'too_large', 'relay', 'unsupported'])
// Suggestion types the session grant understands; anything else hides "Allow for this session".
const KNOWN_TYPES = new Set(['addRules', 'addDirectories', 'setMode'])
const KNOWN_DESTINATIONS = new Set([undefined, null, 'session', 'localSettings', 'projectSettings', 'userSettings'])

/**
 * State of one pending prompt:
 *  - relay: read-only (Slack / relay prompts are answered in the session)
 *  - answered: the turn is no longer waiting_on_you
 *  - stale: the backend cannot take an answer now (`answerable !== true`, or the session is not paused)
 *  - too_large: the input was not delivered in full (input_truncated): never approvable here, Deny stays
 *  - unsupported: a permission without a reviewable input, or a question without questions
 *  - actionable
 * `answerable` is a fetch-time snapshot; the controller rechecks live at click time.
 */
export function answerState(prompt, { sessionState = null, turnStatus = 'waiting_on_you' } = {}) {
  if (!prompt) return 'unsupported'
  if (prompt.kind === 'relay') return 'relay'
  if (turnStatus !== 'waiting_on_you') return 'answered'
  if (prompt.answerable !== true || !prompt.requestId) return 'stale'
  if (sessionState !== 'paused') return 'stale'
  if (prompt.kind === 'question') return prompt.questions?.length && prompt.inputQuestions?.length ? 'actionable' : 'unsupported'
  if (prompt.inputTruncated) return 'too_large'
  if (prompt.command === null || prompt.command === undefined) return 'unsupported'
  return 'actionable'
}

/** Allow once is offered only when the whole input can be reviewed. */
export const canAllow = (state) => state === 'actionable'
/** Deny (+ note) stays available whenever the prompt is answerable at all. */
export const canDeny = (state) => state === 'actionable' || state === 'too_large'

function describeItem(sg) {
  const out = []
  if (sg.type === 'addRules') for (const r of sg.rules) out.push(`Allow ${ruleText(r)}`)
  else if (sg.type === 'addDirectories') for (const d of sg.directories) out.push(`Add directory ${d}`)
  else if (sg.type === 'setMode') out.push(`Set mode ${sg.mode}`)
  return out
}

function isFaithful(sg) {
  if (!sg || typeof sg !== 'object' || !KNOWN_TYPES.has(sg.type)) return false
  if (!KNOWN_DESTINATIONS.has(sg.destination)) return false
  if (sg.type === 'addRules') return Array.isArray(sg.rules) && sg.rules.length > 0 && sg.rules.every((r) => r && typeof r.toolName === 'string' && r.toolName)
  if (sg.type === 'addDirectories') return Array.isArray(sg.directories) && sg.directories.length > 0 && sg.directories.every((d) => typeof d === 'string' && d)
  return typeof sg.mode === 'string' && !!sg.mode
}

/**
 * "Allow for this session". `items` (what the owner reads) and `payload.selected_suggestions` (what is sent) come
 * from the SAME array: items are derived from `applied`, and `payload` is built from `applied`. Any suggestion of an
 * unknown type or shape, or none at all, gives `faithful: false` (the button is hidden, never a partial list).
 * No rule editing here: suggestions are applied as the agent proposed them, deduplicated.
 */
export function sessionGrant(prompt) {
  const suggestions = prompt?.suggestions
  if (!Array.isArray(suggestions) || suggestions.length === 0 || !suggestions.every(isFaithful)) {
    return { faithful: false, items: [], applied: [], payload: null }
  }
  const applied = deduplicateSuggestions(suggestions)
  if (applied.length === 0) return { faithful: false, items: [], applied: [], payload: null }
  const { payload } = buildApplyPayload(applied)
  return { faithful: true, items: applied.flatMap(describeItem), applied, payload }
}

/** Question answers from the panel's own selection state; same builder the in-session prompt uses. */
export function questionAnswer(questions, selections, otherTexts) {
  return buildQuestionAnswer(questions, selections, otherTexts)
}
/** True when every question has an answer (an Other choice needs its text). */
export function questionsComplete(questions, selections, otherTexts = {}) {
  if (!questions?.length) return false
  return questions.every((q, i) => {
    const s = selections[i]
    if (q.multiSelect) {
      if (!Array.isArray(s) || s.length === 0) return false
      return !s.includes(OTHER) || !!(otherTexts[i] || '').trim()
    }
    if (!s) return false
    return s !== OTHER || !!(otherTexts[i] || '').trim()
  })
}
/** REST body of a question answer: answers keyed by question text, `updated_input.questions` = the tool's original array. */
export function questionBody(prompt, selections, otherTexts, notes = null) {
  const clean = Object.fromEntries(Object.entries(otherTexts || {}).map(([k, v]) => [k, (v || '').trim()]))
  // Notes are keyed by the same index as the selections; `prompt.questions[i].question` is the answer key.
  return buildQuestionPayload(prompt.inputQuestions, buildQuestionAnswer(prompt.questions, selections, clean),
    buildQuestionAnnotations(prompt.questions, notes || {}))
}

/**
 * Outcome of `answerPermission` (and of a reply send): 'ok' | 'gone' (404/409: not pending any more, not an error) |
 * 'error' (network / 5xx / anything else; keeps the typed text, refetch before re-enabling).
 */
export function outcomeOf(result) {
  if (result?.ok) return 'ok'
  if (result?.status === 404 || result?.status === 409) return 'gone'
  return 'error'
}

export const NOTICE = Object.freeze({
  gone: 'Answered elsewhere or no longer pending.',
  stopped: 'Session stopped; the request was cancelled.',
  stale: 'No longer waiting: the session restarted. Open the session.',
  too_large: 'Input too large to review here. Open the session to read it.',
  sent: 'Answer sent.',
  queued: 'Answer the earlier request first.',
})

/**
 * The one line shown instead of (or under) the answer controls: `{text, tone: 'info'|'error', controls}`;
 * `controls` is whether the answer inputs (choices, note) are shown. Null when the prompt is plainly actionable.
 */
export function answerNotice(st, phase, { active = true, error = null } = {}) {
  if (phase === 'answered') return { text: NOTICE.sent, tone: 'info', controls: false }
  if (phase === 'gone' || st === 'answered') return { text: NOTICE.gone, tone: 'info', controls: false }
  if (phase === 'stopped') return { text: NOTICE.stopped, tone: 'info', controls: false }
  if (st === 'stale' || st === 'unsupported') return { text: NOTICE.stale, tone: 'info', controls: false }
  if (st === 'relay') return null
  if (!active) return { text: NOTICE.queued, tone: 'info', controls: false }
  if (st === 'too_large') return { text: NOTICE.too_large, tone: 'info', controls: 'deny' }
  if (phase === 'error') return { text: error || 'Could not send the answer.', tone: 'error', controls: true }
  return null
}
