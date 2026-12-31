import { describe, it, expect, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import router from '@/router'
import { goToStartPage } from '@/utils/startPage'

// Issue #2634 (At a Glance AG5): the root is At a Glance; the retired start pages redirect.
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

  it('"nothing selected" leads to At a Glance, never off At a Glance or Follow-ups', async () => {
    await router.push('/session/s1')
    goToStartPage(router)
    await new Promise((r) => setTimeout(r, 0))
    expect(router.currentRoute.value.name).toBe('at-a-glance')
    await router.push('/followups')
    goToStartPage(router)
    await new Promise((r) => setTimeout(r, 0))
    expect(router.currentRoute.value.name).toBe('followups')
  })
})
