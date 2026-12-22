import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ACT_W_DEFAULT, NAME_W_DEFAULT, clampNameWidth, nameWidthBounds, parseStoredWidth } from '@/utils/portfolioColumns'

// Issue #2470: Session column width helpers.
describe('parseStoredWidth', () => {
  it.each([['320', 320], ['100', 100], ['800', 800], [' 250 ', 250]])('accepts %j', (raw, n) => {
    expect(parseStoredWidth(raw)).toBe(n)
  })
  it.each([['abc'], ['-5'], ['99999'], ['1e3'], [''], ['99'], ['801'], ['3.5'], [null], [undefined], [320]])('ignores %j', (raw) => {
    expect(parseStoredWidth(raw)).toBeNull()
  })
})

describe('bounds and clamp', () => {
  it('desktop: min 140, max leaves a 360 px track and never exceeds 640 (but never below the default)', () => {
    expect(nameWidthBounds({ gridW: 1440, actW: 124 })).toEqual({ min: 140, max: 640, def: 320 })
    expect(nameWidthBounds({ gridW: 900, actW: 124 }).max).toBe(416)
    expect(nameWidthBounds({ gridW: 700, actW: 124 }).max).toBe(320)
    expect(clampNameWidth(50, { gridW: 1440 })).toBe(140)
    expect(clampNameWidth(9000, { gridW: 1440 })).toBe(640)
    expect(clampNameWidth(300.4, { gridW: 1440 })).toBe(300)
  })
  it('phone: min 120, max keeps >= 48 px of visible track', () => {
    expect(nameWidthBounds({ phone: true, gridW: 360, actW: 100 })).toEqual({ min: 120, max: 212, def: 168 })
    expect(nameWidthBounds({ phone: true, gridW: 320, actW: 100 }).max).toBe(172)
    expect(nameWidthBounds({ phone: true, gridW: 200, actW: 100 }).max).toBe(168)
  })
  it('select mode raises the minimum so checkbox, caret, dot and menu fit', () => {
    expect(nameWidthBounds({ phone: true, gridW: 360, actW: 100, selectMode: true }).min).toBe(140)
    expect(clampNameWidth(100, { phone: true, gridW: 360, selectMode: true })).toBe(140)
  })
  it('without a measured grid it stays inside the defaults', () => {
    expect(nameWidthBounds({ phone: true }).max).toBe(168)
  })
  it('a non-finite value clamps to the default', () => {
    expect(clampNameWidth(NaN, { gridW: 1440 })).toBe(320)
  })
})

describe('defaults agree with the CSS in PortfolioRows.vue', () => {
  it('declares the same numbers', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url))
    const css = readFileSync(path.resolve(dir, '../../components/portfolio/PortfolioRows.vue'), 'utf8')
    const base = css.match(/\.pf-grid \{\s*--pf-name-w: (\d+)px;\s*--pf-act-w: (\d+)px;/)
    const phone = css.match(/max-width: 767\.98px\) \{\s*\.pf-grid \{ --pf-name-w: (\d+)px; --pf-act-w: (\d+)px;/)
    expect([Number(base[1]), Number(base[2])]).toEqual([NAME_W_DEFAULT.desktop, ACT_W_DEFAULT.desktop])
    expect([Number(phone[1]), Number(phone[2])]).toEqual([NAME_W_DEFAULT.phone, ACT_W_DEFAULT.phone])
  })
})
