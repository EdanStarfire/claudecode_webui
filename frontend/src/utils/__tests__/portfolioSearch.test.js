import { describe, it, expect } from 'vitest'
import { elsewhereText, fieldOccurrence, hitTarget, parseCursor, resultKind, splitSnippet, turnOffsets, turnOfOffset } from '../portfolioSearch'

// Issue #2618: pure mapping of a search hit to a turn and to what the panel can show of it.
describe('turnOfOffset', () => {
  const offsets = turnOffsets([['b:100', 'm1', 5], ['b:300', 'm2', 5], ['b:900', 'm3', 5]])
  it('parses cursors', () => {
    expect(parseCursor('b:12')).toBe(12)
    expect(parseCursor('x:12')).toBe(null)
    expect(parseCursor(null)).toBe(null)
    expect(offsets).toEqual([100, 300, 900])
  })
  it('picks the last turn starting at or before the offset', () => {
    expect(turnOfOffset(offsets, 100)).toBe(1)
    expect(turnOfOffset(offsets, 299)).toBe(1)
    expect(turnOfOffset(offsets, 300)).toBe(2)
    expect(turnOfOffset(offsets, 899)).toBe(2)
    expect(turnOfOffset(offsets, 900)).toBe(3)
    expect(turnOfOffset(offsets, 99999)).toBe(3)
  })
  it('an offset before the first turn is 0 (Start); unknown input is null', () => {
    expect(turnOfOffset(offsets, 0)).toBe(0)
    expect(turnOfOffset(offsets, 99)).toBe(0)
    expect(turnOfOffset([], 5)).toBe(null)
    expect(turnOfOffset(offsets, NaN)).toBe(null)
    expect(turnOfOffset([10, null], 20)).toBe(null)
  })
})

describe('hitTarget', () => {
  const turn = {
    starting_message: { message_id: 'ms', text: 'hello needle', truncated: false },
    final_message: { message_id: 'mf', text: 'abc', truncated: true },
    tool_calls: [{ tool_use_id: 't1' }],
  }
  const hit = (extra) => ({ messageId: 'x', toolId: null, field: 'content', matchStart: 0, ...extra })
  it('content of the opening and the final message', () => {
    expect(hitTarget(hit({ messageId: 'ms' }), turn).kind).toBe('start')
    expect(hitTarget(hit({ messageId: 'mf' }), turn).kind).toBe('final')
  })
  it('text beyond the truncated part, intermediate messages and thinking are elsewhere', () => {
    expect(hitTarget(hit({ messageId: 'mf', matchStart: 50 }), turn).kind).toBe('elsewhere')
    expect(hitTarget(hit({ messageId: 'other' }), turn).kind).toBe('elsewhere')
    expect(hitTarget(hit({ messageId: 'ms', field: 'thinking' }), turn).kind).toBe('elsewhere')
  })
  it('tool fields need the call in the list', () => {
    expect(hitTarget(hit({ field: 'tool_input', toolId: 't1' }), turn)).toEqual({ kind: 'tool', toolUseId: 't1' })
    expect(hitTarget(hit({ field: 'tool_result', toolId: 't9' }), turn).kind).toBe('elsewhere')
    expect(hitTarget(hit({ field: 'tool_name', toolId: 't1' }), turn).kind).toBe('tool')
  })
  it('wording', () => {
    expect(elsewhereText({ field: 'thinking' })).toMatch(/thinking/)
    expect(elsewhereText({ field: 'tool_input' })).toMatch(/tool call/)
    expect(elsewhereText({ field: 'content' })).toMatch(/intermediate message/)
    expect(resultKind({ field: 'content', messageId: 'ms' }, turn)).toBe('your message')
    expect(resultKind({ field: 'tool_result' }, null)).toBe('tool result')
  })
})

describe('fieldOccurrence / splitSnippet', () => {
  it('ranks a match among the same message, tool and field by position', () => {
    const a = { messageId: 'm', toolId: null, field: 'content', matchStart: 40 }
    const b = { messageId: 'm', toolId: null, field: 'content', matchStart: 5 }
    const c = { messageId: 'm', toolId: null, field: 'thinking', matchStart: 1 }
    expect(fieldOccurrence(a, [a, b, c])).toBe(1)
    expect(fieldOccurrence(b, [a, b, c])).toBe(0)
    expect(fieldOccurrence(c, [a, b, c])).toBe(0)
  })
  it('splits text without ever producing html', () => {
    expect(splitSnippet('a <b>Needle</b> z', 'needle')).toEqual({ before: 'a <b>', hit: 'Needle', after: '</b> z' })
    expect(splitSnippet('none', 'zz')).toEqual({ before: 'none', hit: '', after: '' })
  })
})
