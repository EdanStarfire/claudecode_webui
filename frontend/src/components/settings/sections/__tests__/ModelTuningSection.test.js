import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { renderWithStores } from '@/test-utils/render'
import ModelTuningSection from '@/components/settings/sections/ModelTuningSection.vue'
import RestartRequiredBanner from '@/components/settings/RestartRequiredBanner.vue'
import { makeSession } from '@/test-utils/factories'

const apiMock = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn()
}))
vi.mock('@/utils/api', () => ({ api: apiMock, getAuthToken: vi.fn() }))

const ROUTES = [
  { path: '/settings/session/:sessionId/:section', component: { template: '<div/>' } }
]
const URL = '/settings/session/sess-1/model-tuning'
const AREA_KEY = 'session:sess-1:model-tuning'

beforeEach(() => {
  setActivePinia(createPinia())
  Object.values(apiMock).forEach(fn => fn.mockReset())
  apiMock.get.mockImplementation((url) => {
    if (url === '/api/templates') return Promise.resolve({ templates: [] })
    if (url === '/api/profiles') return Promise.resolve({ profiles: [] })
    return Promise.resolve({})
  })
})

const flush = () => new Promise(r => setTimeout(r, 0))

async function mountSection(component, sessionOverrides = {}) {
  const rendered = renderWithStores(component, { routes: ROUTES, initialRoute: URL })
  const { useSessionStore } = await import('@/stores/session')
  const { useSettingsStore } = await import('@/stores/settings')
  const sessionStore = useSessionStore(rendered.pinia)
  sessionStore.sessions.set('sess-1', makeSession({
    session_id: 'sess-1',
    state: 'active',
    config: { provider_catalog_id: 'catA', provider_model_id: 'm1' },
    current_model: 'catA--m1',
    ...sessionOverrides,
  }))
  await rendered.router.push(URL)
  await flush()
  return { ...rendered, sessionStore, settingsStore: useSettingsStore(rendered.pinia) }
}

describe('ModelTuningSection — Provider Model save (issue #2333)', () => {
  it('active session: live-switches via the provider-model endpoint, then persists the config', async () => {
    apiMock.post.mockResolvedValue({ success: true, model: 'catB--m1', applied: true, restart_required: [] })
    apiMock.patch.mockResolvedValue({ session: { config: { provider_catalog_id: 'catB', provider_model_id: 'm1' } } })
    const { wrapper, settingsStore } = await mountSection(ModelTuningSection)
    settingsStore.setField(AREA_KEY, 'provider_catalog_id', 'catB')
    settingsStore.setField(AREA_KEY, 'provider_model_id', 'm1')

    await wrapper.vm.save()
    await flush()

    expect(apiMock.post).toHaveBeenCalledWith('/api/sessions/sess-1/provider-model', {
      provider_catalog_id: 'catB', provider_model_id: 'm1'
    })
    expect(apiMock.patch).toHaveBeenCalledWith('/api/sessions/sess-1', {
      config: expect.objectContaining({ provider_catalog_id: 'catB', provider_model_id: 'm1' })
    })
    // live switch happens before the config PATCH
    expect(apiMock.post.mock.invocationCallOrder[0]).toBeLessThan(apiMock.patch.mock.invocationCallOrder[0])
    expect(wrapper.find('[data-testid="model-save-error"]').exists()).toBe(false)
    expect(settingsStore.dirtyAreas.has(AREA_KEY)).toBe(false)
  })

  it('stopped session: only the config PATCH, no live switch (AC8)', async () => {
    apiMock.patch.mockResolvedValue({ session: {} })
    const { wrapper, settingsStore } = await mountSection(ModelTuningSection, { state: 'created' })
    settingsStore.setField(AREA_KEY, 'provider_model_id', 'm2')

    await wrapper.vm.save()
    await flush()

    expect(apiMock.post).not.toHaveBeenCalled()
    expect(apiMock.patch).toHaveBeenCalledTimes(1)
  })

  it('failed live switch: inline error, nothing persisted, draft stays dirty', async () => {
    apiMock.post.mockRejectedValue(Object.assign(new Error('HTTP 400'), { data: { detail: 'upstream rejected catB--m1' } }))
    const { wrapper, settingsStore, sessionStore } = await mountSection(ModelTuningSection)
    settingsStore.setField(AREA_KEY, 'provider_catalog_id', 'catB')
    settingsStore.setField(AREA_KEY, 'provider_model_id', 'm1')

    await wrapper.vm.save()
    await flush()

    const alert = wrapper.find('[data-testid="model-save-error"]')
    expect(alert.exists()).toBe(true)
    expect(alert.text()).toContain('upstream rejected catB--m1')
    expect(apiMock.patch).not.toHaveBeenCalled()
    expect(settingsStore.dirtyAreas.has(AREA_KEY)).toBe(true)
    expect(sessionStore.getSession('sess-1').config.provider_catalog_id).toBe('catA')

    wrapper.vm.cancel()
    await flush()
    expect(wrapper.find('[data-testid="model-save-error"]').exists()).toBe(false)
  })

  it('paused (permission pending) session is live-switched like an active one', async () => {
    apiMock.post.mockResolvedValue({ success: true, model: 'catA--m2', applied: true, restart_required: [] })
    apiMock.patch.mockResolvedValue({ session: {} })
    const { wrapper, settingsStore } = await mountSection(ModelTuningSection, { state: 'paused' })
    settingsStore.setField(AREA_KEY, 'provider_model_id', 'm2')
    await wrapper.vm.save()
    await flush()
    expect(apiMock.post).toHaveBeenCalledWith('/api/sessions/sess-1/provider-model', {
      provider_catalog_id: 'catA', provider_model_id: 'm2'
    })
  })

  it('a draft equal to the current provider pair does not call the live endpoint', async () => {
    apiMock.patch.mockResolvedValue({ session: {} })
    const { wrapper, settingsStore } = await mountSection(ModelTuningSection)
    settingsStore.setField(AREA_KEY, 'provider_model_id', 'm1') // same as current
    settingsStore.setField(AREA_KEY, 'thinking_mode', 'adaptive')
    await wrapper.vm.save()
    await flush()
    expect(apiMock.post).not.toHaveBeenCalled()
    expect(apiMock.patch).toHaveBeenCalledTimes(1)
  })

  it('per-tier routing enabled skips the live switch (launch-bound, backend reports the restart)', async () => {
    apiMock.patch.mockResolvedValue({ session: {} })
    const tier = {
      provider_haiku_catalog_id: 'catA', provider_haiku_model_id: 'm1',
      provider_sonnet_catalog_id: 'catA', provider_sonnet_model_id: 'm1',
      provider_opus_catalog_id: 'catA', provider_opus_model_id: 'm1',
      provider_default_tier: 'sonnet',
    }
    const { wrapper, settingsStore } = await mountSection(ModelTuningSection, {
      config: { provider_catalog_id: 'catA', provider_model_id: 'm1', docker_enabled: true, ...tier },
    })
    settingsStore.setField(AREA_KEY, 'provider_opus_model_id', 'm2')
    await wrapper.vm.save()
    await flush()
    expect(apiMock.post).not.toHaveBeenCalled()
    expect(apiMock.patch).toHaveBeenCalledTimes(1)
  })

  it('config PATCH failing after a successful live switch shows an error instead of failing silently', async () => {
    apiMock.post.mockResolvedValue({ success: true, model: 'catA--m2', applied: true, restart_required: [] })
    apiMock.patch.mockRejectedValue(Object.assign(new Error('HTTP 500'), { data: { detail: 'disk full' } }))
    const { wrapper, settingsStore } = await mountSection(ModelTuningSection)
    settingsStore.setField(AREA_KEY, 'provider_model_id', 'm2')
    await wrapper.vm.save()
    await flush()
    expect(wrapper.find('[data-testid="model-save-error"]').text()).toContain('disk full')
    expect(settingsStore.dirtyAreas.has(AREA_KEY)).toBe(true)
  })

  it('a plain Model change on a direct session uses /model and never the provider endpoint', async () => {
    apiMock.post.mockResolvedValue({ success: true })
    apiMock.patch.mockResolvedValue({ session: {} })
    const { wrapper, settingsStore } = await mountSection(ModelTuningSection, {
      config: { model: 'sonnet' }, // direct session, no provider
    })
    settingsStore.setField(AREA_KEY, 'model', 'opus')

    await wrapper.vm.save()
    await flush()

    // #1673 path unchanged: /model, never /provider-model
    expect(apiMock.post).toHaveBeenCalledWith('/api/sessions/sess-1/model', { model: 'opus' })
    expect(apiMock.post.mock.calls.some(([url]) => url.endsWith('/provider-model'))).toBe(false)
  })

  it('shows the restart chip and reasons only when the session reports restart_required', async () => {
    const { wrapper, sessionStore } = await mountSection(ModelTuningSection)
    expect(wrapper.find('[data-testid="restart-required-chip"]').exists()).toBe(false)

    sessionStore.updateSession('sess-1', { restart_required: ['Docker isolation changed: restart the session to apply.'] })
    await flush()

    const chip = wrapper.find('[data-testid="restart-required-chip"]')
    expect(chip.exists()).toBe(true)
    expect(chip.attributes('title')).toContain('Docker isolation changed')
  })
})

describe('RestartRequiredBanner (issue #2333)', () => {
  it('renders nothing without reasons, lists reasons and opens the manage modal otherwise', async () => {
    const { wrapper, sessionStore, pinia } = await mountSection(RestartRequiredBanner)
    expect(wrapper.find('[data-testid="restart-required-banner"]').exists()).toBe(false)

    sessionStore.updateSession('sess-1', { restart_required: ['Catalog change pending: restart the LiteLLM proxy, then restart the session.'] })
    await flush()

    const banner = wrapper.find('[data-testid="restart-required-banner"]')
    expect(banner.exists()).toBe(true)
    expect(banner.text()).toContain('Catalog change pending')

    const { useUIStore } = await import('@/stores/ui')
    const uiStore = useUIStore(pinia)
    await banner.find('button').trigger('click')
    await flush()
    expect(uiStore.activeModal).toBe('manage-session')
    expect(uiStore.modalData.session.session_id).toBe('sess-1')
  })
})

describe('ModelTuningSection — Docker gate from bound profiles (issue #2404)', () => {
  const ALL_ROUTES = [
    { path: '/settings/session/:sessionId/:section', component: { template: '<div/>' } },
    { path: '/settings/template/:templateId/:section', component: { template: '<div/>' } },
    { path: '/settings/profile/:profileId/:section', component: { template: '<div/>' } },
    { path: '/settings/schedule/:scheduleId/:section', component: { template: '<div/>' } },
  ]
  const hasToggle = (w) => w.text().includes('Per-tier model routing')

  async function mountWith({ url, profiles = [], template, session, schedule }) {
    const rendered = renderWithStores(ModelTuningSection, { routes: ALL_ROUTES, initialRoute: url })
    const { useSessionStore } = await import('@/stores/session')
    const { useTemplateStore } = await import('@/stores/template')
    const { useProfileStore } = await import('@/stores/profile')
    const { useSettingsStore } = await import('@/stores/settings')
    const { useScheduleStore } = await import('@/stores/schedule')
    const pinia = rendered.pinia
    const stores = {
      sessionStore: useSessionStore(pinia), templateStore: useTemplateStore(pinia),
      profileStore: useProfileStore(pinia), settingsStore: useSettingsStore(pinia),
    }
    apiMock.get.mockImplementation((u) => {
      if (u === '/api/templates') return Promise.resolve({ templates: template ? [template] : [] })
      if (u === '/api/profiles') return Promise.resolve({ profiles })
      return Promise.resolve({})
    })
    stores.profileStore.profiles = new Map(profiles.map(p => [p.profile_id, p]))
    if (template) stores.templateStore.templates = new Map([[template.template_id, template]])
    if (session) stores.sessionStore.sessions.set('sess-1', makeSession({ session_id: 'sess-1', state: 'created', ...session }))
    if (schedule) useScheduleStore(pinia).getSchedule = () => schedule
    await rendered.router.push(url)
    await flush()
    return { ...rendered, ...stores }
  }

  const pM = { profile_id: 'pM', area: 'model', name: 'M', config: { provider_catalog_id: 'catA' } }
  const pI = { profile_id: 'pI', area: 'isolation', name: 'I', config: { docker_enabled: true } }
  const pN = { profile_id: 'pN', area: 'isolation', name: 'N', config: {} }
  const tpl = (over = {}) => ({
    template_id: 't1', name: 'T', config: {}, profile_ids: { model: 'pM', isolation: 'pI' }, ...over,
  })
  const SURL = '/settings/session/sess-1/model-tuning'

  it('T1: Docker from an isolation profile shows the tier toggle', async () => {
    const { wrapper } = await mountWith({ url: SURL, profiles: [pM, pI], template: tpl(), session: { template_id: 't1', config: {} } })
    expect(hasToggle(wrapper)).toBe(true)
  })

  it('T2: session override docker_enabled=false hides it', async () => {
    const { wrapper } = await mountWith({ url: SURL, profiles: [pM, pI], template: tpl(), session: { template_id: 't1', config: { docker_enabled: false } } })
    expect(hasToggle(wrapper)).toBe(false)
  })

  it('T3: template-level Docker without an isolation profile shows it', async () => {
    const { wrapper } = await mountWith({ url: SURL, profiles: [pM], template: tpl({ config: { docker_enabled: true }, profile_ids: { model: 'pM' } }), session: { template_id: 't1', config: {} } })
    expect(hasToggle(wrapper)).toBe(true)
  })

  it('T4: rebinding the isolation profile updates visibility without remount', async () => {
    const { wrapper, templateStore } = await mountWith({ url: SURL, profiles: [pM, pI, pN], template: tpl(), session: { template_id: 't1', config: {} } })
    expect(hasToggle(wrapper)).toBe(true)
    templateStore.templates = new Map([['t1', tpl({ profile_ids: { model: 'pM', isolation: 'pN' } })]])
    await flush()
    expect(hasToggle(wrapper)).toBe(false)
    templateStore.templates = new Map([['t1', tpl()]])
    await flush()
    expect(hasToggle(wrapper)).toBe(true)
  })

  it('T5: saving never persists inherited docker_enabled (session)', async () => {
    apiMock.patch.mockResolvedValue({ session: {} })
    const { wrapper, settingsStore } = await mountWith({ url: SURL, profiles: [pM, pI], template: tpl(), session: { template_id: 't1', config: {} } })
    settingsStore.setField(AREA_KEY, 'thinking_mode', 'adaptive')
    await wrapper.vm.save()
    await flush()
    const body = apiMock.patch.mock.calls[0][1]
    expect(body.config).not.toHaveProperty('docker_enabled')
    expect(body.config.thinking_mode).toBe('adaptive')
  })

  it('T5b: saving never persists inherited docker_enabled (template)', async () => {
    apiMock.put.mockResolvedValue({ template: tpl() })
    apiMock.patch.mockResolvedValue({ template: tpl() })
    const { wrapper, settingsStore } = await mountWith({ url: '/settings/template/t1/model-tuning', profiles: [pM, pI], template: tpl() })
    settingsStore.setField('template:t1:model-tuning', 'thinking_mode', 'adaptive')
    await wrapper.vm.save()
    await flush()
    const calls = [...apiMock.put.mock.calls, ...apiMock.patch.mock.calls]
    expect(calls.length).toBeGreaterThan(0)
    expect(JSON.stringify(calls)).not.toContain('docker_enabled')
  })

  it('template mode: Docker from its isolation profile shows the toggle', async () => {
    const { wrapper } = await mountWith({ url: '/settings/template/t1/model-tuning', profiles: [pM, pI], template: tpl() })
    expect(hasToggle(wrapper)).toBe(true)
  })

  it('T6: profile mode has no isolation context (toggle stays hidden)', async () => {
    const { wrapper } = await mountWith({ url: '/settings/profile/pM/model-tuning', profiles: [pM, pI] })
    expect(hasToggle(wrapper)).toBe(false)
  })

  it('unsaved Isolation draft toggles visibility; FIELD_RESET falls back to inherited', async () => {
    const { FIELD_RESET } = await import('@/composables/fieldResetSentinel.js')
    const t = tpl({ profile_ids: { model: 'pM', isolation: 'pN' } })
    const { wrapper, settingsStore } = await mountWith({ url: SURL, profiles: [pM, pN, pI], template: t, session: { template_id: 't1', config: {} } })
    expect(hasToggle(wrapper)).toBe(false)
    settingsStore.setField('session:sess-1:isolation', 'docker_enabled', true)
    await flush()
    expect(hasToggle(wrapper)).toBe(true)
    settingsStore.setField('session:sess-1:isolation', 'docker_enabled', FIELD_RESET)
    await flush()
    expect(hasToggle(wrapper)).toBe(false)
  })

  it('Isolation reset drops only the own override: inherited Docker still applies; draft false hides it', async () => {
    const { FIELD_RESET } = await import('@/composables/fieldResetSentinel.js')
    const { wrapper, settingsStore } = await mountWith({ url: SURL, profiles: [pM, pI], template: tpl(), session: { template_id: 't1', config: { docker_enabled: false } } })
    expect(hasToggle(wrapper)).toBe(false)
    settingsStore.setField('session:sess-1:isolation', 'docker_enabled', FIELD_RESET)
    await flush()
    expect(hasToggle(wrapper)).toBe(true)
    settingsStore.setField('session:sess-1:isolation', 'docker_enabled', false)
    await flush()
    expect(hasToggle(wrapper)).toBe(false)
  })

  it('unsaved Isolation draft does not leak other isolation keys', async () => {
    const { wrapper, settingsStore } = await mountWith({ url: SURL, profiles: [pM], template: tpl({ profile_ids: { model: 'pM' } }), session: { template_id: 't1', config: {} } })
    settingsStore.setField('session:sess-1:isolation', 'sandbox_enabled', true)
    await flush()
    expect(wrapper.vm.$.setupState.mergedConfig).not.toHaveProperty('sandbox_enabled')
  })

  it('inherited Docker hides the plain Provider Model field (tier breakout, AC2)', async () => {
    const tier = {
      provider_haiku_catalog_id: 'catA', provider_haiku_model_id: 'm1',
      provider_sonnet_catalog_id: 'catA', provider_sonnet_model_id: 'm1',
      provider_opus_catalog_id: 'catA', provider_opus_model_id: 'm1',
      provider_default_tier: 'sonnet',
    }
    const { wrapper } = await mountWith({ url: SURL, profiles: [pM, pI], template: tpl(), session: { template_id: 't1', config: tier } })
    expect(wrapper.text()).toContain('Haiku')
  })
})
