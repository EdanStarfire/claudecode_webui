import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

// Issues #2488 / #2489: unread / "has a finished turn" decisions use the counters
// (finished_turn_count / read_up_to), never a clock. last_viewed_at no longer exists; raw reads
// of last_completion_at (the "last completion" fact) are allowed ONLY where a time is the point:
// activity labels, finish-time order and the turn panel's staleness signature. The "since you
// last looked" boundary comes from read_through_at through sessionStore.readThroughMs. A new use
// anywhere else fails here with file:line.
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FIELD = /\b(last_viewed_at|last_completion_at)\b/
const FORBIDDEN = /\blast_viewed_at\b/
const ALLOWED = {
  'utils/atAGlance.js': 'finishedAtMs: finish time label and order of the Unread list',
  'utils/portfolioLabels.js': 'activityMs: newest activity time',
  'components/portfolio/PortfolioSessionRow.vue': 'sinceMs: unread age label',
  'composables/usePortfolioTurnPanel.js': 'staleness signature',
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules' || name === 'test-utils') continue
      walk(full, out)
    } else if (/\.(js|vue|ts)$/.test(name) && !/\.test\.|\.spec\./.test(name)) {
      out.push(full)
    }
  }
  return out
}

describe('raw timestamp reads (issues #2488, #2489)', () => {
  const files = walk(SRC)

  it('scans the whole source tree', () => {
    expect(files.length).toBeGreaterThan(100)
  })

  it('only the allow-listed files mention last_completion_at', () => {
    const offenders = []
    for (const file of files) {
      const rel = path.relative(SRC, file).split(path.sep).join('/')
      if (rel in ALLOWED) continue
      readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        if (FIELD.test(line)) offenders.push(`${rel}:${i + 1}: ${line.trim()}`)
      })
    }
    expect(offenders, `use finished_turn_count / hasFinishedTurn instead:\n${offenders.join('\n')}`).toEqual([])
  })

  it('last_viewed_at is mentioned nowhere in the source tree', () => {
    const offenders = files.filter((file) => FORBIDDEN.test(readFileSync(file, 'utf8')))
    expect(offenders.map((f) => path.relative(SRC, f))).toEqual([])
  })

  it('every allow-list entry still exists and still uses a field (no stale entries)', () => {
    for (const rel of Object.keys(ALLOWED)) {
      expect(readFileSync(path.join(SRC, rel), 'utf8'), rel).toMatch(FIELD)
    }
  })
})
