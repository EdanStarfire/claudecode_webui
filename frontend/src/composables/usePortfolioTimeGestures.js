import { onBeforeUnmount, onMounted, ref } from 'vue'
import { ZOOM_STEP } from '@/utils/portfolioView'

// Issue #2438 (Portfolio P5): pointer gestures on the track region of the grid.
//  - Drag (mouse primary button, pen, touch) on a track cell pans the time view; >= 4 px of movement in
//    any direction makes it a drag (only dx pans), a drag never produces a click (no row opens).
//  - Ctrl / Cmd + wheel (and trackpad pinch, which Chrome sends the same way) zooms around the pointer,
//    batched once per animation frame; a plain wheel is never touched, nor is a Ctrl wheel elsewhere.
// Name / activity columns keep native touch behaviour. Gestures never touch the (inert) selection.
export const DRAG_THRESHOLD_PX = 4
const MAX_STEPS_PER_FRAME = 3
const LINE_PX = 16
const PAGE_PX = 400

export function usePortfolioTimeGestures(gridRef, timeView) {
  const dragging = ref(false)
  let drag = null
  let suppressClick = false
  let wheelFactor = 1
  let wheelAnchor = 0
  let raf = null

  const trackCell = (e) => e.target?.closest?.('.pf-cell-track') ?? null

  function onDown(e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    if (!trackCell(e)) return
    drag = { id: e.pointerId, startX: e.clientX, startY: e.clientY, lastX: e.clientX, active: false }
    suppressClick = false
  }
  function onMove(e) {
    if (!drag || e.pointerId !== drag.id) return
    if (!drag.active) {
      if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < DRAG_THRESHOLD_PX) return
      drag.active = true
      dragging.value = true
      try { gridRef.value?.setPointerCapture?.(e.pointerId) } catch { /* pointer already gone */ }
    }
    const dx = e.clientX - drag.lastX
    drag.lastX = e.clientX
    if (dx) timeView.pan(dx)
  }
  function end(e) {
    if (!drag || (e && e.pointerId !== drag.id)) return
    if (drag.active) {
      suppressClick = true
      setTimeout(() => { suppressClick = false }, 0)
      try { gridRef.value?.releasePointerCapture?.(drag.id) } catch { /* released */ }
    }
    drag = null
    dragging.value = false
  }
  function onClickCapture(e) {
    if (!suppressClick) return
    suppressClick = false
    e.stopPropagation()
    e.preventDefault()
  }

  function applyWheel() {
    raf = null
    const factor = wheelFactor
    wheelFactor = 1
    if (factor !== 1) timeView.zoomAtPx(factor, wheelAnchor)
  }
  function onWheel(e) {
    if (!(e.ctrlKey || e.metaKey)) return
    const cell = trackCell(e)
    if (!cell) return
    e.preventDefault()
    const unit = e.deltaMode === 1 ? LINE_PX : e.deltaMode === 2 ? PAGE_PX : 1
    const steps = (-e.deltaY * unit) / 100
    const cap = ZOOM_STEP ** MAX_STEPS_PER_FRAME
    wheelFactor = Math.min(cap, Math.max(1 / cap, wheelFactor * ZOOM_STEP ** steps))
    wheelAnchor = e.clientX - cell.getBoundingClientRect().left
    if (raf === null) raf = requestAnimationFrame(applyWheel)
  }

  onMounted(() => {
    const el = gridRef.value
    if (!el) return
    el.addEventListener('pointerdown', onDown)
    el.addEventListener('pointermove', onMove)
    el.addEventListener('pointerup', end)
    el.addEventListener('pointercancel', end)
    el.addEventListener('click', onClickCapture, true)
    el.addEventListener('wheel', onWheel, { passive: false })
  })
  onBeforeUnmount(() => {
    const el = gridRef.value
    if (el) {
      el.removeEventListener('pointerdown', onDown)
      el.removeEventListener('pointermove', onMove)
      el.removeEventListener('pointerup', end)
      el.removeEventListener('pointercancel', end)
      el.removeEventListener('click', onClickCapture, true)
      el.removeEventListener('wheel', onWheel)
    }
    if (raf !== null) cancelAnimationFrame(raf)
  })
  return { dragging }
}
