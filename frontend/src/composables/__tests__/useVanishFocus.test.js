import { describe, it, expect, afterEach } from 'vitest'
import { defineComponent, h, nextTick, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { useVanishFocus } from '../useVanishFocus'

// Issue #2640: focus on a row that leaves its list moves to the row now in its place, else the section heading (never <body>).
const Host = defineComponent({
  props: { ids: { type: Array, required: true } },
  setup(props) {
    useVanishFocus({ sectionKind: 'unread', rowAttr: 'data-aag-row', keys: () => props.ids })
    return () => h('section', { 'data-testid': 'aag-section-unread' }, [
      h('h2', { 'data-aag-heading': 'unread', tabindex: -1 }, 'Unread'),
      ...props.ids.map((id) => h('div', { key: id, 'data-aag-row': id }, [h('button', { id: `b-${id}` }, id)])),
    ])
  },
})

let wrapper
afterEach(() => wrapper?.unmount())
const mountHost = (ids) => { wrapper = mount(Host, { props: { ids }, attachTo: document.body }); return wrapper }

describe('useVanishFocus', () => {
  it('moves focus to the row that takes the place of the vanished one', async () => {
    mountHost(['a', 'b', 'c'])
    document.getElementById('b-b').focus()
    await wrapper.setProps({ ids: ['a', 'c'] })
    await nextTick()
    expect(document.activeElement.id).toBe('b-c')
  })
  it('falls back to the previous row when the last row vanishes', async () => {
    mountHost(['a', 'b'])
    document.getElementById('b-b').focus()
    await wrapper.setProps({ ids: ['a'] })
    await nextTick()
    expect(document.activeElement.id).toBe('b-a')
  })
  it('falls back to the section heading when no row is left', async () => {
    mountHost(['a'])
    document.getElementById('b-a').focus()
    await wrapper.setProps({ ids: [] })
    await nextTick()
    expect(document.activeElement.getAttribute('data-aag-heading')).toBe('unread')
  })
  it('leaves focus alone when it was not on the vanished row', async () => {
    mountHost(['a', 'b'])
    document.getElementById('b-a').focus()
    await wrapper.setProps({ ids: ['a'] })
    await nextTick()
    expect(document.activeElement.id).toBe('b-a')
  })
})
