import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

beforeEach(() => {
  setActivePinia(createPinia())
})

describe('ui store', () => {
  it('toggleRightSidebar flips rightSidebarCollapsed and persists to localStorage', async () => {
    const { useUIStore } = await import('@/stores/ui')
    const store = useUIStore()

    const initial = store.rightSidebarCollapsed
    store.toggleRightSidebar()

    expect(store.rightSidebarCollapsed).toBe(!initial)
    expect(localStorage.getItem('webui-sidebar-rightCollapsed')).toBe(JSON.stringify(!initial))
  })

  it('showModal sets activeModal after setTimeout; hideModal clears it', async () => {
    vi.useFakeTimers()
    const { useUIStore } = await import('@/stores/ui')
    const store = useUIStore()

    store.showModal('create-project', { foo: 1 })

    // Before timeout fires, modal is cleared
    expect(store.activeModal).toBeNull()

    vi.advanceTimersByTime(0)

    expect(store.activeModal).toBe('create-project')
    expect(store.modalData).toEqual({ foo: 1 })

    store.hideModal()

    expect(store.activeModal).toBeNull()
    expect(store.modalData).toBeNull()
  })

  it('handleResize updates windowWidth and isMobile computed', async () => {
    const { useUIStore } = await import('@/stores/ui')
    const store = useUIStore()

    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 500 })
    store.handleResize()
    expect(store.isMobile).toBe(true)

    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1200 })
    store.handleResize()
    expect(store.isMobile).toBe(false)
  })

  describe('setAgentSort (issue #1722)', () => {
    it('accepts last_active in addition to alpha/creation', async () => {
      const { useUIStore } = await import('@/stores/ui')
      const store = useUIStore()

      store.setAgentSort('last_active')
      expect(store.agentSort).toBe('last_active')

      store.setAgentSort('bogus')
      expect(store.agentSort).toBe('last_active')
    })
  })

  describe('setAgentSortDirection (issue #2088)', () => {
    it('defaults agentSortDirection to asc', async () => {
      const { useUIStore } = await import('@/stores/ui')
      const store = useUIStore()

      expect(store.agentSortDirection).toBe('asc')
    })

    it('setAgentSortDirection accepts asc/desc and rejects unknown values', async () => {
      const { useUIStore } = await import('@/stores/ui')
      const store = useUIStore()

      store.setAgentSortDirection('desc')
      expect(store.agentSortDirection).toBe('desc')

      store.setAgentSortDirection('bogus')
      expect(store.agentSortDirection).toBe('desc')

      store.setAgentSortDirection('asc')
      expect(store.agentSortDirection).toBe('asc')
    })
  })

  describe('appDataStatus / deepLinkFailure (issue #1977)', () => {
    it('defaults appDataStatus to loading and deepLinkFailure to null', async () => {
      const { useUIStore } = await import('@/stores/ui')
      const store = useUIStore()

      expect(store.appDataStatus).toBe('loading')
      expect(store.deepLinkFailure).toBeNull()
    })

    it('setAppDataStatus updates the status', async () => {
      const { useUIStore } = await import('@/stores/ui')
      const store = useUIStore()

      store.setAppDataStatus('failed')
      expect(store.appDataStatus).toBe('failed')

      store.setAppDataStatus('loaded')
      expect(store.appDataStatus).toBe('loaded')
    })

    it('setDeepLinkFailure stores the failure object', async () => {
      const { useUIStore } = await import('@/stores/ui')
      const store = useUIStore()

      const failure = { sessionId: 'sess-1', kind: 'not-found', message: 'Not found' }
      store.setDeepLinkFailure(failure)

      expect(store.deepLinkFailure).toEqual(failure)
    })

    it('clearDeepLinkFailure resets to null', async () => {
      const { useUIStore } = await import('@/stores/ui')
      const store = useUIStore()

      store.setDeepLinkFailure({ sessionId: 'sess-1', kind: 'transient', message: 'oops' })
      store.clearDeepLinkFailure()

      expect(store.deepLinkFailure).toBeNull()
    })
  })

  describe('stored keys of retired features (issue #2702)', () => {
    it('are ignored and removed at load without errors', async () => {
      const seeded = {
        'webui-view-mode': 'portfolio',
        'webui-sidebar-projectViewMode': JSON.stringify('flat'),
        'webui-sidebar-flatSort': JSON.stringify('alpha'),
        'webui-sidebar-flatSortDirection': JSON.stringify('desc'),
        'webui-sidebar-flatGroupMode': JSON.stringify('global'),
        'webui-sidebar-groupByState': JSON.stringify(true),
        'webui-sidebar-compactMinionTreeRows': JSON.stringify(false),
        'webui-sidebar-agentSort': JSON.stringify('creation'),
      }
      Object.entries(seeded).forEach(([k, v]) => localStorage.setItem(k, v))
      vi.resetModules()
      const { useUIStore } = await import('@/stores/ui')
      const store = useUIStore()
      for (const k of Object.keys(seeded).filter((k) => k !== 'webui-sidebar-agentSort')) expect(localStorage.getItem(k)).toBeNull()
      expect(localStorage.getItem('webui-sidebar-agentSort')).toBe(JSON.stringify('creation'))
      expect(store.agentSort).toBe('creation')
      expect(store.viewMode).toBeUndefined()
    })
  })
})
