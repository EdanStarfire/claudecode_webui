import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioView from '@/components/portfolio/PortfolioView.vue'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { useGlobalGroupsStore } from '@/stores/globalGroups'
import { api, apiGet } from '@/utils/api'
import { __resetPortfolioViewOptions } from '@/composables/usePortfolioViewOptions'
import { createPortfolioEsc, ESC_PRIORITY } from '@/composables/usePortfolioEsc'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

// Issue #2458 (Portfolio P9): the Esc layer registry. Unit level (priority, seams, yield rules) and the
// layered pairs through the real page. One Esc closes exactly one layer.
const key = (target = document.body, init = {}) => {
  const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(e)
  return e
}

describe('createPortfolioEsc', () => {
  let esc
  afterEach(() => esc?.dispose())
  const layer = (id, priority, open = true) => {
    const l = { id, priority, open, close: vi.fn(() => { l.open = false }), isOpen: () => l.open }
    esc.register(l)
    return l
  }
  it('closes only the open layer with the highest priority, one per Esc', () => {
    esc = createPortfolioEsc({ isDialogOpen: () => false })
    const low = layer('select', ESC_PRIORITY.select)
    const mid = layer('panel', ESC_PRIORITY.optionsPanel)
    const top = layer('menu', ESC_PRIORITY.menu)
    const e = key()
    expect(top.close).toHaveBeenCalledTimes(1)
    expect(mid.close).not.toHaveBeenCalled()
    expect(low.close).not.toHaveBeenCalled()
    expect(e.defaultPrevented).toBe(true)
    key(); key()
    expect([mid.close, low.close].map((f) => f.mock.calls.length)).toEqual([1, 1])
  })
  it('a closed layer is skipped; with nothing open Esc is untouched (propagates, not prevented)', () => {
    esc = createPortfolioEsc({ isDialogOpen: () => false })
    layer('menu', ESC_PRIORITY.menu, false)
    const probe = vi.fn()
    document.addEventListener('keydown', probe)
    const e = key()
    expect(e.defaultPrevented).toBe(false)
    expect(probe).toHaveBeenCalledTimes(1)
    document.removeEventListener('keydown', probe)
  })
  it('yields to a dialog, to composition and to an already handled Esc', () => {
    let dialog = true
    esc = createPortfolioEsc({ isDialogOpen: () => dialog })
    const l = layer('menu', ESC_PRIORITY.menu)
    key()
    expect(l.close).not.toHaveBeenCalled()
    dialog = false
    key(document.body, { isComposing: true })
    const handled = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    handled.preventDefault()
    document.body.dispatchEvent(handled)
    expect(l.close).not.toHaveBeenCalled()
    key()
    expect(l.close).toHaveBeenCalledTimes(1)
  })
  it('the default dialog rule is a visible Bootstrap modal', () => {
    esc = createPortfolioEsc()
    const l = layer('menu', ESC_PRIORITY.menu)
    const modal = document.createElement('div')
    modal.className = 'modal show'
    document.body.appendChild(modal)
    key()
    expect(l.close).not.toHaveBeenCalled()
    modal.remove()
    key()
    expect(l.close).toHaveBeenCalledTimes(1)
  })
  it('seam: a turnPanel layer (P11) at priority 100 closes before everything else', () => {
    esc = createPortfolioEsc({ isDialogOpen: () => false })
    const menu = layer('menu', ESC_PRIORITY.menu)
    const panel = layer('turnPanel', ESC_PRIORITY.turnPanel)
    key()
    expect(panel.close).toHaveBeenCalledTimes(1)
    expect(menu.close).not.toHaveBeenCalled()
  })
  it('the listener exists only while a layer is registered', () => {
    esc = createPortfolioEsc({ isDialogOpen: () => false })
    const add = vi.spyOn(document, 'addEventListener')
    const remove = vi.spyOn(document, 'removeEventListener')
    layer('a', 1)
    layer('b', 2)
    esc.unregister('a'); esc.unregister('b')
    expect(add.mock.calls.filter((c) => c[0] === 'keydown')).toHaveLength(1)
    expect(remove.mock.calls.filter((c) => c[0] === 'keydown')).toHaveLength(1)
    add.mockRestore(); remove.mockRestore()
  })
  it('priorities are the documented order', () => {
    const p = ESC_PRIORITY
    expect([p.turnPanel, p.dialog, p.menu, p.confirm, p.projectSelect, p.optionsPanel, p.select]).toEqual(
      [...[p.turnPanel, p.dialog, p.menu, p.confirm, p.projectSelect, p.optionsPanel, p.select]].sort((a, b) => b - a))
  })
})

// ---- layered pairs through the real page ----
const stub = { template: '<div />' }
const routes = [
  { path: '/', name: 'home', component: stub },
  { path: '/portfolio', name: 'portfolio', component: PortfolioView },
  { path: '/session/:sessionId', name: 'session', component: stub },
]
const sess = (id, extra = {}) => ({ session_id: id, name: id, project_id: 'p1', state: 'active', is_processing: false, last_activity_at: new Date(Date.now() - 3600000).toISOString(), ...extra })
let errorSpy
beforeEach(() => {
  localStorage.clear()
  __resetPortfolioViewOptions()
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  apiGet.mockReset()
  apiGet.mockResolvedValue({ server_time: Date.now() / 1000, since: 1, until: 2, sessions: [] })
  Object.values(api).forEach((fn) => fn.mockReset())
  api.get.mockResolvedValue({ stopped_session_ids: [], processing_session_ids: [] })
  api.post.mockResolvedValue({})
})
afterEach(() => {
  document.body.querySelectorAll('.pf-menu').forEach((e) => e.remove())
  errorSpy.mockRestore()
})
const q = (sel) => document.querySelector(sel)
const tid = (id) => q(`[data-testid="${id}"]`)
const row = (id) => q(`[data-testid="portfolio-session-row"][data-session-id="${id}"]`)
const barOn = () => !!tid('portfolio-selection-bar') && tid('portfolio-selection-bar').style.display !== 'none'
const esc = async (target) => { await fireEvent.keyDown(target || document.activeElement || document.body, { key: 'Escape' }); await flushPromises() }
const click = async (el) => { await fireEvent.click(el); await flushPromises() }
const openMenu = async (id) => click(q(`[data-testid="portfolio-session-row"][data-session-id="${id}"] [data-testid="portfolio-menu-button"]`))
const openGroupMenu = async () => click(q('[data-testid="portfolio-group-row"][data-group-kind="global"] [data-testid="portfolio-menu-button"]'))
const groupSetup = { projects: [{ project_id: 'p1', name: 'Alpha', session_ids: ['a', 'b'], order: 0 }] }

async function setup() {
  localStorage.setItem('webui-portfolio-group', 'global'); __resetPortfolioViewOptions()
  const r = renderWithStores({ template: '<router-view />' }, { routes, initialRoute: '/portfolio' })
  await r.router.isReady()
  await r.router.push('/portfolio')
  const ui = useUIStore(r.pinia)
  useProjectStore(r.pinia).projects = new Map(groupSetup.projects.map((p) => [p.project_id, p]))
  useSessionStore(r.pinia).sessions = new Map([sess('a', { global_group_id: 'g1' }), sess('b')].map((s) => [s.session_id, s]))
  useGlobalGroupsStore(r.pinia).setGroups([{ group_id: 'g1', name: 'One', member_count: 1 }])
  ui.setAppDataStatus('loaded')
  await flushPromises()
  return { ...r, ui }
}
const enter = async () => { await openMenu('a'); await click(tid('portfolio-menu-item-select')) }
const openPanel = async () => click(tid('portfolio-options-button'))
const askRename = async () => { await openGroupMenu(); await click(tid('portfolio-menu-item-rename-group')) }

describe('Esc layering on the page', () => {
  it('menu above select mode: first Esc closes the menu, second leaves select mode', async () => {
    await setup()
    await enter()
    await openMenu('b')
    expect(tid('portfolio-menu')).toBeTruthy()
    await esc()
    expect(tid('portfolio-menu')).toBeNull()
    expect(barOn()).toBe(true)
    await esc()
    expect(barOn()).toBe(false)
    expect(q('[data-testid="portfolio-row-check"]')).toBeNull()
  })

  it('options panel above select mode', async () => {
    await setup()
    await enter()
    await openPanel()
    await esc()
    expect(tid('portfolio-options-panel')).toBeNull()
    expect(barOn()).toBe(true)
    await esc()
    expect(barOn()).toBe(false)
  })

  it('confirmation above select mode and above the panel; the selection survives', async () => {
    await setup()
    await enter()
    await askRename()
    expect(barOn()).toBe(false)
    await openPanel()
    await esc()
    expect(tid('portfolio-confirm')).toBeNull()
    expect(tid('portfolio-options-panel')).toBeTruthy()
    expect(barOn()).toBe(true)
    await esc()
    expect(tid('portfolio-options-panel')).toBeNull()
    expect(barOn()).toBe(true)
    await esc()
    expect(barOn()).toBe(false)
  })

  it('menu above confirmation above select mode', async () => {
    await setup()
    await enter()
    await askRename()
    await openMenu('b')
    await esc()
    expect(tid('portfolio-menu')).toBeNull()
    expect(tid('portfolio-confirm')).toBeTruthy()
    await esc()
    expect(tid('portfolio-confirm')).toBeNull()
    expect(barOn()).toBe(true)
  })

  it('menu above the options panel; the project list above the panel', async () => {
    await setup()
    await openPanel()
    await openMenu('a')
    await esc()
    expect(tid('portfolio-menu')).toBeNull()
    expect(tid('portfolio-options-panel')).toBeTruthy()
    await click(tid('portfolio-project-select'))
    expect(tid('portfolio-project-list')).toBeTruthy()
    await esc()
    expect(tid('portfolio-project-list')).toBeNull()
    expect(tid('portfolio-options-panel')).toBeTruthy()
    await esc()
    expect(tid('portfolio-options-panel')).toBeNull()
  })

  it('a running confirmation ignores Esc and select mode does not end under it', async () => {
    await setup()
    let release
    api.put.mockImplementation(() => new Promise((res) => { release = res }))
    await enter()
    await askRename()
    const input = tid('portfolio-confirm-field-name')
    await fireEvent.update(input, 'New name')
    await click(tid('portfolio-confirm-go'))
    expect(tid('portfolio-confirm').getAttribute('data-state')).toBe('running')
    await esc()
    expect(tid('portfolio-confirm').getAttribute('data-state')).toBe('running')
    expect(barOn()).toBe(false)
    release({})
    await flushPromises()
    expect(tid('portfolio-confirm')).toBeNull()
    expect(barOn()).toBe(true)
  })

  it('yields while a Bootstrap dialog is open (DOM and store), and does nothing with nothing open', async () => {
    const r = await setup()
    await enter()
    const modal = document.createElement('div')
    modal.className = 'modal show'
    document.body.appendChild(modal)
    await esc()
    expect(barOn()).toBe(true)
    modal.remove()
    r.ui.activeModal = 'manage-session'
    await esc()
    expect(barOn()).toBe(true)
    r.ui.activeModal = null
    await esc()
    expect(barOn()).toBe(false)
    const probe = vi.fn()
    document.addEventListener('keydown', probe)
    const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    document.body.dispatchEvent(e)
    expect(e.defaultPrevented).toBe(false)
    expect(probe).toHaveBeenCalledTimes(1)
    document.removeEventListener('keydown', probe)
  })

  it('focus restore: the menu returns focus to its button, the confirmation to the opening button', async () => {
    await setup()
    await openMenu('a')
    const btn = q('[data-testid="portfolio-session-row"][data-session-id="a"] [data-testid="portfolio-menu-button"]')
    await esc()
    expect(document.activeElement).toBe(btn)
    await askRename()
    await esc()
    await flushPromises()
    expect(document.activeElement).toBe(q('[data-testid="portfolio-group-row"][data-group-kind="global"] [data-testid="portfolio-menu-button"]'))
  })
})

describe('panelMenu priority (#2485)', () => {
  it('outranks the turn reply and panel layers', async () => {
    const { ESC_PRIORITY } = await import('@/composables/usePortfolioEsc')
    expect(ESC_PRIORITY.panelMenu).toBeGreaterThan(ESC_PRIORITY.turnReply)
    expect(ESC_PRIORITY.panelMenu).toBeGreaterThan(ESC_PRIORITY.turnPanel)
  })
})
