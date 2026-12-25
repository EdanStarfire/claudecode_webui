import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { fireEvent, render } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioView from '@/components/portfolio/PortfolioView.vue'
import PortfolioTurnPrompt from '@/components/portfolio/PortfolioTurnPrompt.vue'
import { createPortfolioConfirm } from '@/composables/usePortfolioConfirm'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { api, apiGet } from '@/utils/api'
import { __resetPortfolioViewOptions } from '@/composables/usePortfolioViewOptions'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))

// Issue #2487 (P14 PR-4): accessibility and Esc / focus audit fixes.
const here = path.dirname(fileURLToPath(import.meta.url))
const src = (f) => readFileSync(path.join(here, '..', f), 'utf8')
const stub = { template: '<div />' }
const routes = [
  { path: '/', name: 'home', component: stub },
  { path: '/portfolio', name: 'portfolio', component: PortfolioView },
  { path: '/session/:sessionId', name: 'session', component: stub },
]
const iso = (ms) => new Date(ms).toISOString()
const sess = (id, extra = {}) => ({ session_id: id, name: id, project_id: 'p1', state: 'active', is_processing: false, last_activity_at: iso(Date.now() - 3600000), ...extra })
const q = (sel, root = document) => root.querySelector(sel)
const qa = (sel, root = document) => Array.from(root.querySelectorAll(sel))
const row = (id) => q(`[data-testid="portfolio-session-row"][data-session-id="${id}"]`)

beforeEach(() => {
  localStorage.clear()
  __resetPortfolioViewOptions()
  apiGet.mockReset()
  apiGet.mockResolvedValue({ server_time: Date.now() / 1000, since: 1, until: 2, sessions: [] })
  Object.values(api).forEach((fn) => fn.mockReset())
  api.get.mockResolvedValue({})
  api.post.mockResolvedValue({})
})
afterEach(() => { document.body.querySelectorAll('.pf-menu').forEach((e) => e.remove()) })

async function setup() {
  const r = renderWithStores({ template: '<router-view />' }, { routes, initialRoute: '/portfolio' })
  await r.router.isReady()
  await r.router.push('/portfolio')
  useProjectStore(r.pinia).projects = new Map([['p1', { project_id: 'p1', name: 'Alpha', session_ids: ['a', 'b', 'c'], order: 0 }]])
  useSessionStore(r.pinia).sessions = new Map([sess('a'), sess('b', { is_processing: true }), sess('c', { state: 'terminated' })].map((s) => [s.session_id, s]))
  useUIStore(r.pinia).setAppDataStatus('loaded')
  await flushPromises()
  return r
}

describe('menu focus (#2487)', () => {
  it('Tab from the teleported menu continues from the opening button, not from the end of the page', async () => {
    await setup()
    const btn = q('[data-testid="portfolio-menu-button"]', row('a'))
    await fireEvent.click(btn)
    await flushPromises()
    expect(q('.pf-menu')).toBeTruthy()
    expect(document.activeElement.closest('.pf-menu')).toBeTruthy()
    await fireEvent.keyDown(q('.pf-menu'), { key: 'Tab' })
    await flushPromises()
    expect(document.activeElement).toBe(btn)
    expect(q('.pf-menu')).toBeNull()
  })
})

describe('confirmation focus and live region (#2487)', () => {
  it('focus returns to the invoker after a completed run when focus was in the bar or lost', async () => {
    const invoker = document.createElement('button')
    document.body.appendChild(invoker)
    const bar = document.createElement('section')
    bar.setAttribute('data-testid', 'portfolio-confirm')
    const go = document.createElement('button')
    bar.appendChild(go)
    document.body.appendChild(bar)
    const ctl = createPortfolioConfirm()
    ctl.ask({ id: 'x', text: 't', confirmLabel: 'Go', onConfirm: async () => { go.focus() } }, { returnFocus: invoker })
    await ctl.confirm()
    await flushPromises()
    expect(document.activeElement).toBe(invoker)
    // focus the owner moved elsewhere on purpose stays put
    const other = document.createElement('button')
    document.body.appendChild(other)
    ctl.ask({ id: 'y', text: 't', confirmLabel: 'Go', onConfirm: async () => { other.focus() } }, { returnFocus: invoker })
    await ctl.confirm()
    await flushPromises()
    expect(document.activeElement).toBe(other)
    document.body.innerHTML = ''
  })

  it('the inline error has no nested alert role: the polite region of the bar announces it once', () => {
    const s = src('PortfolioConfirmBar.vue')
    expect(s).toMatch(/aria-live="polite"/)
    expect(s).not.toMatch(/pf-confirm-error"[^>]*role="alert"/)
  })
})

describe('names (#2487)', () => {
  it('toast Dismiss names its toast', async () => {
    await setup()
    api.post.mockRejectedValue(new Error('nope'))
    await fireEvent.click(q('[data-testid="portfolio-menu-button"]', row('c')))
    await flushPromises()
    await fireEvent.click(q('[data-testid="portfolio-menu-item-start"]'))
    await flushPromises()
    expect(q('[data-testid="portfolio-toast-dismiss"]').getAttribute('aria-label')).toMatch(/^Dismiss: .*nope/)
  })

  it('several prompts get distinct region names with their position', () => {
    const prompt = { kind: 'permission', heading: 'Allow Bash?', requestId: 'r1', tool: 'Bash' }
    const one = render(PortfolioTurnPrompt, { props: { prompt, position: 0, total: 1 } })
    expect(qa('[role="region"]', one.container)[0].getAttribute('aria-label')).toBe('Waiting on you')
    one.unmount()
    const two = render(PortfolioTurnPrompt, { props: { prompt, position: 1, total: 3 } })
    expect(qa('[role="region"]', two.container)[0].getAttribute('aria-label')).toBe('Waiting on you, 2 of 3')
  })
})

describe('touch targets (#2487)', () => {
  const FILES = [
    'PortfolioConfirmBar.vue', 'PortfolioToasts.vue', 'PortfolioMenu.vue', 'PortfolioMenuButton.vue', 'PortfolioRows.vue', 'PortfolioStatusCounts.vue',
    'PortfolioSelectionBar.vue', 'PortfolioTimeControls.vue', 'PortfolioOptionsMenu.vue', 'PortfolioOptionsPanel.vue', 'PortfolioStintsNotice.vue',
    'PortfolioScopeBar.vue', 'PortfolioProjectSelect.vue', 'PortfolioTurnTools.vue',
  ]
  it.each(FILES)('%s raises its controls to 44 px on a coarse pointer', (f) => {
    expect(src(f)).toMatch(/@media \(pointer: coarse\) \{[^@]*44px/)
  })
  // Issue #2549: the panel header and the reply bar keep the chrome size (28 / 36 px) and reach 44 px through a transparent ::before hit area
  it.each(['PortfolioTurnHeader.vue', 'PortfolioTurnReply.vue', 'PortfolioMenuButton.vue'])('%s keeps its hit area through a ::before on a coarse pointer (issue #2549)', (f) => {
    expect(src(f)).toMatch(/@media \(pointer: coarse\) \{[^@]*::before \{ content: ''; position: absolute; inset: -\d+px/)
  })
  it('every Portfolio stylesheet that moves things keeps a reduced-motion rule', () => {
    const animated = readdirSync(path.join(here, '..')).filter((f) => f.endsWith('.vue') && /animation:|transition:/.test(src(f)))
    for (const f of animated) expect(src(f), f).toMatch(/prefers-reduced-motion/)
  })
})
