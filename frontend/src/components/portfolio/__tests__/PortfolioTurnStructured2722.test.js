import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/vue'
import PortfolioTurnMessage from '@/components/portfolio/PortfolioTurnMessage.vue'
import SystemMessage from '@/components/messages/SystemMessage.vue'
import { createPinia } from 'pinia'

// Issue #2722: the turn panel shows the stored structured result in place of an empty final message.
const turn = (extra = {}) => ({ number: 1, status: 'done', final_message: null, headline: { rule: 'fallback', text: 'Done' }, ...extra })

describe('turn panel structured result', () => {
  it('shows the block when the final message is empty', () => {
    const { getByTestId, queryByText } = render(PortfolioTurnMessage, {
      props: { turn: turn({ structured_output: { value: { headline: 'All good', outcome: 'finished' }, truncated: false } }) },
    })
    expect(getByTestId('structured-output-body').textContent).toContain('All good')
    expect(queryByText('No message in this turn.')).toBeNull()
  })

  it('keeps the final message when there is one', () => {
    const { queryByTestId, getByTestId } = render(PortfolioTurnMessage, {
      props: { turn: turn({ final_message: { text: 'Written report', truncated: false, total_chars: 14 }, structured_output: { value: { a: 1 }, truncated: false } }) },
    })
    expect(getByTestId('turn-markdown')).toBeTruthy()
    expect(queryByTestId('structured-output')).toBeNull()
  })

  it('unchanged for a turn without a structured result', () => {
    const { getByText, queryByTestId } = render(PortfolioTurnMessage, { props: { turn: turn() } })
    expect(getByText('No message in this turn.')).toBeTruthy()
    expect(queryByTestId('structured-output')).toBeNull()
  })

  it('falls back to the empty text when the result was too large to carry', () => {
    const { getByText } = render(PortfolioTurnMessage, {
      props: { turn: turn({ structured_output: { value: null, truncated: true } }) },
    })
    expect(getByText('No message in this turn.')).toBeTruthy()
  })
})

describe('result record notice', () => {
  const renderResult = (metadata) => render(SystemMessage, {
    props: { message: { type: 'result', content: 'Conversation success', timestamp: 1_800_000_000, metadata } },
    global: { plugins: [createPinia()] },
  })

  it.each([
    ['missing', 'No structured output was returned'],
    ['invalid', 'did not match the schema'],
  ])('reports status %s on the session', (status, text) => {
    const { getByTestId } = renderResult({ structured_output_status: status })
    expect(getByTestId('structured-output-problem').textContent).toContain(text)
  })

  it('is silent when returned or when no schema was used', () => {
    expect(renderResult({ structured_output_status: 'returned' }).queryByTestId('structured-output-problem')).toBeNull()
    expect(renderResult({}).queryByTestId('structured-output-problem')).toBeNull()
  })
})
