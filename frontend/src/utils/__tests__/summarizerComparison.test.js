import { describe, it, expect } from 'vitest'
import { formatCost, formatDuration, formatShare, reasonLabel, statusLabel, turnRoute } from '../summarizerComparison'

describe('summarizerComparison helpers (issue #2724)', () => {
  it('formats time, cost and share, with a dash for unknown values', () => {
    expect(formatDuration(2.34)).toBe('2.3 s')
    expect(formatDuration(45.2)).toBe('45 s')
    expect(formatDuration(125)).toBe('2 min 5 s')
    expect(formatDuration(null)).toBe('–')
    expect(formatCost(0.0021)).toBe('$0.0021')
    expect(formatCost(1.5)).toBe('$1.50')
    expect(formatCost(0)).toBe('$0')
    expect(formatCost(null)).toBe('–')
    expect(formatShare(0.5)).toBe('50 %')
    expect(formatShare(null)).toBe('–')
  })

  it('names every reason the dispatcher writes', () => {
    for (const r of ['timeout', 'summarizer_error', 'summarizer_stopped', 'invalid_output', 'submit_failed', 'no_summarizer', 'daily_limit', 'input_unavailable']) {
      expect(reasonLabel(r)).not.toContain('_')
    }
    expect(reasonLabel('something_new')).toBe('something new')
    expect(statusLabel('skipped')).toBe('Skipped')
  })

  it('links to the turn panel only when the server says the turn is in the current run', () => {
    expect(turnRoute({ link: true, session_id: 's1', turn: 4 })).toEqual({ path: '/portfolio', query: { panel: 's1', turn: '4' } })
    expect(turnRoute({ link: false, session_id: 's1', turn: 4 })).toBeNull()
    expect(turnRoute(null)).toBeNull()
  })
})
