// Per-browser persistence of the Portfolio view state (issue #2462): collapse keys per grouping and the
// time span. Plain localStorage JSON under `webui-portfolio-*` keys like the P7 options; every read is
// validated and falls back to the default silently, blocked or full storage never throws.
import { GLOBAL_NONE_ID, GROUPING_KEYS, STATUS_GROUPS } from './portfolioGrouping'
import { NO_PROJECT_ID } from './portfolioScope'
import { MAX_SPAN_MS, MIN_SPAN_MS, RANGES } from './portfolioView'

export const COLLAPSE_STORAGE_KEY = 'webui-portfolio-collapse'
export const TIME_STORAGE_KEY = 'webui-portfolio-time'
export const MAX_COLLAPSE_KEYS = 500

function readJson(key) {
  try {
    const raw = window.localStorage.getItem(key)
    return raw ? JSON.parse(raw) : null
  } catch { return null }
}
function writeJson(key, value) {
  try { window.localStorage.setItem(key, JSON.stringify(value)) } catch { /* blocked or full: keep the in-memory state */ }
}

/** @returns {Record<string, Set<string>>} one Set per grouping (empty when missing or invalid) */
export function readCollapse() {
  const stored = readJson(COLLAPSE_STORAGE_KEY)
  const out = {}
  for (const g of GROUPING_KEYS) {
    const list = stored && typeof stored === 'object' ? stored[g] : null
    out[g] = new Set(Array.isArray(list) ? list.filter((k) => typeof k === 'string' && k).slice(0, MAX_COLLAPSE_KEYS) : [])
  }
  return out
}

/**
 * Predicate for `prune`: does the entity behind a collapse key still exist? Keys: `p:<project>` (also the
 * synthetic no-project group), `st:<status>`, `cg:<project>:<group>`, `gg:<group>` / `gg:none` and `s:<session>`; unknown shapes are dropped.
 */
export function collapseKeyExists({ projects, sessions, globalGroups = null, globalLoaded = false }) {
  return (key) => {
    if (key.startsWith('p:')) { const id = key.slice(2); return id === NO_PROJECT_ID || projects.has(id) }
    if (key.startsWith('st:')) return STATUS_GROUPS.some((g) => g.key === key.slice(3))
    if (key.startsWith('gg:')) {
      // Issue #2551: only a LOADED definition list may judge a group id (else every key would be dropped on first load).
      const id = key.slice(3)
      return id === GLOBAL_NONE_ID || !globalLoaded || (globalGroups || []).some((g) => g.group_id === id)
    }
    if (key.startsWith('s:')) return sessions.has(key.slice(2))
    if (key.startsWith('cg:')) {
      const [pid, gid] = [key.slice(3).split(':')[0], key.slice(3).split(':').slice(1).join(':')]
      if (pid === NO_PROJECT_ID) return true
      const project = projects.get(pid)
      if (!project) return false
      if (!gid || gid === 'unassigned' || gid === '__none__') return true
      return (project.kanban_groups || []).some((g) => g.group_id === gid)
    }
    return false
  }
}

export function writeCollapse(sets) {
  const out = {}
  for (const g of GROUPING_KEYS) out[g] = [...(sets[g] || [])].slice(0, MAX_COLLAPSE_KEYS)
  writeJson(COLLAPSE_STORAGE_KEY, out)
}

/** Span and range key only (never the pan position): the window is re-anchored to now on return. */
export function readTimeSpan() {
  const v = readJson(TIME_STORAGE_KEY)
  const span = v && typeof v === 'object' ? v.spanMs : null
  if (typeof span !== 'number' || !Number.isFinite(span)) return null
  const spanMs = Math.min(MAX_SPAN_MS, Math.max(MIN_SPAN_MS, span))
  const range = typeof v.range === 'string' && RANGES[v.range] === spanMs ? v.range : null
  return { spanMs, range }
}

export function writeTimeSpan(view) {
  writeJson(TIME_STORAGE_KEY, { spanMs: view.spanMs, range: view.activeRange ?? null })
}
