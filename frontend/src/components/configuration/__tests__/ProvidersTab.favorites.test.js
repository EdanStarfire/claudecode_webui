import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { mount, flushPromises } from '@vue/test-utils'

const apiMock = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }))
vi.mock('@/utils/api', () => ({ api: apiMock, getAuthToken: vi.fn(() => null) }))

import ProvidersTab from '../ProvidersTab.vue'

const entries = [
  { id: 'zeta', provider_type: 'openai', litellm_params_template: {},
    models: [{ id: 'b', litellm_model: 'x/b' }, { id: 'a', litellm_model: 'x/a' }] },
  { id: 'alpha', provider_type: 'openai', litellm_params_template: {}, models: [] },
]

async function mountTab() {
  apiMock.get.mockImplementation(async (url) => {
    if (url.endsWith('/status')) return { running: false, port: null, pending_changes: false, model_count: 0 }
    return { entries, pending_changes: false, favorites: { providers: [], models: {} } }
  })
  apiMock.put.mockImplementation(async (_u, doc) => doc)
  const w = mount(ProvidersTab, { global: { stubs: { SettingsToolbar: true, ProviderStatusCard: true } } })
  await flushPromises()
  return w
}

describe('ProvidersTab favorites (issue #2403)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    Object.values(apiMock).forEach(f => f.mockReset())
  })

  it('lists providers alphabetically with unpressed stars', async () => {
    const w = await mountTab()
    expect(w.findAll('.category-label').map(e => e.text())).toEqual(['alpha', 'zeta'])
    const stars = w.findAll('.star-btn')
    expect(stars.length).toBe(4)
    expect(stars.every(s => s.attributes('aria-pressed') === 'false')).toBe(true)
  })

  it('clicking a star toggles, reorders, flips aria-pressed and shows no pending banner', async () => {
    const w = await mountTab()
    await w.find('[aria-label="Favorite provider zeta"]').trigger('click')
    await flushPromises()
    expect(w.findAll('.category-label').map(e => e.text())).toEqual(['zeta', 'alpha'])
    expect(w.find('[aria-label="Favorite provider zeta"]').attributes('aria-pressed')).toBe('true')
    expect(apiMock.put).toHaveBeenCalledTimes(1)
    expect(w.findComponent({ name: 'ProviderPendingBanner' }).exists()).toBe(false)
  })

  it('stars are native buttons (keyboard activatable)', async () => {
    const w = await mountTab()
    expect(w.find('.star-btn').element.tagName).toBe('BUTTON')
  })

  it('model edit after sorting targets the right model (original index)', async () => {
    const w = await mountTab()
    // zeta models sorted: a (orig 1), b (orig 0)
    const zeta = w.findAll('.category-block')[1]
    const rows = zeta.findAll('.model-row')
    expect(rows.map(r => r.find('.model-name').text())).toEqual(['a', 'b'])
    await rows[0].findAll('.row-action-btn')[0].trigger('click')
    expect(zeta.find('.model-form input[disabled]').element.value).toBe('a')
  })

  it('failed toggle shows an inline error and rolls back', async () => {
    const w = await mountTab()
    apiMock.put.mockRejectedValue(new Error('nope'))
    await w.find('[aria-label="Favorite provider zeta"]').trigger('click')
    await flushPromises()
    expect(w.text()).toContain('Could not save favorite')
    expect(w.find('[aria-label="Favorite provider zeta"]').attributes('aria-pressed')).toBe('false')
  })
})
