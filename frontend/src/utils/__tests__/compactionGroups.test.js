import { describe, it, expect } from 'vitest'
import { findCompactionGroups, CONTINUATION_PREFIX } from '../compactionGroups'

// Issue #2415: one pure state machine decides what a compaction group is, for live and load.

let n = 0
const id = () => `g${++n}`
const sys = (subtype, init_data, extra = {}) => ({
  type: 'system', message_id: id(), content: 'System message', timestamp: 1000 + n,
  metadata: { subtype, ...(init_data ? { init_data } : {}) }, ...extra,
})
const compacting = () => sys('status', { status: 'compacting' })
const nullStatus = () => sys('status', { status: null })
const requesting = () => sys('status', { status: 'requesting' })
const hookStarted = (h = 'h') => sys('hook_started', { hook_id: h, hook_event: 'SessionStart' })
const hookResponse = (h = 'h') => sys('hook_response', { hook_id: h, hook_event: 'SessionStart', exit_code: 0 })
const init = () => sys('init', { tools: [] })
const boundary = () => sys('compact_boundary', {})
const micro = () => sys('microcompact_boundary', {})
const cont = () => ({ type: 'user', message_id: id(), content: `${CONTINUATION_PREFIX} that ran out of context.`, timestamp: 1000 + n, metadata: {} })
const user = (c = 'hi') => ({ type: 'user', message_id: id(), content: c, timestamp: 1000 + n, metadata: {} })
const assistant = () => ({ type: 'assistant', message_id: id(), content: 'ok', timestamp: 1000 + n, metadata: {} })
const result = () => ({ type: 'result', message_id: id(), content: '', timestamp: 1000 + n, metadata: {} })

const spans = (messages) => findCompactionGroups(messages).map(g => [g.start, g.end, g.state])

describe('findCompactionGroups (issue #2415)', () => {
  it('T1: 3x compacting, hooks interleaved, null status, boundary, continuation = ONE complete group', () => {
    const m = [user(), compacting(), compacting(), compacting(), hookStarted('a'), hookStarted('b'),
      hookResponse('a'), hookResponse('b'), nullStatus(), boundary(), cont(), user('after')]
    const groups = findCompactionGroups(m)
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({ start: 1, end: 11, state: 'complete', groupKey: m[1].message_id })
    expect(groups[0].boundary).toBe(m[9])
    expect(groups[0].continuation).toBe(m[10])
  })

  it('T2: repeated compacting statuses without hooks are one group', () => {
    const m = [compacting(), compacting(), compacting(), nullStatus(), boundary(), cont()]
    expect(spans(m)).toEqual([[0, 6, 'complete']])
  })

  it('keeps the existing 4- and 5-record patterns as 4/5-record spans (AC6)', () => {
    expect(spans([user(), compacting(), nullStatus(), boundary(), cont(), user()])).toEqual([[1, 5, 'complete']])
    expect(spans([user(), compacting(), nullStatus(), init(), boundary(), cont(), user()])).toEqual([[1, 6, 'complete']])
  })

  it('PreCompact and SessionStart:compact hooks, init before and after the hooks', () => {
    const a = [compacting(), hookStarted(), hookResponse(), nullStatus(), init(), hookStarted('2'), hookResponse('2'), boundary(), cont()]
    expect(spans(a)).toEqual([[0, 9, 'complete']])
    const b = [compacting(), init(), nullStatus(), hookStarted(), hookResponse(), boundary(), cont()]
    expect(spans(b)).toEqual([[0, 7, 'complete']])
  })

  it('tolerates every system record except client_launched / session_failed / interrupt', () => {
    const tolerated = [sys('task_started'), sys('rate_limit'), sys('status', { status: 'other' }), micro(), requesting()]
    expect(spans([compacting(), ...tolerated, boundary(), cont()])).toEqual([[0, 8, 'complete']])
    for (const breaker of ['client_launched', 'session_failed', 'interrupt']) {
      const m = [compacting(), sys(breaker), boundary(), cont()]
      expect(spans(m)).toEqual([[0, 1, 'interrupted'], [2, 4, 'complete']])
    }
  })

  it('assistant / non-continuation user / result / permission / tool-result carrier break a group', () => {
    const carrier = { type: 'user', message_id: id(), content: 'Tool results: 1 result', timestamp: 1, metadata: { has_tool_results: true } }
    const permission = { type: 'permission_request', message_id: id(), timestamp: 1, metadata: {} }
    for (const breaker of [assistant(), user('hey'), result(), permission, carrier]) {
      const m = [compacting(), nullStatus(), breaker, boundary(), cont()]
      expect(spans(m)).toEqual([[0, 2, 'interrupted'], [3, 5, 'complete']])
    }
  })

  it('AC9: an assistant or user turn just before or after a group is never swallowed', () => {
    const m = [user(), assistant(), compacting(), nullStatus(), boundary(), cont(), assistant(), user()]
    expect(spans(m)).toEqual([[2, 6, 'complete']])
  })

  it('failed compaction: statuses followed by a normal record are one interrupted group', () => {
    expect(spans([user(), compacting(), compacting(), nullStatus(), assistant()])).toEqual([[1, 4, 'interrupted']])
    expect(spans([compacting(), boundary(), user()])).toEqual([[0, 2, 'interrupted']])
  })

  it('in progress: a trailing open group is in_progress (one pill), also with hooks', () => {
    expect(spans([user(), compacting()])).toEqual([[1, 2, 'in_progress']])
    expect(spans([user(), compacting(), compacting(), compacting()])).toEqual([[1, 4, 'in_progress']])
    expect(spans([compacting(), hookStarted(), hookResponse()])).toEqual([[0, 3, 'in_progress']])
    expect(spans([compacting(), boundary()])).toEqual([[0, 2, 'in_progress']])
  })

  it('microcompact_boundary is never a start, an end or a closer', () => {
    expect(spans([user(), micro(), assistant()])).toEqual([])
    expect(spans([compacting(), micro(), nullStatus(), boundary(), cont()])).toEqual([[0, 5, 'complete']])
  })

  it('back-to-back groups: the continuation closes the first, the next compacting opens another', () => {
    const m = [compacting(), nullStatus(), boundary(), cont(), compacting(), hookStarted(), nullStatus(), boundary(), cont()]
    expect(spans(m)).toEqual([[0, 4, 'complete'], [4, 9, 'complete']])
  })

  it('a hook after the continuation is outside the group', () => {
    const m = [compacting(), boundary(), cont(), hookStarted(), hookResponse()]
    expect(spans(m)).toEqual([[0, 3, 'complete']])
  })

  it('lone continuation / boundary-only group is anchored, never a user bubble (AC2, AC7)', () => {
    expect(spans([boundary(), cont(), user()])).toEqual([[0, 2, 'complete']])
    const lone = [user(), cont(), user()]
    const groups = findCompactionGroups(lone)
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({ start: 1, end: 2, groupKey: lone[1].message_id, state: 'complete' })
    expect(groups[0].boundary).toBeNull()
  })

  it('a split group: each part alone never shows the continuation as a user row', () => {
    const m = [compacting(), hookStarted(), hookResponse(), nullStatus(), boundary(), cont(), user()]
    for (let cut = 1; cut < 6; cut++) {
      const head = findCompactionGroups(m.slice(0, cut))
      const tail = findCompactionGroups(m.slice(cut))
      const coveredIds = new Set([...head.flatMap(g => g.messages), ...tail.flatMap(g => g.messages)].map(x => x.message_id))
      expect(coveredIds.has(m[5].message_id)).toBe(true) // the continuation is always inside a group
    }
    expect(spans(m)).toEqual([[0, 6, 'complete']])
  })

  it('exposes the span messages and the first record as groupKey', () => {
    const m = [compacting(), hookStarted(), nullStatus(), boundary(), cont()]
    const [g] = findCompactionGroups(m)
    expect(g.messages).toEqual(m)
    expect(g.groupKey).toBe(m[0].message_id)
  })
})
