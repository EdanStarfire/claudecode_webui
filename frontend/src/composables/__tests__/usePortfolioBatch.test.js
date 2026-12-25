import { describe, it, expect } from 'vitest'
import { ref } from 'vue'
import { setActivePinia, createPinia } from 'pinia'
import { createPortfolioBatch, resetArchiveSentence } from '../usePortfolioBatch'
import { createPortfolioConfirm } from '../usePortfolioConfirm'
import { useSessionStore } from '@/stores/session'

// Issue #2540: the batch Reset confirmation states the targets' effective archiving.
const NAMES = { a: 'Alpha', b: 'Beta', c: 'Gamma', d: 'Delta' }
const nameOf = (id) => NAMES[id] || id
const flags = (map) => (id) => map[id] ?? null

describe('resetArchiveSentence', () => {
  it('all archived: the plain sentence', () => {
    expect(resetArchiveSentence(['a', 'b'], flags({ a: true, b: true }), nameOf)).toBe('the previous run is archived.')
  })
  it('none archived: no archive is kept', () => {
    expect(resetArchiveSentence(['a', 'b'], flags({ a: false, b: false }), nameOf)).toBe('no archive is kept.')
  })
  it('mixed: counts and the non-archived names', () => {
    expect(resetArchiveSentence(['a', 'b', 'c'], flags({ a: true, b: false, c: false }), nameOf))
      .toBe('1 of 3 will be archived; 2 cleared without an archive (Beta, Gamma).')
  })
  it('unknown only: may not be archived', () => {
    expect(resetArchiveSentence(['a'], flags({}), nameOf)).toBe('the previous run may not be archived.')
  })
  it('archived plus unknown: conservative', () => {
    expect(resetArchiveSentence(['a', 'b'], flags({ a: true }), nameOf))
      .toBe('1 of 2 will be archived; 1 may not be archived (Beta).')
  })
  it('long name lists are cut', () => {
    const ids = Array.from({ length: 8 }, (_, i) => `s${i}`)
    expect(resetArchiveSentence(ids, () => false, (id) => id)).toBe('no archive is kept.')
    expect(resetArchiveSentence([...ids, 'k'], (id) => id !== 'k' ? false : true, (id) => id))
      .toBe('1 of 9 will be archived; 8 cleared without an archive (s0, s1, s2, s3, s4 +3 more).')
  })
})

describe('askReset confirmation text', () => {
  function setup(config) {
    setActivePinia(createPinia())
    const store = useSessionStore()
    for (const [id, cfg] of Object.entries(config)) store.sessions.set(id, { session_id: id, name: nameOf(id), state: 'active', config: cfg })
    const reset = ref(Object.keys(config))
    const confirm = createPortfolioConfirm()
    const batch = createPortfolioBatch({
      selection: { info: { get reset() { return reset.value }, get resetMidTurn() { return [] }, start: [], stop: [] }, selectedShown: [], model: { projectOf: new Map() }, clear() {} },
      fleet: { isBusy: () => false, setBusy() {} },
      sessionStore: store, queueStore: {}, legionStore: {}, uiStore: {}, toasts: { push() {} }, confirm,
    })
    batch.askReset()
    return { confirm, reset, store }
  }

  it('all on (default when the field is absent)', () => {
    const { confirm } = setup({ a: {}, b: { archive_on_reset_delete: true } })
    expect(confirm.spec.value.text).toBe('Reset 2 sessions? Each conversation is cleared and restarted; the previous run is archived.')
  })
  it('all off', () => {
    const { confirm } = setup({ a: { archive_on_reset_delete: false }, b: { archive_on_reset_delete: false } })
    expect(confirm.spec.value.text).toBe('Reset 2 sessions? Each conversation is cleared and restarted; no archive is kept.')
  })
  it('mixed, with the effective (template) config winning over the own config', () => {
    const { confirm, store } = setup({ a: {}, b: { archive_on_reset_delete: true }, c: {} })
    store.effectiveConfigBySession.set('b', { archive_on_reset_delete: false })
    expect(confirm.spec.value.text).toContain('2 of 3 will be archived; 1 cleared without an archive (Beta).')
  })
  it('follows the targets when they are re-evaluated', () => {
    const { confirm, reset } = setup({ a: {}, b: { archive_on_reset_delete: false } })
    expect(confirm.spec.value.text).toContain('1 of 2 will be archived')
    reset.value = ['b']
    expect(confirm.spec.value.text).toBe('Reset 1 session? Each conversation is cleared and restarted; no archive is kept.')
  })
})

describe('sessionStore.archiveOnResetDelete', () => {
  it('true by default, false when off, null when the session is unknown', () => {
    setActivePinia(createPinia())
    const store = useSessionStore()
    store.sessions.set('x', { session_id: 'x', config: {} })
    store.sessions.set('y', { session_id: 'y', config: { archive_on_reset_delete: false } })
    expect(store.archiveOnResetDelete('x')).toBe(true)
    expect(store.archiveOnResetDelete('y')).toBe(false)
    expect(store.archiveOnResetDelete('nope')).toBeNull()
  })
})
