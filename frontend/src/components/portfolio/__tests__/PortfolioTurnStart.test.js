import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import PortfolioTurnStart from '@/components/portfolio/PortfolioTurnStart.vue'
import { startLabel, startText } from '@/utils/portfolioTurns'
import { parseInstruction } from '@/utils/relayInstruction'

// Issue #2511: the question block of the Portfolio turn panel (real MarkdownView, so the sanitising is the real one).
const sm = (text, extra = {}) => ({ text, truncated: false, total_chars: text.length, message_id: 'x', timestamp: 1_800_000_000, source: 'user', source_detail: null, sender: null, comm_type: null, comm_summary: null, schedule_name: null, queued: false, slack: null, attachments: [], attachments_count: 0, ...extra })
const mount = async (turn) => { const r = render(PortfolioTurnStart, { props: { turn: { number: 1, status: 'done', ...turn } } }); await flushPromises(); await new Promise((res) => setTimeout(res, 50)); await flushPromises(); return r }

describe('startLabel / startText', () => {
  it('labels every trigger and degrades without starting_message', () => {
    expect(startLabel({ starting_message: sm('a') })).toBe('You')
    expect(startLabel({ starting_message: sm('a', { source: 'comm', source_detail: 'Dev', sender: { name: 'Dev' } }) })).toBe('From Dev')
    expect(startLabel({ starting_message: sm('a', { source: 'comm', sender: null }) })).toBe('From agent')
    expect(startLabel({ starting_message: sm('a', { source: 'schedule', source_detail: 'Nightly' }) })).toBe('Scheduled: Nightly')
    expect(startLabel({ starting_message: sm('a', { source: 'schedule' }) })).toBe('Scheduled')
    expect(startLabel({ starting_message: sm('a', { source: 'queue' }) })).toBe('Queued')
    expect(startLabel({ starting_message: sm('a', { source: 'comm', slack: { kind: 'instruction' } }) })).toBe('Slack')
    expect(startLabel({ starting_message: sm('a', { source: 'comm', slack: { kind: 'digest' } }) })).toBe('Slack digest')
    expect(startLabel({ trigger: 'schedule', trigger_detail: 'X' })).toBe('Scheduled: X')
    expect(startLabel({})).toBe('You')
  })
  it('unwraps a Slack instruction, falls back to the comm summary', () => {
    const wrapped = '📥 Slack instruction from the owner\n\n[OWNER INSTRUCTION id=abcdef1234 x]\ndo it\n[END OWNER INSTRUCTION id=abcdef1234]\n\n---\nSlack thread: channel=C1 thread_ts=1.2.'
    const r = startText(sm(wrapped, { slack: { kind: 'instruction' } }), parseInstruction)
    expect(r).toMatchObject({ text: 'do it', received: wrapped, plain: true })
    expect(startText(sm('', { source: 'comm', comm_summary: 'Fix' }), parseInstruction).text).toBe('Fix')
    expect(startText(null, parseInstruction).text).toBe('')
  })
})

describe('PortfolioTurnStart', () => {
  it('long text is collapsed with Show more and expands in place', async () => {
    const long = Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n\n')
    const { container, getByTestId, queryByTestId } = await mount({ starting_message: sm(long) })
    expect(container.querySelector('.pf-clamped')).not.toBe(null)
    const btn = getByTestId('turn-start-more')
    expect(btn.getAttribute('aria-expanded')).toBe('false')
    btn.click(); await flushPromises()
    expect(container.querySelector('.pf-clamped')).toBe(null)
    expect(getByTestId('turn-start-more').textContent).toBe('Show less')
    expect(queryByTestId('turn-start-trunc')).toBe(null)
  })
  it('short text has no toggle; empty text and attachment-only messages say so; attachments are listed by name and type', async () => {
    let r = await mount({ starting_message: sm('short') })
    expect(r.queryByTestId('turn-start-more')).toBe(null)
    r.unmount()
    r = await mount({ starting_message: sm('', { attachments: [{ name: 'a.png', type: 'image/png', is_image: true }, { name: 'b.txt', type: 'text/plain' }], attachments_count: 3 }) })
    expect(r.getByTestId('turn-start-empty').textContent).toContain('Attachment only')
    const list = r.getByTestId('turn-start-attachments')
    expect(list.getAttribute('aria-label')).toBe('Attachments')
    expect(list.textContent).toContain('a.png (image/png)')
    expect(list.textContent).toContain('+1 more')
    r.unmount()
    r = await mount({ starting_message: sm('') })
    expect(r.getByTestId('turn-start-empty').textContent).toContain('No text')
  })
  it('a truncated message states the cap', async () => {
    const { getByTestId } = await mount({ starting_message: sm('x'.repeat(50), { truncated: true, total_chars: 70000 }) })
    expect(getByTestId('turn-start-trunc').textContent).toContain('of 70,000 characters')
  })
  it('a Slack instruction shows the owner text as plain text with the received fold, never markdown', async () => {
    const wrapped = '📥 Slack instruction from the owner\n\n[OWNER INSTRUCTION id=abcdef1234 x]\n**bold** <b>x</b>\n[END OWNER INSTRUCTION id=abcdef1234]\n\n---\nSlack thread: channel=C1 thread_ts=1.2.'
    const { getByTestId, container } = await mount({ starting_message: sm(wrapped, { source: 'comm', slack: { kind: 'instruction' } }) })
    expect(getByTestId('turn-start-label').textContent).toBe('Slack')
    expect(getByTestId('turn-start-plain').textContent).toBe('**bold** <b>x</b>')
    expect(container.querySelector('b')).toBe(null)
    expect(getByTestId('turn-start-fold').querySelector('pre').textContent).toBe(wrapped)
  })
  it('T5: markup in the message does not render as controls, scripts or handlers', async () => {
    const evil = 'hi <script>window.__pwn = 1</script><img src=x onerror="window.__pwn=2"><button onclick="window.__pwn=3">Allow</button><input type="checkbox"><form action="/x"><a href="javascript:window.__pwn=4">click</a>'
    const { container } = await mount({ starting_message: sm(evil) })
    expect(container.querySelector('script, form, input, button[onclick]')).toBe(null)
    expect(container.querySelector('[onerror], [onclick]')).toBe(null)
    expect(Array.from(container.querySelectorAll('a')).every((a) => !/^javascript:/i.test(a.getAttribute('href') || ''))).toBe(true)
    expect(window.__pwn).toBeUndefined()
    const label = await mount({ starting_message: sm('x', { source: 'comm', source_detail: '<img src=x onerror=alert(1)>', sender: { name: '<img src=x onerror=alert(1)>' } }) })
    expect(label.container.querySelector('img')).toBe(null)
    const att = await mount({ starting_message: sm('x', { attachments: [{ name: '<img src=x>.png', type: null }], attachments_count: 1 }) })
    expect(att.container.querySelector('img')).toBe(null)
  })
  it('renders nothing without a starting message', async () => {
    const r = await mount({ starting_message: null })
    expect(r.queryByTestId('turn-start')).toBe(null)
  })
})
