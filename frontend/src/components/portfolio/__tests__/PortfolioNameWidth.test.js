import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioRows from '@/components/portfolio/PortfolioRows.vue'
import { __resetPortfolioViewOptions } from '@/composables/usePortfolioViewOptions'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

// Issue #2470: the Session column resize handle and the shared `--pf-name-w`.
const stub = { template: '<div />' }
const routes = [{ path: '/', name: 'home', component: stub }, { path: '/session/:sessionId', name: 'session', component: stub }]
const S = (id, extra = {}) => ({ session_id: id, name: id, state: 'active', is_processing: false, project_id: 'p1', order: 0, ...extra })

let errorSpy
beforeEach(() => {
  localStorage.clear(); __resetPortfolioViewOptions()
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { expect(errorSpy).not.toHaveBeenCalled(); errorSpy.mockRestore(); delete window.matchMedia })

async function setup({ provide, phone = false } = {}) {
  if (phone) {
    window.matchMedia = vi.fn(() => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
  }
  const r = renderWithStores(PortfolioRows, { props: { scope: 'all' }, routes, provide })
  await r.router.isReady()
  useProjectStore(r.pinia).projects = new Map([['p1', { project_id: 'p1', name: 'Alpha', order: 0, session_ids: [] }]])
  useSessionStore(r.pinia).sessions = new Map([S('a'), S('b')].map((s) => [s.session_id, s]))
  await flushPromises()
  return r
}
const grid = (c) => c.querySelector('.pf-grid')
const handle = (c) => c.querySelector('[data-testid="portfolio-name-resizer"]')
const ptr = (el, type, init = {}) => {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: init.x ?? 0, clientY: 0, button: 0 })
  Object.defineProperty(e, 'pointerId', { value: 1 })
  Object.defineProperty(e, 'pointerType', { value: init.type ?? 'mouse' })
  el.dispatchEvent(e)
  return e
}
const key = (el, k, extra = {}) => {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...extra })
  el.dispatchEvent(e)
  return e
}
const raf = () => new Promise((r) => setTimeout(r, 40))

describe('Session column resize handle', () => {
  it('is a vertical separator with the width in aria and no inline width by default', async () => {
    const { container } = await setup()
    const h = handle(container)
    expect(h.getAttribute('role')).toBe('separator')
    expect(h.getAttribute('aria-orientation')).toBe('vertical')
    expect(h.getAttribute('tabindex')).toBe('0')
    expect(h.getAttribute('aria-label')).toBe('Resize Session column')
    expect(h.getAttribute('aria-valuenow')).toBe('320')
    expect(h.getAttribute('aria-valuetext')).toBe('320 pixels')
    expect(h.closest('.pf-cell-name')).toBeTruthy()
    expect(grid(container).style.getPropertyValue('--pf-name-w')).toBe('')
  })

  it('drags: live width, commit on release, persisted; clamps at min and max', async () => {
    const { container } = await setup()
    const h = handle(container)
    ptr(h, 'pointerdown', { x: 300 })
    await flushPromises()
    expect(grid(container).classList.contains('pf-resizing')).toBe(true)
    ptr(h, 'pointermove', { x: 380 })
    await raf(); await flushPromises()
    expect(grid(container).style.getPropertyValue('--pf-name-w')).toBe('400px')
    expect(localStorage.getItem('webui-portfolio-name-w-desktop')).toBeNull()
    ptr(h, 'pointerup', { x: 380 })
    await flushPromises()
    expect(grid(container).classList.contains('pf-resizing')).toBe(false)
    expect(localStorage.getItem('webui-portfolio-name-w-desktop')).toBe('400')
    ptr(h, 'pointerdown', { x: 300 }); ptr(h, 'pointermove', { x: -900 }); ptr(h, 'pointerup', { x: -900 })
    await flushPromises()
    expect(grid(container).style.getPropertyValue('--pf-name-w')).toBe('140px')
    ptr(h, 'pointerdown', { x: 0 }); ptr(h, 'pointermove', { x: 5000 }); ptr(h, 'pointerup', { x: 5000 })
    await flushPromises()
    expect(grid(container).style.getPropertyValue('--pf-name-w')).toBe('640px')
  })

  it('a press without movement stores nothing', async () => {
    const { container } = await setup()
    const h = handle(container)
    ptr(h, 'pointerdown', { x: 300 }); ptr(h, 'pointerup', { x: 300 })
    await flushPromises()
    expect(localStorage.getItem('webui-portfolio-name-w-desktop')).toBeNull()
    expect(grid(container).style.getPropertyValue('--pf-name-w')).toBe('')
  })

  it('keyboard: arrows, Shift, Home, End, Enter (reset); each key commits', async () => {
    const { container } = await setup()
    const h = handle(container)
    const now = () => h.getAttribute('aria-valuenow')
    key(h, 'ArrowRight'); await flushPromises(); expect(now()).toBe('336')
    key(h, 'ArrowLeft', { shiftKey: true }); await flushPromises(); expect(now()).toBe('272')
    expect(localStorage.getItem('webui-portfolio-name-w-desktop')).toBe('272')
    key(h, 'Home'); await flushPromises(); expect(now()).toBe('140')
    key(h, 'End'); await flushPromises(); expect(now()).toBe('640')
    const e = key(h, 'Enter'); await flushPromises()
    expect(e.defaultPrevented).toBe(true)
    expect(now()).toBe('320')
    expect(localStorage.getItem('webui-portfolio-name-w-desktop')).toBeNull()
  })

  it('double click resets', async () => {
    const { container } = await setup()
    const h = handle(container)
    key(h, 'ArrowRight'); await flushPromises()
    h.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
    await flushPromises()
    expect(h.getAttribute('aria-valuenow')).toBe('320')
  })

  it('never opens / selects / pans / zooms: pointer events and clicks stop at the handle', async () => {
    const { container, router } = await setup()
    const push = vi.spyOn(router, 'push')
    const h = handle(container)
    const seen = []
    const g = grid(container)
    for (const t of ['pointerdown', 'pointermove', 'pointerup', 'click', 'wheel']) g.addEventListener(t, () => seen.push(t))
    ptr(h, 'pointerdown', { x: 10 }); ptr(h, 'pointermove', { x: 30 }); ptr(h, 'pointerup', { x: 30 })
    h.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(seen.filter((t) => t !== 'pointerdown' && t !== 'pointermove' && t !== 'pointerup')).toEqual([])
    expect(seen).not.toContain('click')
    expect(push).not.toHaveBeenCalled()
    expect(container.querySelector('.pf-dragging')).toBeNull()
  })

  it('header, rows and overlay all read the one variable on the grid', async () => {
    const { container } = await setup()
    key(handle(container), 'ArrowRight'); await flushPromises()
    const g = grid(container)
    expect(g.style.getPropertyValue('--pf-name-w')).toBe('336px')
    for (const sel of ['.pf-header-row', '[data-testid="portfolio-session-row"]', '[data-testid="portfolio-group-row"]', '.pf-track-overlay']) {
      expect(g.contains(container.querySelector(sel))).toBe(true)
      expect(container.querySelector(sel).style.getPropertyValue('--pf-name-w')).toBe('')
    }
  })

  it('a stored width is clamped at use, not rewritten', async () => {
    localStorage.setItem('webui-portfolio-name-w-desktop', '800')
    __resetPortfolioViewOptions()
    const { container } = await setup()
    expect(grid(container).style.getPropertyValue('--pf-name-w')).toBe('640px')
    expect(localStorage.getItem('webui-portfolio-name-w-desktop')).toBe('800')
  })

  it('phone class reads and writes its own key', async () => {
    localStorage.setItem('webui-portfolio-name-w-phone', '150')
    localStorage.setItem('webui-portfolio-name-w-desktop', '400')
    __resetPortfolioViewOptions()
    const { container } = await setup({ phone: true })
    expect(grid(container).style.getPropertyValue('--pf-name-w')).toBe('150px')
    expect(handle(container).getAttribute('aria-valuenow')).toBe('150')
  })

  it('a width change keeps a grid that sits at its right edge there (phone scroll-to-now)', async () => {
    const { container } = await setup({ phone: true })
    const g = grid(container)
    Object.defineProperty(g, 'clientWidth', { value: 360, configurable: true })
    Object.defineProperty(g, 'scrollWidth', { get: () => 900, configurable: true })
    g.scrollLeft = 540
    key(handle(container), 'ArrowRight'); await flushPromises()
    expect(g.scrollLeft).toBe(540)
  })
})
