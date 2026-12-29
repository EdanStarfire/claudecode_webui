import { nextTick, onBeforeUnmount, onMounted, watch } from 'vue'

// Issue #2640 (At a Glance acceptance): keyboard focus on a row that leaves its list (Mark read, Resume, ...) must not fall back to
// <body>. It moves to the row now in the vanished row's place (else the last row), else the section heading. Same rule as the Blocking
// cards. `keys()` returns the row ids in render order; each row carries `rowAttr="<id>"`.
export function useVanishFocus({ sectionKind, rowAttr, keys }) {
  let last = null // { key, index }
  const section = () => document.querySelector(`[data-testid="aag-section-${sectionKind}"]`)
  function onFocusIn(event) {
    const key = event.target.closest?.(`[${rowAttr}]`)?.getAttribute(rowAttr)
    last = key ? { key, index: keys().indexOf(key) } : null
  }
  onMounted(() => section()?.addEventListener('focusin', onFocusIn))
  onBeforeUnmount(() => section()?.removeEventListener('focusin', onFocusIn))
  watch(() => keys().join('|'), async () => {
    const gone = last
    if (!gone || keys().includes(gone.key)) return
    await nextTick()
    const active = document.activeElement
    if (active && active !== document.body && section()?.contains(active)) return
    const rows = section()?.querySelectorAll(`[${rowAttr}]`) || []
    const target = rows[Math.min(Math.max(gone.index, 0), rows.length - 1)]?.querySelector('button:not([disabled])')
    ;(target || section()?.querySelector('[data-aag-heading]'))?.focus()
    last = null
  })
}
