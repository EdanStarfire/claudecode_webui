import { describe, it, expect, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ProviderSelectWidget from '../ProviderSelectWidget.vue'
import ProviderModelSelectWidget from '../ProviderModelSelectWidget.vue'
import ClassifierModelWidget from '../ClassifierModelWidget.vue'
import { useProviderCatalogStore } from '@/stores/providerCatalog'

function seed() {
  const store = useProviderCatalogStore()
  store.entries = [
    { id: 'zeta', models: [{ id: 'b', litellm_model: 'x/b' }, { id: 'a', litellm_model: 'anthropic/aa' }] },
    { id: 'alpha', models: [{ id: 'q', litellm_model: 'x/q' }] },
  ]
  store.favorites = { providers: ['zeta'], models: { zeta: ['b'] } }
  store.loaded = true
  return store
}

describe('provider widgets (issue #2403)', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('provider select: sorted, star prefix, deleted option kept', () => {
    seed()
    const w = mount(ProviderSelectWidget, { props: { value: 'gone' } })
    const texts = w.findAll('option').map(o => o.text())
    expect(texts.slice(1, 3)).toEqual(['★ zeta', 'alpha'])
    expect(texts[3]).toBe('(deleted) gone')
    expect(w.findAll('option')[1].attributes('value')).toBe('zeta')
  })

  it('model select: label is id, litellm as title, favorites first, unknown kept', () => {
    seed()
    const w = mount(ProviderModelSelectWidget, { props: { providerId: 'zeta', value: 'old' } })
    const opts = w.findAll('option')
    expect(opts.map(o => o.text())).toEqual(['Select model...', '★ b', 'a', '(unknown) old'])
    expect(opts[2].attributes('title')).toBe('anthropic/aa')
    expect(opts[3].attributes('disabled')).toBeDefined()
  })

  it('model select: known value shows no unknown option', () => {
    seed()
    const w = mount(ProviderModelSelectWidget, { props: { providerId: 'zeta', value: 'a' } })
    expect(w.text()).not.toContain('(unknown)')
  })

  it('classifier datalist: pre-sorted, star only in label, value unchanged', () => {
    seed()
    const w = mount(ClassifierModelWidget, {})
    const opts = w.findAll('datalist option')
    expect(opts.map(o => o.attributes('value'))).toEqual(['zeta--b', 'zeta--a', 'alpha--q'])
    expect(opts[0].text()).toBe('★ zeta: b')
    expect(opts[1].text()).toBe('zeta: a')
  })
})
