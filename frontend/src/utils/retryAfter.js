// Retry-After handling (issue #2487, Portfolio P14). Pure, no Vue.

const MAX_RETRY_AFTER_S = 24 * 60 * 60

/**
 * Parse a Retry-After header value: delta-seconds or an HTTP-date.
 * @returns {number|null} integer seconds >= 0, or null for absent, garbage, negative, decimal or absurd values
 */
export function parseRetryAfter(value, nowMs = Date.now()) {
  if (typeof value !== 'string' || !value.trim()) return null
  let seconds
  if (/^\s*\d+\s*$/.test(value)) {
    seconds = Number(value)
  } else {
    if (/^\s*-?[\d.]+\s*$/.test(value)) return null // negative / decimal numbers are not dates
    const t = Date.parse(value)
    if (!Number.isFinite(t)) return null
    seconds = Math.max(0, Math.ceil((t - nowMs) / 1000))
  }
  return Number.isFinite(seconds) && seconds <= MAX_RETRY_AFTER_S ? seconds : null
}

/** Delay for a retry: the error's Retry-After clamped to [minMs, maxMs], else `fallbackMs`. */
export function retryDelayMs(err, fallbackMs, { minMs = 500, maxMs = 30000 } = {}) {
  const ra = err?.retryAfter
  if (typeof ra !== 'number' || !Number.isFinite(ra)) return fallbackMs
  return Math.min(maxMs, Math.max(minMs, ra * 1000))
}
