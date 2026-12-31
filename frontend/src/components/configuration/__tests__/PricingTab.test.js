import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import PricingTab from '../PricingTab.vue'

const config = {
  default_model: 'm1',
  rates: { m1: { input: 3, output: 15, cache_write: 4, cache_write_1h: 4, cache_read: 0.3 } },
}

function mountTab() {
  return mount(PricingTab, { props: { config, pricingDefaults: {} } })
}

describe('PricingTab 1-hour cache write (issue #2725)', () => {
  it('adds a model with the 1h box untouched without sending a 1h value', async () => {
    const w = mountTab()
    await w.find('button.btn-outline-secondary').trigger('click')
    await w.find('input.font-monospace').setValue('new-model')
    const inputs = w.findAll('tbody tr:last-child input.rate-input')
    await inputs[2].setValue('1.25') // 5m cache write
    expect(inputs[3].attributes('placeholder')).toBe('same as 5m')
    expect(inputs[3].element.value).toBe('')
    await w.find('button.text-success').trigger('click')
    const sent = w.emitted('update:config')[0][0].rates['new-model']
    expect(sent.cache_write).toBe(1.25)
    expect('cache_write_1h' in sent).toBe(false)
  })

  it('clearing the 1h box of an existing row unsets it; typing a value sets it', async () => {
    const w = mountTab()
    const box = w.findAll('tbody tr:first-child input.rate-input')[3]
    await box.setValue('')
    expect('cache_write_1h' in w.emitted('update:config')[0][0].rates.m1).toBe(false)
    await box.setValue('8')
    expect(w.emitted('update:config')[1][0].rates.m1.cache_write_1h).toBe(8)
  })
})
