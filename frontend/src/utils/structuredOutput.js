// Issue #2722: helpers for showing a StructuredOutput result as labelled fields.

const MAX_DEPTH = 6

/** "changed_files" / "changedFiles" -> "Changed files". */
export function fieldLabel(key) {
  const words = String(key)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase()
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : String(key)
}

/** Shape of a value for rendering: scalar, scalar list, list of objects, object, or json (too deep). */
export function valueKind(value, depth = 0) {
  if (value === null || typeof value !== 'object') return 'scalar'
  if (depth >= MAX_DEPTH) return 'json'
  if (Array.isArray(value)) {
    if (value.length === 0) return 'empty'
    return value.every((v) => v === null || typeof v !== 'object') ? 'scalars' : 'items'
  }
  return Object.keys(value).length === 0 ? 'empty' : 'object'
}

/** Plain text of a scalar (never markdown or HTML). */
export function scalarText(value) {
  if (value === null || value === undefined) return 'null'
  return typeof value === 'string' ? value : String(value)
}

export function prettyJson(value) {
  try {
    return JSON.stringify(value, null, 2) ?? ''
  } catch {
    return String(value)
  }
}
