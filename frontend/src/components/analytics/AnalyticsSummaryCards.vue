<template>
  <div class="row row-cols-2 row-cols-lg-5 g-3 mb-3">
    <div class="col">
      <div class="card summary-card h-100">
        <div class="card-body">
          <div class="card-label">Total Cost</div>
          <div class="card-value">{{ formatCost(totals?.estimated_cost_usd) }}</div>
          <div v-if="store.summarizerRow" class="card-sub" data-testid="analytics-summarizer-total">
            of which summarizer {{ formatCost(store.summarizerRow.estimated_cost_usd) }}
          </div>
          <div v-if="totals?.default_rate_models?.length" class="card-sub card-note" data-testid="cost-default-rate">
            {{ totals.default_rate_models.length }} {{ totals.default_rate_models.length === 1 ? 'model has' : 'models have' }}
            no rates and {{ totals.default_rate_models.length === 1 ? 'is' : 'are' }} priced at the default model's rate
            ({{ totals.default_model }}): {{ totals.default_rate_models.join(', ') }}.
            <router-link to="/settings/pricing">Token Pricing</router-link>
          </div>
          <div v-if="totals?.prompt_tier_models?.length" class="card-sub card-note" data-testid="cost-prompt-tier">
            {{ totals.prompt_tier_models.join(', ') }}: prompt-length tier uses the lower rate
          </div>
        </div>
      </div>
    </div>
    <div class="col">
      <div class="card summary-card h-100">
        <div class="card-body">
          <div class="card-label">Total Tokens</div>
          <div class="card-value">{{ formatTokens(totalTokens) }}</div>
          <div class="card-sub">
            <span class="token-chip input">↓{{ formatTokens(totals?.input_tokens) }}</span>
            <span class="token-chip output">↑{{ formatTokens(totals?.output_tokens) }}</span>
          </div>
        </div>
      </div>
    </div>
    <div class="col">
      <div class="card summary-card h-100">
        <div class="card-body">
          <div class="card-label">Cache Write</div>
          <div class="card-value">{{ formatTokens(totals?.cache_write_tokens) }}</div>
        </div>
      </div>
    </div>
    <div class="col">
      <div class="card summary-card h-100">
        <div class="card-body">
          <div class="card-label">Sessions</div>
          <div class="card-value">{{ totals?.session_count ?? '—' }}</div>
        </div>
      </div>
    </div>
    <div class="col">
      <div class="card summary-card h-100">
        <div class="card-body">
          <div class="card-label">Top Spender</div>
          <div class="card-value top-name" :title="totals?.top_session?.session_name">
            <span class="top-name-text">{{ totals?.top_session?.session_name || '—' }}</span>
            <DeletedTag v-if="totals?.top_session?.deleted && totals.top_session.session_name !== '(deleted)'" />
          </div>
          <div class="card-sub" v-if="totals?.top_session?.estimated_cost_usd != null">
            {{ formatCost(totals.top_session.estimated_cost_usd) }}
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import DeletedTag from '@/components/common/DeletedTag.vue'
import { computed } from 'vue'
import { useAnalyticsStore } from '@/stores/analytics'
import { formatCost, formatTokens } from '@/utils/analytics'

const store = useAnalyticsStore()
const totals = computed(() => store.filteredTotals)
const totalTokens = computed(() => {
  if (!totals.value) return null
  return (totals.value.input_tokens || 0) + (totals.value.output_tokens || 0)
    + (totals.value.cache_write_tokens || 0) + (totals.value.cache_read_tokens || 0)
})
</script>

<style scoped>
.summary-card {
  background: var(--bs-secondary-bg);
  border: 1px solid var(--bs-border-color);
  border-radius: 8px;
}
.card-body {
  padding: 16px;
}
.card-label {
  font-size: 11px;
  color: var(--bs-secondary-color);
  text-transform: uppercase;
  letter-spacing: 0.5px;
  margin-bottom: 4px;
}
.card-value {
  font-size: 22px;
  font-weight: 700;
  color: var(--bs-body-color);
  line-height: 1.2;
}
.top-name {
  font-size: 14px;
  display: flex;
  align-items: center;
  max-width: 100%;
}
.top-name-text {
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.top-name :deep(.deleted-tag) {
  flex-shrink: 0;
}
.card-sub {
  font-size: 11px;
  color: var(--bs-secondary-color);
  margin-top: 4px;
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.card-note {
  display: block;
  overflow-wrap: anywhere;
}
.token-chip {
  background: var(--bs-tertiary-bg);
  border-radius: 4px;
  padding: 1px 6px;
}
.token-chip.input { color: var(--chart-color-input-text); }
.token-chip.output { color: var(--chart-color-output-text); }
</style>
