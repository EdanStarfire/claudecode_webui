// Issue #2568: the one builder of the answered AskUserQuestion view of the turn panel. The optimistic view right after a
// submit (`fromBody`) and the persisted view of a turn item (`fromTurnItem`, turns API `answered_questions`) both end in
// `buildAnsweredView`, so both render identically by construction. Pure: no Vue, no stores, no colours.

const SEP = ', '
const isStr = (v) => typeof v === 'string'

/** Question shape of the API (`multi_select`) from either API or tool-input (`multiSelect`) questions. */
function normQuestion(q) {
  return {
    question: isStr(q?.question) ? q.question : '',
    header: isStr(q?.header) && q.header ? q.header : null,
    multi: !!(q?.multi_select || q?.multiSelect),
    options: (Array.isArray(q?.options) ? q.options : []).filter((o) => o && isStr(o.label)).map((o) => ({
      label: o.label, description: isStr(o.description) && o.description ? o.description : null,
    })),
  }
}

/**
 * Splits the `", "`-joined answer of a multi-select question into known option labels and own words. Own words may sit
 * anywhere (the joined order is the click order); they are kept verbatim, commas included.
 */
export function splitMultiAnswer(value, labels) {
  const known = [...new Set(labels)].sort((a, b) => b.length - a.length)
  const labelAt = (pos) => known.find((l) => value.startsWith(l, pos) && (pos + l.length === value.length || value.startsWith(SEP, pos + l.length)))
  const picked = []
  const own = []
  let pos = 0
  while (pos < value.length) {
    const l = labelAt(pos)
    if (l !== undefined) {
      picked.push(l)
      pos += l.length
      if (value.startsWith(SEP, pos)) pos += SEP.length
      continue
    }
    // own words: up to the next position where a known label starts after a separator
    let end = value.length
    for (let p = value.indexOf(SEP, pos); p !== -1; p = value.indexOf(SEP, p + 1)) {
      if (labelAt(p + SEP.length) !== undefined) { end = p; break }
    }
    own.push(value.slice(pos, end))
    pos = end + SEP.length
  }
  return { picked, own: own.join(SEP) }
}

function viewOfQuestion(q, answers, annotations, answersKnown) {
  const raw = answersKnown && answers ? answers[q.question] : undefined
  const value = isStr(raw) ? raw : ''
  let picked = []
  let own = ''
  if (value) {
    const labels = q.options.map((o) => o.label)
    if (q.multi) ({ picked, own } = splitMultiAnswer(value, labels))
    else if (labels.includes(value)) picked = [value]
    else own = value
  }
  const noteRaw = annotations?.[q.question]?.notes
  const note = isStr(noteRaw) && noteRaw.trim() ? noteRaw : null
  const answered = picked.length > 0 || own !== ''
  return {
    header: q.header,
    question: q.question,
    multi: q.multi,
    options: q.options.map((o) => ({ ...o, selected: picked.includes(o.label) })),
    own_words: own || null,
    note,
    state: answered ? 'answered' : 'skipped',
  }
}

/**
 * `{ heading, state, reason, resultText, questions: [...] }`.
 * `state`: `answered` (answers known), `not_answered` (denied / interrupted / failed: nothing was answered) or
 * `unrecorded` (answered but the answers could not be recovered).
 */
export function buildAnsweredView({ questions, answers = null, annotations = null, outcome = 'answered', reason = null, resultText = null }) {
  const qs = (Array.isArray(questions) ? questions : []).map(normQuestion)
  const known = outcome === 'answered' && answers !== null && typeof answers === 'object'
  let state = 'not_answered'
  if (known) state = 'answered'
  else if (outcome === 'unknown' || outcome === 'answered') state = 'unrecorded'
  return {
    heading: state === 'answered' ? 'You answered' : 'Not answered',
    state,
    reason: isStr(reason) && reason ? reason : null,
    resultText: state === 'unrecorded' && isStr(resultText) && resultText ? resultText : null,
    questions: qs.map((q) => viewOfQuestion(q, answers, annotations, known)),
  }
}

/** Persisted view from one `answered_questions` entry of a turn. */
export const fromTurnItem = (item) => buildAnsweredView({
  questions: item?.questions, answers: item?.answers ?? null, annotations: item?.annotations ?? null,
  outcome: item?.outcome, reason: item?.reason, resultText: item?.result_text,
})

/**
 * The same entry shape built from what the owner just sent (`prompt` = controller prompt model, `body` = the REST answer
 * body of `questionBody`), so it can stand in for the persisted entry until the refetch carries it.
 */
export function entryFromBody(prompt, body) {
  const input = body?.updated_input || {}
  return {
    tool_use_id: prompt?.toolUseId ?? null,
    asked_at: prompt?.askedAt ?? null,
    outcome: 'answered',
    reason: null,
    questions: Array.isArray(prompt?.questions) ? prompt.questions : [],
    answers: input.answers && typeof input.answers === 'object' ? input.answers : {},
    annotations: input.annotations || null,
    result_text: null,
  }
}
export const fromBody = (prompt, body) => fromTurnItem(entryFromBody(prompt, body))

/** Entries that are shown (an unanswered `waiting` / in-flight `running` call is the interactive block or nothing yet). */
export const isShownEntry = (e) => !!e && e.outcome !== 'waiting' && e.outcome !== 'running'

const secs = (v) => {
  if (v === null || v === undefined || v === '') return null
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : null
}

/**
 * `{ before, after }` (each sorted by `asked_at`): entries asked before the agent's final message render between the
 * starting message and that message; the rest after the tool list, ahead of the pending prompts.
 */
export function splitAnswered(entries, finalTimestamp) {
  const cut = secs(finalTimestamp)
  const sorted = [...entries].sort((a, b) => (secs(a.asked_at) ?? 0) - (secs(b.asked_at) ?? 0))
  const before = []
  const after = []
  for (const e of sorted) {
    const at = secs(e.asked_at)
    if (cut !== null && at !== null && at < cut) before.push(e)
    else after.push(e)
  }
  return { before, after }
}
