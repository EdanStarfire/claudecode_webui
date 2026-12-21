import { inject, provide } from 'vue'

// The options panel's controller for its sections (issue #2441): an Actions button closes the panel
// before its confirmation opens. Inert default outside a panel.
export const PORTFOLIO_PANEL = Symbol('portfolio-panel')
const INERT = Object.freeze({ close() {} })

export function providePortfolioPanel(ctx) {
  provide(PORTFOLIO_PANEL, ctx)
  return ctx
}
export function usePortfolioPanelInject() {
  return inject(PORTFOLIO_PANEL, INERT)
}
