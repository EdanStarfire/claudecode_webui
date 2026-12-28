import { describe, it, expect, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { createRouter, createMemoryHistory } from 'vue-router'
import SchedulesPanel from '../SchedulesPanel.vue'
import { useScheduleStore } from '@/stores/schedule'
import { useSessionStore } from '@/stores/session'

// Issue #2616: the list shows which schedules mark the session unread (only the ones that do)
function mountPanel(schedules) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const sessions = useSessionStore()
  sessions.sessions.set('s1', { session_id: 's1', project_id: 'p1', name: 'One' })
  sessions.currentSessionId = 's1'
  const store = useScheduleStore()
  store.loadSchedules = vi.fn()
  store.schedulesByLegion.set('p1', schedules)
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<div />' } }] })
  return mount(SchedulesPanel, { props: { expanded: true }, global: { plugins: [pinia, router] }, attachTo: document.body })
}
const base = { legion_id: 'p1', minion_id: 's1', cron_expression: '0 * * * *', status: 'active', fire_count: 0, repeat_count: null }

describe('schedule list unread chip (issue #2616)', () => {
  it('shows the chip only for schedules that mark the session unread', () => {
    const w = mountPanel([
      { ...base, schedule_id: 'a', name: 'Quiet', mark_unread: false },
      { ...base, schedule_id: 'b', name: 'Loud', mark_unread: true },
      { ...base, schedule_id: 'c', name: 'Legacy' }, // saved before the setting: off
    ])
    const rows = [...w.element.querySelectorAll('.row-content')]
    const chipOf = (name) => rows.find((r) => r.textContent.includes(name))?.querySelector('[data-testid=schedule-unread-chip]')
    expect(chipOf('Quiet')).toBe(null)
    expect(chipOf('Legacy')).toBe(null)
    expect(chipOf('Loud')?.textContent).toBe('unread')
    w.unmount()
  })
})
