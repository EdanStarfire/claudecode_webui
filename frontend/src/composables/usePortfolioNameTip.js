import { onBeforeUnmount, ref } from 'vue'

// Issue #2470: delegated name-tooltip behaviour of the Portfolio grid (one set of listeners, no per-row
// ones). Mouse / pen: hover with a short delay. Keyboard: a row focused with :focus-visible. Touch: a long
// press on the name element. Only a TRUNCATED name gets a tip; a fitting one keeps the native description
// title untouched. While a row's tip is up the row drops its native title (`tipRowId`) so the two never
// stack. Esc hides the tip but is never consumed (it is not an Esc-registry layer).
export const HOVER_DELAY_MS = 350
export const LONG_PRESS_MS = 500
export const LONG_PRESS_MOVE_PX = 8
export const TOUCH_TIP_MS = 5000

const NAME_SEL = '[data-pf-name]'
const INTERACTIVE = 'button, a, input, label, [data-pf-no-open]'

export function isNameTruncated(el) {
  if (!el) return false
  // Issue #2746: an icon-only chip (its text hidden by the narrow-column rule) always has a tip
  if (el.hasAttribute('data-tip-always')) return true // the names of cross-project children
  if (el.hasAttribute('data-tip-icon')) return getComputedStyle(el.querySelector('.pf-chip-text') || el).display === 'none'
  if (el.scrollWidth > el.clientWidth + 1) return true
  for (const part of el.querySelectorAll('.pf-group-qual, .pf-group-leaf')) {
    if (part.scrollWidth > part.clientWidth + 1) return true
  }
  return false
}
const rowIdOf = (nameEl) => {
  const row = nameEl.closest('[data-pf-row]')
  return row?.getAttribute('data-session-id') ?? row?.getAttribute('data-group-key') ?? null
}

export function usePortfolioNameTip(gridEl, tipComp) {
  const tipRowId = ref(null)
  let active = null // name element whose tip is shown / pending
  let hoverTimer = 0
  let pressTimer = 0
  let hideTimer = 0
  let press = null
  let swallowTimer = 0
  let docBound = false

  function clearTimers() { clearTimeout(hoverTimer); clearTimeout(hideTimer); hoverTimer = 0; hideTimer = 0 }
  function cancelPress() { clearTimeout(pressTimer); pressTimer = 0; press = null }
  function unbindDoc() {
    if (!docBound) return
    docBound = false
    document.removeEventListener('keydown', onDocKey, true)
    document.removeEventListener('pointerdown', onDocDown, true)
  }
  function hide() {
    clearTimers()
    active = null
    tipRowId.value = null
    tipComp.value?.hide()
    unbindDoc()
  }
  // Esc hides without preventDefault / stopPropagation: the Esc layers (menus, selection, panel) still act.
  function onDocKey(e) { if (e.key === 'Escape') hide() }
  function onDocDown(e) { if (!(active && active.contains(e.target))) hide() }
  function bindDoc() {
    if (docBound) return
    docBound = true
    document.addEventListener('keydown', onDocKey, true)
    document.addEventListener('pointerdown', onDocDown, true)
  }

  function reveal(nameEl) {
    if (!nameEl.isConnected || !isNameTruncated(nameEl)) { hide(); return }
    bindDoc()
    tipComp.value?.show({
      text: nameEl.getAttribute('data-name-tip') || nameEl.textContent.trim(),
      desc: nameEl.getAttribute('data-name-desc') || '',
      rect: nameEl.getBoundingClientRect(),
    })
  }
  function arm(nameEl, delay) {
    hide()
    if (!isNameTruncated(nameEl)) return false
    active = nameEl
    tipRowId.value = rowIdOf(nameEl)
    if (delay > 0) hoverTimer = setTimeout(() => reveal(nameEl), delay)
    else reveal(nameEl)
    return true
  }

  function onPointerOver(e) {
    if (e.pointerType === 'touch') return
    const n = e.target?.closest?.(NAME_SEL)
    if (n === active) return
    if (!n) { if (active) hide(); return }
    arm(n, HOVER_DELAY_MS)
  }
  function onFocusIn(e) {
    const row = e.target
    if (row?.matches?.('[data-tip-icon]')) {
      let shown = true
      try { shown = row.matches(':focus-visible') } catch { /* no :focus-visible support */ }
      if (shown) arm(row, 0)
      return
    }
    if (!row?.matches?.('[data-pf-row]')) return
    let visible = true
    try { visible = row.matches(':focus-visible') } catch { /* no :focus-visible support */ }
    if (!visible) return
    const n = row.querySelector(NAME_SEL)
    if (n) arm(n, 0)
  }
  function onFocusOut(e) {
    if (e.target?.matches?.('[data-pf-row], [data-tip-icon]')) hide()
  }

  // ---- touch long-press ----
  function swallowClick(e) { e.stopPropagation(); e.preventDefault(); stopSwallow() }
  function stopSwallow() {
    clearTimeout(swallowTimer)
    gridEl.value?.removeEventListener('click', swallowClick, true)
  }
  function onPointerDown(e) {
    if (e.pointerType !== 'touch') return
    hide()
    cancelPress()
    const n = e.target?.closest?.(NAME_SEL)
    if (!n || (e.target.closest(INTERACTIVE) && !n.hasAttribute('data-tip-icon'))) return
    press = { id: e.pointerId, x: e.clientX, y: e.clientY }
    pressTimer = setTimeout(() => {
      pressTimer = 0
      press = { ...press, fired: true }
      if (!arm(n, 0)) return
      hideTimer = setTimeout(hide, TOUCH_TIP_MS)
      // the click that follows the lift must neither open the session nor toggle its selection
      gridEl.value?.addEventListener('click', swallowClick, true)
      swallowTimer = setTimeout(stopSwallow, 5000)
    }, LONG_PRESS_MS)
  }
  function onPointerMove(e) {
    if (!press || press.fired || e.pointerId !== press.id) return
    if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > LONG_PRESS_MOVE_PX) cancelPress()
  }
  function onPointerEnd(e) {
    if (!press || e.pointerId !== press.id) return
    const fired = press.fired
    cancelPress()
    if (fired) { clearTimeout(swallowTimer); swallowTimer = setTimeout(stopSwallow, 400) }
  }
  function onContextMenu(e) {
    if (e.target?.closest?.(NAME_SEL) && (press || active) && lastTouch) e.preventDefault()
  }
  let lastTouch = false
  const trackType = (e) => { lastTouch = e.pointerType === 'touch' }

  const handlers = {
    pointerover: onPointerOver,
    focusin: onFocusIn,
    focusout: onFocusOut,
    pointerdown: (e) => { trackType(e); onPointerDown(e) },
    pointermove: onPointerMove,
    pointerup: onPointerEnd,
    pointercancel: onPointerEnd,
    contextmenu: onContextMenu,
  }
  onBeforeUnmount(() => { hide(); cancelPress(); stopSwallow() })
  return { tipRowId, hide, handlers, recheck: () => { if (active && !isNameTruncated(active)) hide() } }
}
