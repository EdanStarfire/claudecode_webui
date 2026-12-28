import { describe, it, expect, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import router from '@/router'
import { useUIStore } from '@/stores/ui'
import { goToStartPage, startPagePath } from '@/utils/startPage'

// Issue #2634 (At a Glance AG5): the root is At a Glance; the Overview start page has its own address.
describe('landing page routes', () => {
  beforeEach(async () => {
    localStorage.clear()
    setActivePinia(createPinia())
    await router.push('/portfolio')
    await router.push('/settings/features')
  })

  it('root and /at-a-glance are the same route (no redirect, no extra entry)', async () => {
    await router.push('/')
    expect(router.currentRoute.value.name).toBe('at-a-glance')
    expect(router.currentRoute.value.fullPath).toBe('/')
    await router.push('/audit')
    await router.push('/at-a-glance')
    expect(router.currentRoute.value.name).toBe('at-a-glance')
    expect(router.currentRoute.value.fullPath).toBe('/at-a-glance')
  })

  it('entering the root keeps the stored Portfolio choice', async () => {
    const ui = useUIStore()
    ui.setViewMode('portfolio')
    await router.push('/')
    expect(ui.viewMode).toBe('portfolio')
  })

  it('/overview is the Overview start page and makes Overview the chosen view', async () => {
    const ui = useUIStore()
    ui.setViewMode('portfolio')
    await router.push('/overview')
    expect(router.currentRoute.value.name).toBe('home')
    expect(ui.viewMode).toBe('overview')
  })

  it('project links still follow the stored choice', async () => {
    useUIStore().setViewMode('portfolio')
    await router.push('/project/p1')
    expect(router.currentRoute.value.fullPath).toBe('/portfolio?project=p1')
  })

  it('"nothing selected" leads to the start page of the view the owner was in, never off At a Glance', async () => {
    expect(startPagePath('overview')).toBe('/overview')
    expect(startPagePath('portfolio')).toBe('/portfolio')
    await router.push('/session/s1')
    goToStartPage(router, 'portfolio')
    await new Promise((r) => setTimeout(r, 0))
    expect(router.currentRoute.value.path).toBe('/portfolio')
    await router.push('/')
    goToStartPage(router, 'overview')
    await new Promise((r) => setTimeout(r, 0))
    expect(router.currentRoute.value.name).toBe('at-a-glance')
  })
})
