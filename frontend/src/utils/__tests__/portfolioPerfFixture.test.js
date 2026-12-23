import { describe, it, expect } from 'vitest'
import {
  CASE_A, CASE_B, DAY_S, buildFleet, fleetDigest, limitsFor, sessionRows, stintSessions, stintsResponse, totalStints,
} from '../../../tests/e2e/helpers/portfolioPerfFixture.ts'

// Issue #2487 (P14, PR-2): self-check of the perf harness fixture (no browser).
const NOW = 1_800_000_000

describe('portfolio perf fixture', () => {
  it('is deterministic: same seed and clock give the same digest, another seed differs', () => {
    const a = buildFleet({ ...CASE_A, sessions: 50 }, NOW)
    expect(fleetDigest(buildFleet({ ...CASE_A, sessions: 50 }, NOW))).toBe(fleetDigest(a))
    expect(fleetDigest(buildFleet({ ...CASE_A, sessions: 50, seed: 2 }, NOW))).not.toBe(fleetDigest(a))
  })

  it('has the documented sizes', () => {
    const a = buildFleet(CASE_A, NOW)
    const b = buildFleet(CASE_B, NOW)
    expect(a.sessions).toHaveLength(500)
    expect(totalStints(a)).toBe(500 * 40)
    expect(b.sessions).toHaveLength(2000)
    expect(totalStints(b)).toBe(2000 * 20)
    expect(sessionRows(a, 'p')).toHaveLength(500)
  })

  it('lays stints inside the 90 day window, newest first, with open stints only on processing sessions', () => {
    const a = buildFleet(CASE_A, NOW)
    for (const s of a.sessions) {
      for (const x of s.stints) {
        expect(x.start).toBeLessThanOrEqual(NOW)
        expect(x.start).toBeGreaterThan(NOW - 91 * DAY_S)
      }
      const open = s.stints.filter((x) => x.end === null)
      expect(open.length).toBe(s.is_processing ? 1 : 0)
    }
    const inTwoWeeks = a.sessions[1].stints.filter((x) => x.start >= NOW - 14 * DAY_S).length
    expect(inTwoWeeks).toBeGreaterThan(10)
  })

  it('filters stints to the requested window like the endpoint', () => {
    const a = buildFleet({ ...CASE_A, sessions: 20 }, NOW)
    const since = NOW - 7 * DAY_S
    const rows = stintSessions(a, 'p', since, NOW)
    expect(rows).toHaveLength(20)
    for (const r of rows) for (const x of r.stints) expect((x.end ?? NOW) >= since && x.start <= NOW).toBe(true)
    const wide = stintSessions(a, 'p', NOW - 90 * DAY_S, NOW)
    expect(wide.reduce((n, r) => n + r.stints.length, 0)).toBeGreaterThan(rows.reduce((n, r) => n + r.stints.length, 0))
    expect(stintSessions(a, 'p', NOW + 10, NOW + 20).every((r) => r.stints.length === 0)).toBe(true)
  })

  it('serves case B past the server session cap and case A within it', () => {
    expect(limitsFor(buildFleet(CASE_A, NOW)).max_sessions).toBe(1000)
    expect(limitsFor(buildFleet(CASE_B, NOW)).max_sessions).toBeGreaterThan(1000)
    const r = stintsResponse(buildFleet({ ...CASE_A, sessions: 3 }, NOW), 'p', NOW - DAY_S, NOW, [], NOW + 5)
    expect(r.server_time).toBe(NOW + 5)
    expect(r.sessions).toHaveLength(3)
  })
})
