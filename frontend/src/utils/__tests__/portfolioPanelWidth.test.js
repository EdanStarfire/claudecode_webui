import { describe, it, expect } from 'vitest'
import { clampPanelWidth, panelWidthBounds, parseStoredFraction, toFraction } from '@/utils/portfolioPanelWidth'

// Issue #2535: pure width rules of the turn panel.
describe('panelWidthBounds', () => {
  it('is about 1/3 to 2/3 of the viewport', () => {
    expect(panelWidthBounds(1920)).toEqual({ min: 640, max: 1280, def: 760 })
    expect(panelWidthBounds(1440)).toEqual({ min: 480, max: 960, def: 760 })
  })
  it('keeps the pixel floor and never lets max drop below min', () => {
    expect(panelWidthBounds(1000)).toEqual({ min: 420, max: 667, def: 667 })
    expect(panelWidthBounds(601)).toEqual({ min: 420, max: 420, def: 420 })
  })
  it('clamps the default into the bounds (ultrawide rises to 1/3, a small laptop stays within 2/3)', () => {
    expect(panelWidthBounds(3440).def).toBe(1147)
    expect(panelWidthBounds(1100).def).toBe(733)
  })
  it('falls back to a sane viewport for junk input', () => {
    expect(panelWidthBounds(NaN)).toEqual(panelWidthBounds(1280))
  })
})

describe('clampPanelWidth', () => {
  it('clamps both ends and rounds', () => {
    expect(clampPanelWidth(100, 1440)).toBe(480)
    expect(clampPanelWidth(5000, 1440)).toBe(960)
    expect(clampPanelWidth(700.4, 1440)).toBe(700)
  })
  it('uses the default for a non-finite value', () => {
    expect(clampPanelWidth(NaN, 1440)).toBe(760)
    expect(clampPanelWidth(undefined, 1440)).toBe(760)
  })
})

describe('parseStoredFraction', () => {
  it('accepts a fraction in range', () => {
    expect(parseStoredFraction('0.5')).toBe(0.5)
    expect(parseStoredFraction('.4167')).toBe(0.4167)
    expect(parseStoredFraction(' 0.6667 ')).toBe(0.6667)
  })
  it.each([null, undefined, '', 'abc', '760', '0.05', '0.95', '1', '-0.5', '0.5px', '1e-1', 42, '0.1234567'])('rejects %s', (v) => {
    expect(parseStoredFraction(v)).toBe(null)
  })
  it('round-trips a pixel width through a fraction', () => {
    expect(Math.round(toFraction(800, 1440) * 1440)).toBe(800)
    expect(Math.round(toFraction(641, 1920) * 1920)).toBe(641)
  })
})

describe('reserve (issue #2538, split view)', () => {
  it('caps the maximum so the timeline keeps its room, never below the minimum', () => {
    expect(panelWidthBounds(1400, 640)).toEqual({ min: 467, max: 760, def: 760 })
    expect(panelWidthBounds(1100, 640)).toEqual({ min: 420, max: 460, def: 460 })
    expect(panelWidthBounds(1920, 640).max).toBe(1280)
    expect(panelWidthBounds(1000, 640).max).toBe(420)
    expect(clampPanelWidth(5000, 1400, 640)).toBe(760)
  })
})
