<template>
  <button
    type="button" class="fu-nav-btn" :class="{ 'fu-nav-active': active }" :aria-current="active ? 'page' : null"
    aria-label="Follow-ups" title="Follow-ups" data-testid="followups-button" @click="go"
  >
    <svg class="fu-nav-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M2.5 8.5l3 3 5-6"></path>
      <path d="M9.5 11.5l1.5 1.5 3-4"></path>
    </svg>
    <span class="fu-nav-label" aria-hidden="true">Follow-ups</span>
  </button>
</template>

<script setup>
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'

// Issue #2675: header entry of the Follow-ups page (Report and All), placed after the Portfolio button.
const route = useRoute()
const router = useRouter()
const active = computed(() => route.name === 'followups')
function go() {
  if (!active.value) router.push('/followups')
}
</script>

<style scoped>
.fu-nav-btn {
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
.fu-nav-btn::before { content: ''; position: absolute; left: 0; right: 0; top: 50%; height: 32px; transform: translateY(-50%); }
.fu-nav-btn.fu-nav-active { background: var(--pf-accent-btn); border-color: var(--pf-accent-btn); color: var(--pf-on-accent); }
.fu-nav-btn:focus-visible { outline: 2px solid var(--pf-accent) !important; outline-offset: 1px; }
.fu-nav-icon { flex: none; }
@media (max-width: 480px) {
  .fu-nav-label { display: none; }
  .fu-nav-btn { width: var(--hdr-btn-size, 28px); height: var(--hdr-btn-size, 28px); padding: 0; justify-content: center; border-radius: var(--hdr-btn-radius, 6px); }
}
@media (pointer: coarse) {
  .fu-nav-btn::before { height: 44px; min-width: 44px; left: 50%; right: auto; width: max(100%, 44px); transform: translate(-50%, -50%); }
}
</style>
