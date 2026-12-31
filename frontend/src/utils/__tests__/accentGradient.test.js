import { describe, it, expect } from 'vitest'
import { accentGradient, BLEND_STEPS } from '@/utils/accentGradient'

const TOK = { working: 'processing', waiting: 'paused', error: 'error' }

describe('accentGradient (issue #2682)', () => {
  it('is a solid gradient of the stopped token when no state is present', () => {
    expect(accentGradient([])).toContain('--pf-st-stopped')
    expect(accentGradient([])).not.toContain('color-mix')
  })
  it('a single state is one solid colour', () => {
    const g = accentGradient(['error'])
    expect(g).toContain('--pf-st-error')
    expect(g).not.toContain('--pf-st-paused')
  })
  it.each([[['working', 'waiting']], [['working', 'error']], [['waiting', 'error']], [['working', 'waiting', 'error']]])('%j: every blend stop mixes only two neighbouring tokens, in oklab', (list) => {
    const g = accentGradient(list)
    expect(g).toContain('in oklab')
    const mixes = g.match(/color-mix\(in oklab, var\(--pf-st-[a-z]+\) [\d.]+%, var\(--pf-st-[a-z]+\)\)/g) || []
    expect(mixes.length).toBe((list.length - 1) * (BLEND_STEPS - 1))
    // no token outside the list appears anywhere
    const used = new Set(g.match(/--pf-st-[a-z]+/g))
    expect(used).toEqual(new Set(list.map((b) => `--pf-st-${TOK[b]}`)))
    // each mix is between consecutive list members
    for (const m of mixes) {
      const [to, from] = m.match(/--pf-st-[a-z]+/g)
      const i = list.findIndex((b) => `--pf-st-${TOK[b]}` === from)
      expect(`--pf-st-${TOK[list[i + 1]]}`).toBe(to)
    }
  })
  it('stops are increasing and the blend is wide (>= 20% of the bar for two states) and eased', () => {
    const g = accentGradient(['working', 'waiting'])
    const pos = [...g.matchAll(/(?:var\(--pf-st-[a-z]+\)|color-mix\([^()]*(?:\([^()]*\)[^()]*)*\)) ([\d.]+)%(?:,|\))/g)].map((m) => Number(m[1]))
    expect([...pos].sort((a, b) => a - b)).toEqual(pos)
    const mid = pos.slice(2, 2 + BLEND_STEPS - 1)
    expect(mid[mid.length - 1] - mid[0]).toBeGreaterThan(20)
    const pcts = [...g.matchAll(/color-mix\(in oklab, var\(--pf-st-[a-z]+\) ([\d.]+)%/g)].map((m) => Number(m[1]))
    expect(pcts[0]).toBeLessThan(5) // cubic ease-in: starts slowly
    expect(pcts[pcts.length - 1]).toBeGreaterThan(95)
  })
})
