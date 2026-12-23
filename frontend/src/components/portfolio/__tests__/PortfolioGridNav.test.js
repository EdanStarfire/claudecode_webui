import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioRows from '@/components/portfolio/PortfolioRows.vue'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

const stub = { template: '<div />' }
const routes = [{ path: '/', name: 'home', component: stub }, { path: '/session/:sessionId', name: 'session', component: stub }]
const P = (id, name) => ({ project_id: id, name, order: 0, session_ids: [], working_directory: `/w/${id}` })
const S = (id, extra = {}) => ({ session_id: id, name: id, state: 'active', is_processing: false, project_id: 'p1', order: 0, ...extra })

let errorSpy, warnSpy
beforeEach(() => {
  localStorage.clear()
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { errorSpy.mockRestore(); warnSpy.mockRestore() })

async function setup(sessions) {
  const r = renderWithStores(PortfolioRows, { props: { scope: 'all' }, routes, attachTo: document.body })
  await r.router.isReady()
  useProjectStore(r.pinia).projects = new Map([['p1', P('p1', 'Alpha')]])
  const sStore = useSessionStore(r.pinia)
  sStore.sessions = new Map(sessions.map((s) => [s.session_id, s]))
  await flushPromises()
  return { ...r, sStore }
}
const rowsOf = (c) => Array.from(c.querySelectorAll('[data-pf-row]'))
const stops = (c) => rowsOf(c).filter((r) => r.getAttribute('tabindex') === '0')
const idOf = (el) => el?.getAttribute('data-session-id') ?? el?.getAttribute('data-group-key')

describe('PortfolioRows roving tabindex', () => {
  it('has exactly one tabindex=0 row (the first) and aria rowindex / rowcount', async () => {
    const { container, getByRole } = await setup([S('a'), S('b'), S('c')])
    expect(stops(container)).toHaveLength(1)
    expect(stops(container)[0]).toBe(rowsOf(container)[0])
    expect(getByRole('treegrid').getAttribute('aria-rowcount')).toBe('5')
    expect(container.querySelector('[data-testid="portfolio-rows-header"]').getAttribute('aria-rowindex')).toBe('1')
    expect(rowsOf(container).map((r) => r.getAttribute('aria-rowindex'))).toEqual(['2', '3', '4', '5'])
  })

  it('arrows, Home, End move focus and the single stop', async () => {
    const { container } = await setup([S('a'), S('b'), S('c')])
    const rows = rowsOf(container)
    rows[0].focus()
    await fireEvent.keyDown(rows[0], { key: 'ArrowDown' })
    expect(document.activeElement).toBe(rows[1])
    await flushPromises()
    expect(stops(container)).toEqual([rows[1]])
    await fireEvent.keyDown(rows[1], { key: 'End' })
    expect(document.activeElement).toBe(rows[3])
    await fireEvent.keyDown(rows[3], { key: 'Home' })
    expect(document.activeElement).toBe(rows[0])
    await flushPromises()
    expect(stops(container)).toHaveLength(1)
  })

  it('inner controls are tabbable only on the active row', async () => {
    const { container } = await setup([S('lead'), S('kid', { parent_overseer_id: 'lead' })])
    const carets = Array.from(container.querySelectorAll('.pf-caret'))
    const rows = rowsOf(container)
    const active = (row) => Array.from(row.querySelectorAll('.pf-caret')).map((c) => c.getAttribute('tabindex'))
    expect(active(rows[0])).toEqual(['0'])
    expect(active(rows[1])).toEqual(['-1'])
    expect(carets.length).toBe(2)
    rows[1].focus()
    await flushPromises()
    expect(active(rows[0])).toEqual(['-1'])
    expect(active(rows[1])).toEqual(['0'])
  })

  it('Left / Right: collapse, expand, to first child, to parent', async () => {
    const { container } = await setup([S('lead'), S('kid', { parent_overseer_id: 'lead' })])
    const lead = container.querySelector('[data-session-id="lead"]')
    lead.focus()
    await fireEvent.keyDown(lead, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(container.querySelector('[data-session-id="kid"]'))
    const kid = document.activeElement
    await fireEvent.keyDown(kid, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(kid)
    await fireEvent.keyDown(kid, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(lead)
    await fireEvent.keyDown(lead, { key: 'ArrowLeft' })
    await flushPromises()
    expect(container.querySelector('[data-session-id="kid"]')).toBeNull()
    await fireEvent.keyDown(lead, { key: 'ArrowRight' })
    await flushPromises()
    expect(container.querySelector('[data-session-id="kid"]')).not.toBeNull()
  })

  it('keeps one stop when the active row is removed (neighbour at its index) and moves focus only if it was inside', async () => {
    const { container, sStore } = await setup([S('a'), S('b'), S('c')])
    const b = container.querySelector('[data-session-id="b"]')
    b.focus()
    await flushPromises()
    sStore.sessions = new Map([['a', S('a')], ['c', S('c')]])
    await flushPromises()
    await flushPromises()
    expect(stops(container)).toHaveLength(1)
    expect(idOf(stops(container)[0])).toBe('c')
    expect(idOf(document.activeElement)).toBe('c')
    // focus elsewhere: the stop moves, focus is not stolen
    const outside = document.createElement('button')
    document.body.appendChild(outside)
    outside.focus()
    sStore.sessions = new Map([['a', S('a')]])
    await flushPromises()
    expect(stops(container)).toHaveLength(1)
    expect(document.activeElement).toBe(outside)
    outside.remove()
  })

  it('ignores keys with modifiers and keys from an inner control', async () => {
    const { container } = await setup([S('lead'), S('kid', { parent_overseer_id: 'lead' })])
    const lead = container.querySelector('[data-session-id="lead"]')
    lead.focus()
    await fireEvent.keyDown(lead, { key: 'ArrowDown', ctrlKey: true })
    expect(document.activeElement).toBe(lead)
    const caret = lead.querySelector('.pf-caret')
    caret.focus()
    await fireEvent.keyDown(caret, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(caret)
  })

  it('Enter on a focused row still activates (unchanged)', async () => {
    const { container, router } = await setup([S('a')])
    const a = container.querySelector('[data-session-id="a"]')
    a.focus()
    await fireEvent.keyDown(a, { key: 'Enter' })
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('session')
  })
})
