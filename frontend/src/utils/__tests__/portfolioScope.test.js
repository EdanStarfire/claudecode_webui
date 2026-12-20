import { describe, it, expect } from 'vitest'
import { resolveScope, countSessions, projectCounts, isProcessing } from '../portfolioScope'

const projects = new Map([
  ['p1', { project_id: 'p1', name: 'One', session_ids: ['a', 'b', 'gone'] }],
  ['p2', { project_id: 'p2', name: 'Two', session_ids: [] }],
])
const sessions = new Map([
  ['a', { session_id: 'a', state: 'active', is_processing: true }],
  ['b', { session_id: 'b', state: 'paused', is_processing: true }],
  ['c', { session_id: 'c', state: 'active', is_processing: false }], // project-less
])

describe('resolveScope', () => {
  it('no query = all', () => {
    expect(resolveScope(undefined, projects, true)).toEqual({ scope: 'all', unknown: false, pending: false })
  })
  it('known project', () => {
    expect(resolveScope('p1', projects, true)).toEqual({ scope: 'p1', unknown: false, pending: false })
  })
  it('unknown project once loaded', () => {
    expect(resolveScope('zzz', projects, true)).toEqual({ scope: 'all', unknown: true, pending: false })
  })
  it('pending (never unknown) until data is loaded', () => {
    expect(resolveScope('zzz', new Map(), false)).toEqual({ scope: 'all', unknown: false, pending: true })
  })
  it('uses the first value of an array query', () => {
    expect(resolveScope(['p2', 'p1'], projects, true).scope).toBe('p2')
  })
})

describe('counts', () => {
  it('processing requires active + is_processing', () => {
    expect(isProcessing(sessions.get('a'))).toBe(true)
    expect(isProcessing(sessions.get('b'))).toBe(false)
    expect(isProcessing(null)).toBe(false)
  })
  it('all includes project-less sessions', () => {
    expect(countSessions('all', projects, sessions)).toEqual({ total: 3, processing: 1 })
  })
  it('project counts only session_ids present in the store', () => {
    expect(countSessions('p1', projects, sessions)).toEqual({ total: 2, processing: 1 })
    expect(countSessions('p2', projects, sessions)).toEqual({ total: 0, processing: 0 })
  })
  it('deleted project counts zero', () => {
    expect(countSessions('nope', projects, sessions)).toEqual({ total: 0, processing: 0 })
  })
  it('projectCounts per project', () => {
    expect(Object.fromEntries(projectCounts(projects, sessions))).toEqual({ p1: 2, p2: 0 })
  })
})
