import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/vue'
import { createPinia, setActivePinia } from 'pinia'
import ApplicationReachGuideSection from '../ApplicationReachGuideSection.vue'
import { api } from '@/utils/api'
import { useTemplateStore } from '@/stores/template'

describe('ApplicationReachGuideSection (issue #2746)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
    vi.spyOn(useTemplateStore(), 'fetchTemplates').mockResolvedValue()
  })

  it('shows the setup table and creates nothing on its own', () => {
    const post = vi.spyOn(api, 'post')
    render(ApplicationReachGuideSection, { global: { stubs: { SettingsToolbar: true } } })
    expect(screen.getByTestId('reach-guide-table').textContent).toContain('Own tree, without siblings')
    expect(screen.getByTestId('reach-guide-table').textContent).toContain('Own project tree')
    expect(post).not.toHaveBeenCalled()
  })

  it('creates the example templates only on the button and reports what was skipped', async () => {
    const post = vi.spyOn(api, 'post').mockResolvedValue({ created: ['Triage (example)'], skipped: ['Overseer (example)'] })
    render(ApplicationReachGuideSection, { global: { stubs: { SettingsToolbar: true } } })
    await fireEvent.click(screen.getByTestId('reach-guide-create'))
    await waitFor(() => expect(screen.getByTestId('reach-guide-result')).toBeTruthy())
    expect(post).toHaveBeenCalledWith('/api/templates/examples', {})
    const text = screen.getByTestId('reach-guide-result').textContent
    expect(text).toContain('Created: Triage (example)')
    expect(text).toContain('left as they are: Overseer (example)')
  })
})
