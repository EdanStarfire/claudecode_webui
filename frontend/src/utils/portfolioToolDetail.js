import { buildEditDiff } from './diffRender'

// Issue #2563: pure helpers of the tool call detail view of the turn panel. No Vue, no stores, no colours.

const KINDS = {
  Bash: 'bash', Read: 'read',
  Edit: 'diff', MultiEdit: 'diff', Write: 'diff', NotebookEdit: 'diff',
  Grep: 'search', Glob: 'search',
  WebFetch: 'web', WebSearch: 'web',
  Agent: 'agent', Task: 'agent', SendMessage: 'agent',
  AskUserQuestion: 'question',
}
/** Renderer kind of a tool name; anything unknown (MCP included) is `generic`. */
export function viewFor(name) {
  if (typeof name !== 'string') return 'generic'
  if (KINDS[name]) return KINDS[name]
  if (name === 'mcp__legion__send_comm' || name.endsWith('__send_comm')) return 'agent'
  return 'generic'
}

export const DISPLAY_MAX_LINES = 2000
export const DISPLAY_MAX_CHARS = 64 * 1024
export const VALUE_MAX_CHARS = 4000
const DIFF_MAX_CHARS = 20000
const DIFF_MAX_LINES = 400

/** Display cut of a text: first `maxLines` lines / `maxChars` characters. `{text, cut}`. */
export function displayCap(text, maxLines = DISPLAY_MAX_LINES, maxChars = DISPLAY_MAX_CHARS) {
  const s = typeof text === 'string' ? text : ''
  let out = s.length > maxChars ? s.slice(0, maxChars) : s
  let cut = s.length > maxChars
  let at = -1
  for (let i = 0; i < maxLines; i++) {
    at = out.indexOf('\n', at + 1)
    if (at === -1) break
    if (i === maxLines - 1) { out = out.slice(0, at); cut = true }
  }
  return { text: out, cut }
}

export function asText(v) {
  if (typeof v === 'string') return v
  if (v === null || v === undefined) return ''
  try { return JSON.stringify(v, null, 2) } catch { return String(v) }
}

/** Generic key/value rows of an input: strings as text, everything else as pretty JSON. */
export function inputRows(input) {
  if (input === null || input === undefined) return []
  if (typeof input !== 'object' || Array.isArray(input)) return [{ key: '', kind: typeof input === 'string' ? 'text' : 'json', value: asText(input) }]
  return Object.entries(input).map(([key, v]) => (typeof v === 'string' ? { key, kind: 'text', value: v } : { key, kind: 'json', value: asText(v) }))
}

/** `1.4 s`, `2 min 5 s`, or '' when a time is missing. */
export function durationText(startedAt, completedAt) {
  if (startedAt === null || startedAt === undefined || completedAt === null || completedAt === undefined) return ''
  const a = Number(startedAt)
  const b = Number(completedAt)
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return ''
  const s = b - a
  if (s < 10) return `${s.toFixed(1)} s`
  if (s < 60) return `${Math.round(s)} s`
  return `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`
}

const STATUS = {
  pending: { glyph: '…', label: 'Pending' }, awaiting_permission: { glyph: '…', label: 'Waiting for permission' },
  running: { glyph: '…', label: 'Running' }, completed: { glyph: '✓', label: 'Completed' }, failed: { glyph: '✗', label: 'Failed' },
  denied: { glyph: '✗', label: 'Denied' }, interrupted: { glyph: '■', label: 'Interrupted' },
}
/** Glyph + word of a call status (never colour alone). */
export const statusInfo = (status) => STATUS[status] || { glyph: '·', label: status ? String(status) : 'Unknown' }

/** Permission line of the header: what the owner decided, or what is awaited. '' when no permission was involved. */
export function permissionText(d) {
  if (!d?.requires_permission) return ''
  if (d.permission_granted === true) return 'Permission: allowed'
  if (d.permission_granted === false) return 'Permission: denied'
  return 'Permission: requested'
}

const cutDiff = (s) => (typeof s === 'string' && s.length > DIFF_MAX_CHARS ? s.slice(0, DIFF_MAX_CHARS) : (typeof s === 'string' ? s : ''))

/**
 * Diff of an Edit / MultiEdit / Write / NotebookEdit input: `{path, lines:[{type, content}], added, removed, capped}`.
 * Long strings and long diffs are cut (`capped`); the full input stays in the session.
 */
export function diffFor(name, input) {
  const i = input && typeof input === 'object' ? input : {}
  const path = i.file_path || i.notebook_path || i.path || ''
  let pairs = []
  let capped = false
  const take = (o, n) => {
    if ((o || '').length > DIFF_MAX_CHARS || (n || '').length > DIFF_MAX_CHARS) capped = true
    pairs.push([cutDiff(o), cutDiff(n)])
  }
  if (name === 'MultiEdit' && Array.isArray(i.edits)) i.edits.slice(0, 20).forEach((e) => take(e?.old_string, e?.new_string))
  else if (name === 'Write') take('', i.content)
  else if (name === 'NotebookEdit') take('', i.new_source)
  else take(i.old_string, i.new_string)
  let lines = []
  let added = 0
  let removed = 0
  for (const [o, n] of pairs) {
    const d = buildEditDiff(path, o, n, 3)
    lines = lines.concat(d.lines)
    added += d.added
    removed += d.removed
  }
  if (lines.length > DIFF_MAX_LINES) { lines = lines.slice(0, DIFF_MAX_LINES); capped = true }
  return { path, lines, added, removed, capped }
}
