import { describe, it, expect } from 'vitest'
import { activityMs, formatDuration, groupSummary, sessionLabel } from '@/utils/portfolioLabels'

const M = 60000, H = 60 * M, D = 24 * H
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0)

describe('formatDuration', () => {
  it.each([
    [0, '1m'], [30000, '1m'], [-5 * M, '1m'], [NaN, '1m'], [undefined, '1m'],
    [M, '1m'], [59.9 * M, '59m'], [59 * M, '59m'], [60 * M, '1h'], [23 * H, '23h'],
    [23.99 * H, '23h'], [24 * H, '1d'], [49 * H, '2d'], [400 * D, '400d'],
  ])('%s -> %s', (ms, out) => expect(formatDuration(ms)).toBe(out))
})

describe('sessionLabel precedence', () => {
  const L = (o) => sessionLabel({ nowMs: NOW, ...o })
  it('starting / processing have no age and are bold', () => {
    expect(L({ status: 'starting', unread: true })).toEqual({ text: 'starting…', bold: true })
    expect(L({ status: 'processing', unread: true, sinceMs: NOW - H })).toEqual({ text: 'processing', bold: true })
  })
  it('paused and error beat unread', () => {
    expect(L({ status: 'paused', unread: true, sinceMs: NOW - 3 * H })).toEqual({ text: 'paused · 3h', bold: true })
    expect(L({ status: 'error', unread: true, sinceMs: NOW - 2 * D })).toEqual({ text: 'error · 2d', bold: true })
  })
  it('unread beats stopped, quiet and idle', () => {
    expect(L({ status: 'idle', unread: true, sinceMs: NOW - 12 * M, quietSinceMs: NOW - 9 * D }).text).toBe('unread · 12m')
    expect(L({ status: 'stopped', unread: true, sinceMs: NOW - H }).text).toBe('unread · 1h')
  })
  it('stopped is not quiet and not bold', () => {
    expect(L({ status: 'stopped', sinceMs: NOW - 30 * D, quietSinceMs: NOW - 30 * D })).toEqual({ text: 'stopped · 30d', bold: false })
  })
  it('quiet at exactly 5 days, not at 4d23h', () => {
    expect(L({ status: 'idle', quietSinceMs: NOW - (5 * D - M) })).toEqual({ text: '4d ago', bold: false })
    expect(L({ status: 'idle', quietSinceMs: NOW - 5 * D })).toEqual({ text: 'quiet 5d', bold: true })
  })
  it('idle shows "{d} ago"', () => {
    expect(L({ status: 'idle', quietSinceMs: NOW - 2 * H }).text).toBe('2h ago')
  })
  it('missing timestamps never produce NaN', () => {
    expect(L({ status: 'paused' }).text).toBe('paused')
    expect(L({ status: 'error', sinceMs: NaN }).text).toBe('error')
    expect(L({ status: 'stopped' }).text).toBe('stopped')
    expect(L({ status: 'idle' }).text).toBe('—')
    expect(L({ status: 'idle', unread: true }).text).toBe('unread')
  })
  it('future timestamps clamp to 1m', () => {
    expect(L({ status: 'paused', sinceMs: NOW + D }).text).toBe('paused · 1m')
  })
})

describe('groupSummary', () => {
  it('counts attention states and reports the newest activity', () => {
    const s = groupSummary([
      { status: 'error', activityMs: NOW - H }, { status: 'paused' }, { status: 'paused' },
      { status: 'processing', activityMs: NOW - 5 * M }, { status: 'idle', activityMs: NOW - D },
    ], NOW)
    expect(s).toMatchObject({ error: 1, paused: 2, processing: 1, recent: '5m ago' })
  })
  it('empty or no timestamps -> em dash', () => {
    expect(groupSummary([], NOW).recent).toBe('—')
    expect(groupSummary([{ status: 'idle' }], NOW).recent).toBe('—')
  })
})

describe('activityMs', () => {
  it('uses the newest of the three, else created_at, else null', () => {
    expect(activityMs({ last_activity_at: '2026-12-01T00:00:00Z', latest_message_time: '2026-12-05T00:00:00Z' }))
      .toBe(Date.parse('2026-12-05T00:00:00Z'))
    expect(activityMs({ created_at: '2026-11-01T00:00:00Z' })).toBe(Date.parse('2026-11-01T00:00:00Z'))
    expect(activityMs({})).toBeNull()
    expect(activityMs(null)).toBeNull()
    expect(activityMs({ last_activity_at: 'garbage' })).toBeNull()
  })
})
