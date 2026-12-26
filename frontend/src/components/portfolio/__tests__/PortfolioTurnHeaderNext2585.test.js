import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { render } from '@testing-library/vue'
import PortfolioTurnHeader from '@/components/portfolio/PortfolioTurnHeader.vue'

// Issue #2585: newer turns are signalled on the Next button, there is no header chip.
const here = path.dirname(fileURLToPath(import.meta.url))
const source = readFileSync(path.join(here, '..', 'PortfolioTurnHeader.vue'), 'utf8')
const turn = { number: 9, status: 'completed', started_at: '2026-01-01T09:01:00Z', ended_at: '2026-01-01T09:05:00Z', trigger: 'user' }
const mount = (extra = {}) => render(PortfolioTurnHeader, { props: { name: 'docs', turn, latest: 12, titleId: 't', headlineId: 'h', ...extra } })

describe('PortfolioTurnHeader Next button signal (issue #2585)', () => {
  it('renders no chip and no low-priority replacement rule', () => {
    const { queryByTestId, getByTestId } = mount({ newTurn: 12, newCount: 3 })
    expect(queryByTestId('turn-new')).toBeNull()
    expect(getByTestId('turn-meta').classList.contains('pf-has-new')).toBe(false)
    expect(source).not.toContain('pf-newturn')
    expect(source).not.toContain('pf-has-new')
  })
  it('is off without a notice', () => {
    const b = mount().getByTestId('turn-newer')
    expect(b.dataset.attention).toBeUndefined()
    expect(b.title).toBe('Newer turn (→)')
    expect(b.getAttribute('aria-label')).toBe('Next turn (newer)')
  })
  it('states count and newest number for one and several turns', () => {
    const one = mount({ newTurn: 10, newCount: 1 })
    expect(one.getByTestId('turn-newer').title).toContain('1 newer turn available (turn 10)')
    one.unmount()
    const b = mount({ newTurn: 12, newCount: 3 }).getByTestId('turn-newer')
    expect(b.title).toContain('3 newer turns available (newest: turn 12)')
    expect(b.getAttribute('aria-label')).toBe('Next turn (newer): 3 newer turns available (newest: turn 12)')
  })
  it('never signals on a disabled button (latest turn)', () => {
    const b = mount({ latest: 9, newTurn: 12, newCount: 3 }).getByTestId('turn-newer')
    expect(b.disabled).toBe(true)
    expect(b.dataset.attention).toBeUndefined()
  })
  it('shades the whole button with the accent tokens and has no dot', () => {
    expect(source).toMatch(/\.pf-ib\.pf-attn:not\(:disabled\)[^{]*\{ background: var\(--pf-accent-btn\); border-color: var\(--pf-accent-btn\); color: var\(--pf-on-accent\)/)
    expect(source).not.toContain('.pf-attn::after')
  })
  it('the attention pulse is gated on no-preference and runs once', () => {
    expect(source).toMatch(/@media \(prefers-reduced-motion: no-preference\) \{ \.pf-ib\.pf-attn \{ animation: pf-next-attn [^;]* 1; \}/)
  })
  it('Shift+click emits jump-newest, plain click steps', async () => {
    const { getByTestId, emitted } = mount({ newTurn: 12, newCount: 3 })
    const b = getByTestId('turn-newer')
    b.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
    b.click()
    expect(emitted()['jump-newest']).toHaveLength(1)
    expect(emitted().step).toEqual([[1]])
  })
})
