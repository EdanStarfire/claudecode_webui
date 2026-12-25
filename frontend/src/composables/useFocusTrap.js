import { onBeforeUnmount, onMounted, watch } from 'vue'

// Issue #2460: modal focus handling for the Portfolio turn panel (also reusable). While active:
// - Tab / Shift+Tab loop inside `container`; focus that escapes (screen reader, script) is pulled back;
// - the page behind is `inert` (every child of `inertRoot()` except `keep` elements and the container's own subtree);
// - `paused()` true (a viewer layered above the container) suspends the Tab loop and the focus pull-back;
// - initial focus goes to `initialFocus()` (default: the first tabbable element);
// - `modal()` false (issue #2538: the non-blocking desktop panel) skips the Tab loop, the focus pull-back and `inert`: only the initial
//   focus and the focus restore remain; it may change while active (window resize), the trap then engages / releases on the spot;
// - on deactivate focus returns to `opener()` if it is still connected, else to `fallback()` (an element or selector).
const TABBABLE = 'a[href],button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex]:not([tabindex="-1"]),summary'

// Elements that belong to the dialog without being inside it: toasts, the teleported Portfolio menu (#2485: the turn panel's
// session menu and mode picker) and Bootstrap modals opened over it (Manage session). Focus in them is left alone.
const KEEP = '.pf-toasts, .pf-menu, .modal'

export function tabbables(root) {
  return [...root.querySelectorAll(TABBABLE)].filter((el) => !el.closest('[inert]') && !el.closest('[hidden]') && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden')
}

export function useFocusTrap({ container, opener = () => null, fallback = () => null, initialFocus = () => null, inertRoot = () => null, keep = KEEP, paused = () => false, modal = () => true }) {
  const inerted = []
  let active = false
  let engaged = false

  function setInert() {
    const root = inertRoot()
    if (!root) return
    for (const child of root.children) {
      if (child.contains(container.value) || child.matches?.(keep) || child.hasAttribute('inert')) continue
      child.setAttribute('inert', '')
      inerted.push(child)
    }
  }
  function clearInert() { for (const el of inerted.splice(0)) el.removeAttribute('inert') }

  function onKeydown(e) {
    if (e.key !== 'Tab' || !container.value || paused()) return
    const list = tabbables(container.value)
    if (list.length === 0) { e.preventDefault(); container.value.focus(); return }
    const first = list[0]
    const last = list[list.length - 1]
    const cur = document.activeElement
    if (cur?.closest?.(keep)) return
    if (e.shiftKey && (cur === first || cur === container.value || !container.value.contains(cur))) { e.preventDefault(); last.focus() }
    else if (!e.shiftKey && (cur === last || !container.value.contains(cur))) { e.preventDefault(); first.focus() }
  }
  function onFocusIn(e) {
    const el = container.value
    if (!el || paused() || el.contains(e.target) || e.target.closest?.(keep)) return
    const list = tabbables(el)
    ;(list[0] || el).focus()
  }

  function engage() {
    if (engaged) return
    engaged = true
    setInert()
    document.addEventListener('keydown', onKeydown, true)
    document.addEventListener('focusin', onFocusIn)
  }
  function disengage() {
    if (!engaged) return
    engaged = false
    document.removeEventListener('keydown', onKeydown, true)
    document.removeEventListener('focusin', onFocusIn)
    clearInert()
  }
  watch(modal, (m) => { if (!active) return; if (m) engage(); else disengage() })

  function activate() {
    if (active || !container.value) return
    active = true
    if (modal()) engage()
    const target = initialFocus() || tabbables(container.value)[0] || container.value
    target.focus({ preventScroll: true })
  }
  function deactivate() {
    if (!active) return
    active = false
    disengage()
    // non-blocking panel: the owner may be working in the timeline; focus is only taken back from the panel itself
    const cur = document.activeElement
    if (!modal() && cur && cur !== document.body && !container.value?.contains(cur)) return
    const o = opener()
    let el = o && o.isConnected ? o : null
    if (!el) { const f = typeof fallback === 'function' ? fallback() : fallback; el = typeof f === 'string' ? document.querySelector(f) : f }
    el?.focus?.({ preventScroll: true })
  }
  onMounted(activate)
  onBeforeUnmount(deactivate)
  return { activate, deactivate }
}
