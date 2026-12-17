import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { buildDisplayableItems } from '../displayableItems'
import { RAW_FIXTURES_ROOT } from '@/stores/__tests__/helpers/fixtureEquivalence'

// Issue #2415 regression: the existing 4/5-record compaction groups must render exactly as before.
// frontend_items.snapshot.json was generated from the UNFIXED code (00afda27) over
// compaction_regression/inputs.json; only the additive fields (state / boundary / continuation) are new.
const DIR = path.resolve(RAW_FIXTURES_ROOT, '..', 'compaction_regression')
const inputs = JSON.parse(fs.readFileSync(path.join(DIR, 'inputs.json'), 'utf-8')).cases
const snapshot = JSON.parse(fs.readFileSync(path.join(DIR, 'frontend_items.snapshot.json'), 'utf-8'))

describe('existing compaction groups render byte-identically (issue #2415, AC6)', () => {
  it.each(Object.keys(inputs))('%s', (name) => {
    const items = buildDisplayableItems({
      sessionId: 's', messages: inputs[name], toolCalls: [], legEntries: [],
      getTaskIdForLaunchToolUse: () => null, isHookMessageAttached: () => false,
    })
    const actual = items.filter(i => ['compaction', 'message', 'date_separator'].includes(i.type)).map(i =>
      i.type === 'compaction' ? { type: 'compaction', messages: i.messages, groupKey: i.groupKey }
        : i.type === 'message' ? { type: 'message', id: i.message.message_id } : { type: i.type })
    expect(JSON.parse(JSON.stringify(actual))).toEqual(snapshot[name])
    for (const item of items.filter(i => i.type === 'compaction')) expect(item.state).toBe('complete')
  })
})
