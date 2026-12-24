import { describe, it, expect, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useDraftStore } from '@/stores/drafts'
import { MAX_MESSAGE_CHARS, MAX_NOTE_CHARS, MAX_OTHER_CHARS, MAX_REQUESTS_PER_SESSION, normalizeQuestionDraft } from '@/utils/drafts'

// Issue #2520: the shared in-memory draft store, rule by rule (AC1, AC4, AC5, AC6, T6).
let d
beforeEach(() => { setActivePinia(createPinia()); d = useDraftStore() })

describe('message text', () => {
  it('is per session (T6) and empty string removes the draft', () => {
    d.setMessage('s1', 'one'); d.setMessage('s2', 'two')
    expect(d.message('s1')).toBe('one'); expect(d.message('s2')).toBe('two'); expect(d.message('s3')).toBe('')
    d.setMessage('s1', '')
    expect(d.message('s1')).toBe(''); expect(d.hasMessage('s1')).toBe(false); expect(d.message('s2')).toBe('two')
  })
  it('keeps leading whitespace while typing and ignores a missing session', () => {
    d.setMessage('s1', ' a'); expect(d.message('s1')).toBe(' a')
    d.setMessage(null, 'x'); expect(d.message(null)).toBe('')
  })
  it('is capped', () => {
    d.setMessage('s1', 'x'.repeat(MAX_MESSAGE_CHARS + 50))
    expect(d.message('s1').length).toBe(MAX_MESSAGE_CHARS)
  })
})

describe('permission drafts', () => {
  it('round-trips note and checked suggestions, per session and request', () => {
    d.setPermission('s1', 'r1', { note: 'why', checked: { '0-0': false, '0-1': true } })
    expect(d.permission('s1', 'r1')).toEqual({ note: 'why', checked: { '0-0': false, '0-1': true } })
    expect(d.permission('s2', 'r1').note).toBe('') // no leakage between sessions
    expect(d.permission('s1', 'r2').note).toBe('') // a new prompt starts empty
  })
  it('an emptied draft is removed (owner empties it)', () => {
    d.setPermission('s1', 'r1', { note: 'x', checked: null })
    d.setPermission('s1', 'r1', { note: '', checked: null })
    expect(d.hasRequest('s1', 'r1')).toBe(false)
  })
  it('caps the note', () => {
    d.setPermission('s1', 'r1', { note: 'n'.repeat(MAX_NOTE_CHARS + 9), checked: null })
    expect(d.permission('s1', 'r1').note.length).toBe(MAX_NOTE_CHARS)
  })
  it('a permission draft is not served as a question draft', () => {
    d.setPermission('s1', 'r1', { note: 'x' })
    expect(d.question('s1', 'r1')).toEqual({ selections: {}, otherTexts: {}, notes: {} })
  })
})

describe('question drafts', () => {
  it('stores the canonical shape and drops empty entries', () => {
    d.setQuestion('s1', 'q', { selections: { 0: 'A', 1: [], 2: null }, otherTexts: { 0: '', 1: 'mine' }, notes: { 0: 'n' } })
    expect(d.question('s1', 'q')).toEqual({ selections: { 0: 'A' }, otherTexts: { 1: 'mine' }, notes: { 0: 'n' } })
  })
  it('removes the draft when nothing is left', () => {
    d.setQuestion('s1', 'q', { selections: { 0: 'A' } })
    d.setQuestion('s1', 'q', { selections: { 0: null }, otherTexts: { 0: '' }, notes: {} })
    expect(d.hasRequest('s1', 'q')).toBe(false)
  })
  it('caps own words and drops out-of-range question indexes', () => {
    const n = normalizeQuestionDraft({ selections: { 9: 'x' }, otherTexts: { 0: 'o'.repeat(MAX_OTHER_CHARS + 5) } })
    expect(n.otherTexts[0].length).toBe(MAX_OTHER_CHARS)
    expect(n.selections).toEqual({})
  })
})

describe('clearing', () => {
  it('dropRequest removes only that request (submit / resolved elsewhere)', () => {
    d.setPermission('s1', 'r1', { note: 'a' }); d.setPermission('s1', 'r2', { note: 'b' })
    d.dropRequest('s1', 'r1')
    expect(d.hasRequest('s1', 'r1')).toBe(false); expect(d.permission('s1', 'r2').note).toBe('b')
  })
  it('pruneRequests keeps only the pending ids of that session (AC5)', () => {
    d.setPermission('s1', 'r1', { note: 'a' }); d.setQuestion('s1', 'r2', { notes: { 0: 'b' } }); d.setPermission('s2', 'r1', { note: 'c' })
    d.pruneRequests('s1', ['r2'])
    expect(d.hasRequest('s1', 'r1')).toBe(false); expect(d.hasRequest('s1', 'r2')).toBe(true); expect(d.hasRequest('s2', 'r1')).toBe(true)
  })
  it('removeSession / pruneSessions drop everything of vanished sessions (AC6)', () => {
    d.setMessage('s1', 'm'); d.setPermission('s1', 'r', { note: 'a' }); d.setMessage('s2', 'k'); d.setMessage('s3', 'z')
    d.removeSession('s1')
    expect(d.message('s1')).toBe(''); expect(d.hasRequest('s1', 'r')).toBe(false)
    d.pruneSessions(['s2'])
    expect(d.message('s2')).toBe('k'); expect(d.message('s3')).toBe('')
  })
  it('bounds the requests per session, evicting the oldest', () => {
    for (let i = 0; i < MAX_REQUESTS_PER_SESSION + 3; i++) d.setPermission('s1', `r${i}`, { note: 'x' })
    expect(d.hasRequest('s1', 'r0')).toBe(false)
    expect(d.hasRequest('s1', `r${MAX_REQUESTS_PER_SESSION + 2}`)).toBe(true)
  })
  it('never touches localStorage (T7: a reload clears everything)', () => {
    localStorage.clear()
    d.setMessage('s1', 'x'); d.setPermission('s1', 'r', { note: 'a' })
    expect(localStorage.length).toBe(0)
    setActivePinia(createPinia()) // a reload = a fresh store
    expect(useDraftStore().message('s1')).toBe('')
  })
})
