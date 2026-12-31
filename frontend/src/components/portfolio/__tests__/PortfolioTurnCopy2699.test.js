import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import PortfolioTurnStart from '@/components/portfolio/PortfolioTurnStart.vue'
import PortfolioTurnMessage from '@/components/portfolio/PortfolioTurnMessage.vue'

// Issue #2699: copy buttons of the turn panel's starting message and agent message.
const sm = (text, extra = {}) => ({ text, truncated: false, total_chars: text.length, message_id: 'x', timestamp: 1_800_000_000, source: 'user', source_detail: null, sender: null, comm_type: null, comm_summary: null, schedule_name: null, queued: false, slack: null, attachments: [], attachments_count: 0, ...extra })
const fm = (text, extra = {}) => ({ text, truncated: false, total_chars: text.length, ...extra })
let write
beforeEach(() => {
  vi.useFakeTimers()
  write = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: write }, configurable: true })
})
afterEach(() => { vi.useRealTimers() })
const click = async (el) => { el.click(); await flushPromises() }

describe('turn panel copy buttons', () => {
  it('copies the complete source of a long, collapsed starting message and shows a check mark for 2 s', async () => {
    const md = '# Title\n\n```js\nx\n```\n\n| a | b |\n|---|---|\n' + 'line\n'.repeat(60)
    const { getByLabelText, getByRole } = render(PortfolioTurnStart, { props: { turn: { number: 1, status: 'done', starting_message: sm(md) } } })
    const btn = getByLabelText('Copy starting message')
    await click(btn)
    expect(write).toHaveBeenCalledWith(md)
    expect(btn.title).toBe('Copied!')
    expect(getByRole('status').textContent).toBe('Copied.')
    vi.advanceTimersByTime(2100)
    await flushPromises()
    expect(btn.title).toBe('Copy starting message')
  })
  it('copies the owner words of a follow-up reply and the unwrapped Slack text, never the received fold', async () => {
    const r = render(PortfolioTurnStart, { props: { turn: { number: 1, status: 'done', starting_message: sm('CONTEXT + mine', { followup_reply: { text: 'mine', what: 'w' } }) } } })
    await click(r.getByLabelText('Copy starting message'))
    expect(write).toHaveBeenLastCalledWith('mine')
  })
  it('has no button without text', () => {
    const a = render(PortfolioTurnStart, { props: { turn: { number: 1, status: 'done', starting_message: sm('', { attachments: [{ name: 'a.png', is_image: true }] }) } } })
    expect(a.queryByLabelText('Copy starting message')).toBe(null)
    const b = render(PortfolioTurnMessage, { props: { turn: { number: 1, status: 'error', final_message: null, headline: { rule: 'error', text: 'boom' } } } })
    expect(b.queryByLabelText('Copy final message')).toBe(null)
  })
  it('final message: full text when the preview is capped at 300 characters; running turn uses the latest wording', async () => {
    const text = 'word '.repeat(200)
    const { getByLabelText, rerender } = render(PortfolioTurnMessage, { props: { turn: { number: 2, status: 'running', final_message: fm(text) } } })
    await click(getByLabelText('Copy latest message'))
    expect(write).toHaveBeenLastCalledWith(text)
    await rerender({ turn: { number: 2, status: 'running', final_message: fm('newer') } })
    await click(getByLabelText('Copy latest message'))
    expect(write).toHaveBeenLastCalledWith('newer')
  })
  it('a message over the limit says it is not the full message', async () => {
    const { getByLabelText, getByRole } = render(PortfolioTurnMessage, { props: { turn: { number: 1, status: 'done', final_message: fm('abc', { truncated: true, total_chars: 70000 }) } } })
    await click(getByLabelText('Copy final message'))
    expect(getByRole('status').textContent).toBe('Copied. Not the full message.')
  })
  it('a refused copy shows and announces an error, no check mark, and clears by itself after 5 s', async () => {
    write.mockRejectedValueOnce(new Error('denied'))
    const { getByLabelText, getByRole, queryByTestId } = render(PortfolioTurnMessage, { props: { turn: { number: 1, status: 'done', final_message: fm('abc') } } })
    const btn = getByLabelText('Copy final message')
    await click(btn)
    expect(btn.title).toBe('Copy final message')
    expect(getByRole('status').textContent).toBe('Could not copy.')
    expect(queryByTestId('copy-icon-note')).not.toBe(null)
    vi.advanceTimersByTime(5100)
    await flushPromises()
    expect(queryByTestId('copy-icon-note')).toBe(null)
    expect(getByRole('status').textContent).toBe('')
  })
  it('a missing clipboard API is an error, never a success', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
    const { getByLabelText, getByRole } = render(PortfolioTurnMessage, { props: { turn: { number: 1, status: 'done', final_message: fm('abc') } } })
    await click(getByLabelText('Copy final message'))
    expect(getByRole('status').textContent).toBe('Could not copy.')
  })
  it('the confirmation does not follow a step to another turn', async () => {
    const { getByLabelText, rerender } = render(PortfolioTurnMessage, { props: { turn: { number: 1, status: 'done', final_message: fm('abc') } } })
    await click(getByLabelText('Copy final message'))
    await rerender({ turn: { number: 2, status: 'done', final_message: fm('def') } })
    expect(getByLabelText('Copy final message').title).toBe('Copy final message')
  })
})
