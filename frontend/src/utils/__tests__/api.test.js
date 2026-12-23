import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { APIError, apiPost, apiGet, authRequired, setAuthToken, getAuthToken } from '../api.js'

async function gunzip(bytes) {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    }
  }).pipeThrough(new DecompressionStream('gzip'))
  const buffer = await new Response(stream).arrayBuffer()
  return new TextDecoder().decode(buffer)
}

function mockFetchOk(body = {}) {
  return vi.fn().mockResolvedValue({
    ok: true,
    headers: { get: () => 'application/json' },
    json: async () => body
  })
}

describe('apiPost request body compression (issue #2029)', () => {
  const originalCompressionStream = globalThis.CompressionStream

  beforeEach(() => {
    globalThis.CompressionStream = originalCompressionStream
  })

  afterEach(() => {
    globalThis.CompressionStream = originalCompressionStream
    vi.unstubAllGlobals()
  })

  it('sends small bodies uncompressed with no Content-Encoding header', async () => {
    const fetchMock = mockFetchOk()
    vi.stubGlobal('fetch', fetchMock)

    await apiPost('/api/sessions/123/messages', { message: 'hi' })

    const [, init] = fetchMock.mock.calls[0]
    expect(init.body).toBe(JSON.stringify({ message: 'hi' }))
    expect(init.headers['Content-Encoding']).toBeUndefined()
  })

  it('gzip-compresses bodies above the threshold when CompressionStream is available', async () => {
    const fetchMock = mockFetchOk()
    vi.stubGlobal('fetch', fetchMock)

    const largePayload = { message: 'x'.repeat(9 * 1024) }
    await apiPost('/api/sessions/123/messages', largePayload)

    const [, init] = fetchMock.mock.calls[0]
    expect(init.headers['Content-Encoding']).toBe('gzip')
    expect(init.body).toBeInstanceOf(Uint8Array)

    const decoded = await gunzip(init.body)
    expect(decoded).toBe(JSON.stringify(largePayload))
  })

  it('falls back to uncompressed when CompressionStream is unavailable', async () => {
    const fetchMock = mockFetchOk()
    vi.stubGlobal('fetch', fetchMock)
    // Simulate a browser without CompressionStream support (e.g. older Safari).
    globalThis.CompressionStream = undefined

    const largePayload = { message: 'x'.repeat(9 * 1024) }
    await apiPost('/api/sessions/123/messages', largePayload)

    const [, init] = fetchMock.mock.calls[0]
    expect(init.headers['Content-Encoding']).toBeUndefined()
    expect(init.body).toBe(JSON.stringify(largePayload))
  })
})

function mockFetchErr(status) {
  return vi.fn().mockResolvedValue({
    ok: false,
    status,
    statusText: `status ${status}`,
    headers: { get: () => 'application/json' },
    json: async () => ({ detail: `error ${status}` })
  })
}

describe('triggerReauth / authRequired (issue #2040)', () => {
  beforeEach(() => {
    authRequired.value = false
    setAuthToken('test-token')
  })

  afterEach(() => {
    authRequired.value = false
    vi.unstubAllGlobals()
  })

  it('sets authRequired and clears the auth token on a 401', async () => {
    vi.stubGlobal('fetch', mockFetchErr(401))

    await expect(apiGet('/api/sessions')).rejects.toThrow()

    expect(authRequired.value).toBe(true)
    expect(getAuthToken()).toBeNull()
  })

  it('dedups a second 401 once authRequired is already true', async () => {
    vi.stubGlobal('fetch', mockFetchErr(401))
    await expect(apiGet('/api/sessions')).rejects.toThrow()
    expect(authRequired.value).toBe(true)

    setAuthToken('re-authed-token')
    await expect(apiGet('/api/sessions')).rejects.toThrow()

    // Second 401 must not clear the freshly-set token again.
    expect(getAuthToken()).toBe('re-authed-token')
  })

  it('does not set authRequired on a 403', async () => {
    vi.stubGlobal('fetch', mockFetchErr(403))
    await expect(apiGet('/api/sessions')).rejects.toThrow()
    expect(authRequired.value).toBe(false)
  })

  it('does not set authRequired on a 500', async () => {
    vi.stubGlobal('fetch', mockFetchErr(500))
    await expect(apiGet('/api/sessions')).rejects.toThrow()
    expect(authRequired.value).toBe(false)
  })
})

describe('apiGet signal passthrough (issue #2140)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('forwards an AbortSignal passed in options to the underlying fetch call', async () => {
    const fetchMock = mockFetchOk({ ok: true })
    vi.stubGlobal('fetch', fetchMock)

    const controller = new AbortController()
    await apiGet('/api/sessions/123/messages?limit=10&offset=0', { signal: controller.signal })

    const [, init] = fetchMock.mock.calls[0]
    expect(init.signal).toBe(controller.signal)
  })

  it('an already-aborted signal causes fetch to reject with AbortError, surfaced as an APIError', async () => {
    const controller = new AbortController()
    controller.abort()
    const abortErr = new DOMException('Aborted', 'AbortError')
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(abortErr))

    await expect(apiGet('/api/sessions/123/messages', { signal: controller.signal })).rejects.toThrow()
  })
})

describe('APIError.retryAfter (issue #2487)', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  const withHeader = (status, retryAfter, extra = {}) => vi.fn().mockResolvedValue({
    ok: false,
    status,
    statusText: `status ${status}`,
    headers: { get: (n) => (n === 'retry-after' ? retryAfter : 'application/json') },
    json: async () => ({ detail: { code: 'index_building' } }),
    ...extra
  })

  it('reads delta-seconds and keeps status / data intact', async () => {
    vi.stubGlobal('fetch', withHeader(503, '3'))
    const e = await apiGet('/x').catch((err) => err)
    expect(e.retryAfter).toBe(3)
    expect(e.status).toBe(503)
    expect(e.data).toEqual({ detail: { code: 'index_building' } })
  })
  it('reads an HTTP-date', async () => {
    vi.stubGlobal('fetch', withHeader(503, new Date(Date.now() + 10000).toUTCString()))
    const e = await apiGet('/x').catch((err) => err)
    expect(e.retryAfter).toBeGreaterThanOrEqual(8)
    expect(e.retryAfter).toBeLessThanOrEqual(10)
  })
  it.each([null, 'garbage', '-1'])('is null for %j', async (v) => {
    vi.stubGlobal('fetch', withHeader(503, v))
    expect((await apiGet('/x').catch((err) => err)).retryAfter).toBeNull()
  })
  it('is carried by non-503 errors too', async () => {
    vi.stubGlobal('fetch', withHeader(429, '7'))
    expect((await apiGet('/x').catch((err) => err)).retryAfter).toBe(7)
  })
  it('is null for a network error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('boom')))
    const e = await apiGet('/x').catch((err) => err)
    expect(e.status).toBe(0)
    expect(e.retryAfter).toBeNull()
  })
  it('does not throw when the response has no headers', async () => {
    vi.stubGlobal('fetch', withHeader(503, null, { headers: undefined }))
    const e = await apiGet('/x').catch((err) => err)
    expect(e.status).toBe(503)
    expect(e.retryAfter).toBeNull()
  })
  it('3-argument construction still works', () => {
    const e = new APIError('m', 500, { a: 1 })
    expect([e.status, e.data, e.retryAfter]).toEqual([500, { a: 1 }, null])
  })
})
