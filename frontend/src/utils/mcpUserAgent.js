// Mirrors backend/mcp/user_agent.py (issue #2400); the Backend stays authoritative.

export const MAX_USER_AGENT_LENGTH = 512
export const KNOWN_USER_AGENT_VARIABLES = ['claude_code_version', 'webui_version']

const VARIABLE_RE = /\{([^{}]*)\}/g

export function findUnknownVariables(template) {
  const unknown = []
  for (const m of (template || '').matchAll(VARIABLE_RE)) {
    if (!KNOWN_USER_AGENT_VARIABLES.includes(m[1]) && !unknown.includes(m[1])) unknown.push(m[1])
  }
  return unknown
}

/** First problem with a template, or null when it is acceptable. */
export function validateUserAgent(template) {
  const value = (template || '').trim()
  if (!value) return null
  if (value.length > MAX_USER_AGENT_LENGTH) {
    return `Longer than ${MAX_USER_AGENT_LENGTH} characters`
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return 'Control characters (newline, tab) are not allowed'
  // eslint-disable-next-line no-control-regex
  if (/[^\u0000-\u007f]/.test(value)) return 'ASCII characters only'
  if (value.includes('${secret:')) return 'Secret references are not supported here'
  const unknown = findUnknownVariables(value)
  if (unknown.length) {
    return `Unknown variable {${unknown[0]}}. Supported: ${KNOWN_USER_AGENT_VARIABLES.map(v => `{${v}}`).join(', ')}`
  }
  const rest = value.replace(VARIABLE_RE, '')
  if (rest.includes('{') || rest.includes('}')) {
    return "Unbalanced braces: '{' and '}' are reserved for variables"
  }
  return null
}

/** Resolved value for the preview; `values` is {claude_code_version, webui_version}. */
export function resolveUserAgent(template, values) {
  const value = (template || '').trim()
  if (!value) return ''
  return value.replace(VARIABLE_RE, (_, name) => (values && values[name]) || 'unknown')
}

export function hasUserAgentHeader(headers) {
  return Object.keys(headers || {}).some(k => k.toLowerCase() === 'user-agent')
}
