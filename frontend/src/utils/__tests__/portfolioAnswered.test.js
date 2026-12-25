import { describe, it, expect } from 'vitest'
import { buildAnsweredView, entryFromBody, fromBody, fromTurnItem, isShownEntry, splitAnswered, splitMultiAnswer } from '../portfolioAnswered'
import { questionBody } from '../portfolioAnswer'

const OPTS = [{ label: 'Canary', description: 'Slow.' }, { label: 'Blue/green', description: 'Fast.' }]
const SINGLE = { question: 'Which rollout?', header: 'Rollout', multi_select: false, options: OPTS }
const MULTI = { question: 'Which checks?', header: 'Checks', multi_select: true, options: [{ label: 'Lint, types' }, { label: 'Unit' }, { label: 'E2E' }] }
const view = (over) => buildAnsweredView({ questions: [SINGLE, MULTI], outcome: 'answered', ...over })

describe('buildAnsweredView', () => {
  it('marks the single selected option and keeps every option with its description', () => {
    const v = view({ answers: { 'Which rollout?': 'Blue/green' } })
    const q = v.questions[0]
    expect(v.heading).toBe('You answered')
    expect(q.options.map((o) => [o.label, o.description, o.selected])).toEqual([['Canary', 'Slow.', false], ['Blue/green', 'Fast.', true]])
    expect(q.own_words).toBe(null)
    expect(q.state).toBe('answered')
  })
  it('a skipped question (key missing or empty) is labelled skipped', () => {
    const v = view({ answers: { 'Which rollout?': 'Canary', 'Which checks?': '' } })
    expect(v.questions[1].state).toBe('skipped')
    expect(v.questions[1].options.every((o) => !o.selected)).toBe(true)
  })
  it('own words on a single-select question are verbatim', () => {
    const v = view({ answers: { 'Which rollout?': '  both, with "quotes"\nand lines ' } })
    expect(v.questions[0].own_words).toBe('  both, with "quotes"\nand lines ')
    expect(v.questions[0].options.every((o) => !o.selected)).toBe(true)
  })
  it('own words equal to an option label read as that option', () => {
    expect(view({ answers: { 'Which rollout?': 'Canary' } }).questions[0].options[0].selected).toBe(true)
  })
  it('multi-select: labels containing commas, own words anywhere', () => {
    const a = view({ answers: { 'Which checks?': 'Lint, types, Unit' } }).questions[1]
    expect(a.options.map((o) => o.selected)).toEqual([true, true, false])
    expect(a.own_words).toBe(null)
    const b = view({ answers: { 'Which checks?': 'Unit, my words, with comma, E2E' } }).questions[1]
    expect(b.options.map((o) => o.selected)).toEqual([false, true, true])
    expect(b.own_words).toBe('my words, with comma')
    expect(splitMultiAnswer('only own', ['A']).own).toBe('only own')
  })
  it('notes show on a question, also a skipped one', () => {
    const v = view({ answers: { 'Which rollout?': 'Canary' }, annotations: { 'Which rollout?': { notes: 'weekdays' }, 'Which checks?': { notes: 'later' }, x: { notes: '  ' } } })
    expect(v.questions[0].note).toBe('weekdays')
    expect(v.questions[1].note).toBe('later')
    expect(v.questions[1].state).toBe('skipped')
  })
  it('denied / interrupted / failed read "Not answered" with the reason, nothing selected', () => {
    const v = view({ outcome: 'denied', reason: 'User denied permission' })
    expect(v.heading).toBe('Not answered')
    expect(v.state).toBe('not_answered')
    expect(v.reason).toBe('User denied permission')
    expect(v.questions.every((q) => q.options.every((o) => !o.selected))).toBe(true)
  })
  it('answers that could not be recovered: "unrecorded" with the raw result text', () => {
    const v = view({ outcome: 'unknown', answers: null, resultText: 'weird text' })
    expect(v.state).toBe('unrecorded')
    expect(v.resultText).toBe('weird text')
  })
})

describe('optimistic view equals the persisted view (AC8)', () => {
  const prompt = {
    toolUseId: 'tu1', askedAt: 10,
    questions: [SINGLE, MULTI].map((q) => ({ ...q, multiSelect: q.multi_select })),
    inputQuestions: [SINGLE, MULTI].map((q) => ({ question: q.question, header: q.header, multiSelect: q.multi_select, options: q.options })),
  }
  it('same answer, same view', () => {
    const body = questionBody(prompt, { 0: 'Blue/green', 1: ['Unit', '__OTHER__'] }, { 1: 'also this, ok' }, { 0: 'because speed' })
    const persisted = {
      tool_use_id: 'tu1', asked_at: 10, outcome: 'answered', reason: null, questions: prompt.inputQuestions.map((q) => ({ ...q, multi_select: q.multiSelect })),
      answers: body.updated_input.answers, answers_source: 'permission_response', annotations: body.updated_input.annotations, result_text: null,
    }
    const a = fromBody(prompt, body)
    const b = fromTurnItem(persisted)
    expect(a).toEqual(b)
    expect(JSON.stringify(a)).toBe(JSON.stringify(b))
    expect(entryFromBody(prompt, body).tool_use_id).toBe('tu1')
    expect(a.questions[1].own_words).toBe('also this, ok')
  })
})

describe('entries', () => {
  it('waiting and running entries are not shown', () => {
    expect(['answered', 'denied', 'unknown'].map((o) => isShownEntry({ outcome: o }))).toEqual([true, true, true])
    expect(isShownEntry({ outcome: 'waiting' }) || isShownEntry({ outcome: 'running' }) || isShownEntry(null)).toBe(false)
  })
  it('splits around the final message and orders by asked_at', () => {
    const e = (id, at) => ({ tool_use_id: id, asked_at: at })
    const { before, after } = splitAnswered([e('c', 30), e('a', 10), e('b', 20), e('n', null)], 25)
    expect(before.map((x) => x.tool_use_id)).toEqual(['a', 'b'])
    expect(after.map((x) => x.tool_use_id)).toEqual(['n', 'c'])
    expect(splitAnswered([e('a', 1)], undefined).after).toHaveLength(1)
  })
})
