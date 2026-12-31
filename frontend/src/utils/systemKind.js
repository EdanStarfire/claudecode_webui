// Issue #2723: system items (the summarizer project and its sessions) carry their own `system_kind`
// marker, never the ephemeral flag alone. They reach the browser only while the debug view is on
// ("Show summarizer project") and are listed by the Portfolio only; every other list leaves them out.

export const SUMMARIZER_KIND = 'summarizer'

/** True for a system project / session (store record or event payload). */
export function isSystem(item) {
  return !!item && typeof item === 'object' && !!item.system_kind
}
