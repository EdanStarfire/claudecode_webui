import { describe, it, expect, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import AtAGlanceView from '@/components/ataglance/AtAGlanceView.vue'
import { useUIStore } from '@/stores/ui'
import { useProjectStore } from '@/stores/project'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(async () => ({})), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(async () => ({})), getAuthToken: vi.fn(),
}))

// Issue #2634: first use explains the empty page and offers a project; a failed load never reads as first use.
describe('At a Glance first use', () => {
  it('shows the explanation and opens the create-project modal when loaded and empty', async () => {
    const { queryByTestId, getByTestId, pinia } = renderWithStores(AtAGlanceView, { routes: [{ path: '/', component: { template: '<div />' } }] })
    const ui = useUIStore(pinia)
    ui.appDataStatus = 'failed'
    await flushPromises()
    expect(queryByTestId('aag-first-use')).toBeNull()
    ui.appDataStatus = 'loaded'
    await flushPromises()
    await fireEvent.click(getByTestId('aag-first-use-create'))
    await new Promise((r) => setTimeout(r, 10))
    expect(ui.currentModal.name).toBe('create-project')
  })

  it('is hidden once a project exists', async () => {
    const { queryByTestId, pinia } = renderWithStores(AtAGlanceView, { routes: [{ path: '/', component: { template: '<div />' } }] })
    useUIStore(pinia).appDataStatus = 'loaded'
    useProjectStore(pinia).projects = new Map([['p1', { project_id: 'p1' }]])
    await flushPromises()
    expect(queryByTestId('aag-first-use')).toBeNull()
  })
})
