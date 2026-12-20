import { ref } from 'vue'

// In-memory collapse state (issue #2429): module level so it survives leaving and re-entering the
// view within a page load; keyed by `p:<projectId>` / `s:<sessionId>` so live updates never reset it.
const collapsed = ref(new Set())

export function usePortfolioCollapse() {
  function toggle(key) {
    const next = new Set(collapsed.value)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    collapsed.value = next
  }
  function setCollapsed(key, value) {
    if (collapsed.value.has(key) === value) return
    toggle(key)
  }
  return { collapsed, toggle, setCollapsed }
}
