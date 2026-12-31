// Issue #2682: the top bar gradient. Equal shares in the given order; between neighbours a wide, cubic-eased blend
// made only of color-mix(in oklab) of THOSE TWO tokens, so no other state's colour ever appears.

const TOKEN = { working: '--pf-st-processing', waiting: '--pf-st-paused', error: '--pf-st-error', none: '--pf-st-stopped' }
export const BLEND_STEPS = 8
export const BLEND_MAX = 0.3 // share of the bar a blend spans at most (centred on the boundary)

const easeCubic = (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2)
const r = (n) => Math.round(n * 100) / 100

/** @param {string[]} buckets present accent buckets in display order ([] = gray) @returns {string} CSS gradient */
export function accentGradient(buckets) {
  const list = buckets.length ? buckets : ['none']
  const color = (b) => `var(${TOKEN[b]})`
  if (list.length === 1) return `linear-gradient(to right, ${color(list[0])}, ${color(list[0])})`
  const n = list.length
  const band = Math.min(BLEND_MAX, 0.6 / n) // fraction of the bar
  const stops = []
  list.forEach((b, i) => {
    const from = i === 0 ? 0 : i / n + band / 2
    const to = i === n - 1 ? 1 : (i + 1) / n - band / 2
    stops.push(`${color(b)} ${r(from * 100)}%`, `${color(b)} ${r(to * 100)}%`)
    if (i < n - 1) {
      const start = to
      for (let k = 1; k < BLEND_STEPS; k++) {
        const t = k / BLEND_STEPS
        const pct = r(easeCubic(t) * 100)
        stops.push(`color-mix(in oklab, ${color(list[i + 1])} ${pct}%, ${color(b)}) ${r((start + band * t) * 100)}%`)
      }
    }
  })
  return `linear-gradient(to right in oklab, ${stops.join(', ')})`
}
