import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioTurnResizer from '@/components/portfolio/PortfolioTurnResizer.vue'
import { PANEL_W_KEY, __resetPortfolioPanelWidth, usePortfolioPanelWidth } from '@/composables/usePortfolioPanelWidth'

// Issue #2535: the turn panel's resize handle and the shared, persisted width.
const setViewport = (w) => { Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: w }); window.dispatchEvent(new Event('resize')) }
let shared
const Host = { components: { PortfolioTurnResizer }, setup() { shared = usePortfolioPanelWidth(); return {} }, template: '<div><PortfolioTurnResizer /></div>' }
const mql = (matches) => { window.matchMedia = vi.fn(() => ({ matches, addEventListener() {}, removeEventListener() {} })) }

beforeEach(() => { localStorage.clear(); setViewport(1440); delete window.matchMedia; __resetPortfolioPanelWidth() })
afterEach(() => { delete window.matchMedia })

const mount = async () => { const r = renderWithStores(Host); await flushPromises(); return r }
const handle = () => document.querySelector('[data-testid="turn-resizer"]')
const ptr = (el, type, init = {}) => {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: init.x ?? 0, button: 0 })
  Object.defineProperty(e, 'pointerId', { value: 1 })
  Object.defineProperty(e, 'pointerType', { value: init.type ?? 'mouse' })
  el.dispatchEvent(e)
  return e
}
const key = (el, k, extra = {}) => { const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...extra }); el.dispatchEvent(e); return e }
const raf = () => new Promise((r) => setTimeout(r, 40))
const now = () => Number(handle().getAttribute('aria-valuenow'))

describe('resize handle', () => {
  it('is a vertical separator with label, bounds and the current width', async () => {
    await mount()
    const h = handle()
    expect(h.getAttribute('role')).toBe('separator')
    expect(h.getAttribute('aria-orientation')).toBe('vertical')
    expect(h.getAttribute('tabindex')).toBe('0')
    expect(h.getAttribute('aria-label')).toBe('Resize panel')
    expect(h.getAttribute('aria-valuemin')).toBe('480')
    expect(h.getAttribute('aria-valuemax')).toBe('960')
    expect(now()).toBe(760)
    expect(shared.panelStyle.value).toEqual({ '--pf-panel-w': '760px' })
  })
  it('arrows move the edge (Left widens), Shift uses the large step, Home/End jump, all persisted and clamped', async () => {
    await mount()
    const h = handle()
    key(h, 'ArrowLeft'); await flushPromises(); expect(now()).toBe(776)
    key(h, 'ArrowRight', { shiftKey: true }); await flushPromises(); expect(now()).toBe(712)
    key(h, 'Home'); await flushPromises(); expect(now()).toBe(480)
    key(h, 'ArrowRight'); await flushPromises(); expect(now()).toBe(480)
    key(h, 'End'); await flushPromises(); expect(now()).toBe(960)
    key(h, 'ArrowLeft', { shiftKey: true }); await flushPromises(); expect(now()).toBe(960)
    expect(localStorage.getItem(PANEL_W_KEY)).toBe('0.6667')
  })
  it('keys never reach the panel (turn stepping) and Enter / double click reset', async () => {
    await mount()
    const outer = vi.fn()
    document.body.addEventListener('keydown', outer)
    const h = handle()
    expect(key(h, 'ArrowLeft').defaultPrevented).toBe(true)
    expect(outer).not.toHaveBeenCalled()
    document.body.removeEventListener('keydown', outer)
    key(h, 'Enter'); await flushPromises()
    expect(now()).toBe(760); expect(localStorage.getItem(PANEL_W_KEY)).toBe(null)
    key(h, 'End'); await flushPromises()
    h.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })); await flushPromises()
    expect(now()).toBe(760); expect(localStorage.getItem(PANEL_W_KEY)).toBe(null)
  })
  it('a drag follows the pointer (left widens), clamps, and persists once on release', async () => {
    await mount()
    const h = handle()
    h.setPointerCapture = vi.fn(); h.releasePointerCapture = vi.fn()
    ptr(h, 'pointerdown', { x: 700 })
    expect(h.setPointerCapture).toHaveBeenCalled()
    ptr(h, 'pointermove', { x: 600 }); await raf()
    expect(now()).toBe(860)
    expect(localStorage.getItem(PANEL_W_KEY)).toBe(null)
    ptr(h, 'pointermove', { x: -2000 }); await raf()
    expect(now()).toBe(960)
    ptr(h, 'pointermove', { x: 2000 }); await raf()
    expect(now()).toBe(480)
    ptr(h, 'pointermove', { x: 800 }); await raf()
    ptr(h, 'pointerup', { x: 800 }); await flushPromises()
    expect(now()).toBe(660)
    expect(localStorage.getItem(PANEL_W_KEY)).toBe('0.4583')
    expect(shared.resizing.value).toBe(false)
  })
  it('a press without movement and a non-primary button store nothing', async () => {
    await mount()
    const h = handle()
    ptr(h, 'pointerdown', { x: 700 }); ptr(h, 'pointerup', { x: 700 }); await flushPromises()
    expect(localStorage.getItem(PANEL_W_KEY)).toBe(null)
    const e = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 2 })
    Object.defineProperty(e, 'pointerId', { value: 1 }); Object.defineProperty(e, 'pointerType', { value: 'mouse' })
    h.dispatchEvent(e)
    expect(shared.resizing.value).toBe(false)
  })
  it('stops pointer events and click so a drag can never reach the scrim', async () => {
    await mount()
    const outer = vi.fn()
    document.body.addEventListener('pointerdown', outer); document.body.addEventListener('click', outer)
    const h = handle()
    ptr(h, 'pointerdown', { x: 700 }); h.click()
    expect(outer).not.toHaveBeenCalled()
    document.body.removeEventListener('pointerdown', outer); document.body.removeEventListener('click', outer)
    ptr(h, 'pointerup', { x: 700 })
  })
})

describe('stored width', () => {
  it('is applied at the next mount and clamped (not rewritten) when the window shrinks', async () => {
    localStorage.setItem(PANEL_W_KEY, '0.6'); __resetPortfolioPanelWidth()
    await mount()
    expect(now()).toBe(864)
    setViewport(1000); await flushPromises()
    expect(now()).toBe(600)
    expect(handle().getAttribute('aria-valuemax')).toBe('667')
    expect(localStorage.getItem(PANEL_W_KEY)).toBe('0.6')
    setViewport(1440); await flushPromises()
    expect(now()).toBe(864)
  })
  it.each(['garbage', '999', '0', '5', '-1'])('an invalid stored value (%s) falls back to the default', async (v) => {
    localStorage.setItem(PANEL_W_KEY, v); __resetPortfolioPanelWidth()
    await mount()
    expect(now()).toBe(760)
  })
  it('blocked storage keeps the in-memory width', async () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
    await mount()
    key(handle(), 'End'); await flushPromises()
    expect(now()).toBe(960)
    spy.mockRestore()
  })
})

describe('phone', () => {
  it('renders no handle and no width (the panel stays full width)', async () => {
    mql(true); __resetPortfolioPanelWidth()
    await mount()
    expect(handle()).toBe(null)
    expect(shared.panelStyle.value).toEqual({})
    expect(shared.width.value).toBe(null)
  })
})
