// Issue #2724: pure helpers of the summary comparison page. All text shown comes from the server as
// plain strings and is only ever interpolated by the components (never v-html, never markdown).

export const OUTCOME_LABELS = {
  finished: 'Finished',
  partial: 'Partial',
  blocked: 'Blocked',
  needs_you: 'Needs you',
}

export const REASON_LABELS = {
  timeout: 'Timed out (120 s)',
  summarizer_error: 'Summarizer error',
  summarizer_stopped: 'Summarizer stopped',
  invalid_output: 'Invalid output',
  submit_failed: 'Could not be sent',
  no_summarizer: 'No summarizer available',
  daily_limit: 'Daily limit reached',
  input_unavailable: 'Turn could not be read',
}

export function reasonLabel(reason) {
  return REASON_LABELS[reason] || (reason ? String(reason).replace(/_/g, ' ') : 'Unknown')
}

export function statusLabel(status) {
  return { done: 'Done', failed: 'Failed', skipped: 'Skipped' }[status] || String(status || '')
}

export function outcomeLabel(outcome) {
  return OUTCOME_LABELS[outcome] || String(outcome || '')
}

export function formatDuration(seconds) {
  if (seconds == null || Number.isNaN(Number(seconds))) return '–'
  const s = Number(seconds)
  if (s < 10) return `${s.toFixed(1)} s`
  if (s < 120) return `${Math.round(s)} s`
  return `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`
}

export function formatCost(usd) {
  if (usd == null || Number.isNaN(Number(usd))) return '–'
  const v = Number(usd)
  if (v === 0) return '$0'
  return v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`
}

export function formatShare(share) {
  return share == null ? '–' : `${Math.round(share * 100)} %`
}

/** `/portfolio?panel=<session>&turn=<n>` opens the turn panel; only offered when the server says it is the
 *  session's current run (turn numbers restart after a reset). */
export function turnRoute(row) {
  if (!row?.link) return null
  return { path: '/portfolio', query: { panel: row.session_id, turn: String(row.turn) } }
}

export function formatWhen(epochSeconds) {
  if (!epochSeconds) return ''
  return new Date(epochSeconds * 1000).toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  })
}
