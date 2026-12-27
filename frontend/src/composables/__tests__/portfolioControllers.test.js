import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { nextTick } from 'vue'
import { createPortfolioToasts, MAX_TOASTS } from '@/composables/usePortfolioToasts'
import { createPortfolioConfirm } from '@/composables/usePortfolioConfirm'
import { createPortfolioMenu } from '@/composables/usePortfolioMenu'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('toasts', () => {
  it('success dismisses after 2 s, info after 4 s, warning / danger persist', () => {
    const t = createPortfolioToasts()
    t.push({ kind: 'success', text: 'a' })
    t.push({ kind: 'info', text: 'b' })
    t.push({ kind: 'danger', text: 'c' })
    vi.advanceTimersByTime(1999)
    expect(t.toasts.value.map((x) => x.text)).toEqual(['a', 'b', 'c'])
    vi.advanceTimersByTime(1)
    expect(t.toasts.value.map((x) => x.text)).toEqual(['b', 'c'])
    vi.advanceTimersByTime(2000)
    expect(t.toasts.value.map((x) => x.text)).toEqual(['c'])
    vi.advanceTimersByTime(600000)
    expect(t.toasts.value).toHaveLength(1)
    t.dismiss(t.toasts.value[0].id)
    expect(t.toasts.value).toEqual([])
  })

  it('hover pauses the timer and resume re-arms it', () => {
    const t = createPortfolioToasts()
    const id = t.push({ kind: 'success', text: 'a' })
    t.pause(id)
    vi.advanceTimersByTime(10000)
    expect(t.toasts.value).toHaveLength(1)
    t.resume(id)
    vi.advanceTimersByTime(2000)
    expect(t.toasts.value).toHaveLength(0)
  })

  it('a key replaces a toast in place (progress) and re-arms', () => {
    const t = createPortfolioToasts()
    t.push({ kind: 'info', key: 'k', text: 'Resumed 1 of 7' })
    vi.advanceTimersByTime(3000)
    t.push({ kind: 'info', key: 'k', text: 'Resumed 3 of 7' })
    vi.advanceTimersByTime(3000)
    expect(t.toasts.value.map((x) => x.text)).toEqual(['Resumed 3 of 7'])
    t.push({ kind: 'danger', key: 'k', text: 'final' })
    expect(t.toasts.value).toHaveLength(1)
    expect(t.toasts.value[0].kind).toBe('danger')
    vi.advanceTimersByTime(60000)
    expect(t.toasts.value).toHaveLength(1)
  })

  it('stacks at most 3, dropping the oldest auto-dismissing one before a persistent one', () => {
    const t = createPortfolioToasts()
    t.push({ kind: 'danger', text: 'keep' })
    t.push({ kind: 'success', text: 's1' })
    t.push({ kind: 'success', text: 's2' })
    t.push({ kind: 'success', text: 's3' })
    expect(t.toasts.value).toHaveLength(MAX_TOASTS)
    expect(t.toasts.value.map((x) => x.text)).toEqual(['keep', 's2', 's3'])
    t.dispose()
  })
})

describe('confirm state machine', () => {
  const spec = (over = {}) => ({ id: 'a', kind: 'stop', text: 't', confirmLabel: 'Go', onConfirm: vi.fn(), ...over })

  it('closed -> confirming -> running -> closed', async () => {
    const c = createPortfolioConfirm()
    expect(c.state.value).toBe('closed')
    let release
    const onConfirm = vi.fn(() => new Promise((r) => { release = r }))
    expect(c.ask(spec({ onConfirm }))).toBe(true)
    expect(c.state.value).toBe('confirming')
    const p = c.confirm()
    expect(c.state.value).toBe('running')
    release()
    await p
    expect(c.state.value).toBe('closed')
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('nothing runs before confirm; cancel performs nothing', () => {
    const c = createPortfolioConfirm()
    const s = spec()
    c.ask(s)
    expect(s.onConfirm).not.toHaveBeenCalled()
    expect(c.cancel()).toBe(true)
    expect(c.state.value).toBe('closed')
    expect(s.onConfirm).not.toHaveBeenCalled()
  })

  it('a second ask replaces the first, which performs nothing', async () => {
    const c = createPortfolioConfirm()
    const a = spec({ id: 'a' })
    const b = spec({ id: 'b' })
    c.ask(a)
    c.ask(b)
    expect(c.spec.value.id).toBe('b')
    await c.confirm()
    expect(a.onConfirm).not.toHaveBeenCalled()
    expect(b.onConfirm).toHaveBeenCalledTimes(1)
  })

  it('refuses ask while running and calls onRefused; cancel is ignored while running', async () => {
    const onRefused = vi.fn()
    const c = createPortfolioConfirm({ onRefused })
    let release
    c.ask(spec({ onConfirm: () => new Promise((r) => { release = r }) }))
    const p = c.confirm()
    expect(c.ask(spec({ id: 'other' }))).toBe(false)
    expect(onRefused).toHaveBeenCalledTimes(1)
    expect(c.cancel()).toBe(false)
    expect(c.state.value).toBe('running')
    expect(c.spec.value.id).toBe('a')
    release()
    await p
  })

  it('a double confirm runs once', async () => {
    const c = createPortfolioConfirm()
    const s = spec()
    c.ask(s)
    await Promise.all([c.confirm(), c.confirm()])
    expect(s.onConfirm).toHaveBeenCalledTimes(1)
  })

  it('confirm is a no-op when closed and while invalid', async () => {
    const c = createPortfolioConfirm()
    expect(await c.confirm()).toBe(false)
    const s = spec({ fields: [{ key: 'n', initial: '' }], validate: (v) => (v.n ? null : 'bad') })
    c.ask(s)
    expect(c.error.value).toBe('bad')
    expect(c.canConfirm.value).toBe(false)
    expect(await c.confirm()).toBe(false)
    expect(s.onConfirm).not.toHaveBeenCalled()
    c.values.value.n = '1'
    expect(c.canConfirm.value).toBe(true)
  })

  it('passes a copy of the field values and a progress setter; a throwing action still closes', async () => {
    const c = createPortfolioConfirm()
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    c.ask(spec({ fields: [{ key: 'n', initial: '7' }], onConfirm: async (v, { setProgress }) => { setProgress('x'); expect(v).toEqual({ n: '7' }); throw new Error('boom') } }))
    await c.confirm()
    expect(c.state.value).toBe('closed')
    spy.mockRestore()
  })

  it('returns focus to the invoking element on cancel', async () => {
    const c = createPortfolioConfirm()
    const el = document.createElement('button')
    document.body.appendChild(el)
    c.ask(spec(), { returnFocus: el })
    c.cancel()
    await nextTick()
    expect(document.activeElement).toBe(el)
    el.remove()
  })
})

describe('menu controller', () => {
  it('opens one at a time; the same id toggles; close returns focus', () => {
    const m = createPortfolioMenu()
    const a = document.createElement('button'); document.body.appendChild(a)
    const b = document.createElement('button'); document.body.appendChild(b)
    m.open({ id: 'a', anchorEl: a })
    m.open({ id: 'b', anchorEl: b })
    expect(m.current.value.id).toBe('b')
    m.open({ id: 'b', anchorEl: b })
    expect(m.current.value).toBeNull()
    expect(document.activeElement).toBe(b)
    a.remove(); b.remove()
  })
})

describe('confirm secondary action (#2554)', () => {
  it('runs onSecondary once and closes; absent handler is a no-op', async () => {
    const c = createPortfolioConfirm()
    const s = { id: 'a', kind: 'custom', text: 't', confirmLabel: 'Go', secondaryLabel: 'Alt', onConfirm: vi.fn(), onSecondary: vi.fn() }
    c.ask(s)
    await c.confirmSecondary()
    expect(s.onSecondary).toHaveBeenCalledTimes(1)
    expect(s.onConfirm).not.toHaveBeenCalled()
    expect(c.state.value).toBe('closed')
    c.ask({ id: 'b', kind: 'custom', text: 't', confirmLabel: 'Go', onConfirm: vi.fn() })
    expect(await c.confirmSecondary()).toBe(false)
  })
})
