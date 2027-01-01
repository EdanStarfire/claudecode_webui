// Issue #2732: summary headlines. The server sends a summary only when the setting is on and the turn has a usable one
// (`headline.summary` on a turn, `unread.summary` on an attention entry); the rule-based headline stays the fallback.
// Summary text is plain text: callers interpolate it, never render it as markdown, HTML or a link.
export const AUTO_LABEL = 'Auto-generated summary'

const clean = (v) => (typeof v === 'string' ? v.trim() : '')

/** {text, changed[]} of a turn headline object that carries a summary, else null. */
export function summaryOf(headline) {
  const text = clean(headline?.summary?.text)
  if (!text) return null
  const changed = Array.isArray(headline.summary.changed) ? headline.summary.changed.map(clean).filter(Boolean) : []
  return { text, changed }
}

/** Accessible name and tooltip of the mark: names the kind and gives the rule-based headline. */
export function autoMarkText(ruleText) {
  const rule = clean(ruleText)
  return rule ? `${AUTO_LABEL}. Rule-based headline: ${rule}` : AUTO_LABEL
}
