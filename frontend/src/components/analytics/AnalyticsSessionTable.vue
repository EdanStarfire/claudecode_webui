<template>
  <div class="session-table-panel">
    <div class="table-responsive">
      <table class="table table-sm table-hover analytics-table mb-0">
        <thead>
          <tr>
            <th @click="setSort('session_name')" class="sortable">
              Session <span class="sort-icon">{{ sortIcon('session_name') }}</span>
            </th>
            <th @click="setSort('model')" class="sortable">
              Model <span class="sort-icon">{{ sortIcon('model') }}</span>
            </th>
            <th @click="setSort('turn_count')" class="sortable text-end">
              Turns <span class="sort-icon">{{ sortIcon('turn_count') }}</span>
            </th>
            <th @click="setSort('input_tokens')" class="sortable text-end">
              Input <span class="sort-icon">{{ sortIcon('input_tokens') }}</span>
            </th>
            <th @click="setSort('output_tokens')" class="sortable text-end">
              Output <span class="sort-icon">{{ sortIcon('output_tokens') }}</span>
            </th>
            <th @click="setSort('cache_write_tokens')" class="sortable text-end d-none d-md-table-cell">
              Cache Write <span class="sort-icon">{{ sortIcon('cache_write_tokens') }}</span>
            </th>
            <th @click="setSort('cache_read_tokens')" class="sortable text-end d-none d-md-table-cell">
              Cache Read <span class="sort-icon">{{ sortIcon('cache_read_tokens') }}</span>
            </th>
            <th @click="setSort('estimated_cost_usd')" class="sortable text-end">
              Est. Cost <span class="sort-icon">{{ sortIcon('estimated_cost_usd') }}</span>
            </th>
            <th @click="setSort('last_active')" class="sortable text-end d-none d-md-table-cell">
              Last Active <span class="sort-icon">{{ sortIcon('last_active') }}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="store.summarizerRow" class="summarizer-row" data-testid="analytics-summarizer-row">
            <td>
              <span class="session-name">Summarizer</span>
              <span class="badge bg-secondary ms-1" title="Hidden system sessions that write summaries">system · {{ store.summarizerRow.session_count }} {{ store.summarizerRow.session_count === 1 ? 'session' : 'sessions' }}</span>
            </td>
            <td class="model-cell">{{ store.summarizerRow.model ? formatModelLabel(store.summarizerRow.model, store.summarizerRow.rates_known) : '—' }}</td>
            <td class="text-end">{{ store.summarizerRow.turn_count }}</td>
            <td class="text-end">{{ formatTokens(store.summarizerRow.input_tokens) }}</td>
            <td class="text-end">{{ formatTokens(store.summarizerRow.output_tokens) }}</td>
            <td class="text-end d-none d-md-table-cell">{{ formatTokens(store.summarizerRow.cache_write_tokens) }}</td>
            <td class="text-end d-none d-md-table-cell">{{ formatTokens(store.summarizerRow.cache_read_tokens) }}</td>
            <td class="text-end cost-cell">
              <span :class="{ 'unknown-rate': !store.summarizerRow.rates_known }" data-testid="analytics-summarizer-cost">{{ formatCost(store.summarizerRow.estimated_cost_usd) }}</span>
            </td>
            <td class="text-end d-none d-md-table-cell text-muted small">{{ formatLastActive(store.summarizerRow.last_active) }}</td>
          </tr>
          <tr v-for="row in sortedRows" :key="row.session_id" :class="{ 'minion-row': row.is_minion }">
            <td>
              <span v-if="row.is_minion" class="minion-indent">↳</span>
              <span class="session-name" :title="row.session_name">{{ row.session_name || row.session_id.slice(0, 8) }}</span>
              <DeletedTag v-if="row.deleted && row.session_name !== '(deleted)'" />
              <span v-if="row.is_minion" class="badge bg-secondary ms-1" title="Minion session">minion</span>
            </td>
            <td class="model-cell">{{ row.model ? formatModelLabel(row.model, row.rates_known) : '—' }}</td>
            <td class="text-end">{{ row.turn_count }}</td>
            <td class="text-end">{{ formatTokens(row.input_tokens) }}</td>
            <td class="text-end">{{ formatTokens(row.output_tokens) }}</td>
            <td class="text-end d-none d-md-table-cell">{{ formatTokens(row.cache_write_tokens) }}</td>
            <td class="text-end d-none d-md-table-cell">{{ formatTokens(row.cache_read_tokens) }}</td>
            <td class="text-end cost-cell">
              <span :class="{ 'unknown-rate': !row.rates_known }">
                {{ formatCost(row.estimated_cost_usd) }}
              </span>
            </td>
            <td class="text-end d-none d-md-table-cell text-muted small">
              {{ formatLastActive(row.last_active) }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<script setup>
import DeletedTag from '@/components/common/DeletedTag.vue'
import { ref, computed } from 'vue'
import { useAnalyticsStore } from '@/stores/analytics'
import { formatCost, formatTokens, formatModelLabel } from '@/utils/analytics'

const store = useAnalyticsStore()

const sortKey = ref('estimated_cost_usd')
const sortAsc = ref(false)

function setSort(key) {
  if (sortKey.value === key) {
    sortAsc.value = !sortAsc.value
  } else {
    sortKey.value = key
    sortAsc.value = key === 'session_name' || key === 'model'
  }
}

function sortIcon(key) {
  if (sortKey.value !== key) return ''
  return sortAsc.value ? '↑' : '↓'
}

const sortedRows = computed(() => {
  const rows = store.filteredSessionRows.filter(r => !r.system_kind)
  const key = sortKey.value
  const dir = sortAsc.value ? 1 : -1
  return rows.sort((a, b) => {
    const av = a[key] ?? ''
    const bv = b[key] ?? ''
    if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir
    return String(av).localeCompare(String(bv)) * dir
  })
})

function formatLastActive(ts) {
  if (!ts) return '—'
  const d = new Date(ts * 1000)
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}
</script>

<style scoped>
.summarizer-row { border-bottom: 2px solid var(--bs-border-color); font-style: normal; }
.session-table-panel {
  background: var(--bs-secondary-bg);
  border: 1px solid var(--bs-border-color);
  border-radius: 8px;
  overflow: hidden;
}
.analytics-table {
  --bs-table-bg: transparent;
  --bs-table-hover-bg: var(--bs-tertiary-bg);
  font-size: 12px;
  margin: 0;
}
.analytics-table th {
  background: var(--bs-tertiary-bg);
  color: var(--bs-secondary-color);
  font-size: 11px;
  font-weight: 500;
  border-bottom: 1px solid var(--bs-border-color);
  white-space: nowrap;
  padding: 8px 10px;
}
.analytics-table td {
  border-color: var(--bs-border-color);
  padding: 7px 10px;
  vertical-align: middle;
  color: var(--bs-body-color);
}
.sortable {
  cursor: pointer;
  user-select: none;
}
.sortable:hover {
  color: var(--bs-link-hover-color);
}
.sort-icon {
  color: var(--bs-link-color);
  font-size: 10px;
}
.session-name {
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  display: inline-block;
  vertical-align: bottom;
}
.model-cell {
  color: var(--bs-secondary-color);
  font-size: 11px;
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.minion-row td:first-child {
  padding-left: 20px;
}
.minion-indent {
  color: var(--bs-secondary-color);
  margin-right: 4px;
}
.cost-cell {
  font-weight: 600;
  color: var(--bs-link-color);
}
.unknown-rate {
  color: var(--bs-secondary-color);
  font-weight: normal;
}
</style>
