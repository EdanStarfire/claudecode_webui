import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/vue'
import ReachPanel from '../ReachPanel.vue'
import { api } from '@/utils/api'

const summary = (over = {}) => ({
  can_message: [
    { session_id: 'a', name: 'Helper', address: 'ops/helper', project_name: 'Ops', other_project: false },
    { session_id: 'b', name: 'Overseer', address: 'alerts/overseer', project_name: 'Alerts', other_project: true },
  ],
  messaged_by: [],
  limited_by_creator: false,
  ...over,
})

describe('ReachPanel', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('lists who the session can message (address for other projects) and who can message it', async () => {
    vi.spyOn(api, 'get').mockResolvedValue(summary())
    render(ReachPanel, { props: { sessionId: 's1' } })
    await waitFor(() => expect(screen.getByTestId('reach-can-message')).toBeTruthy())
    const can = screen.getByTestId('reach-can-message').textContent
    expect(can).toContain('Can message (2)')
    expect(can).toContain('Helper')
    expect(can).toContain('alerts/overseer')
    expect(screen.getByTestId('reach-messaged-by').textContent).toContain('Can be messaged by (0)')
    expect(screen.queryByTestId('reach-limit-note')).toBeNull()
  })

  it('shows the creator limit and lets the owner lift it', async () => {
    const get = vi.spyOn(api, 'get')
      .mockResolvedValueOnce(summary({ limited_by_creator: true }))
      .mockResolvedValue(summary())
    const del = vi.spyOn(api, 'delete').mockResolvedValue({ success: true })
    render(ReachPanel, { props: { sessionId: 's1' } })
    await waitFor(() => expect(screen.getByTestId('reach-limit-note')).toBeTruthy())
    await fireEvent.click(screen.getByTestId('reach-lift-limit'))
    await waitFor(() => expect(del).toHaveBeenCalledWith('/api/sessions/s1/reach/limit'))
    await waitFor(() => expect(screen.queryByTestId('reach-limit-note')).toBeNull())
    expect(get).toHaveBeenCalledTimes(2)
  })

  it('says so when the list cannot be loaded', async () => {
    vi.spyOn(api, 'get').mockRejectedValue(new Error('x'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    render(ReachPanel, { props: { sessionId: 's1' } })
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('could not be loaded'))
  })
})
