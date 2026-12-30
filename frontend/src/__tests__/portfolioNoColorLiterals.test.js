import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

// Issue #2428 (AC13): Portfolio files use theme tokens only. The single literal-allowed file is
// assets/portfolio-theme.css. There is no inline escape hatch: rename or use a token.
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ALLOWLIST = ['assets/portfolio-theme.css']
const MIN_FILES = 6

const NAMED = [
  'white', 'black', 'red', 'green', 'blue', 'gray', 'grey', 'orange', 'yellow', 'purple', 'pink',
  'brown', 'cyan', 'magenta', 'lime', 'maroon', 'navy', 'olive', 'teal', 'silver', 'aqua', 'fuchsia',
  'gold', 'indigo', 'violet', 'crimson', 'coral', 'salmon', 'tomato', 'khaki', 'beige', 'ivory',
  'lavender', 'turquoise', 'tan', 'plum', 'orchid', 'azure', 'darkred', 'darkblue', 'darkgreen',
  'lightgray', 'lightgrey', 'darkgray', 'darkgrey', 'lightblue', 'lightgreen', 'slategray',
  'dimgray', 'whitesmoke', 'gainsboro', 'darkorange', 'orangered', 'rebeccapurple', 'lightcoral',
  'hotpink', 'deeppink', 'firebrick', 'seagreen', 'royalblue', 'skyblue', 'steelblue', 'slateblue',
  'goldenrod', 'chocolate', 'sienna', 'peru', 'wheat', 'linen', 'snow', 'mintcream', 'honeydew',
]
const HEX = /(^|[^\w&-])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])/i
const FUNC = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i
// A named colour in a value position: after `:` (CSS property / inline style / object style) or in
// an SVG presentation attribute (fill/stroke/color/stop-color...).
const NAMED_RE = new RegExp(
  `(?:[:]\\s*|\\b(?:fill|stroke|color|stop-color|flood-color)\\s*=\\s*["'])(?:[^;"'}]*\\s)?(?:${NAMED.join('|')})(?![\\w-])`,
  'i'
)

// Comments cannot paint, and the project cites issues as `#2428` (which looks like a short hex), so
// block comments, HTML comments and whole-line `//` comments are ignored. Code and values are not.
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/^\s*\/\/.*$/gm, ' ')
}

// A string that is exactly a colour name ('red', "orange"): JS style objects, ternaries, arrays.
const QUOTED_NAMED_RE = new RegExp(`(['"\`])\\s*(?:${NAMED.join('|')})\\s*\\1`, 'i')

export function findLiterals(source) {
  const text = stripComments(source)
  const hits = []
  if (HEX.test(text)) hits.push('hex')
  if (FUNC.test(text)) hits.push('function')
  if (NAMED_RE.test(text) || QUOTED_NAMED_RE.test(text)) hits.push('named')
  return hits
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name)
    if (statSync(p).isDirectory()) {
      if (name === '__tests__') continue
      walk(p, out)
    } else out.push(p)
  }
  return out
}

function portfolioFiles() {
  return walk(SRC)
    .filter((f) => /\.(vue|js|css)$/.test(f) && !/\.test\.js$/.test(f))
    .filter((f) => /portfolio|ataglance|at-a-glance|followuphistory|followups?button/i.test(path.relative(SRC, f)))
    .filter((f) => !ALLOWLIST.includes(path.relative(SRC, f).split(path.sep).join('/')))
}

describe('findLiterals self-tests', () => {
  it.each([
    ['color: #fff;', 'hex'],
    ['background: #1a2b3c', 'hex'],
    ['border: 1px solid rgba(0, 0, 0, 0.2)', 'function'],
    ['color: hsl(10, 20%, 30%)', 'function'],
    ['<path fill="#fff" />', 'hex'],
    ['color: red;', 'named'],
    ['background: 1px solid white', 'named'],
    ['<circle fill="orange"/>', 'named'],
    ['color: oklch(0.5 0.1 20)', 'function'],
    [`:style="{ color: 'red' }"`, 'named'],
    ["const c = ok ? 'green' : 'orange'", 'named'],
  ])('flags %s', (src, kind) => {
    expect(findLiterals(src)).toContain(kind)
  })

  it.each([
    'color: var(--pf-text);',
    'background: color-mix(in srgb, var(--pf-accent) 14%, transparent);',
    '<a href="#main">x</a>',
    '<span>&#8250;</span>',
    'color: currentColor; background: transparent; border-color: inherit',
    '.red-flag { margin: 0 }',
    "const label = 'Red alert'",
    '// Issue #2428: comment\n/* see #2428 */ color: var(--pf-text)',
    '<!-- #abc123 -->',
    "const label = 'Red alert'; const n = 'orange juice'",
  ])('does not flag %s', (src) => {
    expect(findLiterals(src)).toEqual([])
  })
})

describe('Portfolio files carry no colour literals', () => {
  it('allowlist has exactly one entry and the file exists', () => {
    expect(ALLOWLIST).toEqual(['assets/portfolio-theme.css'])
    expect(existsSync(path.join(SRC, ALLOWLIST[0]))).toBe(true)
  })

  it('the scan finds enough Portfolio files (a rename cannot silently empty it)', () => {
    expect(portfolioFiles().length).toBeGreaterThanOrEqual(MIN_FILES)
  })

  it('no literals in any scanned file', () => {
    const bad = []
    for (const f of portfolioFiles()) {
      const hits = findLiterals(readFileSync(f, 'utf8'))
      if (hits.length) bad.push(`${path.relative(SRC, f)}: ${hits.join(',')}`)
    }
    expect(bad).toEqual([])
  })
})
