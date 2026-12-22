import { describe, it, expect } from 'vitest'
import { answerState, answerNotice, canAllow, canDeny, sessionGrant, outcomeOf, questionsComplete, questionBody, NOTICE } from '../portfolioAnswer'
import { OTHER } from '../permissionAnswer'

const P = (o = {}) => ({ kind: 'permission', requestId: 'r', answerable: true, command: 'ls', inputTruncated: false, ...o })
const ok = { sessionState: 'paused', turnStatus: 'waiting_on_you' }

describe('answerState table', () => {
  it.each([
    [P(), ok, 'actionable'],
    [P({ kind: 'relay' }), ok, 'relay'],
    [P(), { ...ok, turnStatus: 'running' }, 'answered'],
    [P({ answerable: false }), ok, 'stale'],
    [P({ answerable: null }), ok, 'stale'],
    [P({ requestId: null }), ok, 'stale'],
    [P(), { ...ok, sessionState: 'active' }, 'stale'],
    [P(), { ...ok, sessionState: 'terminated' }, 'stale'],
    [P({ inputTruncated: true, command: null }), ok, 'too_large'],
    [P({ inputTruncated: true, command: 'partial' }), ok, 'too_large'],
    [P({ command: null }), ok, 'unsupported'],
    [{ kind: 'question', requestId: 'q', answerable: true, questions: [{ question: 'a' }], inputQuestions: [{ question: 'a' }] }, ok, 'actionable'],
    [{ kind: 'question', requestId: 'q', answerable: true, questions: [{ question: 'a' }], inputQuestions: null }, ok, 'unsupported'],
    [{ kind: 'question', requestId: 'q', answerable: true, questions: [], inputQuestions: [] }, ok, 'unsupported'],
    [null, ok, 'unsupported'],
  ])('%#', (prompt, ctx, expected) => expect(answerState(prompt, ctx)).toBe(expected))
  it('Allow only when fully reviewable; Deny also when too large', () => {
    expect([canAllow('actionable'), canAllow('too_large'), canAllow('stale')]).toEqual([true, false, false])
    expect([canDeny('actionable'), canDeny('too_large'), canDeny('stale'), canDeny('relay')]).toEqual([true, true, false, false])
  })
})

describe('sessionGrant', () => {
  const rules = { type: 'addRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'Bash', ruleContent: 'ls:*' }] }
  it('items and payload come from the same applied array', () => {
    const g = sessionGrant({ suggestions: [rules, rules, { type: 'setMode', mode: 'acceptEdits' }, { type: 'addDirectories', directories: ['/a'] }] })
    expect(g.faithful).toBe(true)
    expect(g.payload.selected_suggestions).toBe(g.applied)
    expect(g.items).toEqual(['Allow Bash(ls:*)', 'Set mode acceptEdits', 'Add directory /a'])
    expect(g.payload).toMatchObject({ decision: 'allow', apply_suggestions: true })
  })
  it.each([
    [[]], [undefined], [[{ type: 'replaceRules', rules: [] }]],
    [[rules, { type: 'weird' }]], [[{ type: 'addRules', rules: [] }]], [[{ type: 'addRules', rules: [{ ruleContent: 'x' }] }]],
    [[{ type: 'setMode' }]], [[{ ...rules, destination: 'elsewhere' }]], [[null]],
  ])('unfaithful input %# hides the grant', (suggestions) => {
    expect(sessionGrant({ suggestions })).toEqual({ faithful: false, items: [], applied: [], payload: null })
  })
})

describe('notices and outcomes', () => {
  it('maps states to one line', () => {
    expect(answerNotice('actionable', null)).toBe(null)
    expect(answerNotice('actionable', 'gone').text).toBe(NOTICE.gone)
    expect(answerNotice('answered', null).text).toBe(NOTICE.gone)
    expect(answerNotice('actionable', 'stopped').text).toBe(NOTICE.stopped)
    expect(answerNotice('stale', null).text).toBe(NOTICE.stale)
    expect(answerNotice('too_large', null)).toMatchObject({ controls: 'deny' })
    expect(answerNotice('actionable', null, { active: false }).controls).toBe(false)
    expect(answerNotice('actionable', 'error', { error: 'x' })).toMatchObject({ tone: 'error', text: 'x', controls: true })
    expect(answerNotice('relay', null)).toBe(null)
  })
  it('outcomeOf: 404 and 409 are not errors', () => {
    expect(outcomeOf({ ok: true })).toBe('ok')
    expect(outcomeOf({ ok: false, status: 404 })).toBe('gone')
    expect(outcomeOf({ ok: false, status: 409 })).toBe('gone')
    expect([0, 500, 502, 422].map((status) => outcomeOf({ ok: false, status }))).toEqual(['error', 'error', 'error', 'error'])
    expect(outcomeOf(undefined)).toBe('error')
  })
})

describe('questions', () => {
  const qs = [{ question: 'a' }, { question: 'b', multiSelect: true }]
  it('completeness needs Other text', () => {
    expect(questionsComplete(qs, { 0: 'x', 1: ['y'] })).toBe(true)
    expect(questionsComplete(qs, { 0: OTHER, 1: ['y'] }, { 0: '  ' })).toBe(false)
    expect(questionsComplete(qs, { 0: OTHER, 1: ['y', OTHER] }, { 0: 'z', 1: '' })).toBe(false)
    expect(questionsComplete(qs, { 0: 'x' })).toBe(false)
    expect(questionsComplete([], {})).toBe(false)
  })
  it('body echoes the ORIGINAL questions and trims Other text', () => {
    const original = [{ question: 'a', options: [{ label: 'L', description: 'd' }], header: 'H', multiSelect: false }]
    const body = questionBody({ questions: [{ question: 'a' }], inputQuestions: original }, { 0: OTHER }, { 0: ' hi ' })
    expect(body).toEqual({ decision: 'allow', updated_input: { questions: original, answers: { a: 'hi' } } })
  })
})
