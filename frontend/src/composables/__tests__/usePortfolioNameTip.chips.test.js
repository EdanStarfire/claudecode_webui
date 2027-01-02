import { describe, it, expect } from 'vitest'
import { isNameTruncated } from '../usePortfolioNameTip'

const chip = (textDisplay, extra = '') => {
  document.body.innerHTML = `<button data-tip-icon ${extra}><span class="pf-chip-icon">↑</span><span class="pf-chip-text" style="display:${textDisplay}">Parent: ops/triage</span></button>`
  return document.querySelector('button')
}

describe('icon-only chips of the Portfolio name cell (issue #2746)', () => {
  it('a chip whose text is hidden always has a tip, a chip showing its full text has none', () => {
    expect(isNameTruncated(chip('none'))).toBe(true)
    expect(isNameTruncated(chip('inline'))).toBe(false)
  })

  it('the children chip always has a tip (it carries the names)', () => {
    expect(isNameTruncated(chip('inline', 'data-tip-always'))).toBe(true)
  })
})
