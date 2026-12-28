import { describe, it, expect } from 'vitest'
import { globalGroupMenuItems, globalGroupMoveItems, groupMenuItems, permissionModeItems, permissionModeLabel, projectMenuItems, sessionMenuItems } from '@/utils/portfolioMenus'
import { placeMenu } from '@/utils/menuPlacement'
import { settingsTimingNote, STUCK_STOPPING_MS } from '@/utils/sessionRules'
import { captureStopTargets } from '@/utils/fleetEngine'

const mk = (state, extra = {}) => ({ session_id: 's1', state, is_processing: false, ...extra })
const keys = (items) => items.filter((i) => !i.divider && !i.heading).map((i) => i.key)
const by = (items, key) => items.find((i) => i.key === key)

describe('sessionMenuItems state grid', () => {
  const grid = [
    // label, session, expected action keys among start / restart / stop
    ['created', mk('created'), ['start']],
    ['terminated', mk('terminated'), ['start']],
    ['starting', mk('starting'), ['restart', 'stop']],
    ['active idle', mk('active'), ['restart', 'stop']],
    ['active processing', mk('active', { is_processing: true }), ['restart', 'stop']],
    ['paused', mk('paused'), ['stop']],
    ['error', mk('error'), ['restart']],
    ['terminating', mk('terminating'), ['start']],
  ]
  it.each(grid)('%s', (_label, s, expected) => {
    const ks = keys(sessionMenuItems(s)).filter((k) => ['start', 'restart', 'stop'].includes(k))
    expect(ks.sort()).toEqual([...expected].sort())
  })

  it('starting and terminating disable their actions with a hint', () => {
    const starting = sessionMenuItems(mk('starting'))
    expect(by(starting, 'restart')).toMatchObject({ disabled: true, hint: 'Starting…' })
    expect(by(starting, 'stop')).toMatchObject({ disabled: true })
    expect(by(sessionMenuItems(mk('terminating')), 'start')).toMatchObject({ disabled: true, hint: 'Stopping…' })
    expect(by(sessionMenuItems(mk('active')), 'stop').disabled).toBeFalsy()
  })

  it('stop is the only danger item; restart follows isRestartable (paused never)', () => {
    const items = sessionMenuItems(mk('active'))
    expect(items.filter((i) => i.danger).map((i) => i.key)).toEqual(['stop'])
    expect(keys(sessionMenuItems(mk('paused')))).not.toContain('restart')
  })

  it.each([
    ['no completion yet', mk('active'), false, []],
    ['read', mk('active', { last_completion_at: 1, finished_turn_count: 1 }), false, ['mark-unread']],
    ['unread', mk('active', { last_completion_at: 1, finished_turn_count: 1 }), true, ['mark-read']],
  ])('mark read / unread: %s', (_l, s, unread, expected) => {
    expect(keys(sessionMenuItems(s, { unread })).filter((k) => k.startsWith('mark'))).toEqual(expected)
  })

  it('mark read / unread is disabled while processing', () => {
    const s = mk('active', { is_processing: true, last_completion_at: 1, finished_turn_count: 1 })
    expect(by(sessionMenuItems(s, { unread: true }), 'mark-read').disabled).toBe(true)
  })

  it('always has open, edit, manage, new-from-config; never select / last turn items', () => {
    const ks = keys(sessionMenuItems(mk('error')))
    expect(ks).toEqual(expect.arrayContaining(['open', 'edit', 'manage', 'new-from-config']))
    expect(ks.some((k) => /select|last/.test(k))).toBe(false)
    expect(sessionMenuItems(null)).toEqual([])
  })

  it('move to group lists the other groups plus Unassigned, hidden without a project or groups', () => {
    const project = { id: 'p1', groups: [{ group_id: 'g1', name: 'A' }, { group_id: 'g2', name: 'B' }], assignments: { s1: 'g1' } }
    const items = sessionMenuItems(mk('active'), { project })
    expect(items.find((i) => i.heading)?.label).toBe('Move to project group')
    expect(keys(items).filter((k) => k.startsWith('move:'))).toEqual(['move:unassigned', 'move:g2'])
    const unassigned = sessionMenuItems(mk('active'), { project: { ...project, assignments: {} } })
    expect(keys(unassigned).filter((k) => k.startsWith('move:'))).toEqual(['move:g1', 'move:g2'])
    expect(items.some((i) => i.heading) && !sessionMenuItems(mk('active')).some((i) => i.heading)).toBe(true)
    expect(sessionMenuItems(mk('active'), { project: { id: '__none__', groups: project.groups } }).some((i) => i.heading)).toBe(false)
    expect(sessionMenuItems(mk('active'), { project: { id: 'p1', groups: [] } }).some((i) => i.heading)).toBe(false)
  })

  it('a stale assignment counts as Unassigned', () => {
    const project = { id: 'p1', groups: [{ group_id: 'g1', name: 'A' }], assignments: { s1: 'gone' } }
    expect(keys(sessionMenuItems(mk('active'), { project })).filter((k) => k.startsWith('move:'))).toEqual(['move:g1'])
  })
})

describe('projectMenuItems', () => {
  const project = { id: 'p1' }
  it('labels carry the counts and disable at zero', () => {
    const items = projectMenuItems({ project, stopCount: 0, resumeCount: 0 })
    expect(by(items, 'resume')).toMatchObject({ label: 'Resume (0)', disabled: true })
    expect(by(items, 'stop-all')).toMatchObject({ label: 'Stop all (0)', disabled: true, danger: true })
    const live = projectMenuItems({ project, stopCount: 4, resumeCount: 2 })
    expect(by(live, 'resume')).toMatchObject({ label: 'Resume (2)' })
    expect(by(live, 'resume').disabled).toBeFalsy()
    expect(by(live, 'stop-all').disabled).toBeFalsy()
  })
  it('an unknown snapshot is "?" and disabled, never 0', () => {
    expect(by(projectMenuItems({ project, resumeCount: null }), 'resume')).toMatchObject({ label: 'Resume (?)', disabled: true, hint: 'Snapshot unavailable' })
  })
  it('Show only this project is hidden when already scoped', () => {
    expect(keys(projectMenuItems({ project }))).toContain('only-project')
    expect(keys(projectMenuItems({ project, scopedToThis: true }))).not.toContain('only-project')
  })
  it('no menu for the synthetic No project group or a missing project', () => {
    expect(projectMenuItems({ project: { id: '__none__' } })).toBeNull()
    expect(projectMenuItems({})).toBeNull()
  })
})

describe('groupMenuItems', () => {
  const g = (extra) => ({ kind: 'custom', groupId: 'g1', projectId: 'p1', ...extra })
  it('custom groups: rename, move up / down with edge disabling', () => {
    expect(keys(groupMenuItems({ group: g(), index: 1, count: 3 }))).toEqual(['rename-group', 'move-up', 'move-down', 'promote-group'])
    expect(by(groupMenuItems({ group: g(), index: 0, count: 3 }), 'move-up').disabled).toBe(true)
    expect(by(groupMenuItems({ group: g(), index: 2, count: 3 }), 'move-down').disabled).toBe(true)
    expect(by(groupMenuItems({ group: g(), index: 1, count: 3 }), 'move-up').disabled).toBeFalsy()
    expect(by(groupMenuItems({ group: g(), index: 0, count: 1 }), 'move-down').disabled).toBe(true)
  })
  it('status, project, Unassigned and No project groups have none', () => {
    expect(groupMenuItems({ group: { kind: 'status' } })).toBeNull()
    expect(groupMenuItems({ group: { kind: 'project' } })).toBeNull()
    expect(groupMenuItems({ group: g({ groupId: 'unassigned' }) })).toBeNull()
    expect(groupMenuItems({ group: g({ groupId: '__none__' }) })).toBeNull()
    expect(groupMenuItems({ group: g({ synthetic: true }) })).toBeNull()
    expect(groupMenuItems({})).toBeNull()
  })
})

describe('stuck stopping (issue #2584)', () => {
  const NOW = Date.parse('2026-12-26T12:00:00Z')
  const since = (ms) => new Date(NOW - ms).toISOString()
  const stuckGrid = [
    // label, session, expected [start disabled?, force-stop present?]
    ['terminating, fresh', mk('terminating', { state_changed_at: since(5_000) }), true, false],
    ['terminating, just under the threshold', mk('terminating', { state_changed_at: since(STUCK_STOPPING_MS - 1) }), true, false],
    ['terminating, at the threshold', mk('terminating', { state_changed_at: since(STUCK_STOPPING_MS) }), false, true],
    ['terminating, old file: falls back to updated_at', mk('terminating', { updated_at: since(120_000) }), false, true],
    ['terminating, state_changed_at wins over a fresh updated_at', mk('terminating', { state_changed_at: since(120_000), updated_at: since(1_000) }), false, true],
    ['terminating, no timestamp at all', mk('terminating'), true, false],
    ['terminated, old', mk('terminated', { state_changed_at: since(999_000) }), false, false],
    ['created, old', mk('created', { state_changed_at: since(999_000) }), false, false],
    ['active, old', mk('active', { state_changed_at: since(999_000) }), null, false],
  ]
  it.each(stuckGrid)('%s', (_l, s, startDisabled, force) => {
    const items = sessionMenuItems(s, { nowMs: NOW })
    expect(!!by(items, 'force-stop')).toBe(force)
    if (startDisabled !== null) expect(!!by(items, 'start')?.disabled).toBe(startDisabled)
    if (force) expect(by(items, 'force-stop')).toMatchObject({ danger: true })
  })
})

describe('stop target rule agrees with the engine (one copy)', () => {
  it('every state: the Stop all count rule is the engine target rule', () => {
    const states = ['created', 'starting', 'active', 'paused', 'terminating', 'terminated', 'error', 'TERMINATED']
    for (const st of states) {
      const { targetIds } = captureStopTargets([mk(st)])
      expect(targetIds.length === 1, st).toBe(String(st).toLowerCase() !== 'terminated')
    }
  })
})

describe('placeMenu', () => {
  const vp = { width: 1000, height: 600 }
  const menu = { width: 200, height: 160 }
  it('opens below and right-aligns to the anchor', () => {
    const r = placeMenu({ anchor: { left: 700, top: 100, right: 732, bottom: 132 }, menu, viewport: vp })
    expect(r).toMatchObject({ placement: 'below', top: 136, left: 532 })
  })
  it('flips above when below overflows', () => {
    const r = placeMenu({ anchor: { left: 700, top: 500, right: 732, bottom: 532 }, menu, viewport: vp })
    expect(r.placement).toBe('above')
    expect(r.top).toBe(500 - 4 - 160)
  })
  it('clamps horizontally into the viewport', () => {
    expect(placeMenu({ anchor: { left: 0, top: 10, right: 20, bottom: 40 }, menu, viewport: vp }).left).toBe(8)
    expect(placeMenu({ anchor: { left: 990, top: 10, right: 1010, bottom: 40 }, menu, viewport: vp }).left).toBeLessThanOrEqual(1000 - 200 - 8)
  })
  it('when neither side fits it takes the larger side and limits the height', () => {
    const r = placeMenu({ anchor: { left: 10, top: 250, right: 40, bottom: 280 }, menu: { width: 200, height: 900 }, viewport: vp })
    expect(r.maxHeight).toBeLessThan(900)
    expect(r.top).toBeGreaterThanOrEqual(0)
  })
})

describe('settingsTimingNote (AC5)', () => {
  it.each([
    ['active', /now/], ['ACTIVE', /now/],
    ['paused', /next start/], ['terminated', /next start/], ['created', /next start/], ['error', /next start/],
  ])('%s', (state, re) => expect(settingsTimingNote(state)).toMatch(re))
  it.each([['starting'], ['terminating'], [undefined], ['x']])('no note for %s', (s) => expect(settingsTimingNote(s)).toBeNull())
})

// issue #2485: the turn panel's session menu is the same rule table
describe('sessionMenuItems panel option', () => {
  const states = ['created', 'terminated', 'starting', 'active', 'paused', 'error', 'terminating']
  it.each(states)('%s: same items and disabled states as the row menu minus Show last turn / Select', (state) => {
    const s = mk(state, { last_completion_at: '2026-01-01T00:00:00Z', is_processing: state === 'active' })
    const opts = { unread: true, selectable: true, descendants: 2 }
    const row = sessionMenuItems(s, opts).filter((i) => !['show-turn', 'select', 'select-subtree'].includes(i.key))
    const panel = sessionMenuItems(s, { ...opts, panel: true }).filter((i) => i.key !== 'permission-mode' && i.key !== 'edit' && i.key !== 'search-session')
    expect(panel).toEqual(row.filter((i) => i.key !== 'edit'))
    expect(by(sessionMenuItems(s, { panel: true }), 'open')).toBeTruthy()
    expect(by(sessionMenuItems(s, { panel: true }), 'show-turn')).toBeUndefined()
    expect(by(sessionMenuItems(s, { panel: true }), 'search-session').label).toBe('Search session…') // issue #2618
    expect(by(sessionMenuItems(s), 'search-session')).toBeUndefined()
    expect(by(sessionMenuItems(s, { panel: true }), 'select')).toBeUndefined()
    expect(by(sessionMenuItems(s, { panel: true }), 'edit').title).toMatch(/Back returns/)
  })
  it('the row menu has no permission mode entry; the panel shows the current mode and blocks it while starting / stopping', () => {
    expect(by(sessionMenuItems(mk('active')), 'permission-mode')).toBeUndefined()
    expect(by(sessionMenuItems(mk('active', { current_permission_mode: 'plan' }), { panel: true }), 'permission-mode').label).toBe('Permission mode: Plan…')
    expect(by(sessionMenuItems(mk('active'), { panel: true }), 'permission-mode').label).toBe('Permission mode: Manual…')
    for (const st of ['starting', 'terminating']) {
      const it = by(sessionMenuItems(mk(st), { panel: true }), 'permission-mode')
      expect(it.disabled).toBe(true)
      expect(it.hint).toBeTruthy()
    }
    for (const st of ['active', 'paused', 'created', 'terminated', 'error']) expect(by(sessionMenuItems(mk(st), { panel: true }), 'permission-mode').disabled).toBeUndefined()
  })
})

describe('permissionModeItems', () => {
  it('offers the six session page modes, checks the current one (manual = default)', () => {
    const items = permissionModeItems(mk('active', { current_permission_mode: 'manual' }))
    expect(items.filter((i) => i.key.startsWith('mode:')).map((i) => i.key)).toEqual(['mode:default', 'mode:acceptEdits', 'mode:plan', 'mode:dontAsk', 'mode:auto', 'mode:bypassPermissions'])
    expect(items.filter((i) => i.checked).map((i) => i.key)).toEqual(['mode:default'])
    expect(permissionModeItems(mk('active', { current_permission_mode: 'auto' })).filter((i) => i.checked).map((i) => i.key)).toEqual(['mode:auto'])
    expect(permissionModeLabel('bypassPermissions')).toBe('Bypass')
  })
  it('stopped sessions get the "next start" note; starting / stopping disable every mode', () => {
    expect(permissionModeItems(mk('terminated')).find((i) => i.note).note).toMatch(/next start/)
    expect(permissionModeItems(mk('active')).find((i) => i.note).note).toMatch(/now/)
    const blocked = permissionModeItems(mk('starting')).filter((i) => i.key.startsWith('mode:'))
    expect(blocked.every((i) => i.disabled)).toBe(true)
    expect(permissionModeItems(null)).toEqual([])
  })
})

// Issue #2552: global group menus.
describe('global group menus (#2552)', () => {
  const GG = [{ group_id: 'g1', name: 'Billing' }, { group_id: 'g2', name: 'Onboarding' }]
  const ks = (items) => items.map((i) => i.key)
  it('group row menu: Select all, Rename, Move up/down, Delete; none for No global group', () => {
    const row = { kind: 'global', groupId: 'g1' }
    expect(ks(globalGroupMenuItems({ group: row, index: 0, count: 2, selectCount: 3 }))).toEqual(['select-all', 'd1', 'rename-group', 'move-up', 'move-down', 'd2', 'delete-group'])
    const m = globalGroupMenuItems({ group: row, index: 0, count: 2 })
    expect(m.find((i) => i.key === 'move-up').disabled).toBe(true)
    expect(m.find((i) => i.key === 'move-down').disabled).toBeUndefined()
    expect(m.find((i) => i.key === 'delete-group').danger).toBe(true)
    expect(globalGroupMenuItems({ group: { kind: 'global', groupId: 'none', synthetic: true } })).toBeNull()
    expect(globalGroupMenuItems({ group: { kind: 'custom', groupId: 'g1' } })).toBeNull()
  })
  it('move targets: current group left out, No global group only when assigned, New last', () => {
    expect(ks(globalGroupMoveItems(GG, [null]))).toEqual(['gmove:g1', 'gmove:g2', 'gnew'])
    expect(ks(globalGroupMoveItems(GG, ['g1']))).toEqual(['gmove:none', 'gmove:g2', 'gnew'])
    expect(ks(globalGroupMoveItems(GG, ['g1', 'g2']))).toEqual(['gmove:none', 'gmove:g1', 'gmove:g2', 'gnew'])
    expect(ks(globalGroupMoveItems(GG, ['g1', 'g1']))).toEqual(['gmove:none', 'gmove:g2', 'gnew'])
    expect(ks(globalGroupMoveItems(GG, ['dangling']))).toEqual(['gmove:g1', 'gmove:g2', 'gnew'])
    expect(ks(globalGroupMoveItems([], []))).toEqual(['gmove:none', 'gnew'])
  })
  it('session menu: a Global group block for any session incl. project-less; ephemeral gets none (null)', () => {
    const s = { session_id: 's1', state: 'active' }
    const items = sessionMenuItems(s, { globalGroups: { groups: GG, current: 'g1' } })
    const i = ks(items).indexOf('gmove-h')
    expect(items[i].label).toBe('Global group')
    expect(ks(items).slice(i)).toEqual(['gmove-h', 'gmove:none', 'gmove:g2', 'gnew'])
    expect(ks(sessionMenuItems(s, {})).includes('gmove-h')).toBe(false)
  })
})
