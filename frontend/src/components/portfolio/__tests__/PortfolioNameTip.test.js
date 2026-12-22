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

// Issue #2470: full-name tooltip (hover, keyboard focus, touch long-press) for truncated names only.
const stub = { template: '<div />' }
const routes = [{ path: '/', name: 'home', component: stub }, { path: '/session/:sessionId', name: 'session', component: stub }]
const LONG = 'Planner-2470-a-very-long-session-name-that-does-not-fit'
const S = (id, extra = {}) => ({ session_id: id, name: id, state: 'active', is_processing: false, project_id: 'p1', order: 0, ...extra })

let errorSpy
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  localStorage.clear(); __resetPortfolioViewOptions()
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); expect(errorSpy).not.toHaveBeenCalled(); errorSpy.mockRestore() })

async function setup(sessions = [S('long', { name: LONG, latest_message: 'doing the thing' }), S('short', { latest_message: 'short desc' })]) {
  const r = renderWithStores(PortfolioRows, { props: { scope: 'all' }, routes })
  await r.router.isReady()
  useProjectStore(r.pinia).projects = new Map([['p1', { project_id: 'p1', name: 'Alpha-project-with-a-quite-long-name', order: 0, session_ids: [] }]])
  useSessionStore(r.pinia).sessions = new Map(sessions.map((s) => [s.session_id, s]))
  await flushPromises()
  return r
}
const truncate = (el, on = true) => {
  Object.defineProperty(el, 'scrollWidth', { value: on ? 300 : 100, configurable: true })
  Object.defineProperty(el, 'clientWidth', { value: 100, configurable: true })
}
const row = (c, id) => c.querySelector(`[data-session-id="${id}"]`)
const nameOf = (c, id) => row(c, id).querySelector('[data-pf-name]')
const tipEl = () => document.querySelector('[data-testid="portfolio-name-tip"]')
const ev = (el, type, init = {}) => {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: init.x ?? 0, clientY: init.y ?? 0 })
  Object.defineProperty(e, 'pointerType', { value: init.pointerType ?? 'mouse' })
  Object.defineProperty(e, 'pointerId', { value: 1 })
  el.dispatchEvent(e)
  return e
}
const settle = async (ms) => { vi.advanceTimersByTime(ms); await flushPromises() }

describe('name tooltip', () => {
  it('hover on a truncated name shows full name + description after a delay and drops the native title only on that row', async () => {
    const { container } = await setup()
    truncate(nameOf(container, 'long'))
    ev(nameOf(container, 'long'), 'pointerover')
    await flushPromises()
    expect(row(container, 'long').hasAttribute('title')).toBe(false)
    expect(row(container, 'short').getAttribute('title')).toBe('short desc')
    expect(tipEl()).toBeNull()
    await settle(360)
    expect(tipEl().getAttribute('role')).toBe('tooltip')
    expect(tipEl().getAttribute('aria-hidden')).toBe('true')
    expect(tipEl().querySelector('[data-testid="portfolio-name-tip-name"]').textContent).toBe(LONG)
    expect(tipEl().querySelector('[data-testid="portfolio-name-tip-desc"]').textContent).toBe('doing the thing')
    ev(row(container, 'long').querySelector('.pf-cell-track'), 'pointerover')
    await flushPromises()
    expect(tipEl()).toBeNull()
    expect(row(container, 'long').getAttribute('title')).toBe('doing the thing')
  })

  it('a name that fits gets no tip and keeps its native description title', async () => {
    const { container } = await setup()
    truncate(nameOf(container, 'short'), false)
    ev(nameOf(container, 'short'), 'pointerover')
    await settle(500)
    expect(tipEl()).toBeNull()
    expect(row(container, 'short').getAttribute('title')).toBe('short desc')
  })

  it('keyboard focus-visible on the row shows it at once; Esc hides it without being consumed', async () => {
    const { container } = await setup()
    truncate(nameOf(container, 'long'))
    const r = row(container, 'long')
    r.matches = (sel) => (sel === ':focus-visible' ? true : Element.prototype.matches.call(r, sel))
    r.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    await flushPromises()
    expect(tipEl()).not.toBeNull()
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    document.body.dispatchEvent(esc)
    await flushPromises()
    expect(esc.defaultPrevented).toBe(false)
    expect(tipEl()).toBeNull()
    expect(r.getAttribute('title')).toBe('doing the thing')
  })

  it('focus without :focus-visible (mouse click focus) shows nothing', async () => {
    const { container } = await setup()
    truncate(nameOf(container, 'long'))
    const r = row(container, 'long')
    r.matches = (sel) => (sel === ':focus-visible' ? false : Element.prototype.matches.call(r, sel))
    r.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    await flushPromises()
    expect(tipEl()).toBeNull()
  })

  it('group rows: no always-on title; truncated group name shows its tip', async () => {
    const { container } = await setup()
    const g = container.querySelector('[data-testid="portfolio-group-row"]')
    const n = g.querySelector('[data-pf-name]')
    expect(n.hasAttribute('title')).toBe(false)
    truncate(n)
    ev(n, 'pointerover')
    await settle(360)
    expect(tipEl().textContent).toContain('Alpha-project-with-a-quite-long-name')
  })

  it('touch: long-press on a truncated name shows the tip and swallows the following click', async () => {
    const { container, router } = await setup()
    const push = vi.spyOn(router, 'push')
    truncate(nameOf(container, 'long'))
    const n = nameOf(container, 'long')
    ev(n, 'pointerdown', { pointerType: 'touch' })
    await settle(450)
    expect(tipEl()).toBeNull()
    await settle(100)
    expect(tipEl()).not.toBeNull()
    ev(n, 'pointerup', { pointerType: 'touch' })
    n.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    await flushPromises()
    expect(push).not.toHaveBeenCalled()
    // a later normal tap opens the session again
    ev(n, 'pointerdown', { pointerType: 'touch' })
    await flushPromises()
    expect(tipEl()).toBeNull()
    ev(n, 'pointerup', { pointerType: 'touch' })
    n.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    expect(push).toHaveBeenCalledTimes(1)
  })

  it('touch: moving more than 8 px, lifting early or a fitting name cancels the press', async () => {
    const { container } = await setup()
    const n = nameOf(container, 'long')
    truncate(n)
    ev(n, 'pointerdown', { pointerType: 'touch', x: 0 })
    ev(n, 'pointermove', { pointerType: 'touch', x: 12 })
    await settle(600)
    expect(tipEl()).toBeNull()
    ev(n, 'pointerdown', { pointerType: 'touch' })
    ev(n, 'pointerup', { pointerType: 'touch' })
    await settle(600)
    expect(tipEl()).toBeNull()
    truncate(n, false)
    ev(n, 'pointerdown', { pointerType: 'touch' })
    await settle(600)
    expect(tipEl()).toBeNull()
  })

  it('touch: the tip leaves on the next pointerdown and after 5 s', async () => {
    const { container } = await setup()
    const n = nameOf(container, 'long')
    truncate(n)
    ev(n, 'pointerdown', { pointerType: 'touch' })
    await settle(550)
    ev(n, 'pointerup', { pointerType: 'touch' })
    expect(tipEl()).not.toBeNull()
    await settle(5100)
    expect(tipEl()).toBeNull()
  })

  it('a mouse pointer never starts a long press', async () => {
    const { container } = await setup()
    const n = nameOf(container, 'long')
    truncate(n)
    ev(n, 'pointerdown')
    await settle(700)
    expect(tipEl()).toBeNull()
  })
})
