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

  describe('flatGroupMode migration (issue #1722)', () => {
    // flatGroupMode is read from localStorage at module load time, so each case needs
    // a fresh module instance (vi.resetModules) with localStorage seeded beforehand.
    it('migrates legacy groupByState=true to flatGroupMode="status"', async () => {
      localStorage.setItem('webui-sidebar-groupByState', JSON.stringify(true))
      vi.resetModules()
      const { useUIStore } = await import('@/stores/ui')
      const store = useUIStore()

      expect(store.flatGroupMode).toBe('status')
      expect(localStorage.getItem('webui-sidebar-flatGroupMode')).toBe(JSON.stringify('status'))
    })

    it('accepts "global" (persisted) and falls back to none for an invalid stored value (issue #2556)', async () => {
      localStorage.setItem('webui-sidebar-flatGroupMode', JSON.stringify('global'))
      vi.resetModules()
      let { useUIStore } = await import('@/stores/ui')
      expect(useUIStore().flatGroupMode).toBe('global')
      localStorage.setItem('webui-sidebar-flatGroupMode', JSON.stringify('bogus'))
      vi.resetModules()
      ;({ useUIStore } = await import('@/stores/ui'))
      setActivePinia(createPinia())
      const store = useUIStore()
      expect(store.flatGroupMode).toBe('none')
      store.setFlatGroupMode('nope')
      expect(store.flatGroupMode).toBe('none')
      store.setFlatGroupMode('global')
      expect(localStorage.getItem('webui-sidebar-flatGroupMode')).toBe(JSON.stringify('global'))
    })

    it('migrates legacy groupByState=false to flatGroupMode="none"', async () => {
      localStorage.setItem('webui-sidebar-groupByState', JSON.stringify(false))
      vi.resetModules()
      const { useUIStore } = await import('@/stores/ui')
      const store = useUIStore()

      expect(store.flatGroupMode).toBe('none')
    })

    it('defaults to "none" when no legacy key or new key is present', async () => {
      vi.resetModules()
      const { useUIStore } = await import('@/stores/ui')
      const store = useUIStore()

      expect(store.flatGroupMode).toBe('none')
    })

    it('prefers an existing flatGroupMode key over the legacy boolean', async () => {
      localStorage.setItem('webui-sidebar-groupByState', JSON.stringify(true))
      localStorage.setItem('webui-sidebar-flatGroupMode', JSON.stringify('global'))
      vi.resetModules()
      const { useUIStore } = await import('@/stores/ui')
      const store = useUIStore()

      expect(store.flatGroupMode).toBe('global')
    })

    it('a stored retired "custom" mode falls back to none (issue #2701)', async () => {
      localStorage.setItem('webui-sidebar-flatGroupMode', JSON.stringify('custom'))
      vi.resetModules()
      const { useUIStore } = await import('@/stores/ui')

      expect(useUIStore().flatGroupMode).toBe('none')
    })

    it('setFlatGroupMode only accepts none/status/global and persists valid values', async () => {
      vi.resetModules()
      const { useUIStore } = await import('@/stores/ui')
      const store = useUIStore()

      store.setFlatGroupMode('status')
      expect(store.flatGroupMode).toBe('status')

      store.setFlatGroupMode('custom')
      store.setFlatGroupMode('bogus')
      expect(store.flatGroupMode).toBe('status')
    })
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

  describe('setAgentSortDirection / setFlatSortDirection (issue #2088)', () => {
    it('defaults agentSortDirection and flatSortDirection to asc', async () => {
      const { useUIStore } = await import('@/stores/ui')
      const store = useUIStore()

      expect(store.agentSortDirection).toBe('asc')
      expect(store.flatSortDirection).toBe('asc')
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

    it('setFlatSortDirection accepts asc/desc and rejects unknown values', async () => {
      const { useUIStore } = await import('@/stores/ui')
      const store = useUIStore()

      store.setFlatSortDirection('desc')
      expect(store.flatSortDirection).toBe('desc')

      store.setFlatSortDirection('bogus')
      expect(store.flatSortDirection).toBe('desc')

      store.setFlatSortDirection('asc')
      expect(store.flatSortDirection).toBe('asc')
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

  describe('compactMinionTreeRows (issue #2061)', () => {
    it('defaults to true when no localStorage key is set', async () => {
      vi.resetModules()
      const { useUIStore } = await import('@/stores/ui')
      const store = useUIStore()

      expect(store.compactMinionTreeRows).toBe(true)
    })

    it('setCompactMinionTreeRows persists to webui-sidebar-compactMinionTreeRows and coerces to boolean', async () => {
      vi.resetModules()
      const { useUIStore } = await import('@/stores/ui')
      const store = useUIStore()

      store.setCompactMinionTreeRows(false)
      expect(store.compactMinionTreeRows).toBe(false)
      expect(localStorage.getItem('webui-sidebar-compactMinionTreeRows')).toBe(JSON.stringify(false))

      store.setCompactMinionTreeRows('truthy-string')
      expect(store.compactMinionTreeRows).toBe(true)
      expect(localStorage.getItem('webui-sidebar-compactMinionTreeRows')).toBe(JSON.stringify(true))
    })
  })
})
