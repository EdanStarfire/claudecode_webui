/**
 * API utility for backend communication
 * Replaces the broken APIClient with clean fetch wrappers
 */

import { ref } from 'vue'
import { parseRetryAfter } from './retryAfter'

// ==================== Auth Token Management (Issue #728) ====================

export function getAuthToken() {
  return sessionStorage.getItem('auth_token')
}

export function setAuthToken(token) {
  sessionStorage.setItem('auth_token', token)
}

export function clearAuthToken() {
  sessionStorage.removeItem('auth_token')
}

// ==================== Re-Auth Detection (Issue #2040) ====================

// Shared flag: true once any call site has observed a 401. Plain module-level ref
// (not a Pinia store) so this file — already imported by every store — doesn't need
// to import a store itself. Dies naturally on the full reload onAuthenticated() does
// to recover, so it never needs an explicit reset.
export const authRequired = ref(false)

// Centralized "is this an auth problem" decision point (issue #2040). Deliberately
// 401-only: both Frontend's and Backend's AuthMiddleware return 401 exclusively for a
// bad/missing token; every 403 in the codebase is an unrelated, already-authenticated
// authorization check and must keep today's generic retry behavior untouched.
// The authRequired.value check is what dedups concurrent 401s (UI poll + session poll +
// a REST call failing around the same moment) into a single trigger.
export function triggerReauth(status) {
  if (status !== 401 || authRequired.value) return
  clearAuthToken()
  authRequired.value = true
}

// ==================== API Error ====================

export class APIError extends Error {
  constructor(message, status, data, { retryAfter = null } = {}) {
    super(message)
    this.name = 'APIError'
    this.status = status
    this.data = data
    // Seconds from the Retry-After response header (issue #2487); null when absent or unparseable.
    this.retryAfter = retryAfter
  }
}

// ==================== Request Body Compression (Issue #2029) ====================

// Bodies larger than this get gzip-compressed before sending, when the browser
// supports CompressionStream (older Safari doesn't — falls back to uncompressed).
const COMPRESS_REQUEST_THRESHOLD = 8 * 1024

async function gzipEncode(text) {
  const inputBytes = new TextEncoder().encode(text)
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(inputBytes)
      controller.close()
    }
  }).pipeThrough(new CompressionStream('gzip'))
  const compressedBuffer = await new Response(stream).arrayBuffer()
  return new Uint8Array(compressedBuffer)
}

// Issue #2030 (stage 1b): number of mutating (non-GET) requests currently in flight. The
// history backfill scheduler yields to user actions (send / permission / interrupt / ...), so
// it needs one cheap, central answer to "is a user REST call running right now".
let mutationsInFlight = 0
const mutationIdleListeners = new Set()

export function getMutationsInFlight() {
  return mutationsInFlight
}

/** Registers a callback fired whenever the in-flight mutation count returns to zero. */
export function onMutationsIdle(callback) {
  mutationIdleListeners.add(callback)
  return () => mutationIdleListeners.delete(callback)
}

async function apiRequest(endpoint, options = {}) {
  const isMutation = options.method && options.method !== 'GET'
  if (!isMutation) return apiRequestInner(endpoint, options)
  mutationsInFlight++
  try {
    return await apiRequestInner(endpoint, options)
  } finally {
    mutationsInFlight--
    if (mutationsInFlight === 0) mutationIdleListeners.forEach(cb => cb())
  }
}

/**
 * Make an API request
 * @param {string} endpoint - API endpoint path
 * @param {Object} options - Fetch options
 * @returns {Promise<any>} Response data
 */
async function apiRequestInner(endpoint, options = {}) {
  try {
    // Inject auth token if present (issue #728)
    const authHeaders = {}
    const token = getAuthToken()
    if (token) {
      authHeaders['Authorization'] = `Bearer ${token}`
    }

    let body = options.body
    const compressionHeaders = {}
    if (
      typeof body === 'string' &&
      body.length > COMPRESS_REQUEST_THRESHOLD &&
      typeof window !== 'undefined' &&
      typeof window.CompressionStream === 'function'
    ) {
      body = await gzipEncode(body)
      compressionHeaders['Content-Encoding'] = 'gzip'
    }

    const response = await fetch(endpoint, {
      ...options,
      body,
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders,
        ...compressionHeaders,
        ...options.headers
      }
    })

    // Handle non-OK responses
    if (!response.ok) {
      let errorData
      try {
        errorData = await response.json()
      } catch {
        errorData = { detail: response.statusText }
      }

      triggerReauth(response.status)

      throw new APIError(
        errorData.detail || `HTTP ${response.status}: ${response.statusText}`,
        response.status,
        errorData,
        { retryAfter: parseRetryAfter(response.headers?.get?.('retry-after')) }
      )
    }

    // Parse response
    const contentType = response.headers.get('content-type')
    if (contentType && contentType.includes('application/json')) {
      return await response.json()
    }

    return await response.text()
  } catch (error) {
    if (error instanceof APIError) {
      throw error
    }

    // Network or other errors
    console.error('API request failed:', error)
    throw new APIError(
      `Network error: ${error.message}`,
      0,
      null
    )
  }
}

/**
 * GET request
 */
export async function apiGet(endpoint, options = {}) {
  // Handle query parameters
  let url = endpoint
  if (options.params) {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(options.params)) {
      if (value !== null && value !== undefined) {
        params.append(key, value)
      }
    }
    const queryString = params.toString()
    if (queryString) {
      url = `${endpoint}?${queryString}`
    }
    // Remove params from options to avoid passing to fetch
    const { params: _, ...fetchOptions } = options
    return apiRequest(url, {
      ...fetchOptions,
      method: 'GET'
    })
  }

  return apiRequest(url, {
    ...options,
    method: 'GET'
  })
}

/**
 * POST request
 */
export async function apiPost(endpoint, data, options = {}) {
  return apiRequest(endpoint, {
    ...options,
    method: 'POST',
    body: JSON.stringify(data)
  })
}

/**
 * PUT request
 */
export async function apiPut(endpoint, data, options = {}) {
  return apiRequest(endpoint, {
    ...options,
    method: 'PUT',
    body: JSON.stringify(data)
  })
}

/**
 * DELETE request
 */
export async function apiDelete(endpoint, options = {}) {
  return apiRequest(endpoint, {
    ...options,
    method: 'DELETE'
  })
}

/**
 * PATCH request
 */
export async function apiPatch(endpoint, data, options = {}) {
  return apiRequest(endpoint, {
    ...options,
    method: 'PATCH',
    body: JSON.stringify(data)
  })
}

// ==================== System Endpoints (Issue #434) ====================

export async function getGitStatus() {
  return apiGet('/api/system/git-status')
}

export async function getGitBranches() {
  return apiGet('/api/system/git-branches')
}

export async function getGitCommits(branch) {
  return apiGet('/api/system/git-commits', { params: { branch } })
}

// Frontend's own repo status (issue #1847) — distinct from getGitStatus()/getGitBranches()/
// getGitCommits() above, which describe Backend's repo (relayed; same checkout in embedded
// mode, potentially a different one in remote mode).
export async function getFrontendGitStatus() {
  return apiGet('/api/system/frontend-git-status')
}

export async function getFrontendGitBranches() {
  return apiGet('/api/system/frontend-git-branches')
}

export async function getFrontendGitCommits(branch) {
  return apiGet('/api/system/frontend-git-commits', { params: { branch } })
}

// Authoritative embedded-vs-remote signal (issue #1847) — reflects whether Backend was
// auto-started, not config.json's persisted value (which misses CLI-only --remote-backend-url).
export async function getFrontendMode() {
  return apiGet('/api/system/frontend-mode')
}

export async function restartServer(target = undefined, backendTarget = undefined) {
  // Issue #1760: `target` must stay `undefined` (not `null`) for the default path — apiPost
  // does JSON.stringify(data) unconditionally, and JSON.stringify(undefined) omits the body
  // entirely while JSON.stringify(null) would send a literal "null" body.
  // Issue #1847: backendTarget carries Backend's independent branch/commit in remote mode —
  // merged into the same request body as backend_branch/backend_commit, both optional.
  if (target === undefined && backendTarget === undefined) {
    return apiPost('/api/system/restart', undefined)
  }
  return apiPost('/api/system/restart', {
    branch: target?.branch ?? null,
    commit: target?.commit ?? null,
    backend_branch: backendTarget?.branch ?? null,
    backend_commit: backendTarget?.commit ?? null,
  })
}

/**
 * Export named functions for convenience
 */
export const api = {
  get: apiGet,
  post: apiPost,
  put: apiPut,
  delete: apiDelete,
  patch: apiPatch
}
