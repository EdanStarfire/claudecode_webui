// Pure builders for the answers sent to POST /api/sessions/{id}/permission/{request_id}
// (issue #2461). One source for the in-session prompt (PermissionPrompt.vue,
// AskUserQuestionToolHandler.vue) and the Portfolio turn panel. No Vue, no stores.

export const OTHER = '__OTHER__'

/** Display/identity text of one rule: `Tool(content)` or `Tool`. */
export function ruleText(rule) {
  return rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName
}

/** Inverse of ruleText for a user-edited rule string. */
export function parseRuleText(text) {
  const trimmed = text.trim()
  const parenIdx = trimmed.indexOf('(')
  if (parenIdx === -1) return { toolName: trimmed, ruleContent: '' }
  return {
    toolName: trimmed.substring(0, parenIdx),
    ruleContent: trimmed.substring(parenIdx + 1, trimmed.lastIndexOf(')'))
  }
}

/**
 * Keep only the checked items. `checked` maps `${sgIdx}-${itemIdx}` to a boolean
 * (rules / directories by index, every other suggestion type at `${sgIdx}-0`).
 * addRules groups carry `_sgIdx` so edited rule text can be mapped back.
 */
export function selectSuggestions(suggestions, checked) {
  if (!suggestions) return []
  const result = []
  suggestions.forEach((sg, sgIdx) => {
    if (sg.type === 'addRules' && sg.rules?.length) {
      const rules = sg.rules.filter((_, i) => checked[`${sgIdx}-${i}`])
      if (rules.length > 0) result.push({ ...sg, rules, _sgIdx: sgIdx })
    } else if (sg.type === 'addDirectories' && sg.directories?.length) {
      const directories = sg.directories.filter((_, i) => checked[`${sgIdx}-${i}`])
      if (directories.length > 0) result.push({ ...sg, directories })
    } else if (checked[`${sgIdx}-0`]) {
      result.push(sg)
    }
  })
  return result
}

/** Apply user rule edits (`edited` keyed `${sgIdx}-${ruleIdx}`) and drop the `_sgIdx` marker. */
export function reconstructEditedSuggestions(selected, original, edited) {
  return selected.map(sg => {
    if (sg.type !== 'addRules' || !sg.rules?.length) return sg
    const sgIdx = sg._sgIdx
    if (sgIdx === undefined) return sg
    const originalRules = original[sgIdx]?.rules || []
    const rules = sg.rules.map(rule => {
      const ruleIdx = originalRules.indexOf(rule)
      if (ruleIdx === -1) return rule
      const editedText = edited[`${sgIdx}-${ruleIdx}`]
      if (!editedText || editedText === ruleText(originalRules[ruleIdx])) return rule
      return parseRuleText(editedText)
    })
    // eslint-disable-next-line no-unused-vars
    const { _sgIdx, ...rest } = sg
    return { ...rest, rules }
  })
}

/** Remove rules / directories repeated across suggestions; drop groups left empty. */
export function deduplicateSuggestions(suggestions) {
  const seenRules = new Set()
  const seenDirs = new Set()
  return suggestions.map(sg => {
    if (sg.type === 'addRules' && sg.rules?.length) {
      const rules = sg.rules.filter(rule => {
        const key = ruleText(rule)
        if (seenRules.has(key)) return false
        seenRules.add(key)
        return true
      })
      return rules.length === 0 ? null : { ...sg, rules }
    }
    if (sg.type === 'addDirectories' && sg.directories?.length) {
      const directories = sg.directories.filter(dir => {
        if (seenDirs.has(dir)) return false
        seenDirs.add(dir)
        return true
      })
      return directories.length === 0 ? null : { ...sg, directories }
    }
    return sg
  }).filter(Boolean)
}

/**
 * REST body for a permission answer. Optional fields are present only when truthy, so the
 * body is byte-identical to what polling.sendPermissionResponse has always sent.
 */
export function buildPermissionBody({
  decision, applySuggestions = false, clarification = null, selectedSuggestions = null, relayChoice = null
}) {
  const body = { decision, apply_suggestions: applySuggestions }
  if (clarification) body.clarification_message = clarification
  if (selectedSuggestions) body.selected_suggestions = selectedSuggestions
  if (relayChoice) body.relay_choice = relayChoice
  return body
}

/** Allow once (nothing applied). */
export function buildAllowPayload() {
  return buildPermissionBody({ decision: 'allow' })
}

/** Deny, optionally with a note for the agent. */
export function buildDenyPayload(note = null) {
  return buildPermissionBody({ decision: 'deny', clarification: note })
}

/**
 * Allow and apply the given (already selected) suggestions. Empty -> plain allow.
 * Returns `{items, payload}` where `items` is exactly the array in `selected_suggestions`,
 * so a UI that lists what is granted renders the same array it sends.
 */
export function buildApplyPayload(selected) {
  const items = selected || []
  if (items.length === 0) return { items: [], payload: buildAllowPayload() }
  return {
    items,
    payload: buildPermissionBody({
      decision: 'allow', applySuggestions: true, selectedSuggestions: items
    })
  }
}

/** "Allow for this session": apply every suggestion as given (deduplicated, no edits). */
export function buildSessionAllowPayload(suggestions) {
  return buildApplyPayload(deduplicateSuggestions(suggestions || []))
}

/**
 * Answers object `{questionText: answer}` from the selection state.
 * `selections[i]` is a label (single) or an array of labels (multi), OTHER marking the
 * free-text choice whose text is `otherTexts[i]`. Unanswered questions are omitted and
 * empty Other text is filtered out of a multi-select join.
 */
export function buildQuestionAnswer(questions, selections, otherTexts = {}) {
  const answers = {}
  questions.forEach((q, index) => {
    const selection = selections[index]
    if (q.multiSelect) {
      if (Array.isArray(selection) && selection.length > 0) {
        const labels = selection
          .map(s => (s === OTHER ? (otherTexts[index] || '') : s))
          .filter(s => s)
        answers[q.question] = labels.join(', ')
      }
    } else if (selection === OTHER) {
      answers[q.question] = otherTexts[index] || ''
    } else if (selection) {
      answers[q.question] = selection
    }
  })
  return answers
}

/** Longest per-question note the UI accepts (the CLI's own cap is 8192; a note is a short qualifier). */
export const NOTE_MAX = 1000

/**
 * `annotations` object `{questionText: {notes}}` from `notes[i]` (issue #2483), or null when no question has a
 * non-empty trimmed note. Only `notes` is ever sent (never `preview`). Keyed by question text like `answers`.
 */
export function buildQuestionAnnotations(questions, notes = {}) {
  const annotations = {}
  ;(questions || []).forEach((q, index) => {
    const text = (notes?.[index] || '').trim()
    if (text) annotations[q.question] = { notes: text }
  })
  return Object.keys(annotations).length ? annotations : null
}

/**
 * Body that answers an AskUserQuestion: allow with `updated_input {questions, answers}`, plus `annotations`
 * only when given and non-empty (so an answer without notes is byte-identical to the pre-#2483 body).
 */
export function buildQuestionPayload(questions, answers, annotations = null) {
  const updated_input = { questions: questions || [], answers }
  if (annotations && Object.keys(annotations).length) updated_input.annotations = annotations
  return { decision: 'allow', updated_input }
}
