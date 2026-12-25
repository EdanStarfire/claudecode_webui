import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h, ref, computed, nextTick } from 'vue'
import { usePortfolioWindowLoader, LOADER_DEBOUNCE_MS, LOADER_MAX_WAIT_MS } from '../usePortfolioWindowLoader'
import { usePortfolioTimeGestures, DRAG_THRESHOLD_PX } from '../usePortfolioTimeGestures'
import { DAY_MS } from '@/utils/portfolioTimeline'

const NOW = 1_800_000_000_000

function fakeTimeView() {
  const pxRef = ref({ pxPerMs: 1000 / (14 * DAY_MS) })
  const range = ref({ leftMs: NOW - 14 * DAY_MS, rightMs: NOW })
  return {
    visibleRange: computed(() => range.value),
    nowMs: computed(() => NOW),
    activeRange: ref('2w'),
    scale: pxRef,
    repin: vi.fn(),
    pan: vi.fn(),
    zoomAtPx: vi.fn(),
    _range: range,
    _px: pxRef,
  }
}

describe('usePortfolioWindowLoader', () => {
  let wrapper
  let tv
  let stints
  const scope = ref('all')
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    tv = fakeTimeView()
    scope.value = 'all'
    stints = { load: vi.fn(), ensureRange: vi.fn(), floorMs: vi.fn(() => -Infinity) }
    wrapper = mount(defineComponent({
      setup() { usePortfolioWindowLoader({ timeView: tv, stints, scope: () => scope.value }); return () => h('div') },
    }))
  })
  afterEach(() => { wrapper.unmount(); vi.useRealTimers() })

  it('passes the resolution ladder step for the zoom (issue #2546) and refetches on a finer step', async () => {
    expect(stints.load).toHaveBeenLastCalledWith(expect.objectContaining({ res: 1_800_000 }))
    tv._px.value = { pxPerMs: 1000 / (7 * DAY_MS) } // zoomed in: ~15 min per 1.5 px
    await nextTick()
    vi.advanceTimersByTime(LOADER_DEBOUNCE_MS + 10)
    expect(stints.ensureRange).toHaveBeenLastCalledWith(expect.anything(), 600_000)
  })

  it('loads the scope immediately with the wanted range and repins', () => {
    expect(stints.load).toHaveBeenCalledTimes(1)
    const arg = stints.load.mock.calls[0][0]
    expect(arg.projectId).toBeNull()
    expect(arg.want.to).toBe(NOW)
    expect(arg.want.from).toBeLessThan(NOW - 14 * DAY_MS)
    expect(tv.repin).toHaveBeenCalled()
  })

  it('a scope change loads that project at once', async () => {
    scope.value = 'p9'
    await nextTick()
    expect(stints.load).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: 'p9' }))
  })

  it('debounces view changes by 250 ms', async () => {
    tv._range.value = { leftMs: NOW - 30 * DAY_MS, rightMs: NOW - 16 * DAY_MS }
    await nextTick()
    await vi.advanceTimersByTimeAsync(LOADER_DEBOUNCE_MS - 10)
    expect(stints.ensureRange).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(20)
    expect(stints.ensureRange).toHaveBeenCalledTimes(1)
  })

  it('a long drag still requests every ~600 ms and 100 changes do not storm', async () => {
    for (let i = 0; i < 100; i++) {
      tv._range.value = { leftMs: NOW - (15 + i) * DAY_MS, rightMs: NOW - (1 + i) * DAY_MS }
      await nextTick()
      await vi.advanceTimersByTimeAsync(20) // 2 s of continuous movement
    }
    const during = stints.ensureRange.mock.calls.length
    expect(during).toBeGreaterThanOrEqual(2)
    expect(during).toBeLessThanOrEqual(Math.ceil(2000 / LOADER_MAX_WAIT_MS) + 1)
    await vi.advanceTimersByTimeAsync(LOADER_DEBOUNCE_MS + 10)
    expect(stints.ensureRange.mock.calls.length).toBe(during + 1)
  })

  it('a range button flushes after the frame, without waiting for the debounce', async () => {
    tv._range.value = { leftMs: NOW - 7 * DAY_MS, rightMs: NOW }
    tv.activeRange.value = '1w'
    await nextTick()
    await nextTick()
    expect(stints.ensureRange).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(stints.ensureRange).toHaveBeenCalledTimes(1)
  })
})

describe('usePortfolioTimeGestures', () => {
  let wrapper
  let tv
  let raf
  let rafCbs
  const pe = (type, x, y = 0, extra = {}) => Object.assign(new Event(type, { bubbles: true, cancelable: true }), { pointerId: 1, pointerType: 'mouse', button: 0, clientX: x, clientY: y }, extra)

  beforeEach(() => {
    rafCbs = []
    raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => { rafCbs.push(cb); return rafCbs.length })
    tv = fakeTimeView()
    wrapper = mount(defineComponent({
      setup() {
        const grid = ref(null)
        usePortfolioTimeGestures(grid, tv)
        return () => h('div', { ref: grid, class: 'grid' }, [h('div', { class: 'pf-cell-track track' }, [h('button', { class: 'inside' })]), h('div', { class: 'pf-cell-name name' })])
      },
    }), { attachTo: document.body })
  })
  afterEach(() => { wrapper.unmount(); raf.mockRestore() })

  const el = (sel) => wrapper.element.querySelector(sel)
  const clicks = () => {
    const spy = vi.fn()
    wrapper.element.addEventListener('click', spy)
    return spy
  }

  it('3 px of movement is a click, 4 px a drag that pans by dx and swallows the click', () => {
    const spy = clicks()
    el('.track').dispatchEvent(pe('pointerdown', 100))
    wrapper.element.dispatchEvent(pe('pointermove', 103))
    wrapper.element.dispatchEvent(pe('pointerup', 103))
    el('.inside').dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(tv.pan).not.toHaveBeenCalled()
    expect(spy).toHaveBeenCalledTimes(1)

    el('.track').dispatchEvent(pe('pointerdown', 100))
    wrapper.element.dispatchEvent(pe('pointermove', 100 + DRAG_THRESHOLD_PX))
    wrapper.element.dispatchEvent(pe('pointermove', 120))
    wrapper.element.dispatchEvent(pe('pointerup', 120))
    expect(tv.pan.mock.calls.reduce((a, c) => a + c[0], 0)).toBe(20)
    el('.inside').dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('vertical-only movement does not pan', () => {
    el('.track').dispatchEvent(pe('pointerdown', 100, 100))
    wrapper.element.dispatchEvent(pe('pointermove', 100, 140))
    wrapper.element.dispatchEvent(pe('pointerup', 100, 140))
    expect(tv.pan).not.toHaveBeenCalled()
  })

  it('a pointer going down outside the track (name column, secondary button) is not captured', () => {
    el('.name').dispatchEvent(pe('pointerdown', 50))
    wrapper.element.dispatchEvent(pe('pointermove', 90))
    el('.track').dispatchEvent(pe('pointerdown', 50, 0, { button: 2 }))
    wrapper.element.dispatchEvent(pe('pointermove', 90))
    expect(tv.pan).not.toHaveBeenCalled()
  })

  it('pointercancel ends the gesture cleanly', () => {
    el('.track').dispatchEvent(pe('pointerdown', 100))
    wrapper.element.dispatchEvent(pe('pointermove', 120))
    wrapper.element.dispatchEvent(pe('pointercancel', 120))
    tv.pan.mockClear()
    wrapper.element.dispatchEvent(pe('pointermove', 160))
    expect(tv.pan).not.toHaveBeenCalled()
  })

  it('ctrl+wheel over the track is prevented and many events batch into ONE zoom per frame', () => {
    const wheel = (extra) => Object.assign(new Event('wheel', { bubbles: true, cancelable: true }), { deltaY: -100, deltaMode: 0, clientX: 40, ctrlKey: true }, extra)
    const events = Array.from({ length: 5 }, () => wheel())
    for (const e of events) el('.track').dispatchEvent(e)
    expect(events.every((e) => e.defaultPrevented)).toBe(true)
    expect(tv.zoomAtPx).not.toHaveBeenCalled()
    expect(rafCbs).toHaveLength(1)
    rafCbs[0]()
    expect(tv.zoomAtPx).toHaveBeenCalledTimes(1)
    const [factor, anchor] = tv.zoomAtPx.mock.calls[0]
    expect(factor).toBeGreaterThan(1.6)
    expect(factor).toBeLessThanOrEqual(1.6 ** 3 + 1e-9)
    expect(anchor).toBe(40 - el('.track').getBoundingClientRect().left)
  })

  it('a plain wheel and a ctrl wheel outside the track are left alone; line mode is normalised', () => {
    const plain = Object.assign(new Event('wheel', { bubbles: true, cancelable: true }), { deltaY: -100, ctrlKey: false })
    el('.track').dispatchEvent(plain)
    const outside = Object.assign(new Event('wheel', { bubbles: true, cancelable: true }), { deltaY: -100, ctrlKey: true })
    el('.name').dispatchEvent(outside)
    expect(plain.defaultPrevented || outside.defaultPrevented).toBe(false)
    expect(rafCbs).toHaveLength(0)
    const lines = Object.assign(new Event('wheel', { bubbles: true, cancelable: true }), { deltaY: -1, deltaMode: 1, ctrlKey: true, clientX: 0 })
    el('.track').dispatchEvent(lines)
    rafCbs[0]()
    expect(tv.zoomAtPx.mock.calls[0][0]).toBeCloseTo(1.6 ** 0.16, 5)
  })
})
