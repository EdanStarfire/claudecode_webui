import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/vue'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import PortfolioHistoryRebuild from '../PortfolioHistoryRebuild.vue'

const r = (rebuild) => render(PortfolioHistoryRebuild, { props: { rebuild } })

describe('PortfolioHistoryRebuild', () => {
  it('shows nothing when idle or absent', () => {
    expect(r(null).queryByTestId('portfolio-history-rebuild')).toBeNull()
    expect(r({ state: 'idle', done: 3, total: 3 }).queryByTestId('portfolio-history-rebuild')).toBeNull()
  })
  it('shows counts while running, with status semantics', () => {
    const el = r({ state: 'running', done: 3, total: 12, unrebuildable: 0 }).getByTestId('portfolio-history-rebuild')
    expect(el.textContent.trim()).toBe('Rebuilding history… 3 of 12')
    expect(el.getAttribute('role')).toBe('status')
    expect(el.getAttribute('aria-live')).toBe('polite')
  })
  it('shows a finishing state and the unrebuildable count in the title', () => {
    const el = r({ state: 'running', done: 12, total: 12, unrebuildable: 2 }).getByTestId('portfolio-history-rebuild')
    expect(el.textContent.trim()).toBe('Rebuilding history… finishing')
    expect(el.getAttribute('title')).toBe('2 sessions could not be rebuilt')
  })
  it('handles an unknown total and singular wording', () => {
    const el = r({ state: 'running', done: 0, total: 0, unrebuildable: 1 }).getByTestId('portfolio-history-rebuild')
    expect(el.textContent.trim()).toBe('Rebuilding history…')
    expect(el.getAttribute('title')).toBe('1 session could not be rebuilt')
  })
  it('disables the spinner under prefers-reduced-motion', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/components/portfolio/PortfolioHistoryRebuild.vue'), 'utf8')
    expect(src).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*animation: none/)
  })
})
