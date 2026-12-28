import { onBeforeUnmount, ref } from 'vue'

export const COMPACT_QUERY = '(max-width: 767.98px)'

// Issue #2612: true on phones (viewport < 768 px): the compact control bar, options panel and menu rows.
// SSR/jsdom-safe (no matchMedia = wide); the listener is removed on unmount.
export function usePortfolioCompact() {
  const compact = ref(false)
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return compact
  const mql = window.matchMedia(COMPACT_QUERY)
  compact.value = !!mql.matches
  const onChange = (e) => { compact.value = !!e.matches }
  mql.addEventListener?.('change', onChange)
  onBeforeUnmount(() => mql.removeEventListener?.('change', onChange))
  return compact
}
