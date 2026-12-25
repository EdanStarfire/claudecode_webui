import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fireEvent, render } from '@testing-library/vue'
import PortfolioAnsweredQuestions from '../PortfolioAnsweredQuestions.vue'
import { buildAnsweredView } from '@/utils/portfolioAnswered'

const Q = [{ question: 'Pick?', header: 'Pick', multi_select: true, options: [{ label: 'X', description: 'ex' }, { label: 'Y' }, { label: 'Z' }] }]
const mount = (over) => render(PortfolioAnsweredQuestions, { props: { view: buildAnsweredView({ questions: Q, outcome: 'answered', ...over }) } })

describe('PortfolioAnsweredQuestions', () => {
  it('renders only the selected options, each with a glyph and hidden "Selected" text', () => {
    const { container } = mount({ answers: { 'Pick?': 'X, Z' } })
    const opts = [...container.querySelectorAll('[data-testid="turn-answered-option"]')]
    expect(opts.map((o) => o.querySelector('b').textContent)).toEqual(['X', 'Z'])
    expect(opts[0].textContent).toContain('☑')
    expect(opts[0].textContent).toContain('(Selected)')
    expect(container.querySelectorAll('li')).toHaveLength(2)
    expect(container.querySelector('ul').getAttribute('role')).toBe('list')
    expect(container.textContent).toContain('ex') // description of a selected option
  })
  it('own words and note render verbatim as text; long ones collapse with Show more', async () => {
    const long = 'w'.repeat(700)
    const { container } = mount({ answers: { 'Pick?': `<b>x</b>, ${long}` }, annotations: { 'Pick?': { notes: '<script>alert(1)</script>' } } })
    expect(container.querySelector('b + .pf-aq-text, [data-testid="turn-answered-own"] .pf-aq-text').textContent.endsWith('…')).toBe(true)
    expect(container.querySelector('script')).toBe(null)
    expect(container.querySelector('[data-testid="turn-answered-note"]').textContent).toContain('<script>alert(1)</script>')
    const btn = container.querySelector('.pf-aq-more')
    expect(btn.getAttribute('aria-expanded')).toBe('false')
    await fireEvent.click(btn)
    expect(btn.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('[data-testid="turn-answered-own"]').textContent).toContain(long)
  })
  it('skipped, denied and unrecorded states', () => {
    expect(mount({ answers: {} }).container.querySelector('[data-testid="turn-answered-skipped"]').textContent).toBe('Not answered')
    const d = mount({ outcome: 'denied', reason: 'User denied permission' }).container
    expect(d.querySelector('[data-testid="turn-answered-heading"]').textContent).toBe('Not answered')
    expect(d.querySelector('[data-testid="turn-answered-reason"]').textContent).toContain('User denied permission')
    const u = mount({ outcome: 'unknown', resultText: 'raw result' }).container
    expect(u.querySelector('[data-testid="turn-answered-unrecorded"]')).not.toBe(null)
    expect(u.textContent).toContain('raw result')
  })
  it('never uses v-html', () => {
    expect(readFileSync(`${process.cwd()}/src/components/portfolio/PortfolioAnsweredQuestions.vue`, 'utf8')).not.toMatch(/v-html|innerHTML/)
  })
})
