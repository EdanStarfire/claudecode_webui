import { onBeforeUnmount, ref } from 'vue'

export const NARROW_BAR_QUERY = '(max-width: 600px)'

// Issue #2440: true at <= 600 px (the control bar gives its range buttons to the options panel).
// SSR/jsdom-safe (no matchMedia = wide); the listener is removed on unmount.
export function usePortfolioNarrowBar() {
  const narrow = ref(false)
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return narrow
  const mql = window.matchMedia(NARROW_BAR_QUERY)
  narrow.value = !!mql.matches
  const onChange = (e) => { narrow.value = !!e.matches }
  mql.addEventListener?.('change', onChange)
  onBeforeUnmount(() => mql.removeEventListener?.('change', onChange))
  return narrow
}
