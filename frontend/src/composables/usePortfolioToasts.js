import { onBeforeUnmount, ref } from 'vue'

// Portfolio toasts (issue #2441, P8). Instance state (provided by PortfolioView). Success / info
// auto-dismiss (2 s / 4 s, paused while hovered or focused); warning and danger persist until dismissed.
// `key` replaces a toast in place (progress updates). At most MAX_TOASTS are stacked.
export const MAX_TOASTS = 3
export const AUTO_DISMISS_MS = Object.freeze({ success: 2000, info: 4000 })

export function createPortfolioToasts() {
  const toasts = ref([])
  const timers = new Map()
  let seq = 0

  function clearTimer(id) {
    const t = timers.get(id)
    if (t) { clearTimeout(t); timers.delete(id) }
  }
  function arm(toast) {
    clearTimer(toast.id)
    const ms = AUTO_DISMISS_MS[toast.kind]
    if (ms) timers.set(toast.id, setTimeout(() => dismiss(toast.id), ms))
  }
  function dismiss(id) {
    clearTimer(id)
    toasts.value = toasts.value.filter((t) => t.id !== id)
  }
  function push({ kind = 'info', text, key = null }) {
    const existing = key ? toasts.value.find((t) => t.key === key) : null
    if (existing) {
      const next = { ...existing, kind, text }
      toasts.value = toasts.value.map((t) => (t.id === existing.id ? next : t))
      arm(next)
      return existing.id
    }
    const toast = { id: ++seq, kind, text, key }
    let list = [...toasts.value, toast]
    while (list.length > MAX_TOASTS) {
      // drop the oldest auto-dismissing toast first so a persistent failure is never pushed out by progress noise
      const idx = list.findIndex((t) => t.id !== toast.id && AUTO_DISMISS_MS[t.kind])
      const drop = idx >= 0 ? idx : 0
      clearTimer(list[drop].id)
      list = list.filter((_, i) => i !== drop)
    }
    toasts.value = list
    arm(toast)
    return toast.id
  }
  const pause = (id) => clearTimer(id)
  function resume(id) {
    const t = toasts.value.find((x) => x.id === id)
    if (t) arm(t)
  }
  function dispose() { for (const id of [...timers.keys()]) clearTimer(id) }
  return { toasts, push, dismiss, pause, resume, dispose }
}

export function usePortfolioToastsLifecycle() {
  const t = createPortfolioToasts()
  onBeforeUnmount(t.dispose)
  return t
}
