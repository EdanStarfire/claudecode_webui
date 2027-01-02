import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'

const render = vi.fn()
vi.mock('mermaid', () => ({ default: { initialize: vi.fn(), render: (...a) => render(...a) } }))
vi.mock('@/composables/useMermaidFullView', () => ({ openFullView: vi.fn() }))

import MermaidWrapper from '../MermaidWrapper.vue'

beforeEach(() => {
  render.mockReset()
})

describe('MermaidWrapper', () => {
  it('shows the rendered svg', async () => {
    render.mockResolvedValue({ svg: '<svg data-testid="ok"></svg>' })
    const w = mount(MermaidWrapper, { props: { content: 'graph TD\nA-->B' } })
    await flushPromises()
    expect(w.find('.mermaid-diagram svg').exists()).toBe(true)
  })

  it('shows the error and removes the leftover mermaid node on failure', async () => {
    render.mockImplementation(async (id) => {
      const stray = document.createElement('div')
      stray.id = 'd' + id
      document.body.appendChild(stray)
      throw new Error('Parse error on line 1')
    })
    const w = mount(MermaidWrapper, { props: { content: 'not a diagram' } })
    await flushPromises()
    expect(w.find('.mermaid-error').text()).toContain('Diagram error: Parse error on line 1')
    expect(document.querySelector('[id^="dmermaid-"]')).toBeNull()
  })

  it('does not render while streaming', async () => {
    mount(MermaidWrapper, { props: { content: 'graph TD', streaming: true } })
    await flushPromises()
    expect(render).not.toHaveBeenCalled()
  })
})
