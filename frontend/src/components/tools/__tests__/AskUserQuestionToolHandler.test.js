import { describe, it, expect, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { screen, fireEvent } from '@testing-library/vue'
import { renderWithStores } from '@/test-utils/render'
import AskUserQuestionToolHandler from '@/components/tools/AskUserQuestionToolHandler.vue'

function baseToolCall(overrides = {}) {
  return {
    id: 'use-askq-1',
    name: 'AskUserQuestion',
    input: { questions: [{ question: 'Which approach?', options: [{ label: 'Option A' }, { label: 'Option B' }] }] },
    status: 'completed',
    result: { error: false, content: 'ok' },
    answers: null,
    ...overrides
  }
}

beforeEach(() => {
  setActivePinia(createPinia())
})

describe('AskUserQuestionToolHandler', () => {
  it('renders answers from toolCall.answers as the primary source (#1774)', () => {
    renderWithStores(AskUserQuestionToolHandler, {
      props: { toolCall: baseToolCall({ answers: { 'Which approach?': 'Option A' } }) }
    })

    expect(screen.getByText('Which approach?')).toBeTruthy()
    expect(screen.getByText('Option A')).toBeTruthy()
    expect(screen.queryByText('No answers recorded.')).toBeNull()
  })

  it('shows "No answers recorded." when genuinely empty', () => {
    renderWithStores(AskUserQuestionToolHandler, {
      props: { toolCall: baseToolCall({ answers: null, result: { error: true, message: 'Permission denied' } }) }
    })

    expect(screen.getByText('No answers recorded.')).toBeTruthy()
  })

  it('renders multi-select and "Other" free-text answers as flattened strings', () => {
    renderWithStores(AskUserQuestionToolHandler, {
      props: {
        toolCall: baseToolCall({
          answers: { 'Which approach?': 'Option A, Option B, custom text' }
        })
      }
    })

    expect(screen.getByText('Option A, Option B, custom text')).toBeTruthy()
  })

  it('falls back to result.content.answers when toolCall.answers is absent (legacy/historical data)', () => {
    renderWithStores(AskUserQuestionToolHandler, {
      props: {
        toolCall: baseToolCall({
          answers: null,
          result: { error: false, content: { answers: { 'Which approach?': 'Option B' } } }
        })
      }
    })

    expect(screen.getByText('Option B')).toBeTruthy()
  })

  it('issue #2483: shows the saved note back as plain text, never as markup', () => {
    const note = '<b>bold</b> **x** keep the old endpoint'
    const { container } = renderWithStores(AskUserQuestionToolHandler, {
      props: {
        toolCall: baseToolCall({
          answers: { 'Which approach?': 'Option A' },
          input: {
            questions: [{ question: 'Which approach?', options: [{ label: 'Option A' }] }],
            annotations: { 'Which approach?': { notes: note } }
          }
        })
      }
    })
    const el = container.querySelector('[data-testid="answer-note"]')
    expect(el.textContent).toBe(`Note: ${note}`)
    expect(el.querySelector('b')).toBeNull()
  })

  it('issue #2483: no note row when the answer carried none', () => {
    const { container } = renderWithStores(AskUserQuestionToolHandler, {
      props: { toolCall: baseToolCall({ answers: { 'Which approach?': 'Option A' } }) }
    })
    expect(container.querySelector('[data-testid="answer-note"]')).toBeNull()
  })

  it('issue #2483: interactive note is collapsed, then yields annotations keyed by question text', async () => {
    const { container } = renderWithStores(AskUserQuestionToolHandler, {
      props: { toolCall: baseToolCall({ status: 'pending', result: null }) }
    })
    expect(container.querySelector('[data-testid="question-note"]')).toBeNull()
    await fireEvent.click(container.querySelector('[data-testid="question-note-toggle"]'))
    const ta = container.querySelector('[data-testid="question-note"]')
    expect(ta.getAttribute('maxlength')).toBe('1000')
    await fireEvent.update(ta, '  because  ')
    expect(ta.value).toBe('  because  ')
  })

  it('issue #2483: the note survives an input overwrite (toolCall.annotations wins over input)', () => {
    const { container } = renderWithStores(AskUserQuestionToolHandler, {
      props: { toolCall: baseToolCall({
        answers: { 'Which approach?': 'Option A' },
        annotations: { 'Which approach?': { notes: 'kept' } }
      }) }
    })
    expect(container.querySelector('[data-testid="answer-note"]').textContent).toBe('Note: kept')
  })
})
