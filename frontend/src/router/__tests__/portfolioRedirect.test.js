import { describe, it, expect, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import router from '@/router'
import { useSettingsStore } from '@/stores/settings'
import { useUIStore } from '@/stores/ui'

// Issue #2702: /project/<id> and /overview are retired addresses; they always land on the Portfolio.
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

function walk(dir, out = []) {
  for (const n of readdirSync(dir)) {
    const p = path.join(dir, n)
    if (statSync(p).isDirectory()) { if (n !== '__tests__') walk(p, out) } else out.push(p)
  }
  return out
}

describe('no code navigates to a retired address', () => {
  it('no router push / link / route name targets /project/ or /overview', () => {
    const bad = []
    for (const f of walk(SRC).filter((x) => /\.(vue|js)$/.test(x))) {
      const rel = path.relative(SRC, f).split(path.sep).join('/')
      if (rel === 'router/index.js') continue
      const text = readFileSync(f, 'utf8')
      if (/(?:push|replace|resolve)\(\s*[`'"]\/(?:project\/|overview)|to="\/(?:project\/|overview)|:to="[^"]*\/(?:project\/|overview)|name:\s*'(?:project|home)'|['"`]\/project\/['"`]\s*\+/.test(text)) bad.push(rel)
    }
    expect(bad).toEqual([])
  })
})

describe('router retired addresses', () => {
  beforeEach(async () => {
    localStorage.clear()
    setActivePinia(createPinia())
    await router.push('/')
  })

  it.each(['overview', 'portfolio'])('/project/:id lands on /portfolio?project=:id with a stored preference of %s', async (stored) => {
    localStorage.setItem('webui-view-mode', stored)
    await router.push('/project/p1')
    const r = router.currentRoute.value
    expect(r.path).toBe('/portfolio')
    expect(r.query.project).toBe('p1')
  })

  it('extra query parameters on /project/:id are dropped', async () => {
    await router.push('/project/p1?panel=s1&x=1')
    expect(router.currentRoute.value.fullPath).toBe('/portfolio?project=p1')
  })

  it('/overview lands on /portfolio', async () => {
    await router.push('/overview')
    expect(router.currentRoute.value.fullPath).toBe('/portfolio')
  })

  it('Back does not return to the retired address', async () => {
    await router.push('/session/s1')
    await router.push('/project/p1')
    router.back()
    await new Promise((r) => setTimeout(r, 20))
    expect(router.currentRoute.value.path).toBe('/session/s1')
  })

  it('the dirty settings guard still blocks a project link redirected to /portfolio', async () => {
    await router.push('/settings/relays')
    const settings = useSettingsStore()
    settings.setField('relay:r1:inbound', 'dirty', true)
    await router.push('/project/p1')
    expect(router.currentRoute.value.path).toBe('/settings/relays')
    expect(settings.pendingNavigation.path).toBe('/portfolio')
    expect(settings.pendingNavigation.query.project).toBe('p1')
  })

  it('query-only /portfolio changes skip the dirty guard', async () => {
    await router.push('/portfolio')
    const settings = useSettingsStore()
    settings.setField('relay:r1:inbound', 'dirty', true)
    await router.push({ path: '/portfolio', query: { project: 'p2' } })
    expect(router.currentRoute.value.query.project).toBe('p2')
    expect(settings.pendingNavigation).toBeNull()
  })

  it('remembers the last Portfolio address without panel parameters', async () => {
    await router.push('/portfolio?project=p1&panel=s1&turn=2')
    expect(useUIStore().lastPortfolioRoute).toBe('/portfolio?project=p1')
  })
})
