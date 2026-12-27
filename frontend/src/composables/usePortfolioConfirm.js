import { computed, nextTick, ref } from 'vue'

// Portfolio confirmation bar controller (issue #2441, P8): one slot. States closed -> confirming ->
// running -> closed. A new `ask` replaces an open confirmation (the old one performs nothing); while
// `running` it is refused (a destructive operation in flight is left to finish). Cancel / Esc only act
// in `confirming`; `confirm` runs the action once (a second call while running is ignored).
//
// spec: {id, kind: 'stop'|'resume'|'start'|'reset'|'custom', context?, text, confirmLabel, cancelLabel?, danger?,
//        fields?: [{key, label, type: 'number'|'text', initial, min?, maxLength?}],
//        validate?(values) -> string|null (inline error), onConfirm(values, {setProgress}),
//        secondaryLabel?/onSecondary?(values, {setProgress}): a second action beside Confirm (e.g. a collision choice)}
export function createPortfolioConfirm({ onRefused } = {}) {
  const state = ref('closed')
  const spec = ref(null)
  const values = ref({})
  const progress = ref('')
  const returnTo = ref(null)
  const focusTick = ref(0)

  const error = computed(() => (spec.value?.validate ? spec.value.validate(values.value) : null))
  const canConfirm = computed(() => state.value === 'confirming' && !error.value)

  function ask(next, { returnFocus = null } = {}) {
    if (state.value === 'running') { onRefused?.(); return false }
    spec.value = next
    values.value = Object.fromEntries((next.fields || []).map((f) => [f.key, f.initial ?? '']))
    progress.value = ''
    returnTo.value = returnFocus
    state.value = 'confirming'
    focusTick.value++
    return true
  }
  function close(restoreFocus = true) {
    const el = returnTo.value
    state.value = 'closed'
    spec.value = null
    progress.value = ''
    returnTo.value = null
    if (restoreFocus && el && el.isConnected && typeof el.focus === 'function') nextTick(() => el.focus())
  }
  function cancel() {
    if (state.value !== 'confirming') return false
    close(true)
    return true
  }
  function setProgress(text) { progress.value = String(text ?? '') }
  const confirm = () => runAction('onConfirm')
  const confirmSecondary = () => runAction('onSecondary')
  async function runAction(handler) {
    if (!canConfirm.value || !spec.value?.[handler]) return false
    const run = spec.value
    const vals = { ...values.value }
    state.value = 'running'
    try {
      await run[handler](vals, { setProgress })
    } catch (err) {
      console.error('Portfolio confirmation action failed:', err)
    } finally {
      // a replacement cannot happen while running, so this always closes this very spec
      // the Confirm button leaves the DOM with the bar: when focus was in the bar (or lost) it goes back to the invoker
      if (spec.value === run) {
        const a = typeof document === 'undefined' ? null : document.activeElement
        close(!a || a === document.body || !!a.closest?.('[data-testid="portfolio-confirm"]'))
      }
    }
    return true
  }
  return { state, spec, values, progress, error, canConfirm, focusTick, ask, cancel, confirm, confirmSecondary, setProgress }
}
