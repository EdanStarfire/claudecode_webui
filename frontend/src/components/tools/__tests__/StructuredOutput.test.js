import { describe, it, expect, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { screen, fireEvent } from '@testing-library/vue'
import { renderWithStores } from '@/test-utils/render'
import StructuredOutputToolHandler from '@/components/tools/StructuredOutputToolHandler.vue'
import StructuredOutputBlock from '@/components/tools/StructuredOutputBlock.vue'
import { fieldLabel, valueKind } from '@/utils/structuredOutput'

const RESULT = {
  headline: 'Build fixed <b>now</b>',
  outcome: 'finished',
  changed_files: ['a.py', 'b.py'],
  asks: [{ what: 'Approve release', quote: 'ok to ship?' }],
}

beforeEach(() => setActivePinia(createPinia()))

describe('structuredOutput utils', () => {
  it('labels keys', () => {
    expect(fieldLabel('changed_files')).toBe('Changed files')
    expect(fieldLabel('changedFiles')).toBe('Changed files')
  })

  it('classifies values', () => {
    expect(valueKind('x')).toBe('scalar')
    expect(valueKind([])).toBe('empty')
    expect(valueKind(['a', 1])).toBe('scalars')
    expect(valueKind([{ a: 1 }])).toBe('items')
    expect(valueKind({ a: 1 })).toBe('object')
    expect(valueKind({ a: 1 }, 6)).toBe('json')
  })
})

describe('StructuredOutputBlock', () => {
  it('shows labelled fields, nested lists and plain-text strings', () => {
    renderWithStores(StructuredOutputBlock, { props: { value: RESULT } })
    expect(screen.getByText('Headline')).toBeTruthy()
    expect(screen.getByText('Changed files')).toBeTruthy()
    expect(screen.getByText('a.py')).toBeTruthy()
    expect(screen.getByText('Approve release')).toBeTruthy()
    // never interpreted as HTML
    expect(screen.getByText('Build fixed <b>now</b>')).toBeTruthy()
    expect(document.querySelector('b')).toBeNull()
  })

  it('switches to the raw JSON and back', async () => {
    renderWithStores(StructuredOutputBlock, { props: { value: RESULT } })
    await fireEvent.click(screen.getByTestId('structured-output-raw'))
    const raw = screen.getByTestId('structured-output-json')
    expect(JSON.parse(raw.textContent)).toEqual(RESULT)
    expect(screen.queryByTestId('structured-output-body')).toBeNull()
    await fireEvent.click(screen.getByTestId('structured-output-fields'))
    expect(screen.getByTestId('structured-output-body')).toBeTruthy()
  })
})

describe('StructuredOutputToolHandler', () => {
  it('renders the StructuredOutput call input as fields', () => {
    renderWithStores(StructuredOutputToolHandler, {
      props: { toolCall: { id: 't1', name: 'StructuredOutput', input: RESULT, status: 'completed', result: { content: 'ok' } } },
    })
    expect(screen.getByText('Outcome')).toBeTruthy()
    expect(screen.getByText('finished')).toBeTruthy()
  })
})
