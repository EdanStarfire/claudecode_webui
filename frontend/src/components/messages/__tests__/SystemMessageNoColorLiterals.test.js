import { describe, it, expect } from 'vitest'
import src from '../SystemMessage.vue?raw'

// System rows take every colour from theme variables so all four themes and a live theme switch work.
describe('SystemMessage.vue colours', () => {
  it('contains no hex / rgb() / hsl() colour literals', () => {
    const stripped = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/<!--[\s\S]*?-->/g, '').replace(/\s\/\/.*$/gm, '')
    expect(stripped.match(/#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(/g) || []).toEqual([])
  })
})
