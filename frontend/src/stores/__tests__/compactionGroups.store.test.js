import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { setActivePinia, createPinia } from 'pinia'
import { RAW_FIXTURES_ROOT } from './helpers/fixtureEquivalence'
import { createFakeHistoryServer } from './helpers/historyServer'
import { buildDisplayableItems, getItemKey } from '@/utils/displayableItems'

// Issue #2415: the committed `compaction_hooks` fixture (production-shaped stored records of a
// compaction with interleaved hooks / repeated statuses) must render the same rows whether the
// records arrive live (applyRecord 'live') or are loaded after a refresh (tail window), with ONE
// banner per compaction, the hooks attached once, and no continuation summary as a user bubble.

const apiMock = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn(),
}))
vi.mock('@/utils/api', () => ({ api: apiMock, getAuthToken: vi.fn().mockReturnValue(null) }))
vi.mock('@/composables/useNotifications', () => ({ notify: vi.fn() }))

const SID = 'sess-2415'
const FIXTURE = path.resolve(RAW_FIXTURES_ROOT, '..', 'compaction_hooks', 'messages.jsonl')
const RECORDS = fs.readFileSync(FIXTURE, 'utf-8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l))
const ID = i => RECORDS[i].message_id
// Record positions (see the fixture): A = issue shape, B = PreCompact + init + SessionStart,
// C = failed, E = in progress; D (microcompact_boundary) is not a group.
const A = 3, B = 15, C = 26, E = 34

async function freshStore() {
  setActivePinia(createPinia())
  const { useMessageStore } = await import('@/stores/message')
  return useMessageStore()
}

function rows(store, records = null) {
  const items = buildDisplayableItems({
    sessionId: SID,
    messages: store.messagesBySession.get(SID) || [],
    toolCalls: store.toolCallsBySession.get(SID) || [],
    legEntries: store.allTaskLegEntriesForSession(SID),
    getTaskIdForLaunchToolUse: store.getTaskIdForLaunchToolUse,
    isHookMessageAttached: (id) => store.isHookMessageAttached(SID, id),
    openBefore: false,
  })
  return items.filter(i => i.type !== 'date_separator')
}

const keysOf = items => items.map((item, i) => getItemKey(item, i))
const compactions = items => items.filter(i => i.type === 'compaction')

async function loaded(records) {
  const store = await freshStore()
  apiMock.get.mockImplementation((url) => createFakeHistoryServer(records, { tailStart: 0 }).handle(url))
  await store.loadMessages(SID, null, 0, { window: 'tail', signal: new AbortController().signal })
  return store
}

async function live(records) {
  const store = await freshStore()
  for (const record of records) store.applyRecord(SID, record, 'live')
  return store
}

describe('compaction_hooks fixture: live == refresh (issue #2415)', () => {
  for (const [name, make] of [['live', live], ['load', loaded]]) {
    it(`${name}: one compaction item per compaction, no continuation user row`, async () => {
      const store = await make(RECORDS)
      const items = rows(store)
      const groups = compactions(items)
      expect(groups.map(g => g.groupKey)).toEqual([ID(A), ID(B), ID(C), ID(E)])
      expect(groups.map(g => g.state)).toEqual(['complete', 'complete', 'interrupted', 'in_progress'])
      const userTexts = items.filter(i => i.type === 'message' && i.message.type === 'user').map(i => i.message.content)
      expect(userTexts.some(t => t.startsWith('This session is being continued'))).toBe(false)
      expect(userTexts).toEqual(['hello', 'second', 'third', 'fourth', 'fifth'])
    })

    it(`${name}: hooks attach once, to the group, and leave no separate rows`, async () => {
      const store = await make(RECORDS)
      const items = rows(store)
      expect(items.some(i => i.type === 'message' && /^hook_/.test(i.message.metadata?.subtype || ''))).toBe(false)
      expect(store.hooksForCompaction(SID, ID(A)).map(h => h.hook_event)).toEqual(['SessionStart', 'SessionStart'])
      expect(store.hooksForCompaction(SID, ID(B)).map(h => h.hook_event).sort()).toEqual(['PreCompact', 'SessionStart'])
      expect(getHooksOnClientLaunched(store)).toBe(0)
      const hookIds = RECORDS.filter(r => /^hook_/.test(r.subtype || '')).map(r => r.message_id)
      expect(hookIds.every(id => store.isHookMessageAttached(SID, id))).toBe(true)
    })
  }

  it('the rows rendered live equal the rows rendered after a refresh (AC5)', async () => {
    const a = rows(await live(RECORDS))
    const b = rows(await loaded(RECORDS))
    expect(keysOf(a)).toEqual(keysOf(b))
    expect(a.map(i => i.state)).toEqual(b.map(i => i.state))
    expect(a.filter(i => i.type === 'compaction').map(i => i.messages.length))
      .toEqual(b.filter(i => i.type === 'compaction').map(i => i.messages.length))
  })

  it('in progress upgrades to the banner while records arrive one by one (AC8)', async () => {
    const store = await freshStore()
    const seen = []
    for (const record of RECORDS.slice(0, B)) {
      store.applyRecord(SID, record, 'live')
      seen.push(compactions(rows(store)).map(g => `${g.groupKey}:${g.state}`).join(','))
    }
    // After the first compacting status (position A): one pill; after the 3rd: still one.
    expect(seen[A]).toBe(`${ID(A)}:in_progress`)
    expect(seen[A + 2]).toBe(`${ID(A)}:in_progress`)
    expect(seen[A + 6]).toBe(`${ID(A)}:in_progress`) // hooks arrived: still one pill
    expect(seen[A + 9]).toBe(`${ID(A)}:in_progress`) // boundary booked, continuation pending
    expect(seen[A + 10]).toBe(`${ID(A)}:complete`) // continuation: banner, same key
  })

  it('a window starting at every record index never shows the continuation as a user row (AC7)', async () => {
    for (let start = 0; start < RECORDS.length; start++) {
      const store = await freshStore()
      apiMock.get.mockImplementation((url) => createFakeHistoryServer(RECORDS, { tailStart: start }).handle(url))
      await store.loadMessages(SID, null, 0, { window: 'tail', signal: new AbortController().signal })
      const items = rows(store)
      const userTexts = items.filter(i => i.type === 'message' && i.message.type === 'user').map(i => i.message.content)
      expect(userTexts.some(t => t.startsWith('This session is being continued')), `start=${start}`).toBe(false)
    }
  })
})

function getHooksOnClientLaunched(store) {
  return store.getHookCorrelation(SID).hooksOnClientLaunched.length
}
