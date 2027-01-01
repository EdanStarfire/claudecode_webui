import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/vue'
import { createPinia, setActivePinia } from 'pinia'
import OptionListWidget from '../OptionListWidget.vue'
import ReachPickerWidget from '../ReachPickerWidget.vue'
import { FIELD_SCHEMAS } from '../fieldSchemas.js'
import { useSessionStore } from '@/stores/session'
import { useProjectStore } from '@/stores/project'
import { useGlobalGroupsStore } from '@/stores/globalGroups'

const reachField = FIELD_SCHEMAS.reach.find((f) => f.key === 'reach')
const byField = FIELD_SCHEMAS.reach.find((f) => f.key === 'reachable_by')

describe('Reach field schemas (issue #2745)', () => {
  it('Reach has the five options, each with one line of explanation', () => {
    expect(reachField.options.map((o) => o.value)).toEqual(
      ['project_tree', 'project', 'global_tree', 'global', 'selected'])
    for (const o of [...reachField.options, ...byField.options]) {
      expect(o.description.length).toBeGreaterThan(10)
      expect(o.description).not.toContain('\n')
    }
  })

  it('the prompt-injection warning sits next to Reach and Global tree says it equals Project tree for now', () => {
    expect(reachField.description).toContain('Prompt injection')
    expect(reachField.description).toContain('tickets, mail or web pages')
    const gt = reachField.options.find((o) => o.value === 'global_tree')
    expect(gt.description).toContain('Equals Project tree for now')
  })

  it('Reachable by has the four options and Include siblings shows only for tree options', () => {
    expect(byField.options.map((o) => o.value)).toEqual(['anyone', 'own_tree', 'own_project_tree', 'nobody'])
    const reachSiblings = FIELD_SCHEMAS.reach.find((f) => f.key === 'reach_include_siblings')
    expect(reachSiblings.showWhen({})).toBe(true)
    expect(reachSiblings.showWhen({ reach: 'selected' })).toBe(true)
    expect(reachSiblings.showWhen({ reach: 'global_tree' })).toBe(true)
    expect(reachSiblings.showWhen({ reach: 'project' })).toBe(false)
    expect(reachSiblings.showWhen({ reach: 'global' })).toBe(false)
    const bySiblings = FIELD_SCHEMAS.reach.find((f) => f.key === 'reachable_by_include_siblings')
    expect(bySiblings.showWhen({ reachable_by: 'nobody' })).toBe(false)
    expect(bySiblings.showWhen({ reachable_by: 'own_tree' })).toBe(true)
    const picker = FIELD_SCHEMAS.reach.find((f) => f.key === 'reach_selected')
    expect(picker.showWhen({ reach: 'selected' })).toBe(true)
    expect(picker.showWhen({})).toBe(false)
  })
})

describe('OptionListWidget', () => {
  const props = (value) => ({ value, options: reachField.options, defaultValue: 'project_tree', label: 'Reach' })

  it('shows the default dashed when nothing is set and emits the chosen option', async () => {
    const { emitted } = render(OptionListWidget, { props: props(null) })
    expect(screen.getByTestId('option-project_tree').checked).toBe(true)
    await fireEvent.click(screen.getByTestId('option-global'))
    expect(emitted()['update:value'].at(-1)).toEqual(['global'])
  })

  it('is a radio group reachable by keyboard and shows a line per option', () => {
    render(OptionListWidget, { props: props('selected') })
    expect(screen.getByRole('radiogroup')).toBeTruthy()
    expect(screen.getAllByRole('radio')).toHaveLength(5)
    expect(screen.getByTestId('option-selected').checked).toBe(true)
    expect(screen.getByText(/Project tree, plus the agents, projects and global groups you choose/)).toBeTruthy()
  })
})

describe('ReachPickerWidget', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    const projects = useProjectStore()
    projects.projects.set('p1', { project_id: 'p1', name: 'Ops', order: 0 })
    projects.projects.set('p2', { project_id: 'p2', name: 'Alerts', order: 1 })
    const sessions = useSessionStore()
    sessions.sessions.set('s1', { session_id: 's1', name: 'Triage', slug: 'triage', project_id: 'p1' })
    sessions.sessions.set('s2', { session_id: 's2', name: 'Overseer', slug: 'overseer', project_id: 'p2' })
    sessions.sessions.set('s3', { session_id: 's3', name: 'Temp', slug: 'temp', project_id: 'p2', is_ephemeral: true })
    useGlobalGroupsStore().setGroups([{ group_id: 'g1', name: 'Security' }])
  })

  it('offers sessions by project (never ephemeral ones), projects and global groups', () => {
    render(ReachPickerWidget, { props: { value: null } })
    const sessionSelect = screen.getByTestId('add-sessions')
    expect([...sessionSelect.options].map((o) => o.textContent)).toEqual(['Add a session…', 'Triage', 'Overseer'])
    expect([...screen.getByTestId('add-projects').options].map((o) => o.textContent)).toContain('Alerts')
    expect([...screen.getByTestId('add-global_groups').options].map((o) => o.textContent)).toContain('Security')
  })

  it('adds and removes entries and shows sessions by address', async () => {
    const { emitted, rerender } = render(ReachPickerWidget, { props: { value: null } })
    await fireEvent.update(screen.getByTestId('add-sessions'), 's2')
    expect(emitted()['update:value'].at(-1)).toEqual([{ sessions: ['s2'], projects: [], global_groups: [] }])
    await rerender({ value: { sessions: ['s2'], projects: ['p1'], global_groups: [] } })
    expect(screen.getByText('alerts/overseer')).toBeTruthy()
    await fireEvent.click(screen.getByTestId('remove-sessions-s2'))
    expect(emitted()['update:value'].at(-1)).toEqual([{ sessions: [], projects: ['p1'], global_groups: [] }])
    await rerender({ value: { sessions: [], projects: ['p1'], global_groups: [] } })
    await fireEvent.click(screen.getByTestId('remove-projects-p1'))
    expect(emitted()['update:value'].at(-1)).toEqual([null])
  })

  it('keeps a deleted entry visible, flagged as ignored, until it is removed', async () => {
    const { emitted } = render(ReachPickerWidget, {
      props: { value: { sessions: ['gone'], projects: ['gone-p'], global_groups: [] } },
    })
    expect(screen.getAllByText('deleted, ignored')).toHaveLength(2)
    await fireEvent.click(screen.getByTestId('remove-sessions-gone'))
    expect(emitted()['update:value'].at(-1)).toEqual([{ sessions: [], projects: ['gone-p'], global_groups: [] }])
  })
})
