import { describe, it, expect } from 'vitest'
import {
  findUnknownVariables,
  validateUserAgent,
  resolveUserAgent,
  hasUserAgentHeader,
  MAX_USER_AGENT_LENGTH,
} from '../mcpUserAgent'

const VALUES = { claude_code_version: '2.1.309', webui_version: '1.6.0' }

describe('mcpUserAgent', () => {
  it('resolves known variables and falls back to unknown', () => {
    expect(resolveUserAgent('claude-cli/{claude_code_version} (webui {webui_version})', VALUES))
      .toBe('claude-cli/2.1.309 (webui 1.6.0)')
    expect(resolveUserAgent('x/{webui_version}', null)).toBe('x/unknown')
    expect(resolveUserAgent('   ', VALUES)).toBe('')
  })

  it('finds unknown variables once each', () => {
    expect(findUnknownVariables('{a} {webui_version} {a} {b}')).toEqual(['a', 'b'])
  })

  it('accepts empty and valid templates', () => {
    expect(validateUserAgent('')).toBeNull()
    expect(validateUserAgent(' MyOrg/1.0 {webui_version} ')).toBeNull()
  })

  it.each([
    ['a\nb', /Control/],
    ['a\tb', /Control/],
    ['café', /ASCII/],
    ['${secret:X}', /Secret/],
    ['{nope}', /Unknown variable \{nope\}/],
    ['a{b', /Unbalanced/],
    ['a'.repeat(MAX_USER_AGENT_LENGTH + 1), /Longer/],
  ])('rejects %j', (value, re) => {
    expect(validateUserAgent(value)).toMatch(re)
  })

  it('detects a User-Agent header case-insensitively', () => {
    expect(hasUserAgentHeader({ 'user-AGENT': 'x' })).toBe(true)
    expect(hasUserAgentHeader({ Authorization: 'x' })).toBe(false)
    expect(hasUserAgentHeader(undefined)).toBe(false)
  })
})
