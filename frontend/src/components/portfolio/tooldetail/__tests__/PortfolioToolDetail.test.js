import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { fireEvent, render } from '@testing-library/vue'
import PortfolioToolDetail from '../PortfolioToolDetail.vue'
import { buildAnsweredView } from '@/utils/portfolioAnswered'

const text = (t, extra = {}) => ({ blocks: [{ type: 'text', text: t, truncated: false, total_chars: t.length, ...extra }], total_chars: t.length, truncated: !!extra.truncated })
const d = (over = {}) => ({
  tool_use_id: 't', name: 'Bash', status: 'completed', is_error: false, subagent: false, started_at: 10, completed_at: 11.5, requires_permission: false,
  permission_granted: null, permission: null, input: {}, input_truncated: [], result: text('out'), result_available: true, error: null, scan_truncated: false, ...over,
})
const mount = (data, { status = 'ready', name = 'Bash', answeredView = null, error = null } = {}) =>
  render(PortfolioToolDetail, { props: { id: 'td', call: { tool_use_id: 't', name }, entry: { status, data, error, retryAfter: null }, answeredView } })
const tid = (c, id) => c.querySelector(`[data-testid="${id}"]`)

describe('PortfolioToolDetail per tool shape', () => {
  it('Bash: command, description, output, header with status and duration', () => {
    const { container } = mount(d({ input: { command: 'ls -la', description: 'list files' } }))
    expect(container.textContent).toContain('ls -la')
    expect(container.textContent).toContain('list files')
    expect(container.textContent).toContain('out')
    expect(tid(container, 'tool-detail-head').textContent).toContain('Completed')
    expect(tid(container, 'tool-detail-head').textContent).toContain('1.5 s')
  })
  it('Read: path and range, excerpt', () => {
    const { container } = mount(d({ name: 'Read', input: { file_path: '/x/a.py', offset: 3, limit: 20 }, result: text('3\tprint(1)') }), { name: 'Read' })
    expect(container.textContent).toContain('/x/a.py')
    expect(container.textContent).toContain('lines 3–23')
    expect(container.textContent).toContain('print(1)')
  })
  it('Edit: a diff with +/- glyphs and hidden Added/Removed words', () => {
    const { container } = mount(d({ name: 'Edit', input: { file_path: '/a.py', old_string: 'one', new_string: 'two' }, result: text('updated') }), { name: 'Edit' })
    const diff = tid(container, 'tool-detail-diff')
    expect(diff.textContent).toContain('+1')
    expect(diff.textContent).toContain('Removed: one')
    expect(diff.textContent).toContain('Added: two')
  })
  it('search, agent and generic MCP calls render their input as text rows', () => {
    expect(mount(d({ name: 'Grep', input: { pattern: 'foo', path: '/x' } }), { name: 'Grep' }).container.textContent).toContain('foo')
    expect(mount(d({ name: 'Agent', input: { prompt: 'do the thing' }, result: text('report') }), { name: 'Agent' }).container.textContent).toContain('do the thing')
    const g = mount(d({ name: 'mcp__s__t', input: { a: { b: [1] } } }), { name: 'mcp__s__t' }).container
    expect(g.textContent).toContain('"b"')
  })
  it('WebFetch links only http(s) URLs, with rel noopener', () => {
    const ok = mount(d({ name: 'WebFetch', input: { url: 'https://example.com/x', prompt: 'p' } }), { name: 'WebFetch' }).container
    const a = ok.querySelector('a')
    expect(a.getAttribute('href')).toBe('https://example.com/x')
    expect(a.getAttribute('rel')).toBe('noopener noreferrer')
    const bad = mount(d({ name: 'WebFetch', input: { url: 'javascript:alert(1)' } }), { name: 'WebFetch' }).container
    expect(bad.querySelector('a')).toBe(null)
    expect(bad.textContent).toContain('javascript:alert(1)')
  })
  it('hostile payloads render as text', () => {
    const { container } = mount(d({ input: { command: '<img src=x onerror=alert(1)>' }, result: text('<script>alert(1)</script>') }))
    expect(container.querySelector('script')).toBe(null)
    expect(container.querySelector('img')).toBe(null)
    expect(container.textContent).toContain('<script>alert(1)</script>')
  })
  it('legacy string result is a plain text block', () => {
    const { container } = mount(d({ result: { blocks: [{ type: 'text', text: 'legacy string', truncated: false, total_chars: 13 }], total_chars: 13, truncated: false } }))
    expect(container.textContent).toContain('legacy string')
  })
  it('images: inline raster shown, others and null data are a note', () => {
    const png = btoa('png-bytes')
    const r = { blocks: [{ type: 'image', media_type: 'image/png', bytes: 9, data: png }, { type: 'image', media_type: 'image/svg+xml', bytes: 9, data: png }, { type: 'image', media_type: 'image/png', bytes: 3_000_000, data: null }], total_chars: 0, truncated: false }
    const { container } = mount(d({ result: r }))
    expect(container.querySelectorAll('[data-testid="tool-detail-image"]')).toHaveLength(1)
    expect(container.querySelector('img').getAttribute('src')).toBe(`data:image/png;base64,${png}`)
    expect(container.querySelectorAll('[data-testid="tool-detail-image-hidden"]')).toHaveLength(2)
    expect(container.textContent).toContain('Image not shown')
  })
  it('truncation flags: notice with the open-in-session action; long text collapses with Show more', async () => {
    const big = Array.from({ length: 2500 }, (_, i) => `row ${i}`).join('\n')
    const { container, emitted } = mount(d({ result: text(big, { truncated: true, total_chars: 5_000_000 }) }))
    expect(tid(container, 'tool-detail-truncated').textContent).toContain('of 5,000,000 characters')
    expect(container.textContent).not.toContain('row 2400')
    await fireEvent.click(tid(container, 'tool-detail-more'))
    expect(container.textContent).toContain('row 2400')
    await fireEvent.click(tid(container, 'tool-detail-truncated').querySelector('button'))
    expect(emitted()['open-session']).toHaveLength(1)
    const c2 = mount(d({ input: { command: 'x' }, input_truncated: ['command'] })).container
    expect(tid(c2, 'tool-detail-input-truncated')).not.toBe(null)
  })
  it('error, denied and not-yet-result states', () => {
    const e = mount(d({ status: 'failed', is_error: true, error: 'exit code 1', result: text('exit code 1') })).container
    expect(tid(e, 'tool-detail-error-line').textContent).toContain('exit code 1')
    expect(e.querySelectorAll('pre').length).toBe(1) // the duplicate result block is not repeated
    const den = mount(d({ status: 'denied', requires_permission: true, permission_granted: false, result: null, result_available: false, permission: { message: 'Allow rm?', decision_reason: 'risky' } })).container
    expect(tid(den, 'tool-detail-perm').textContent).toBe('Permission: denied')
    expect(tid(den, 'tool-detail-perm-msg').textContent).toContain('Allow rm?')
    expect(tid(den, 'tool-detail-no-result')).not.toBe(null)
    const run = mount(d({ status: 'running', result: null, result_available: false })).container
    expect(tid(run, 'tool-detail-head').textContent).toContain('Running')
  })
  it('subagent call is marked', () => {
    expect(tid(mount(d({ subagent: true, parent_tool_use_id: 'p' })).container, 'tool-detail-subagent')).not.toBe(null)
  })
  it('loading, not found and error states; Retry emits', async () => {
    expect(tid(mount(null, { status: 'loading' }).container, 'tool-detail-loading')).not.toBe(null)
    expect(tid(mount(null, { status: 'not_found' }).container, 'tool-detail-not-found').textContent).toContain('not in this history')
    const { container, emitted } = mount(null, { status: 'error', error: 'boom' })
    expect(tid(container, 'tool-detail-error').textContent).toContain('boom')
    await fireEvent.click(tid(container, 'tool-detail-retry'))
    expect(emitted().retry).toHaveLength(1)
  })
  it('AskUserQuestion reuses the answered view without any detail data', () => {
    const view = buildAnsweredView({ questions: [{ question: 'Q?', options: [{ label: 'A' }] }], answers: { 'Q?': 'A' }, outcome: 'answered' })
    const { container } = mount(null, { status: 'loading', name: 'AskUserQuestion', answeredView: view })
    expect(tid(container, 'turn-answered')).not.toBe(null)
    expect(tid(container, 'tool-detail-loading')).toBe(null)
  })
  it('never uses v-html', () => {
    const dir = `${process.cwd()}/src/components/portfolio`
    for (const f of [...readdirSync(`${dir}/tooldetail`).filter((x) => x.endsWith('.vue')).map((x) => `tooldetail/${x}`), 'PortfolioTurnTools.vue']) {
      expect(readFileSync(`${dir}/${f}`, 'utf8'), f).not.toMatch(/v-html|innerHTML/)
    }
  })
})
