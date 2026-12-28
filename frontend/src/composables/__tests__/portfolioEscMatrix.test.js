import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ESC_PRIORITY, createPortfolioEsc } from '../usePortfolioEsc'

// Issue #2487 (P14 PR-4, T4): the Esc layer matrix. Every layer of the registry is modelled with its real
// priority; for every combination of two to four open layers exactly ONE layer closes per Esc (the highest
// priority one), a drained stack closes strictly in priority order, and focus returns to the opener of the
// layer that closed. Component-level behaviour of each layer stays in PortfolioEsc.test.js.
const IDS = Object.keys(ESC_PRIORITY).filter((k) => k !== 'dialog')
const byPriority = [...IDS].sort((a, b) => ESC_PRIORITY[b] - ESC_PRIORITY[a])

function subsets(list, min, max) {
  const out = []
  const walk = (start, acc) => {
    if (acc.length >= min) out.push([...acc])
    if (acc.length === max) return
    for (let i = start; i < list.length; i++) { acc.push(list[i]); walk(i + 1, acc); acc.pop() }
  }
  walk(0, [])
  return out
}

let esc
let open
let closed
let openers
beforeEach(() => {
  document.body.innerHTML = ''
  esc = createPortfolioEsc({ isDialogOpen: () => false })
  open = new Set()
  closed = []
  openers = {}
  for (const id of IDS) {
    const btn = document.createElement('button')
    btn.id = `opener-${id}`
    document.body.appendChild(btn)
    openers[id] = btn
    esc.register({
      id, priority: ESC_PRIORITY[id], isOpen: () => open.has(id),
      close: () => { open.delete(id); closed.push(id); openers[id].focus() },
    })
  }
})
afterEach(() => esc.dispose())

const press = (init = {}) => {
  const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init })
  document.dispatchEvent(e)
  return e
}

describe('Esc layer matrix (#2487)', () => {
  it('priorities are unique, so every pair has one defined winner', () => {
    expect(new Set(Object.values(ESC_PRIORITY)).size).toBe(Object.keys(ESC_PRIORITY).length)
    expect(byPriority).toEqual(['rowConfirm', 'resourceDiff', 'resourceViewer', 'resourceTray', 'panelMenu', 'turnSearch', 'turnReply', 'turnPanel', 'menu', 'confirm', 'projectSelect', 'optionsPanel', 'select'])
  })

  for (const combo of subsets(IDS, 2, 4)) {
    const winner = [...combo].sort((a, b) => ESC_PRIORITY[b] - ESC_PRIORITY[a])[0]
    it(`${combo.join(' + ')}: one Esc closes only ${winner}, focus lands on its opener`, () => {
      combo.forEach((id) => open.add(id))
      const e = press()
      expect(closed).toEqual([winner])
      expect(e.defaultPrevented).toBe(true)
      expect(document.activeElement).toBe(openers[winner])
      expect([...open].sort()).toEqual(combo.filter((id) => id !== winner).sort())
    })
  }

  it('all layers open: Esc drains them strictly in priority order, one per press', () => {
    IDS.forEach((id) => open.add(id))
    for (let i = 0; i < IDS.length; i++) {
      press()
      expect(closed).toEqual(byPriority.slice(0, i + 1))
      expect(document.activeElement).toBe(openers[byPriority[i]])
    }
    const e = press()
    expect(e.defaultPrevented).toBe(false)
    expect(closed).toHaveLength(IDS.length)
  })

  it('a layer that opens while another is open takes the next Esc even when it registered earlier', () => {
    open.add('turnPanel')
    open.add('select')
    press()
    expect(closed).toEqual(['turnPanel'])
    open.add('menu')
    press()
    expect(closed).toEqual(['turnPanel', 'menu'])
    press()
    expect(closed).toEqual(['turnPanel', 'menu', 'select'])
  })

  it('Esc is left alone with nothing open, for IME composition, an already handled Esc and a Bootstrap dialog', () => {
    expect(press().defaultPrevented).toBe(false)
    open.add('menu')
    expect(press({ isComposing: true }).defaultPrevented).toBe(false)
    const handled = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    handled.preventDefault()
    document.dispatchEvent(handled)
    expect(closed).toEqual([])
    const dlg = createPortfolioEsc({ isDialogOpen: () => true })
    dlg.register({ id: 'x', priority: 1, isOpen: () => true, close: () => closed.push('x') })
    press()
    expect(closed).not.toContain('x')
    dlg.dispose()
    press()
    expect(closed).toEqual(['menu'])
  })

  it('other keys never close a layer', () => {
    open.add('menu')
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    expect(closed).toEqual([])
  })
})
