import { inject, onBeforeUnmount, provide } from 'vue'

// Portfolio Esc layer registry (issue #2458, P9). Every dismissible thing on the page registers a layer
// {id, priority, isOpen(), close()}; ONE capture-phase document listener closes exactly one layer per
// Esc: the open one with the highest priority. Esc is left alone when nothing is open, when a Bootstrap
// dialog is open (it handles its own Esc), when IME composition is running and when another handler
// already handled it (defaultPrevented).
//
// Priorities (descending): rowConfirm 130 (#2593: an armed two-click delete cancels first), resourceDiff 125 (#2593: the version diff popup closes before the viewer it was opened from), resourceTray 118 (#2593: the tray dropdown closes below the viewer and above the panel menu), resourceViewer 120 (#2486: the full-view resource viewer opened from the turn panel closes first), panelMenu 115 (#2485: a menu / picker opened from the turn panel closes before the panel's own layers), turnSearch 112 (#2618: the panel search closes its result list first, then ends the search, before the reply composer), turnReply 110 (#2461: an expanded reply composer collapses before the panel closes), turnPanel 100 (seam: P11 registers it), dialog 90 (yield rule, not a layer),
// menu 80, confirm 75 (open only while `confirming`), projectSelect 70, optionsPanel 60, select 10.
// confirm sits above the project list and the options panel because that is what the P8 listeners did
// (the confirmation's capture listener ran first; the P8 tests pin it); the plan's draft had it below them.
export const ESC_PRIORITY = Object.freeze({ rowConfirm: 130, resourceDiff: 125, resourceViewer: 120, resourceTray: 118, panelMenu: 115, turnSearch: 112, turnReply: 110, turnPanel: 100, dialog: 90, menu: 80, confirm: 75, projectSelect: 70, optionsPanel: 60, select: 10 })
// Issue #2538: while the panel does NOT block the page (desktop fly-in, split view) the timeline's own layers are as reachable as the panel,
// so they close first: the panel's reply composer and the panel itself drop to these priorities (below menu / confirm / project list /
// options panel, above select mode). The panel's own sub-layers (viewer 120, panelMenu 115) are unchanged.
export const ESC_PRIORITY_NONMODAL = Object.freeze({ turnSearch: 57, turnReply: 56, turnPanel: 55 })
export const PORTFOLIO_ESC = Symbol('portfolio-esc')

const dialogOpen = () => typeof document !== 'undefined' && !!document.querySelector('.modal.show')

/**
 * @param {{isDialogOpen?: () => boolean}} [opts]
 * The listener exists only while at least one layer is registered (a standalone component mount keeps
 * working with a private registry and leaves nothing behind after it unmounts).
 */
export function createPortfolioEsc({ isDialogOpen = dialogOpen } = {}) {
  const layers = new Map()
  let installed = false

  function onKeydown(e) {
    if (e.key !== 'Escape' || e.isComposing || e.defaultPrevented) return
    if (isDialogOpen()) return
    let top = null
    for (const l of layers.values()) if (l.isOpen() && (!top || l.priority > top.priority)) top = l
    if (!top) return
    e.preventDefault()
    e.stopPropagation()
    top.close()
  }
  function sync() {
    if (layers.size > 0 && !installed) { document.addEventListener('keydown', onKeydown, true); installed = true }
    else if (layers.size === 0 && installed) { document.removeEventListener('keydown', onKeydown, true); installed = false }
  }
  function register(layer) {
    layers.set(layer.id, layer)
    sync()
    return () => unregister(layer.id)
  }
  function unregister(id) {
    layers.delete(id)
    sync()
  }
  function dispose() { layers.clear(); sync() }
  return { register, unregister, dispose, layers }
}

export function providePortfolioEsc(opts) {
  const esc = createPortfolioEsc(opts)
  provide(PORTFOLIO_ESC, esc)
  onBeforeUnmount(esc.dispose)
  return esc
}

/**
 * Register a layer for the lifetime of the calling component. With no provider the layer lives in a
 * private registry (standalone mounts, component tests).
 */
export function usePortfolioEscLayer(layer) {
  const esc = inject(PORTFOLIO_ESC, null) ?? createPortfolioEsc()
  esc.register(layer)
  onBeforeUnmount(() => esc.unregister(layer.id))
  return esc
}
