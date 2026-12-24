import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { render } from '@testing-library/vue'
import PortfolioTurnHeader from '@/components/portfolio/PortfolioTurnHeader.vue'

// Issue #2525: the new-turn pill must never grow the header; the lower-priority meta items give way at every width.
const here = path.dirname(fileURLToPath(import.meta.url))
const source = readFileSync(path.join(here, '..', 'PortfolioTurnHeader.vue'), 'utf8')

const turn = { number: 9, status: 'completed', started_at: '2026-01-01T09:01:00Z', ended_at: '2026-01-01T09:05:00Z', trigger: 'user' }
const mount = (extra = {}) => render(PortfolioTurnHeader, {
  props: { name: 'docs', turn, latest: 9, titleId: 't', headlineId: 'h', modeLabel: 'Default', ...extra },
})

describe('PortfolioTurnHeader new-turn layout (issue #2525)', () => {
  it('marks the meta row and keeps the lower-priority items tagged when the pill is shown', () => {
    const { getByTestId } = mount({ newTurn: 12, newCount: 3 })
    const meta = getByTestId('turn-meta')
    expect(meta.classList.contains('pf-has-new')).toBe(true)
    expect(meta.querySelectorAll('.pf-lowprio').length).toBeGreaterThanOrEqual(1)
    expect(meta.querySelector('[data-testid=turn-mode]')).not.toBeNull()
    expect(meta.querySelector('[data-testid=turn-new]')).not.toBeNull()
  })
  it('does not mark the meta row without a new turn', () => {
    expect(mount().getByTestId('turn-meta').classList.contains('pf-has-new')).toBe(false)
  })
  it('hides the low-priority items at every width, not only inside a phone media query', () => {
    const rule = source.match(/\.pf-has-new \.pf-lowprio \{ display: none; \}/)
    expect(rule).not.toBeNull()
    const before = source.slice(0, rule.index)
    expect(before.lastIndexOf('@media')).toBeLessThan(before.lastIndexOf('}\n'))
  })
})
