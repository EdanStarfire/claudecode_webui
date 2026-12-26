<template>
  <div class="standalone-diff">
    <header class="sd-head">
      <h5 class="sd-title">{{ title }}</h5>
      <div class="sd-meta">
        <span v-if="stats" class="sd-stats" data-testid="diff-stats"><span class="sd-add">+{{ stats.added }}</span> / <span class="sd-del">-{{ stats.removed }}</span></span>
        <span v-if="stamps" data-testid="diff-stamps">{{ stamps }}</span>
      </div>
    </header>
    <div class="sd-body">
      <p v-if="loading" role="status">Loading versions…</p>
      <p v-else-if="error" role="alert">Failed to load content: {{ error }}</p>
      <p v-else-if="!lines.length">No changes to show.</p>
      <table v-else class="sd-table">
        <tbody>
          <tr v-for="(l, i) in lines" :key="i" :class="`sd-${l.type}`">
            <td class="sd-prefix">{{ prefix(l.type) }}</td>
            <td class="sd-text">{{ l.content }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { buildEditDiff } from '@/utils/diffRender'
import { formatStamp } from '@/utils/portfolioTray'
import { isSameOriginResourceUrl } from '@/utils/resourcePopout'

// Issue #2593: chrome-free popped-out version diff (`#/resource-diff?old=&new=&title=&oldTs=&newTs=`). Both versions are read
// through same-origin resource URLs (the auth token travels inside them, as for `#/resource-view`) and diffed here.
const route = useRoute()
const router = useRouter()
const oldUrl = computed(() => String(route.query.old || ''))
const newUrl = computed(() => String(route.query.new || ''))
const title = computed(() => String(route.query.title || 'Diff'))
const lines = ref([])
const stats = ref(null)
const loading = ref(true)
const error = ref(null)
const stamps = computed(() => {
  const a = Number(route.query.oldTs)
  const b = Number(route.query.newTs)
  return a && b ? `${formatStamp(a)} → ${formatStamp(b)}` : ''
})
const prefix = (t) => (t === 'added' ? '+' : t === 'removed' ? '-' : t === 'hunk' ? '@@' : ' ')

async function read(url) {
  const r = await fetch(url)
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return r.text()
}
onMounted(async () => {
  await router.isReady()
  document.title = title.value
  if (!isSameOriginResourceUrl(oldUrl.value) || !isSameOriginResourceUrl(newUrl.value)) {
    loading.value = false
    error.value = 'Invalid resource URL'
    return
  }
  try {
    const [a, b] = await Promise.all([read(oldUrl.value), read(newUrl.value)])
    const d = buildEditDiff(title.value, a, b)
    lines.value = d.lines
    stats.value = { added: d.added, removed: d.removed }
  } catch (e) {
    error.value = e.message
  } finally {
    loading.value = false
  }
})
</script>

<style scoped>
.standalone-diff { min-height: 100vh; display: flex; flex-direction: column; background: var(--bs-body-bg); color: var(--bs-body-color); }
.sd-head { padding: 12px 16px; border-bottom: 1px solid var(--bs-border-color); background: var(--bs-secondary-bg); }
.sd-title { margin: 0; font-size: 0.95rem; font-weight: 600; overflow-wrap: anywhere; }
.sd-meta { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 2px; font-size: 0.8rem; color: var(--bs-secondary-color); }
.sd-add { color: var(--bs-success-text-emphasis); }
.sd-del { color: var(--bs-danger-text-emphasis); }
.sd-body { flex: 1; overflow: auto; padding: 0; }
.sd-body > p { padding: 16px; margin: 0; }
.sd-table { border-collapse: collapse; width: 100%; font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 0.8rem; }
.sd-table td { padding: 0 8px; vertical-align: top; white-space: pre-wrap; overflow-wrap: anywhere; }
.sd-prefix { width: 2ch; user-select: none; color: var(--bs-secondary-color); }
.sd-added { background: var(--bs-success-bg-subtle); }
.sd-removed { background: var(--bs-danger-bg-subtle); }
.sd-hunk { background: var(--bs-secondary-bg); color: var(--bs-secondary-color); }
</style>
