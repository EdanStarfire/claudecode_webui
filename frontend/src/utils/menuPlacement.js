// Pure placement for a fixed-position popup menu (issue #2441, P8).
// anchor / menu / viewport are plain numbers (px); the result is fixed-position coordinates.
const GAP = 4
const MARGIN = 8

/**
 * Below the anchor when it fits, else above when that fits, else the side with more room (the menu
 * then scrolls: `maxHeight`). Right edge aligned to the anchor's right edge, clamped to the viewport.
 * @returns {{left: number, top: number, placement: 'below'|'above', maxHeight: number}}
 */
export function placeMenu({ anchor, menu, viewport }) {
  const roomBelow = viewport.height - anchor.bottom - GAP - MARGIN
  const roomAbove = anchor.top - GAP - MARGIN
  let placement = 'below'
  if (menu.height > roomBelow) {
    placement = menu.height <= roomAbove || roomAbove > roomBelow ? 'above' : 'below'
  }
  const room = Math.max(0, placement === 'below' ? roomBelow : roomAbove)
  const height = Math.min(menu.height, room)
  const top = placement === 'below' ? anchor.bottom + GAP : anchor.top - GAP - height
  const maxLeft = Math.max(MARGIN, viewport.width - menu.width - MARGIN)
  const left = Math.min(Math.max(MARGIN, anchor.right - menu.width), maxLeft)
  return { left, top, placement, maxHeight: Math.max(0, Math.floor(room)) }
}
