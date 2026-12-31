import { describe, it, expect } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/vue'
import JsonTextareaWidget from '../JsonTextareaWidget.vue'

describe('JsonTextareaWidget', () => {
  it('shows an object as pretty JSON', () => {
    render(JsonTextareaWidget, { props: { value: { type: 'object' } } })
    expect(screen.getByTestId('json-textarea').value).toBe('{\n  "type": "object"\n}')
  })

  it('emits a parsed object, null when blank, and nothing while invalid', async () => {
    const { emitted } = render(JsonTextareaWidget, { props: { value: null } })
    const box = screen.getByTestId('json-textarea')

    await fireEvent.update(box, '{"type": "object"}')
    expect(emitted()['update:value'].at(-1)).toEqual([{ type: 'object' }])

    const before = emitted()['update:value'].length
    await fireEvent.update(box, '{"type": ')
    expect(emitted()['update:value'].length).toBe(before)
    expect(screen.getByTestId('json-textarea-error').textContent).toContain('Invalid JSON')

    await fireEvent.update(box, '[1]')
    expect(screen.getByTestId('json-textarea-error').textContent).toContain('object')

    await fireEvent.update(box, '  ')
    expect(emitted()['update:value'].at(-1)).toEqual([null])
    expect(screen.queryByTestId('json-textarea-error')).toBeNull()
  })

  it('follows an outside reset', async () => {
    const { rerender } = render(JsonTextareaWidget, { props: { value: { type: 'object' } } })
    await rerender({ value: null })
    expect(screen.getByTestId('json-textarea').value).toBe('')
  })
})
