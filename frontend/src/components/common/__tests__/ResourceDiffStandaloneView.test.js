import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import ResourceDiffStandaloneView from '../ResourceDiffStandaloneView.vue'

const routes = [{ path: '/resource-diff', component: ResourceDiffStandaloneView }]
const q = (id) => document.querySelector(`[data-testid="${id}"]`)
beforeEach(() => { globalThis.fetch = vi.fn() })
afterEach(() => { delete globalThis.fetch })

describe('ResourceDiffStandaloneView (#2593)', () => {
  it('fetches both versions and renders +/- counts, timestamps and the lines', async () => {
    fetch.mockImplementation(async (u) => ({ ok: true, text: async () => (u.endsWith('/a') ? 'one\ntwo\n' : 'one\nthree\nfour\n') }))
    const r = renderWithStores(ResourceDiffStandaloneView, { routes })
    await r.router.push('/resource-diff?old=/api/sessions/s/resources/a&new=/api/sessions/s/resources/b&title=plan.md&oldTs=1766000000&newTs=1766003600'); await flushPromises()
    expect(q('diff-stats').textContent).toContain('+2')
    expect(q('diff-stats').textContent).toContain('-1')
    expect(q('diff-stamps').textContent).toContain('→')
    expect(document.body.textContent).toContain('three')
  })
  it('rejects non same-origin URLs without fetching', async () => {
    const r = renderWithStores(ResourceDiffStandaloneView, { routes })
    await r.router.push('/resource-diff?old=https://evil.example/x&new=/api/sessions/s/resources/b'); await flushPromises()
    expect(fetch).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('Invalid resource URL')
  })
  it('shows a failure message when a version cannot be read', async () => {
    fetch.mockResolvedValue({ ok: false, status: 404 })
    const r = renderWithStores(ResourceDiffStandaloneView, { routes })
    await r.router.push('/resource-diff?old=/api/sessions/s/resources/a&new=/api/sessions/s/resources/b'); await flushPromises()
    expect(document.body.textContent).toContain('HTTP 404')
  })
})
