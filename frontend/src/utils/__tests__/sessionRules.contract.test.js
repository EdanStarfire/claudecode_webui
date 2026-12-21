import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { isRestartable } from '@/utils/sessionRules'

const py = readFileSync(resolve(__dirname, '../../../../backend/session_lifecycle.py'), 'utf8')

function parseEnum() {
  const block = py.match(/class SessionState\(Enum\):[\s\S]*?\n\n/)[0]
  return [...block.matchAll(/^\s+([A-Z_]+) = "/gm)].map(m => m[1])
}

function parseRestartable() {
  const m = py.match(/RESTARTABLE_STATES\s*=\s*frozenset\(\{([^}]*)\}\)/)
  expect(m, 'RESTARTABLE_STATES frozenset literal not found').toBeTruthy()
  return [...m[1].matchAll(/SessionState\.([A-Z_]+)/g)].map(x => x[1])
}

describe('sessionRules contract with backend/session_lifecycle.py', () => {
  it('isRestartable equals RESTARTABLE_STATES over every SessionState', () => {
    const all = parseEnum()
    const restartable = new Set(parseRestartable())
    expect(all.length).toBeGreaterThanOrEqual(7)
    for (const state of all) {
      expect(isRestartable(state), state).toBe(restartable.has(state))
      expect(isRestartable(state.toLowerCase()), state.toLowerCase()).toBe(restartable.has(state))
    }
  })

  it('unknown / missing states are not restartable', () => {
    expect(isRestartable(undefined)).toBe(false)
    expect(isRestartable(null)).toBe(false)
    expect(isRestartable('nonsense')).toBe(false)
  })
})
