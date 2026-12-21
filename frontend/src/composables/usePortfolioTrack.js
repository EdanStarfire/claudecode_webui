import { inject, provide } from 'vue'

// Issue #2436 (P4): the time context for the track cells. PortfolioRows provides it once; rows read
// the scale, the server-aligned now and the stint entries from it (no per-row stores / timers).
export const PORTFOLIO_TRACK = Symbol('portfolio-track')

export function providePortfolioTrack(ctx) {
  provide(PORTFOLIO_TRACK, ctx)
}

/** ctx: {scale: Ref, nowMs: Ref, entryOf: (id) => entry|undefined, state: Ref<string>, density?: Ref<'normal'|'compact'>} (density: issue #2448, TRACK_METRICS key, default normal) */
export function usePortfolioTrack() {
  return inject(PORTFOLIO_TRACK, null)
}

// Rows far outside the viewport draw nothing (issue #2436 perf: the API cap is 20,000 stints, i.e.
// 20,000 rects when every row renders). One shared IntersectionObserver with a generous margin;
// without IntersectionObserver (tests / old browsers) every row counts as visible.
const ROW_MARGIN = '800px 0px'
let rowObserver = null
const rowCallbacks = new WeakMap()

export function observeRowVisibility(el, onChange) {
  if (typeof IntersectionObserver === 'undefined' || !el) return () => {}
  if (!rowObserver) {
    rowObserver = new IntersectionObserver((entries) => {
      for (const e of entries) rowCallbacks.get(e.target)?.(e.isIntersecting)
    }, { rootMargin: ROW_MARGIN })
  }
  rowCallbacks.set(el, onChange)
  rowObserver.observe(el)
  return () => {
    rowObserver?.unobserve(el)
    rowCallbacks.delete(el)
  }
}

export const hasRowObserver = () => typeof IntersectionObserver !== 'undefined'
