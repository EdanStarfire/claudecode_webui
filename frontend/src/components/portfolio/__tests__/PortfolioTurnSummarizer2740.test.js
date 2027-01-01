import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/vue'
import PortfolioTurnMessage from '@/components/portfolio/PortfolioTurnMessage.vue'

// Issue #2740: a summarizer turn shows its job's failure / result status in Final message, and the structured result next to the text.
const turn = (extra = {}) => ({ number: 1, status: 'done', final_message: null, headline: { rule: 'fallback', text: 'Done' }, ...extra })
const RESULT = { structured_output: { value: { headline: 'All good' }, truncated: false } }
const job = (extra = {}) => ({ status: 'done', errors: [], structured_output_status: 'returned', ...extra })
const text = { final_message: { text: 'Written report', truncated: false, total_chars: 14 } }

describe('summarizer turn, Final message', () => {
  it('shows the text and the result together', () => {
    const { getByTestId } = render(PortfolioTurnMessage, { props: { turn: turn({ ...text, ...RESULT }), job: job() } })
    expect(getByTestId('turn-markdown')).toBeTruthy()
    expect(getByTestId('structured-output-body').textContent).toContain('All good')
  })

  it('shows the full error of a failed job without expanding anything', () => {
    const { getByTestId } = render(PortfolioTurnMessage, { props: { turn: turn({ status: 'error' }), job: job({ status: 'error', errors: ['Not logged in', 'Please run /login'], structured_output_status: 'missing' }) } })
    expect(getByTestId('turn-banner').textContent).toContain('Not logged in')
    expect(getByTestId('turn-banner').textContent).toContain('Please run /login')
    expect(getByTestId('turn-result-note').textContent).toContain('no structured result')
  })

  it.each([['missing', 'no structured result'], ['invalid', 'invalid structured result']])('says why a %s result is not there', (status, words) => {
    const { getByTestId, queryByText } = render(PortfolioTurnMessage, { props: { turn: turn(), job: job({ structured_output_status: status }) } })
    expect(getByTestId('turn-result-note').textContent).toContain(words)
    expect(queryByText('No message in this turn.')).toBeNull()
  })

  it('says a too-large result is too large', () => {
    const { getByTestId, queryByText } = render(PortfolioTurnMessage, { props: { turn: turn({ structured_output: { value: null, truncated: true } }), job: job() } })
    expect(getByTestId('turn-result-note').textContent).toContain('too large')
    expect(queryByText('No message in this turn.')).toBeNull()
  })

  it('leaves ordinary sessions as they were', () => {
    const { queryByTestId } = render(PortfolioTurnMessage, { props: { turn: turn({ ...text, ...RESULT }) } })
    expect(queryByTestId('structured-output')).toBeNull()
    expect(queryByTestId('turn-result-note')).toBeNull()
  })
})
