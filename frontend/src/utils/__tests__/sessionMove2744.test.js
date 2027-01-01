import { describe, it, expect } from 'vitest'
import { clashes, effectiveRenames, movingCount, nameList, reasonText, refusedEntries, scheduleCount, summaryWarnings, moveErrorText } from '@/utils/sessionMove'
import { sessionMenuItems } from '@/utils/portfolioMenus'

const ok = (id, n = 1, extra = {}) => ({ session_id: id, name: id, status: 'ok', moves: Array.from({ length: n }, (_, i) => ({ session_id: `${id}${i}` })), reasons: [], schedule_count: 0, ...extra })

describe('issue #2744 move helpers', () => {
  it('names the session first for state reasons, keeps complete sentences as they are', () => {
    expect(reasonText({ code: 'working', message: 'is working', session_name: 'Bob' })).toBe('Bob is working')
    expect(reasonText({ code: 'agent_limit', message: 'The target allows 2 agents' })).toBe('The target allows 2 agents')
    expect(reasonText({ code: 'name_clash', message: "'Solo' already exists in the target project", session_name: 'Solo' })).toBe("'Solo' already exists in the target project")
  })

  it('counts groups once; a child mirrored from its parent is not counted again', () => {
    const results = [ok('a', 3), { ...ok('b', 3), moves_with: 'a' }, { session_id: 'c', name: 'c', status: 'refused', reasons: [{ code: 'working' }] }]
    expect(movingCount(results)).toBe(3)
    expect(refusedEntries(results).map((r) => r.session_id)).toEqual(['c'])
    expect(movingCount([{ ...ok('a', 2), status: 'moved' }], 'moved')).toBe(2)
  })

  it('sums schedules and lists the summary warnings of ok groups only', () => {
    const results = [ok('a', 1, { schedule_count: 2, summaries_warning: true }), { ...ok('b'), status: 'refused', schedule_count: 5, summaries_warning: true }]
    expect(scheduleCount(results)).toBe(2)
    expect(summaryWarnings(results)).toEqual(['a'])
  })

  it('collects name clashes once and sends only real renames', () => {
    const results = [{ reasons: [{ code: 'name_clash', session_id: 's1', session_name: 'Solo', suggestion: 'Solo (moved)' }] }, { reasons: [{ code: 'name_clash', session_id: 's1' }] }]
    expect(clashes(results)).toEqual([{ session_id: 's1', name: 'Solo', suggestion: 'Solo (moved)' }])
    const names = { s1: 'Solo', s2: 'Two' }
    expect(effectiveRenames({ s1: '  Solo ', s2: 'Three', s3: '' }, (id) => names[id])).toEqual({ s2: 'Three' })
  })

  it('shortens long name lists and reads API error shapes', () => {
    expect(nameList([{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }, { name: 'e' }])).toBe('a, b, c and 2 more')
    expect(moveErrorText({ data: { detail: { message: 'Target project not found' } } })).toBe('Target project not found')
    expect(moveErrorText(new Error('boom'))).toBe('boom')
  })
})

describe('issue #2744 menu entry', () => {
  const s = (extra = {}) => ({ session_id: 's1', name: 'S', state: 'active', is_processing: false, ...extra })
  const entry = (session, opts) => sessionMenuItems(session, opts).find((i) => i.key === 'move-project')

  it('is offered in the row menu and the panel menu', () => {
    expect(entry(s())).toMatchObject({ label: 'Move to project…' })
    expect(entry(s(), { panel: true })).toBeTruthy()
  })
  it('is disabled for a schedule-owned session and absent for a summarizer session', () => {
    expect(entry(s({ is_ephemeral: true }))).toMatchObject({ disabled: true, hint: 'Belongs to a schedule' })
    expect(entry(s({ system_kind: 'summarizer' }))).toBeUndefined()
  })
})
