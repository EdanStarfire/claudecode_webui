import { describe, it, expect } from 'vitest'
import { compareLabels, sortProviders, sortModels, modelLabel, combinedModelOptions } from '../providerOrder'

const P = (id, models = []) => ({ id, models: models.map(m => ({ id: m, litellm_model: `x/${m}` })) })

describe('providerOrder', () => {
  it('sorts case-insensitively and numeric-aware', () => {
    expect(['b', 'A', 'c'].sort(compareLabels)).toEqual(['A', 'b', 'c'])
    expect(['m10', 'm2', 'M1'].sort(compareLabels)).toEqual(['M1', 'm2', 'm10'])
  })

  it('orders digits/punctuation deterministically and ties by original index', () => {
    const a = sortModels([{ id: 'b' }, { id: '_x' }, { id: '1' }, { id: 'B' }], [])
    expect(a.map(x => x.model.id)).toEqual(['_x', '1', 'B', 'b'])
    const b = sortModels([{ id: 'b' }, { id: '_x' }, { id: '1' }, { id: 'B' }], [])
    expect(b.map(x => x.model.id)).toEqual(a.map(x => x.model.id))
  })

  it('puts favorites first, keeping original indexes', () => {
    const r = sortModels([{ id: 'a' }, { id: 'b' }, { id: 'c' }], ['c'])
    expect(r.map(x => [x.model.id, x.origIndex, x.favorite])).toEqual([
      ['c', 2, true], ['a', 0, false], ['b', 1, false],
    ])
    expect(sortProviders([P('z'), P('a'), P('m')], { providers: ['z'] }).map(e => e.id)).toEqual(['z', 'a', 'm'])
  })

  it('labels models by id, litellm name only as title', () => {
    const e = P('prov', ['claude-opus-latest'])
    e.models[0].litellm_model = 'anthropic/claude-opus-5-5'
    expect(modelLabel(e.models[0])).toBe('claude-opus-latest')
    const [o] = combinedModelOptions([e], {})
    expect(o.label).toBe('prov: claude-opus-latest')
    expect(o.title).toBe('anthropic/claude-opus-5-5')
    expect(o.alias).toBe('prov--claude-opus-latest')
  })

  it('combined list: favorite providers, then alphabetical; favorite models first', () => {
    const entries = [P('b', ['y', 'x']), P('a', ['q']), P('c', ['z', 'w'])]
    const opts = combinedModelOptions(entries, { providers: ['c'], models: { c: ['z'], b: ['y'] } })
    expect(opts.map(o => o.alias)).toEqual(['c--z', 'c--w', 'a--q', 'b--y', 'b--x'])
    expect(opts[0].label.startsWith('★ ')).toBe(true)
    expect(opts[1].label.startsWith('★ ')).toBe(false)
  })
})
