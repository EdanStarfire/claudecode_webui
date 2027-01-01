<template>
  <button
    type="button"
    class="aag-nav-btn"
    :class="{ 'aag-nav-active': active }"
    :aria-current="active ? 'page' : null"
    :aria-label="accessibleName"
    data-testid="at-a-glance-button"
    @click="go"
  >
    <svg class="aag-nav-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="5.5"></circle>
      <path d="M8 5v3l2 1.5"></path>
    </svg>
    <span class="aag-nav-label" aria-hidden="true">At a Glance</span>
    <span v-if="store.count > 0" class="aag-nav-badge" data-testid="at-a-glance-badge" aria-hidden="true">{{ badgeText(store.count) }}</span>
  </button>
</template>

<script setup>
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useAtAGlanceStore } from '@/stores/atAGlance'
import { badgeText } from '@/utils/atAGlance'

// Issue #2632: header entry of the At a Glance section. The badge = Blocking + Unread (each session once, the same store the
// page reads) and is part of the accessible name; the visible badge itself is hidden from assistive tech (no double reading).
const store = useAtAGlanceStore()
const route = useRoute()
const router = useRouter()
const active = computed(() => route.name === 'at-a-glance')
const accessibleName = computed(() => {
  const b = store.blocking.length
  const u = store.unread.length
  if (b + u === 0) return 'At a Glance'
  const parts = []
  if (b) parts.push(`${b} blocked`)
  if (u) parts.push(`${u} unread`)
  return `At a Glance, ${b + u} need${b + u === 1 ? 's' : ''} you: ${parts.join(', ')}`
})
function go() {
  if (!active.value) router.push('/at-a-glance')
}
</script>

<style scoped>
.aag-nav-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--pf-line);
  border-radius: 4px;
  background: transparent;
  color: var(--pf-text);
  font-size: 11px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
}
.aag-nav-btn::before {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  top: 50%;
  height: 32px;
  transform: translateY(-50%);
}
.aag-nav-btn.aag-nav-active {
  background: var(--pf-accent-btn);
  border-color: var(--pf-accent-btn);
  color: var(--pf-on-accent);
}
.aag-nav-btn:focus-visible {
  /* the global `button:focus { outline: none !important }` would hide the ring */
  outline: 2px solid var(--pf-accent) !important;
  outline-offset: 1px;
}
.aag-nav-icon { flex: none; }
.aag-nav-badge {
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  box-sizing: border-box;
  border-radius: 8px;
  background: var(--pf-st-error);
  color: var(--pf-on-accent);
  font-size: 10px;
  font-weight: 700;
  line-height: 16px;
  text-align: center;
}
.aag-nav-active .aag-nav-badge { box-shadow: 0 0 0 1px var(--pf-on-accent); }

/* narrow header: icon + badge only (the name stays in aria-label) so the row keeps fitting 360 px */
@media (max-width: 480px) {
  .aag-nav-label { display: none; }
  .aag-nav-btn { width: var(--hdr-btn-size, 28px); height: var(--hdr-btn-size, 28px); padding: 0; justify-content: center; border-radius: var(--hdr-btn-radius, 6px); }
  /* the badge overlaps the icon corner instead of widening the button */
  .aag-nav-badge { position: absolute; top: -6px; right: -4px; z-index: 1; }
}
@media (pointer: coarse) {
  .aag-nav-btn::before { height: 44px; min-width: 44px; left: 50%; right: auto; width: max(100%, 44px); transform: translate(-50%, -50%); }
}
</style>
