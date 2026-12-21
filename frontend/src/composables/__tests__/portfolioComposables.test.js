import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h, nextTick, ref } from 'vue'
import { usePortfolioNow, TICK_MS } from '@/composables/usePortfolioNow'
import { usePortfolioCollapse } from '@/composables/usePortfolioCollapse'
import { isInteractiveClick, usePortfolioSelection, providePortfolioSelection } from '@/composables/usePortfolioSelection'
import { recordStatuses, resetStatusSince, sinceMs } from '@/composables/usePortfolioStatusSince'

describe('usePortfolioNow', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())
  const Comp = defineComponent({ setup() { const { now } = usePortfolioNow(); return () => h('i', now.value) } })

  it('one interval for many subscribers, cleared with the last', () => {
    const spy = vi.spyOn(globalThis, 'setInterval')
    const clr = vi.spyOn(globalThis, 'clearInterval')
    const a = mount(Comp), b = mount(Comp), c = mount(Comp)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0][1]).toBe(TICK_MS)
    a.unmount(); b.unmount()
    expect(clr).not.toHaveBeenCalled()
    c.unmount()
    expect(clr).toHaveBeenCalledTimes(1)
    spy.mockRestore(); clr.mockRestore()
  })
  it('ticks every 60 s and refreshes when the tab becomes visible', async () => {
    const w = mount(Comp)
    await nextTick()
    const t0 = Number(w.text())
    vi.advanceTimersByTime(TICK_MS)
    await nextTick()
    expect(Number(w.text())).toBe(t0 + TICK_MS)
    vi.advanceTimersByTime(1000)
    document.dispatchEvent(new Event('visibilitychange'))
    await nextTick()
    expect(Number(w.text())).toBe(t0 + TICK_MS + 1000)
    w.unmount()
  })
})

describe('usePortfolioCollapse', () => {
  it('keeps one set per grouping; a standalone caller gets its own instance', () => {
    const a = usePortfolioCollapse(), b = usePortfolioCollapse()
    a.toggle('project', 'p:x')
    expect(a.collapsedFor('project').has('p:x')).toBe(true)
    expect(a.collapsedFor('status').has('p:x')).toBe(false)
    expect(b.collapsedFor('project').has('p:x')).toBe(false)
    a.toggle('project', 'p:x')
    expect(a.collapsedFor('project').has('p:x')).toBe(false)
  })
})

describe('selection context', () => {
  it('defaults to inert without a provider', () => {
    let ctx
    mount(defineComponent({ setup() { ctx = usePortfolioSelection(); return () => h('i') } }))
    expect(ctx.active).toBe(false)
    expect(ctx.isSelected('x')).toBe(false)
  })
  it('reads a provided context', () => {
    let ctx
    const Child = defineComponent({ setup() { ctx = usePortfolioSelection(); return () => h('i') } })
    mount(defineComponent({ setup() { providePortfolioSelection({ active: true, isSelected: () => true }); return () => h(Child) } }))
    expect(ctx.active).toBe(true)
  })
  it('isInteractiveClick', () => {
    const el = document.createElement('div')
    el.innerHTML = '<button><span id="a"></span></button><span data-pf-no-open><i id="b"></i></span><p id="c"></p>'
    expect(isInteractiveClick({ target: el.querySelector('#a') })).toBe(true)
    expect(isInteractiveClick({ target: el.querySelector('#b') })).toBe(true)
    expect(isInteractiveClick({ target: el.querySelector('#c') })).toBe(false)
    expect(isInteractiveClick({})).toBe(false)
  })
})

describe('usePortfolioStatusSince', () => {
  beforeEach(resetStatusSince)
  const s = (state, extra = {}) => ({ session_id: 'a', state, is_processing: false, last_activity_at: '2026-12-01T00:00:00Z', ...extra })
  it('first sight records nothing; falls back to the activity chain', () => {
    recordStatuses([s('paused')], 5000)
    expect(sinceMs(s('paused'))).toBe(Date.parse('2026-12-01T00:00:00Z'))
  })
  it('records an observed transition and ignores it once the status changes again', () => {
    recordStatuses([s('active')], 1000)
    recordStatuses([s('paused')], 5000)
    expect(sinceMs(s('paused'))).toBe(5000)
    expect(sinceMs(s('active'))).toBe(Date.parse('2026-12-01T00:00:00Z'))
  })
  it('forgets removed sessions', () => {
    recordStatuses([s('active')], 1); recordStatuses([s('paused')], 2)
    recordStatuses([], 3)
    expect(sinceMs(s('paused'))).toBe(Date.parse('2026-12-01T00:00:00Z'))
  })
})
