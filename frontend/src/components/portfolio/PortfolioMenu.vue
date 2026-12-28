<template>
  <Teleport to="body">
    <div
      v-if="entry && items.length"
      ref="menu"
      class="pf-menu"
      :class="{ 'pf-menu-over': overPanel }"
      role="menu"
      :aria-label="entry.label"
      :style="style"
      data-testid="portfolio-menu"
      @keydown="onKeydown"
    >
      <template v-for="it in items" :key="it.key">
        <div v-if="it.divider" role="separator" class="pf-menu-sep" />
        <div v-else-if="it.heading" role="presentation" class="pf-menu-h">{{ it.label }}</div>
        <div v-else-if="it.note" role="presentation" class="pf-menu-note" data-testid="portfolio-menu-note">{{ it.note }}</div>
        <button
          v-else
          type="button"
          :role="it.checked !== undefined ? 'menuitemradio' : 'menuitem'"
          :aria-checked="it.checked !== undefined ? (it.checked ? 'true' : 'false') : null"
          class="pf-menu-item"
          :class="{ 'pf-menu-danger': it.danger, 'pf-menu-disabled': it.disabled }"
          :tabindex="-1"
          :aria-disabled="it.disabled ? 'true' : null"
          :title="it.hint || it.title || null"
          :data-key="it.key"
          :data-testid="`portfolio-menu-item-${it.key}`"
          @click="select(it)"
        >
          <span class="pf-menu-label">{{ it.label }}</span>
          <span v-if="it.checked" class="pf-menu-check" aria-hidden="true">✓</span>
          <span v-if="it.hint && it.disabled" class="pf-menu-hint">{{ it.hint }}</span>
        </button>
      </template>
    </div>
  </Teleport>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { usePortfolioActionsInject } from '@/composables/usePortfolioActions'
import { placeMenu } from '@/utils/menuPlacement'
import { ESC_PRIORITY, usePortfolioEscLayer } from '@/composables/usePortfolioEsc'

// Issue #2441 (P8): the one generic action menu of the Portfolio (items array; P9 reuses it). Teleported
// to the page root with fixed positioning (rows clip their overflow). One open menu at a time, owned by
// the controller. Esc closes it through the page's Esc layer registry (topmost layer under a dialog and
// the turn panel); focus returns to the opening button. It closes on an outside pointerdown, an
// item select, a scroll outside the menu (ignored for 300 ms after opening), a resize, when its anchor
// leaves the DOM and when its items disappear (the target was deleted).
const SCROLL_GRACE_MS = 300
const actions = usePortfolioActionsInject()
const ctl = actions.menus
const entry = computed(() => ctl?.current.value ?? null)
const items = computed(() => {
  const list = entry.value?.getItems?.()
  return Array.isArray(list) ? list : []
})
// issue #2485: a menu opened from the turn panel (entry.layer === 'panel') sits above the panel's own Esc layers
const overPanel = computed(() => entry.value?.layer === 'panel')
usePortfolioEscLayer({
  id: 'menu',
  get priority() { return overPanel.value ? ESC_PRIORITY.panelMenu : ESC_PRIORITY.menu },
  isOpen: () => !!entry.value,
  close: () => close(true),
})
const menu = ref(null)
const pos = ref(null)
let openedAt = 0

const style = computed(() => (pos.value
  ? { left: `${pos.value.left}px`, top: `${pos.value.top}px`, maxHeight: `${pos.value.maxHeight}px` }
  : { left: '0px', top: '0px', visibility: 'hidden' }))

const enabled = () => Array.from(menu.value?.querySelectorAll('[role^="menuitem"]:not([aria-disabled="true"])') || [])

function measure() {
  const el = menu.value
  const anchor = entry.value?.anchorEl
  if (!el || !anchor || !anchor.isConnected) return
  const a = anchor.getBoundingClientRect()
  pos.value = placeMenu({
    anchor: { left: a.left, top: a.top, right: a.right, bottom: a.bottom },
    menu: { width: el.offsetWidth, height: el.scrollHeight },
    viewport: { width: window.innerWidth, height: window.innerHeight },
  })
}

function close(returnFocus) { ctl.close(returnFocus) }
function select(it) {
  if (it.disabled) return
  const e = entry.value
  close(true)
  // the opening button gets focus back first; a confirmation that follows returns focus to it as well
  e?.onSelect?.(it.key, { returnFocus: e.anchorEl })
}

function onKeydown(e) {
  const list = enabled()
  const i = list.indexOf(document.activeElement)
  if (e.key === 'ArrowDown') { e.preventDefault(); list[(i + 1) % list.length]?.focus() }
  else if (e.key === 'ArrowUp') { e.preventDefault(); list[(i - 1 + list.length) % list.length]?.focus() }
  else if (e.key === 'Home') { e.preventDefault(); list[0]?.focus() }
  else if (e.key === 'End') { e.preventDefault(); list[list.length - 1]?.focus() }
  else if (e.key === 'Tab') {
    if (overPanel.value) { e.preventDefault(); close(true) }
    else { entry.value?.anchorEl?.focus?.({ preventScroll: true }); close(false) } // the browser's Tab then continues from the opener, not from the end of <body>
  }
  else if (e.key === 'Enter' || e.key === ' ') {
    const it = items.value.find((x) => x.key === document.activeElement?.getAttribute?.('data-key'))
    if (it) { e.preventDefault(); select(it) }
  }
}

function onPointerDown(e) {
  const t = e.target
  if (!(t instanceof Node)) return
  if (menu.value?.contains(t) || entry.value?.anchorEl?.contains(t)) return
  close(false)
}
function onScroll(e) {
  if (Date.now() - openedAt < SCROLL_GRACE_MS) return
  if (e.target instanceof Node && menu.value?.contains(e.target)) return
  close(false)
}
function onResize() { close(false) }
function attach() {
  document.addEventListener('pointerdown', onPointerDown, true)
  window.addEventListener('scroll', onScroll, true)
  window.addEventListener('resize', onResize)
}
function detach() {
  document.removeEventListener('pointerdown', onPointerDown, true)
  window.removeEventListener('scroll', onScroll, true)
  window.removeEventListener('resize', onResize)
}

watch(entry, async (e, prev) => {
  if (prev) detach()
  pos.value = null
  if (!e) return
  openedAt = Date.now()
  attach()
  await nextTick()
  measure()
  await nextTick()
  const list = enabled()
  ;(list.find((el) => el.getAttribute('aria-checked') === 'true') || list[0])?.focus()
}, { flush: 'post' })

// the target went away (deleted session, anchor removed): close; the items re-derive on every state change
watch([items, () => entry.value?.anchorEl?.isConnected], () => {
  if (!entry.value) return
  if (items.value.length === 0 || !entry.value.anchorEl?.isConnected) { close(false); return }
  nextTick(measure)
})
onBeforeUnmount(detach)
</script>

<style>
.pf-menu {
  position: fixed;
  z-index: var(--pf-z-menu, 1042); /* issue #2538: above the non-blocking turn panel (1040), below its own menus (1045) */
  min-width: 200px;
  max-width: min(320px, calc(100vw - 16px));
  overflow-y: auto;
  padding: 4px 0;
  background: var(--pf-card);
  color: var(--pf-text);
  border: 1px solid var(--pf-line);
  border-radius: 8px;
  box-shadow: 0 8px 20px var(--pf-grid-strong);
}
.pf-menu-over { z-index: var(--pf-z-menu-over, 1045); /* above the turn panel (1040), below Bootstrap modals (1055) */ }
.pf-menu-check { flex: none; font-weight: 700; color: var(--pf-accent); }
.pf-menu-note { padding: 2px 12px 4px; font-size: 11px; line-height: 1.35; color: var(--pf-muted); }
.pf-menu-item {
  width: 100%;
  min-height: 32px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 12px;
  border: 0;
  background: transparent;
  color: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}
.pf-menu-item:hover:not(.pf-menu-disabled),
.pf-menu-item:focus-visible { background: var(--pf-accent-soft); outline: none; }
.pf-menu-item:focus-visible { box-shadow: inset 0 0 0 2px var(--pf-accent); }
.pf-menu-danger .pf-menu-label { font-weight: 600; }
.pf-menu-disabled { color: var(--pf-muted); cursor: default; }
.pf-menu-label { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pf-menu-hint { flex: none; font-size: 11px; color: var(--pf-muted); }
.pf-menu-sep { height: 1px; margin: 4px 0; background: var(--pf-line); }
.pf-menu-h { padding: 4px 12px 2px; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--pf-muted); }
/* Issue #2487 (P14 PR-4): 44 px items on a coarse pointer (after the base rule) */
@media (pointer: coarse) { .pf-menu-item { min-height: 44px; } }
/* Issue #2612: phones: 40 px rows (the owner's measured target, below the 44 px coarse rule above; the full-width row is the hit area) */
@media (max-width: 767.98px) { .pf-menu-item { box-sizing: border-box; min-height: 40px; font-size: 14.5px; line-height: 1.25; } }
</style>
