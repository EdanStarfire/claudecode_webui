import { describe, it, expect } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/vue'
import FhChart from '../FhChart.vue'
import { ACTIVITY_SERIES } from '@/utils/followupHistory'

const days = [
  { date: '2026-12-28', turn_started: 3, followup_response: 1 },
  { date: '2026-12-29', turn_started: 0, followup_response: 2 },
  { date: '2026-12-30', turn_started: 1, followup_response: 0 },
]
const mount = () => render(FhChart, { props: { title: 'Your activity per day', days, series: ACTIVITY_SERIES } })

describe('FhChart', () => {
  it('has a legend with both series and their totals', () => {
    mount()
    const legend = screen.getByTestId('fh-legend')
    expect(legend.textContent).toMatch(/Turns you started: 4/)
    expect(legend.textContent).toMatch(/Follow-up responses: 3/)
  })
  it('names every day with its values and has one tab stop', () => {
    mount()
    const group = screen.getByTestId('fh-day-2026-12-28')
    expect(group.getAttribute('aria-label')).toMatch(/Dec 28: 3 turns started, 1 follow-up responses/)
    expect(document.querySelectorAll('.fh-day[tabindex="0"]').length).toBe(1)
  })
  it('shows the values of a day on hover and on keyboard focus', async () => {
    mount()
    await fireEvent.pointerEnter(screen.getByTestId('fh-day-2026-12-29'))
    expect(screen.getByTestId('fh-readout').textContent).toMatch(/Dec 29: 0 turns started, 2 follow-up responses/)
    await fireEvent.pointerLeave(screen.getByTestId('fh-day-2026-12-29'))
    await fireEvent.focus(screen.getByTestId('fh-day-2026-12-30'))
    expect(screen.getByTestId('fh-readout').textContent).toMatch(/Dec 30: 1 turns started/)
  })
  it('the second series is drawn hollow, so meaning is not colour alone', () => {
    mount()
    expect(document.querySelectorAll('.fh-bar[data-shape="hollow"]').length).toBe(3)
    expect(document.querySelectorAll('.fh-bar[data-shape="solid"]').length).toBe(3)
  })
  it('steps through the days with the buttons and offers a table', async () => {
    mount()
    await fireEvent.click(screen.getByTestId('fh-chart-next'))
    expect(screen.getByTestId('fh-readout').textContent).toMatch(/Dec 28/)
    await fireEvent.click(screen.getByTestId('fh-chart-next'))
    expect(screen.getByTestId('fh-readout').textContent).toMatch(/Dec 29/)
    expect(screen.getAllByRole('row', { hidden: true }).length).toBe(4)
  })
})
