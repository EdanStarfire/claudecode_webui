import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/vue'
import PortfolioTurnHeader from '@/components/portfolio/PortfolioTurnHeader.vue'
import { displayStatus } from '@/utils/portfolioStatus'

const turn = { number: 3, status: 'done', started_at: 1, ended_at: 2 }
const mount = (session, extra = {}) => render(PortfolioTurnHeader, { props: { name: 'docs', turn, latest: 3, titleId: 't', headlineId: 'h', fallbackStatus: displayStatus(session), ...extra } })
const head = () => screen.getByTestId('turn-header')

describe('turn panel header accent (issue #2682)', () => {
  it.each([
    [{ state: 'active', is_processing: true }, 'working', 'Working'],
    [{ state: 'paused' }, 'waiting', 'Waiting on you'],
    [{ state: 'error' }, 'error', 'Error'],
    [{ state: 'active' }, 'idle', 'Idle'],
    [{ state: 'terminated' }, 'off', 'Off'],
  ])('%j -> %s', (session, accent, label) => {
    mount(session)
    expect(head().dataset.sessionState).toBe(accent)
    expect(head().classList.contains(`pf-hs-${accent}`)).toBe(true)
    expect(head().getAttribute('title')).toBe(`Session state: ${label}`)
    expect(screen.getByTestId('turn-session-state').textContent).toBe(`Session state: ${label}`)
  })
  it('an archived run is gray; the viewed turn does not change the colour but keeps its text label', () => {
    mount({ state: 'active', is_processing: true }, { archived: true, turn: { ...turn, status: 'interrupted' } })
    expect(head().dataset.sessionState).toBe('archived')
    expect(head().getAttribute('title')).toBe('Archived run')
  })
  it('an older done turn of a running session stays running', () => {
    mount({ state: 'active', is_processing: true }, { turn: { ...turn, number: 1 }, latest: 3 })
    expect(head().dataset.sessionState).toBe('working')
  })
})
