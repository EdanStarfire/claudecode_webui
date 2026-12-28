import { describe, it, expect, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'

vi.mock('@/utils/api', () => ({
  apiGet: vi.fn(async () => ({ last_sync_time: null })),
  apiPost: vi.fn()
}))

import FeaturesTab from '../FeaturesTab.vue'

async function mountTab(analyticsConfig) {
  const w = mount(FeaturesTab, { props: { config: {}, legionConfig: {}, analyticsConfig } })
  await flushPromises()
  return w
}

describe('FeaturesTab analytics retention', () => {
  it('shows the current value and defaults to 365', async () => {
    expect((await mountTab({ retention_days: 90 })).find('#analyticsRetentionDays').element.value).toBe('90')
    expect((await mountTab({})).find('#analyticsRetentionDays').element.value).toBe('365')
  })

  it('emits a valid value and rejects below 30', async () => {
    const w = await mountTab({ history_backfill: true, retention_days: 365 })
    const input = w.find('#analyticsRetentionDays')
    await input.setValue('29')
    expect(w.emitted('update:analyticsConfig')).toBeUndefined()
    expect(w.text()).toContain('at least 30')
    await input.setValue('45')
    expect(w.emitted('update:analyticsConfig')[0][0]).toEqual({ history_backfill: true, retention_days: 45 })
  })
})
