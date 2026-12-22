import { describe, it, expect } from 'vitest'
import {
  OTHER, ruleText, parseRuleText, selectSuggestions, reconstructEditedSuggestions,
  deduplicateSuggestions, buildPermissionBody, buildAllowPayload, buildDenyPayload,
  buildApplyPayload, buildSessionAllowPayload, buildQuestionAnswer, buildQuestionPayload
} from '../permissionAnswer'

const SG = [
  { type: 'addRules', behavior: 'allow', destination: 'session',
    rules: [{ toolName: 'Bash', ruleContent: 'ls:*' }, { toolName: 'Read', ruleContent: '' }] },
  { type: 'addRules', behavior: 'allow', destination: 'session',
    rules: [{ toolName: 'Bash', ruleContent: 'ls:*' }] },
  { type: 'addDirectories', directories: ['/a', '/a'], destination: 'session' },
  { type: 'setMode', mode: 'plan', destination: 'session' }
]

describe('permissionAnswer', () => {
  it('rule text round trip', () => {
    expect(ruleText({ toolName: 'Bash', ruleContent: 'ls' })).toBe('Bash(ls)')
    expect(ruleText({ toolName: 'Read', ruleContent: '' })).toBe('Read')
    expect(parseRuleText(' Bash(a(b)) ')).toEqual({ toolName: 'Bash', ruleContent: 'a(b)' })
    expect(parseRuleText('Read')).toEqual({ toolName: 'Read', ruleContent: '' })
  })

  it('bodies match the historical REST shape', () => {
    expect(buildAllowPayload()).toEqual({ decision: 'allow', apply_suggestions: false })
    expect(buildDenyPayload()).toEqual({ decision: 'deny', apply_suggestions: false })
    expect(buildDenyPayload('no')).toEqual({ decision: 'deny', apply_suggestions: false, clarification_message: 'no' })
    expect(buildPermissionBody({ decision: 'allow', relayChoice: { promote: true } }).relay_choice).toEqual({ promote: true })
  })

  it('session allow: displayed items are exactly the applied set', () => {
    const { items, payload } = buildSessionAllowPayload(SG)
    expect(payload.selected_suggestions).toBe(items)
    expect(payload.apply_suggestions).toBe(true)
    expect(items.map(i => i.type)).toEqual(['addRules', 'addDirectories', 'setMode'])
    expect(items[1].directories).toEqual(['/a'])
  })

  it('apply with nothing selected is a plain allow', () => {
    expect(buildApplyPayload([])).toEqual({ items: [], payload: buildAllowPayload() })
  })

  it('select + reconstruct + dedupe', () => {
    const sel = selectSuggestions(SG, { '0-0': true, '0-1': false, '1-0': true, '2-0': true, '3-0': false })
    expect(sel.map(s => s._sgIdx)).toEqual([0, 1, undefined])
    const out = deduplicateSuggestions(reconstructEditedSuggestions(sel, SG, { '1-0': 'Bash(x)' }))
    expect(out[0].rules).toEqual([{ toolName: 'Bash', ruleContent: 'ls:*' }])
    expect(out[1].rules).toEqual([{ toolName: 'Bash', ruleContent: 'x' }])
    expect(JSON.stringify(out)).not.toContain('_sgIdx')
  })

  it('question answers: single, multi, Other, unanswered', () => {
    const qs = [
      { question: 'a' }, { question: 'b', multiSelect: true }, { question: 'c' }, { question: 'd', multiSelect: true }
    ]
    const ans = buildQuestionAnswer(qs, { 0: OTHER, 1: ['X', OTHER, OTHER], 2: null, 3: [] }, { 0: 'mine', 1: '' })
    expect(ans).toEqual({ a: 'mine', b: 'X' })
    expect(buildQuestionPayload(qs, ans)).toEqual({
      decision: 'allow', updated_input: { questions: qs, answers: ans }
    })
    expect(buildQuestionPayload(undefined, {}).updated_input.questions).toEqual([])
  })
})
