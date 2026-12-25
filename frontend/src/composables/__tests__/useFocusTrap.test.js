import { describe, it, expect } from 'vitest'
import { defineComponent, h, ref, nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import { useFocusTrap } from '../useFocusTrap'

const Host = defineComponent({
  props: { opener: Object, paused: Boolean, modal: { type: Boolean, default: true } },
  setup(props) {
    const box = ref(null)
    useFocusTrap({ container: box, opener: () => props.opener, fallback: '#fallback', paused: () => props.paused, modal: () => props.modal, inertRoot: () => document.getElementById('page'), initialFocus: () => box.value.querySelector('.first') })
    return () => h('div', { ref: box, tabindex: -1 }, [h('button', { class: 'first' }, 'a'), h('button', { class: 'last' }, 'b')])
  },
})

describe('useFocusTrap', () => {
  it('focuses, loops Tab, makes the page inert and restores focus', async () => {
    document.body.innerHTML = '<div id="page"><button id="opener">o</button><button id="fallback">f</button></div><div id="mount"></div>'
    const opener = document.getElementById('opener')
    opener.focus()
    const w = mount(Host, { props: { opener }, attachTo: document.getElementById('mount') })
    await nextTick()
    const first = w.element.querySelector('.first')
    const last = w.element.querySelector('.last')
    expect(document.activeElement).toBe(first)
    expect(document.getElementById('page').children[0].hasAttribute('inert')).toBe(true)
    last.focus()
    const ev = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    last.dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(first)
    const back = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
    first.dispatchEvent(back)
    expect(document.activeElement).toBe(last)
    w.unmount()
    expect(document.getElementById('page').children[0].hasAttribute('inert')).toBe(false)
    expect(document.activeElement).toBe(opener)
  })
  it('paused() suspends the Tab loop and the focus pull-back (issue #2486)', async () => {
    document.body.innerHTML = '<div id="page"><button id="outside">x</button></div><div id="mount"></div>'
    const w = mount(Host, { props: { paused: true }, attachTo: document.getElementById('mount') })
    await nextTick()
    const last = w.element.querySelector('.last')
    last.focus()
    const ev = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    last.dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(false)
    const out = document.createElement('button')
    document.body.appendChild(out)
    out.focus()
    expect(document.activeElement).toBe(out)
    w.unmount()
  })
  it('falls back when the opener is gone', async () => {
    document.body.innerHTML = '<div id="page"><button id="fallback">f</button></div><div id="mount"></div>'
    const gone = document.createElement('button')
    const w = mount(Host, { props: { opener: gone }, attachTo: document.getElementById('mount') })
    await nextTick()
    w.unmount()
    expect(document.activeElement).toBe(document.getElementById('fallback'))
  })
})

describe('useFocusTrap keep (#2485)', () => {
  it('leaves focus inside the teleported menu or a Bootstrap modal alone (focusin and Tab)', async () => {
    document.body.innerHTML = '<div id="page"><button id="o">o</button></div><div id="mount"></div><div class="pf-menu"><button id="mi">m</button></div><div class="modal show"><input id="mf"></div>'
    const w = mount(Host, { attachTo: document.getElementById('mount') })
    await nextTick()
    for (const id of ['mi', 'mf']) {
      const el = document.getElementById(id)
      el.focus()
      el.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
      expect(document.activeElement).toBe(el)
      const ev = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
      el.dispatchEvent(ev)
      expect(ev.defaultPrevented).toBe(false)
    }
    document.getElementById('o').focus()
    document.getElementById('o').dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    expect(w.element.contains(document.activeElement)).toBe(true)
    w.unmount()
  })
  it('modal() false (issue #2538): focus moves in, nothing is inert, Tab is free, focus is only restored from inside the panel', async () => {
    document.body.innerHTML = '<div id="page"><button id="opener">o</button><button id="other">x</button></div><div id="mount"></div>'
    const opener = document.getElementById('opener')
    const w = mount(Host, { props: { opener, modal: false }, attachTo: document.getElementById('mount') })
    await nextTick()
    const last = w.element.querySelector('.last')
    expect(document.activeElement).toBe(w.element.querySelector('.first'))
    expect(document.getElementById('page').children[0].hasAttribute('inert')).toBe(false)
    last.focus()
    const ev = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    last.dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(false)
    document.getElementById('other').focus()
    expect(document.activeElement).toBe(document.getElementById('other')) // no pull-back
    w.unmount()
    expect(document.activeElement).toBe(document.getElementById('other')) // the owner was working elsewhere
  })
  it('a modal() change while active engages / releases the trap on the spot', async () => {
    document.body.innerHTML = '<div id="page"><button id="opener">o</button></div><div id="mount"></div>'
    const w = mount(Host, { props: { opener: document.getElementById('opener'), modal: false }, attachTo: document.getElementById('mount') })
    await nextTick()
    expect(document.getElementById('page').children[0].hasAttribute('inert')).toBe(false)
    await w.setProps({ modal: true })
    expect(document.getElementById('page').children[0].hasAttribute('inert')).toBe(true)
    await w.setProps({ modal: false })
    expect(document.getElementById('page').children[0].hasAttribute('inert')).toBe(false)
    w.unmount()
  })
})
