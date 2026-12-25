import { describe, it, expect, beforeEach } from 'vitest'
import { defineComponent, h, nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import { PANEL_MODE_KEY, __resetPortfolioPanelMode, panelIsModal, usePortfolioPanelMode } from '../usePortfolioPanelMode'
import { __resetPortfolioPanelWidth, usePortfolioPanelWidth } from '../usePortfolioPanelWidth'

// Issue #2538: the panel mode (modal / fly-in / split) and the room the docked panel leaves the timeline.
const setViewport = (w) => { Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: w }); window.dispatchEvent(new Event('resize')) }
let api
let width
const mountIt = () => mount(defineComponent({ setup() { api = usePortfolioPanelMode(); width = usePortfolioPanelWidth(); return () => h('div') } }))
beforeEach(() => { localStorage.clear(); setViewport(1400); __resetPortfolioPanelWidth(); __resetPortfolioPanelMode() })

describe('usePortfolioPanelMode', () => {
  it('desktop defaults to the fly-in; narrow windows are modal', async () => {
    const w = mountIt(); await nextTick()
    expect(api.effective.value).toBe('flyin')
    expect(api.modal.value).toBe(false)
    expect(panelIsModal()).toBe(false)
    setViewport(1099); await nextTick()
    expect(api.effective.value).toBe('modal')
    expect(panelIsModal()).toBe(true)
    setViewport(1100); await nextTick()
    expect(api.effective.value).toBe('flyin')
    w.unmount()
  })
  it('toggle persists, validates on read and does nothing below the desktop threshold', async () => {
    const w = mountIt(); await nextTick()
    api.toggle()
    expect(api.split.value).toBe(true)
    expect(localStorage.getItem(PANEL_MODE_KEY)).toBe('split')
    setViewport(900); await nextTick()
    expect(api.effective.value).toBe('modal') // the stored choice stays, it only applies on a desktop viewport
    expect(api.toggleReason.value).toContain('1100')
    api.toggle()
    expect(localStorage.getItem(PANEL_MODE_KEY)).toBe('split')
    expect(api.setMode('dock')).toBe(false)
    w.unmount()
    for (const bad of ['', 'SPLIT', 'true', '1']) { localStorage.setItem(PANEL_MODE_KEY, bad); __resetPortfolioPanelMode(); expect(mountIt().vm && api.choice.value).toBe('flyin') }
  })
  it('the toggle is hidden at phone widths only', async () => {
    const w = mountIt(); await nextTick()
    setViewport(600); await nextTick(); expect(api.showToggle.value).toBe(false)
    setViewport(601); await nextTick(); expect(api.showToggle.value).toBe(true)
    w.unmount()
  })
  it('split reserves room for the timeline: the width maximum and a stored width follow it', async () => {
    localStorage.setItem('webui-portfolio-panel-w', '0.66'); __resetPortfolioPanelWidth()
    const w = mountIt(); await nextTick()
    expect(width.width.value).toBe(924) // 0.66 of 1400, inside 467..933
    api.setMode('split'); await nextTick()
    expect(width.bounds.value.max).toBe(760) // 1400 - 640
    expect(width.width.value).toBe(760) // clamped, the stored fraction is untouched
    expect(localStorage.getItem('webui-portfolio-panel-w')).toBe('0.66')
    api.setMode('flyin'); await nextTick()
    expect(width.width.value).toBe(924)
    w.unmount()
  })
  it('with no stored width the split view opens at the lower bound and the fly-in at 760 px; a stored width applies to both', async () => {
    const w = mountIt(); await nextTick()
    expect(width.width.value).toBe(760)
    api.setMode('split'); await nextTick()
    expect(width.width.value).toBe(467) // 1/3 of 1400
    width.setNow(600)
    expect(width.width.value).toBe(600)
    api.setMode('flyin'); await nextTick()
    expect(width.width.value).toBe(600)
    width.reset()
    expect(width.width.value).toBe(760)
    api.setMode('split'); await nextTick()
    // a press without movement does not pin the split default
    width.begin(); width.cancel()
    expect(localStorage.getItem('webui-portfolio-panel-w')).toBe(null)
    expect(width.width.value).toBe(467)
    w.unmount()
  })
})
