// Issue #2535: width rules of the Portfolio turn panel (pure, no DOM). The panel is anchored right, so the width
// is the distance from the right edge. A stored width is a FRACTION of the viewport (so a monitor or window
// change stays sensible) and is clamped at use, never rewritten.
export const PANEL_W_DEFAULT = 760
export const PANEL_W_FLOOR = 420
export const PANEL_PHONE_QUERY = '(max-width: 600px)'
export const PANEL_PHONE_MAX = 600
export const PANEL_STEP = 16
export const PANEL_STEP_LARGE = 64
// hard range of a stored fraction; anything else is ignored (= default)
export const FRACTION_MIN = 0.2
export const FRACTION_MAX = 0.9

/** `{min, max, def}` in px for a viewport width: about 1/3 to 2/3, floor 420, max never below min.
 *  `reserve` (px, issue #2538 split view) is the room the timeline must keep: the maximum also leaves it free. */
export function panelWidthBounds(vw, reserve = 0) {
  const w = Number.isFinite(vw) && vw > 0 ? vw : 1280
  const min = Math.max(PANEL_W_FLOOR, Math.round(w / 3))
  const max = Math.max(min, Math.min(Math.round((w * 2) / 3), reserve > 0 ? w - reserve : Infinity))
  const def = Math.min(max, Math.max(min, PANEL_W_DEFAULT))
  return { min, max, def }
}

export function clampPanelWidth(px, vw, reserve = 0) {
  const { min, max, def } = panelWidthBounds(vw, reserve)
  const n = Number.isFinite(px) ? Math.round(px) : def
  return Math.min(max, Math.max(min, n))
}

/** A stored value as a fraction in the hard range, else null (= default). */
export function parseStoredFraction(raw) {
  if (typeof raw !== 'string' || !/^\d?\.\d{1,6}$|^1$/.test(raw.trim())) return null
  const n = Number(raw.trim())
  return n >= FRACTION_MIN && n <= FRACTION_MAX ? n : null
}

export const toFraction = (px, vw) => Math.round((px / vw) * 10000) / 10000
