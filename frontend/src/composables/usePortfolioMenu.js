import { ref } from 'vue'

// Portfolio menu controller (issue #2441, P8): at most one open menu per page (provided by
// PortfolioView). `current` = {id, anchorEl, label, getItems, onSelect}; `getItems` is re-evaluated
// reactively by the menu, so a state change updates the items and a deleted target closes it.
export function createPortfolioMenu() {
  const current = ref(null)
  function open(entry) {
    // same id again = toggle
    if (current.value?.id === entry.id) { close(true); return }
    current.value = entry
  }
  function close(returnFocus = false) {
    const el = current.value?.anchorEl
    current.value = null
    if (returnFocus && el && el.isConnected && typeof el.focus === 'function') el.focus()
  }
  return { current, open, close }
}
