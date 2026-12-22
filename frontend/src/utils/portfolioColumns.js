// Issue #2470: Session column width. Defaults mirror the CSS custom property in PortfolioRows.vue
// (`--pf-name-w`; a unit test asserts the two agree); the phone value stays 168 pending the owner's pick.
export const NAME_W_DEFAULT = Object.freeze({ desktop: 320, phone: 168 })
export const ACT_W_DEFAULT = Object.freeze({ desktop: 124, phone: 100 })
export const PHONE_QUERY = '(max-width: 767.98px)'

// Hard range of a stored value; anything else is ignored (= default).
export const STORED_MIN = 100
export const STORED_MAX = 800

const MIN = Object.freeze({ desktop: 140, phone: 120 })
const MIN_SELECT = 140 // checkbox + caret + dot + menu button still fit
const DESKTOP_CAP = 640
const DESKTOP_TRACK_MIN = 360
const PHONE_TRACK_MIN = 48

/** A stored value as an integer in the hard range, else null (= default). */
export function parseStoredWidth(raw) {
  if (typeof raw !== 'string' || !/^\d{3}$/.test(raw.trim())) return null
  const n = Number(raw.trim())
  return n >= STORED_MIN && n <= STORED_MAX ? n : null
}

export function nameWidthBounds({ phone = false, gridW = 0, actW = 0, selectMode = false } = {}) {
  const cls = phone ? 'phone' : 'desktop'
  const def = NAME_W_DEFAULT[cls]
  const act = actW || ACT_W_DEFAULT[cls]
  const room = gridW > 0
    ? (phone ? gridW - act - PHONE_TRACK_MIN : Math.min(DESKTOP_CAP, gridW - act - DESKTOP_TRACK_MIN))
    : (phone ? def : DESKTOP_CAP)
  const min = selectMode ? Math.max(MIN[cls], MIN_SELECT) : MIN[cls]
  const max = Math.max(def, room, min)
  return { min, max, def }
}

export function clampNameWidth(px, opts = {}) {
  const { min, max } = nameWidthBounds(opts)
  const n = Number.isFinite(px) ? Math.round(px) : nameWidthBounds(opts).def
  return Math.min(max, Math.max(min, n))
}
