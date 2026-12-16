import { describe, it, expect } from 'vitest'
import { mergeBoundProfiles } from '@/utils/inheritedProfileConfig'

const profiles = {
  pM: { config: { provider_catalog_id: 'catA', x: 1 } },
  pI: { config: { docker_enabled: true, x: 2 } },
  pE: { config: {} },
}
const get = (id) => profiles[id]

describe('mergeBoundProfiles', () => {
  it('merges every area profile', () => {
    expect(mergeBoundProfiles({ model: 'pM', isolation: 'pI' }, get))
      .toEqual({ provider_catalog_id: 'catA', docker_enabled: true, x: 2 })
  })
  it('later (insertion order) profile wins', () => {
    expect(mergeBoundProfiles({ isolation: 'pI', model: 'pM' }, get).x).toBe(1)
  })
  it('skips missing profiles, null ids and null map', () => {
    expect(mergeBoundProfiles({ model: 'nope', isolation: null, f: 'pE' }, get)).toEqual({})
    expect(mergeBoundProfiles(null, get)).toEqual({})
    expect(mergeBoundProfiles(undefined, get)).toEqual({})
  })
  it('does not mutate profile configs', () => {
    mergeBoundProfiles({ model: 'pM', isolation: 'pI' }, get)
    expect(profiles.pM.config).toEqual({ provider_catalog_id: 'catA', x: 1 })
  })
})
