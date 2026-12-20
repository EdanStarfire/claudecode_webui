import { inject, provide } from 'vue'

// Inert selection context (issue #2429, ground rule 4): rows, groups and the header read it from P2
// on; nothing is selectable until P9 provides an active one. With no provider the default is inert.
export const PORTFOLIO_SELECTION = Symbol('portfolio-selection')
const INERT = Object.freeze({ active: false, isSelected: () => false })

export function providePortfolioSelection(ctx = INERT) {
  provide(PORTFOLIO_SELECTION, ctx)
  return ctx
}

export function usePortfolioSelection() {
  return inject(PORTFOLIO_SELECTION, INERT)
}

// A click on (or inside) an interactive child never opens the session (D7); P8/P9 controls opt in
// with data-pf-no-open.
const INTERACTIVE = 'button, a, input, select, textarea, [role="checkbox"], [role="menuitem"], [data-pf-no-open]'
export function isInteractiveClick(event) {
  const t = event?.target
  return !!(t && typeof t.closest === 'function' && t.closest(INTERACTIVE))
}
