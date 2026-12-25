import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

// Issue #2428: token completeness + contrast / distinguishability gates for portfolio-theme.css.
const dir = path.dirname(fileURLToPath(import.meta.url))
const read = (f) => readFileSync(path.join(dir, '..', f), 'utf8')
const THEMES = ['light', 'dark', 'sensitive-light', 'sensitive-dark']
const TOKENS = [
  'bg', 'card', 'panel', 'line', 'text', 'muted', 'header', 'accent', 'accent-btn', 'on-accent',
  'accent-soft', 'st-processing', 'st-paused', 'st-error', 'st-idle', 'st-unread', 'st-stopped',
  'st-unread-edge',
]
const STATUSES = ['processing', 'paused', 'error', 'idle', 'unread', 'stopped']
// The single documented exemption (plan Revision 4): fill threshold only; the ring edge carries 3:1.
const FILL_EXEMPTIONS = { 'sensitive-light': { unread: 2.4 } }

function stripComments(css) { return css.replace(/\/\*[\s\S]*?\*\//g, '') }

// Collect declarations per theme, in source order, later wins (as the cascade does for equal specificity).
function collect(css, into) {
  const re = /([^{}]+)\{([^{}]*)\}/g
  let m
  while ((m = re.exec(stripComments(css)))) {
    const themes = [...m[1].matchAll(/\[data-bs-theme="([^"]+)"\]/g)].map((x) => x[1])
    if (!themes.length) continue
    const decls = [...m[2].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)]
    for (const t of themes) for (const d of decls) into[t][d[1]] = d[2].trim()
  }
}
const vars = Object.fromEntries(THEMES.map((t) => [t, {}]))
collect(read('styles.css'), vars)
collect(read('portfolio-theme.css'), vars)

function splitArgs(s) {
  const out = []
  let depth = 0
  let cur = ''
  for (const ch of s) {
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = '' } else cur += ch
  }
  out.push(cur.trim())
  return out
}

function hexToRgb(h) {
  let x = h.slice(1)
  if (x.length === 3) x = x.split('').map((c) => c + c).join('')
  return [0, 2, 4].map((i) => parseInt(x.slice(i, i + 2), 16))
}

// Resolve a value to [r,g,b] (0-255, may be fractional after mixing).
function resolve(theme, value, depth = 0) {
  if (depth > 20) throw new Error('var cycle ' + value)
  const v = value.trim()
  if (v.startsWith('#')) return hexToRgb(v)
  let m = v.match(/^var\((--[\w-]+)\)$/)
  if (m) {
    if (!(m[1] in vars[theme])) throw new Error(`${theme}: undefined ${m[1]}`)
    return resolve(theme, vars[theme][m[1]], depth + 1)
  }
  m = v.match(/^color-mix\(in srgb,(.*)\)$/s)
  if (m) {
    const [a, b] = splitArgs(m[1])
    const parse = (s) => {
      const p = s.match(/^(.*?)\s+([\d.]+)%$/)
      return p ? { c: resolve(theme, p[1], depth + 1), p: parseFloat(p[2]) } : { c: resolve(theme, s, depth + 1), p: null }
    }
    const A = parse(a)
    const B = parse(b)
    const pa = A.p ?? (B.p != null ? 100 - B.p : 50)
    const pb = B.p ?? 100 - pa
    const tot = pa + pb
    return A.c.map((x, i) => (x * pa + B.c[i] * pb) / tot)
  }
  throw new Error(`unresolvable: ${value}`)
}
const tok = (theme, name) => resolve(theme, `var(--pf-${name})`)

const lin = (c) => { const s = c / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 }
const lum = (rgb) => { const [r, g, b] = rgb.map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }

function lab(rgb) {
  const [r, g, b] = rgb.map(lin)
  const X = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047
  const Y = 0.2126729 * r + 0.7151522 * g + 0.072175 * b
  const Z = (0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883
  const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116)
  return [116 * f(Y) - 16, 500 * (f(X) - f(Y)), 200 * (f(Y) - f(Z))]
}
const dE = (a, b) => Math.hypot(...lab(a).map((v, i) => v - lab(b)[i]))

// Machado 2009, severity 1.0, applied in linear RGB.
const CVD = {
  protan: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  deutan: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.01182, 0.04294, 0.968881]],
}
function simulate(rgb, kind) {
  const l = rgb.map(lin)
  const out = CVD[kind].map((row) => Math.min(1, Math.max(0, row[0] * l[0] + row[1] * l[1] + row[2] * l[2])))
  return out.map((c) => 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055))
}
const dECvd = (a, b, kind) => dE(simulate(a, kind), simulate(b, kind))

describe('portfolio-theme.css tokens', () => {
  it('defines all 18 tokens for all four themes', () => {
    expect(TOKENS).toHaveLength(18)
    for (const t of THEMES) for (const n of TOKENS) expect(() => tok(t, n), `${t} ${n}`).not.toThrow()
  })

  it.each(THEMES)('%s: text pairs >= 4.5:1', (t) => {
    const c = (n) => tok(t, n)
    const pairs = [
      ['text', 'bg'], ['text', 'card'], ['text', 'panel'], ['text', 'header'],
      ['muted', 'bg'], ['muted', 'card'], ['muted', 'panel'],
      ['accent', 'bg'], ['accent', 'panel'], ['accent', 'accent-soft'],
      ['on-accent', 'accent-btn'],
    ]
    for (const [f, b] of pairs) expect(ratio(c(f), c(b)), `${t} ${f}/${b}`).toBeGreaterThanOrEqual(4.5)
  })

  it.each(THEMES)('%s: status glyph colours >= 3:1 on bg/card/panel (one documented exemption)', (t) => {
    for (const s of STATUSES) {
      const min = FILL_EXEMPTIONS[t]?.[s] ?? 3
      for (const b of ['bg', 'card', 'panel']) {
        expect(ratio(tok(t, `st-${s}`), tok(t, b)), `${t} ${s}/${b}`).toBeGreaterThanOrEqual(min)
      }
    }
  })

  it('the exemption list has exactly the one approved entry', () => {
    expect(FILL_EXEMPTIONS).toEqual({ 'sensitive-light': { unread: 2.4 } })
  })

  it.each(THEMES)('%s: unread ring edge >= 3:1 on bg/card/panel', (t) => {
    for (const b of ['bg', 'card', 'panel']) {
      expect(ratio(tok(t, 'st-unread-edge'), tok(t, b)), `${t} edge/${b}`).toBeGreaterThanOrEqual(3)
    }
  })

  it.each(THEMES)('%s: statuses are pairwise distinguishable (dE76 >= 9)', (t) => {
    for (let i = 0; i < STATUSES.length; i++) {
      for (let j = i + 1; j < STATUSES.length; j++) {
        const d = dE(tok(t, `st-${STATUSES[i]}`), tok(t, `st-${STATUSES[j]}`))
        expect(d, `${t} ${STATUSES[i]}~${STATUSES[j]}`).toBeGreaterThanOrEqual(9)
      }
    }
  })

  it.each(THEMES)('%s: unread~error >= 15 under protanopia and deuteranopia', (t) => {
    const u = tok(t, 'st-unread')
    const e = tok(t, 'st-error')
    expect(dECvd(u, e, 'protan'), `${t} protan`).toBeGreaterThanOrEqual(15)
    expect(dECvd(u, e, 'deutan'), `${t} deutan`).toBeGreaterThanOrEqual(15)
  })

  it.each(['light', 'sensitive-light'])('%s: warm statuses are separated (normal vision)', (t) => {
    const g = (n) => tok(t, `st-${n}`)
    expect(dE(g('unread'), g('error'))).toBeGreaterThanOrEqual(25)
    expect(dE(g('unread'), g('paused'))).toBeGreaterThanOrEqual(20)
    expect(dE(g('paused'), g('error'))).toBeGreaterThanOrEqual(25)
  })

  it('reports CVD minima (never fails: shape carries those pairs)', () => {
    const rows = []
    for (const t of THEMES) {
      for (const k of ['protan', 'deutan']) {
        let min = Infinity
        for (let i = 0; i < STATUSES.length; i++) {
          for (let j = i + 1; j < STATUSES.length; j++) {
            min = Math.min(min, dECvd(tok(t, `st-${STATUSES[i]}`), tok(t, `st-${STATUSES[j]}`), k))
          }
        }
        rows.push(`${t} ${k} min dE76 ${min.toFixed(1)}`)
      }
    }
    expect(rows).toHaveLength(8)
  })

  it('uses the approved literal values', () => {
    expect(vars['sensitive-light']['--pf-st-unread']).toBe('#f97316')
    expect(vars.light['--pf-st-unread']).toBe('#e8630a')
    expect(vars['sensitive-dark']['--pf-st-unread']).toBe('#fb923c')
    expect(vars.dark['--pf-st-unread']).toBe('#fb923c')
  })
})

// Issue #2448 (AC10): the end marker's halo (the row background: card at rest, accent-soft on
// hover) must separate a same-colored marker from the stint beneath it, in every theme.
describe('end marker halo (#2448)', () => {
  const rowSrc = readFileSync(path.join(dir, '../../components/portfolio/PortfolioSessionRow.vue'), 'utf8')
  it('--pf-row-bg is the card at rest and accent-soft on hover (the colors tested below)', () => {
    expect(rowSrc).toMatch(/\.pf-session-row \{ --pf-row-bg: var\(--pf-card\);/)
    expect(rowSrc).toMatch(/\.pf-session-row:hover \{ --pf-row-bg: var\(--pf-accent-soft\); \}/)
  })
  // Documented floors where the token pair measures under 3:1 (tokens are out of scope for #2448):
  // the paused hatch on the hover background in `light` (2.69; hue distance dE ~81 still gates it)
  // and the unread ring fill in the two light themes, the same exemption FILL_EXEMPTIONS grants the
  // ring fill: its edge circles carry the 3:1 (asserted below for every theme).
  const UNREAD_RING_FLOOR = { 'light/accent-soft': 2.5, 'sensitive-light/card': 2.5, 'sensitive-light/accent-soft': 2 }
  const HALO_EXEMPTIONS = { 'light/accent-soft/paused': 2.5 }
  for (const theme of THEMES) {
    for (const halo of ['card', 'accent-soft']) {
      it(`${theme}: halo ${halo} separates every state color`, () => {
        const h = tok(theme, halo)
        for (const st of ['processing', 'paused', 'error']) {
          const c = tok(theme, `st-${st}`)
          expect(ratio(h, c), `${st} vs ${halo}`).toBeGreaterThanOrEqual(HALO_EXEMPTIONS[`${theme}/${halo}/${st}`] ?? 3)
          expect(dE(h, c), `${st} dE vs ${halo}`).toBeGreaterThanOrEqual(9)
        }
        expect(ratio(h, tok(theme, 'st-idle')), 'idle ring').toBeGreaterThanOrEqual(3)
        expect(ratio(h, tok(theme, 'st-unread')), 'unread ring').toBeGreaterThanOrEqual(UNREAD_RING_FLOOR[`${theme}/${halo}`] ?? 3)
        expect(ratio(h, tok(theme, 'st-unread-edge')), 'unread edge').toBeGreaterThanOrEqual(3)
      })
    }
  }
})

// Issue #2537: earlier-run placeholder and reset ticks are distinguishable on every row surface.
describe('earlier runs placeholder and ticks (#2537)', () => {
  it.each(THEMES)('%s: placeholder vs row background >= 1.5:1, tick vs placeholder and vs background >= 3:1', (t) => {
    const past = tok(t, 'run-past')
    const tick = tok(t, 'run-tick')
    for (const surface of ['card', 'accent-soft', 'bg']) {
      expect(ratio(past, tok(t, surface)), `${t} placeholder / ${surface}`).toBeGreaterThanOrEqual(1.5)
      expect(ratio(tick, tok(t, surface)), `${t} tick / ${surface}`).toBeGreaterThanOrEqual(3)
    }
    expect(ratio(tick, past), `${t} tick / placeholder`).toBeGreaterThanOrEqual(3)
  })
})

// Issue #2463: idle is one green family (emerald) in all four themes.
describe('idle green (#2463)', () => {
  // The real selected-row background (P9, #2467), read from the component CSS.
  const rowSrc = readFileSync(path.join(dir, '../../components/portfolio/PortfolioSessionRow.vue'), 'utf8')
  const SELECTED_EXPR = rowSrc.match(/\[data-selected='true'\] \{ --pf-row-bg: (color-mix\([^;]*\)); \}/)?.[1]
  const LIGHT = ['light', 'sensitive-light']
  const hue = (rgb) => {
    const [, a, b] = lab(rgb)
    return ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360
  }
  const chroma = (rgb) => Math.hypot(...lab(rgb).slice(1))

  it('uses the approved idle literals', () => {
    expect(vars.light['--pf-st-idle']).toBe('#047857')
    expect(vars.dark['--pf-st-idle']).toBe('#34d399')
    expect(vars['sensitive-light']['--pf-st-idle']).toBe('#047857')
    expect(vars['sensitive-dark']['--pf-st-idle']).toBe('#34d399')
  })

  it.each(THEMES)('%s: idle >= 3:1 on bg, card, panel, hover and the selected row', (t) => {
    const idle = tok(t, 'st-idle')
    expect(SELECTED_EXPR, 'selected row background expression').toBeTruthy()
    const selected = resolve(t, SELECTED_EXPR)
    for (const [name, bg] of [['bg', tok(t, 'bg')], ['card', tok(t, 'card')], ['panel', tok(t, 'panel')],
      ['hover', tok(t, 'accent-soft')], ['selected', selected]]) {
      expect(ratio(idle, bg), `${t} idle vs ${name}`).toBeGreaterThanOrEqual(3)
    }
  })

  it.each(THEMES)('%s: idle is a saturated green (hue 140-175, chroma >= 30, L* band by theme)', (t) => {
    const idle = tok(t, 'st-idle')
    const h = hue(idle)
    const L = lab(idle)[0]
    expect(h, `${t} hue`).toBeGreaterThanOrEqual(140)
    expect(h, `${t} hue`).toBeLessThanOrEqual(175)
    expect(chroma(idle), `${t} chroma`).toBeGreaterThanOrEqual(30)
    const [lo, hi] = LIGHT.includes(t) ? [38, 52] : [70, 85]
    expect(L, `${t} L*`).toBeGreaterThanOrEqual(lo)
    expect(L, `${t} L*`).toBeLessThanOrEqual(hi)
  })

  it.each(THEMES)('%s: idle vs stopped dE76 >= 25', (t) => {
    expect(dE(tok(t, 'st-idle'), tok(t, 'st-stopped'))).toBeGreaterThanOrEqual(25)
  })
})

// Issue #2487 (P14, AC8): the complete re-measure. Every status color and the unread ring edge against every
// surface a marker, ring, hatch or dot can sit on: page, card, panel, the row hover and the selected row.
describe('status shapes on every row surface (#2487)', () => {
  const rowSrc = readFileSync(path.join(dir, '../../components/portfolio/PortfolioSessionRow.vue'), 'utf8')
  const SELECTED_EXPR = rowSrc.match(/\[data-selected='true'\] \{ --pf-row-bg: (color-mix\([^;]*\)); \}/)?.[1]
  const surfaces = (t) => ({
    bg: tok(t, 'bg'), card: tok(t, 'card'), panel: tok(t, 'panel'), hover: tok(t, 'accent-soft'), selected: resolve(t, SELECTED_EXPR),
  })
  const SHAPES = [...STATUSES.map((s) => `st-${s}`), 'st-unread-edge']
  // The sub-3:1 pairs (WCAG 1.4.11 non-text contrast), measured 2026-12-23. The hover cases (light paused 2.69, the unread
  // fills) were accepted in #2448; the selected-row cases and light unread hover are new in this re-measure and are reported
  // to the owner (no token change here). The state is never carried by color alone: the unread ring edge is >= 3:1 on every
  // surface (asserted below), paused has its hatch shape and the row text says "paused". Floors are the measured ratio to
  // 0.01 (0.005 tolerance); a token change that makes one worse fails here.
  const ACCEPTED = {
    'light/st-paused/hover': 2.69,
    'light/st-paused/selected': 2.22,
    'light/st-unread/hover': 2.74,
    'light/st-unread/selected': 2.26,
    'sensitive-light/st-paused/selected': 2.44,
    'sensitive-light/st-unread/bg': 2.62,
    'sensitive-light/st-unread/card': 2.62,
    'sensitive-light/st-unread/panel': 2.45,
    'sensitive-light/st-unread/hover': 2.09,
    'sensitive-light/st-unread/selected': 1.7,
  }
  const rows = []
  for (const t of THEMES) {
    for (const [sName, bg] of Object.entries(surfaces(t))) {
      for (const sh of SHAPES) rows.push({ t, sh, sName, r: ratio(tok(t, sh), bg) })
    }
  }

  it('the unread ring edge, which carries the unread state where its fill is an exception, is >= 3:1 on every surface', () => {
    for (const x of rows.filter((y) => y.sh === 'st-unread-edge')) expect(x.r, `${x.t}/${x.sName}`).toBeGreaterThanOrEqual(3)
  })

  it('prints the full table (evidence; never fails)', () => {
    const lines = ['theme | shape | ' + Object.keys(surfaces('light')).join(' | ')]
    for (const t of THEMES) for (const sh of SHAPES) {
      lines.push(`${t} | ${sh} | ` + Object.keys(surfaces(t)).map((s) => rows.find((x) => x.t === t && x.sh === sh && x.sName === s).r.toFixed(2)).join(' | '))
    }
    if (process.env.PORTFOLIO_CONTRAST_TABLE) process.stdout.write(lines.join('\n') + '\n')
    expect(rows).toHaveLength(THEMES.length * 5 * SHAPES.length)
  })

  it('every pair is >= 3:1 unless it is a recorded accepted exception, and exceptions never get worse', () => {
    const bad = rows.filter((x) => x.r < 3 && !(`${x.t}/${x.sh}/${x.sName}` in ACCEPTED))
    expect(bad.map((x) => `${x.t}/${x.sh}/${x.sName} ${x.r.toFixed(2)}`)).toEqual([])
    for (const [k, floor] of Object.entries(ACCEPTED)) {
      const [t, sh, s] = k.split('/')
      const x = rows.find((y) => y.t === t && y.sh === sh && y.sName === s)
      expect(x.r, k).toBeGreaterThanOrEqual(floor - 0.005)
      expect(x.r, `${k} is no longer an exception: remove it from ACCEPTED`).toBeLessThan(3)
    }
  })
})
