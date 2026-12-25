import { describe, it, expect } from 'vitest'
import { diffFor, displayCap, durationText, inputRows, permissionText, statusInfo, viewFor } from '../portfolioToolDetail'

describe('portfolioToolDetail', () => {
  it('maps tool names to renderer kinds, unknown and MCP to generic', () => {
    expect(['Bash', 'Read', 'Edit', 'MultiEdit', 'Write', 'Grep', 'Glob', 'WebFetch', 'Agent', 'Task', 'AskUserQuestion', 'mcp__legion__send_comm'].map(viewFor))
      .toEqual(['bash', 'read', 'diff', 'diff', 'diff', 'search', 'search', 'web', 'agent', 'agent', 'question', 'agent'])
    expect(['mcp__x__y', 'Whatever', null, undefined].map(viewFor)).toEqual(['generic', 'generic', 'generic', 'generic'])
  })
  it('caps display text by lines and characters', () => {
    expect(displayCap('a\nb\nc', 2)).toEqual({ text: 'a\nb', cut: true })
    expect(displayCap('abc', 5, 2)).toEqual({ text: 'ab', cut: true })
    expect(displayCap('a\nb', 5)).toEqual({ text: 'a\nb', cut: false })
    expect(displayCap('x'.repeat(10), 2000, 64 * 1024).cut).toBe(false)
  })
  it('builds generic input rows', () => {
    expect(inputRows({ a: 'x', b: { c: 1 }, d: 2 })).toEqual([
      { key: 'a', kind: 'text', value: 'x' }, { key: 'b', kind: 'json', value: '{\n  "c": 1\n}' }, { key: 'd', kind: 'json', value: '2' }])
    expect(inputRows(null)).toEqual([])
    expect(inputRows('plain')).toEqual([{ key: '', kind: 'text', value: 'plain' }])
  })
  it('formats durations, status and permission flags', () => {
    expect([durationText(1, 2.4), durationText(0, 75), durationText(null, 2), durationText(5, 1)]).toEqual(['1.4 s', '1 min 15 s', '', ''])
    expect(statusInfo('denied')).toEqual({ glyph: '✗', label: 'Denied' })
    expect(statusInfo('weird').label).toBe('weird')
    expect([{}, { requires_permission: true }, { requires_permission: true, permission_granted: true }, { requires_permission: true, permission_granted: false }].map(permissionText))
      .toEqual(['', 'Permission: requested', 'Permission: allowed', 'Permission: denied'])
  })
  it('diffs Edit, MultiEdit, Write and NotebookEdit as typed lines', () => {
    const e = diffFor('Edit', { file_path: '/a.py', old_string: 'a\nb', new_string: 'a\nc' })
    expect(e.path).toBe('/a.py')
    expect(e.lines.filter((l) => l.type === 'removed').map((l) => l.content)).toEqual(['b'])
    expect(e.lines.filter((l) => l.type === 'added').map((l) => l.content)).toEqual(['c'])
    expect([e.added, e.removed]).toEqual([1, 1])
    const m = diffFor('MultiEdit', { file_path: '/a', edits: [{ old_string: 'x', new_string: 'y' }, { old_string: 'p', new_string: 'q' }] })
    expect([m.added, m.removed]).toEqual([2, 2])
    const w = diffFor('Write', { file_path: '/n.txt', content: 'l1\nl2' })
    expect([w.added, w.removed]).toEqual([2, 0])
    expect(diffFor('NotebookEdit', { notebook_path: '/n.ipynb', new_source: 'x' }).path).toBe('/n.ipynb')
    const big = diffFor('Write', { file_path: '/b', content: Array.from({ length: 900 }, (_, i) => `line ${i}`).join('\n') })
    expect(big.capped).toBe(true)
    expect(big.lines.length).toBeLessThanOrEqual(400)
    expect(diffFor('Edit', null).lines).toEqual([])
  })
})
