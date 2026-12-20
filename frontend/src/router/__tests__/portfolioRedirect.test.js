import { describe, it, expect, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import router from '@/router'
import { useSettingsStore } from '@/stores/settings'
import { useUIStore } from '@/stores/ui'

// Issue #2428 (D-A): while Portfolio is chosen, /project/<id> redirects to /portfolio?project=<id>.
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

function walk(dir, out = []) {
  for (const n of readdirSync(dir)) {
    const p = path.join(dir, n)
    if (statSync(p).isDirectory()) { if (n !== '__tests__') walk(p, out) } else out.push(p)
  }
  return out
}

describe('project push sites', () => {
  it('lists exactly the known router.push(`/project/...`) sites so a new one is noticed', () => {
    const found = []
    for (const f of walk(SRC).filter((x) => /\.(vue|js)$/.test(x))) {
      const text = readFileSync(f, 'utf8')
      const n = (text.match(/router\.(?:push|replace)\(\s*`\/project\//g) || []).length
      if (n) found.push(`${path.relative(SRC, f).split(path.sep).join('/')}:${n}`)
    }
    expect(found.sort()).toEqual([
      'components/layout/BreadcrumbNavHeader.vue:1',
      'components/layout/BreadcrumbProjectCard.vue:1',
      'components/layout/ProjectPill.vue:1',
      'components/layout/StackedChip.vue:1',
      'components/session/SessionManageModal.vue:1',
    ])
  })

  it('no other form navigates to a project route (router-link, name: project, string concat)', () => {
    const bad = []
    for (const f of walk(SRC).filter((x) => /\.(vue|js)$/.test(x))) {
      const text = readFileSync(f, 'utf8')
      if (/to="\/project\/|:to="[^"]*\/project\/|name:\s*'project'|['"]\/project\/['"]\s*\+/.test(text)) {
        const rel = path.relative(SRC, f).split(path.sep).join('/')
        if (rel !== 'router/index.js') bad.push(rel)
      }
    }
    expect(bad).toEqual([])
  })
})

describe('router /project redirect', () => {
  beforeEach(async () => {
    localStorage.clear()
    setActivePinia(createPinia())
    await router.push('/')
  })

  it('Overview chosen: /project/:id resolves to the project route', async () => {
    await router.push('/project/p1')
    expect(router.currentRoute.value.name).toBe('project')
    expect(router.currentRoute.value.params.projectId).toBe('p1')
  })

  it('Portfolio chosen: /project/:id lands on /portfolio?project=:id', async () => {
    useUIStore().setViewMode('portfolio')
    await router.push('/project/p1')
    const r = router.currentRoute.value
    expect(r.path).toBe('/portfolio')
    expect(r.query.project).toBe('p1')
  })

  it('uses replace: Back does not return to the redirected project URL', async () => {
    await router.push('/session/s1')
    useUIStore().setViewMode('portfolio')
    await router.push('/project/p1')
    router.back()
    await new Promise((r) => setTimeout(r, 20))
    expect(router.currentRoute.value.name).not.toBe('project')
    expect(router.currentRoute.value.path).not.toBe('/portfolio')
  })

  it('other routes are unaffected with Portfolio chosen', async () => {
    useUIStore().setViewMode('portfolio')
    for (const p of ['/session/s1', '/audit', '/analytics', '/settings/features']) {
      await router.push(p)
      expect(router.currentRoute.value.path).toBe(p)
    }
  })

  it('entering /portfolio makes Portfolio the chosen view', async () => {
    const ui = useUIStore()
    expect(ui.viewMode).toBe('overview')
    await router.push('/portfolio')
    expect(ui.viewMode).toBe('portfolio')
  })

  it('the dirty settings guard still blocks a project link redirected to /portfolio', async () => {
    useUIStore().setViewMode('portfolio')
    await router.push('/settings/relays')
    const settings = useSettingsStore()
    settings.setField('relay:r1:inbound', 'dirty', true)
    await router.push('/project/p1')
    expect(router.currentRoute.value.path).toBe('/settings/relays')
    expect(settings.pendingNavigation).not.toBeNull()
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
})
