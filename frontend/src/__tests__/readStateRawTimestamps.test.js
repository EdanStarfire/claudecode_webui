import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

// Issue #2488 (PR-C): unread / "has a finished turn" decisions use the counters
// (finished_turn_count / read_up_to), never the clock fields. Raw reads of last_viewed_at /
// last_completion_at are allowed ONLY where a time is the point: activity labels, the turn
// panel's "since you last looked" boundary and staleness signature, and the store's
// readThroughMs. A new use anywhere else fails here with file:line.
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FIELD = /\b(last_viewed_at|last_completion_at)\b/
const ALLOWED = {
  'utils/atAGlance.js': 'finishedAtMs: finish time label and order of the Unread list',
  'utils/portfolioLabels.js': 'activityMs: newest activity time',
  'components/portfolio/PortfolioSessionRow.vue': 'sinceMs: unread age label',
  'components/project/ProjectOverview.vue': 'lastActive label',
  'components/legion/MinionTreeNode.vue': 'lastActive label',
  'composables/usePortfolioTurnPanel.js': 'staleness signature',
  'stores/session.js': 'readThroughMs (timestamps stay dual-written) and comments',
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

describe('raw timestamp reads (issue #2488)', () => {
  const files = walk(SRC)

  it('scans the whole source tree', () => {
    expect(files.length).toBeGreaterThan(100)
  })

  it('only the allow-listed files mention last_viewed_at / last_completion_at', () => {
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

  it('every allow-list entry still exists and still uses a field (no stale entries)', () => {
    for (const rel of Object.keys(ALLOWED)) {
      expect(readFileSync(path.join(SRC, rel), 'utf8'), rel).toMatch(FIELD)
    }
  })
})
