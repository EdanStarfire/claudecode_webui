import { describe, it, expect, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useUIStore } from '@/stores/ui'

// Issue #2428: the Overview | Portfolio preference.
beforeEach(() => {
  localStorage.clear()
  setActivePinia(createPinia())
})

describe('ui.viewMode', () => {
  it('defaults to overview', () => {
    expect(useUIStore().viewMode).toBe('overview')
  })

  it('persists to webui-view-mode and survives a re-created store', () => {
    useUIStore().setViewMode('portfolio')
    expect(localStorage.getItem('webui-view-mode')).toBe('portfolio')
    setActivePinia(createPinia())
    expect(useUIStore().viewMode).toBe('portfolio')
  })

  it('is read synchronously at store creation (before any mount hook)', () => {
    localStorage.setItem('webui-view-mode', 'portfolio')
    setActivePinia(createPinia())
    expect(useUIStore().viewMode).toBe('portfolio')
  })

  it('falls back to overview for an invalid stored value and ignores invalid writes', () => {
    localStorage.setItem('webui-view-mode', 'kanban')
    setActivePinia(createPinia())
    const ui = useUIStore()
    expect(ui.viewMode).toBe('overview')
    ui.setViewMode('nope')
    expect(ui.viewMode).toBe('overview')
    expect(localStorage.getItem('webui-view-mode')).toBe('kanban')
  })
})
