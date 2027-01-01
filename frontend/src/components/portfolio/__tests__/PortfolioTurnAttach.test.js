import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent } from '@testing-library/vue'
import { flushPromises } from '@vue/test-utils'
import { renderWithStores } from '@/test-utils/render'
import PortfolioView from '@/components/portfolio/PortfolioView.vue'
import { useProjectStore } from '@/stores/project'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { usePollingStore } from '@/stores/polling'
import { usePortfolioTurnsStore } from '@/stores/portfolioTurns'
import { api, apiGet } from '@/utils/api'
import { __resetPortfolioViewOptions } from '@/composables/usePortfolioViewOptions'

vi.mock('@/utils/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn(), patch: vi.fn() },
  apiGet: vi.fn(), getAuthToken: vi.fn(),
}))
vi.mock('@/components/common/MarkdownView.vue', () => ({
  default: { props: ['content'], template: '<div class="md-stub" data-testid="md-stub">{{ content }}</div>' },
}))

// Issue #2532: attachments in the turn panel's reply bar, through the real page (shared list with the session message box).
const stub = { template: '<div />' }
const routes = [
  { path: '/', name: 'home', component: stub },
  { path: '/portfolio', name: 'portfolio', component: PortfolioView },
  { path: '/session/:sessionId', name: 'session', component: stub },
]
const H = 3600000
const iso = (ms) => new Date(ms).toISOString()
const sess = (id, extra = {}) => ({ session_id: id, name: id, project_id: 'p1', state: 'active', is_processing: false, last_activity_at: iso(Date.now() - H), ...extra })
const P = (id, name, session_ids = []) => ({ project_id: id, name, session_ids, order: 0 })
const T0 = Math.floor(Date.now() / 1000) - 10000

let turns // number -> turn
let latest
const turn = (n, extra = {}) => ({
  number: n, message_id: `m${n}`, status: 'done', started_at: T0 + n * 100, ended_at: T0 + n * 100 + 50, duration_s: 50, paused_s: 0,
  trigger: 'user', trigger_detail: null, ended_by: 'result', continued_in: null, segments: 1, unprompted_segments: 0,
  headline: { text: `Headline ${n}`, rule: 'short_message' }, final_message: { text: `Final message ${n}`, truncated: false, total_chars: 15 },
  pending_prompts: [], tool_calls: [], tool_calls_total: 0, tool_calls_truncated: false, links: [], resources: [], ...extra,
})
function installApi() {
  apiGet.mockImplementation(async (url, { params } = {}) => {
    if (url.endsWith('/links')) return { links: [] }
    if (url.endsWith('/resources')) { const rs = Object.values(turns).flatMap((t) => t.resources || []); return { resources: rs, total: rs.length, has_more: false } }
    if (!url.includes('/turns')) return { server_time: Date.now() / 1000, since: 1, until: 2, sessions: [] }
    const base = { history_id: 'h', total_turns: latest, latest_turn: latest, has_more_before: false, next_before: null }
    if (params.view === 'headlines') {
      return { ...base, turns: Array.from({ length: latest }, (_, i) => latest - i).map((n) => { const t = turns[n]; return { number: n, message_id: t.message_id, started_at: t.started_at, ended_at: t.ended_at, status: t.status, trigger: t.trigger, headline: t.headline, ended_by: t.ended_by, continued_in: t.continued_in } }) }
    }
    const n = (params.before ?? latest + 1) - 1
    return { ...base, turns: turns[n] ? [turns[n]] : [] }
  })
}

let errorSpy
beforeEach(() => {
  localStorage.clear(); __resetPortfolioViewOptions()
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  Object.values(api).forEach((fn) => fn.mockReset())
  api.get.mockResolvedValue({ stopped_session_ids: [], processing_session_ids: [] })
  api.post.mockResolvedValue({}); api.put.mockResolvedValue({})
  latest = 4
  turns = { 1: turn(1), 2: turn(2), 3: turn(3), 4: turn(4) }
  installApi()
})
afterEach(() => { document.body.querySelectorAll('[data-testid="turn-panel-root"],.pf-menu').forEach((e) => e.remove()); expect(errorSpy).not.toHaveBeenCalled(); errorSpy.mockRestore() })

const q = (sel, root = document) => root.querySelector(sel)
const qa = (sel, root = document) => Array.from(root.querySelectorAll(sel))
const tid = (id, root = document) => q(`[data-testid="${id}"]`, root)
const row = (id) => q(`[data-testid="portfolio-session-row"][data-session-id="${id}"]`)
const panel = () => tid('turn-panel')
const click = async (el, init = {}) => { await fireEvent.click(el, init); await flushPromises() }
const key = async (k, el = document.activeElement || document.body) => { await fireEvent.keyDown(el, { key: k }); await flushPromises() }

async function setup({ sessions, projects } = {}) {
  const r = renderWithStores({ template: '<router-view />' }, { routes, initialRoute: '/portfolio' })
  await r.router.isReady(); await r.router.push('/portfolio')
  const pStore = useProjectStore(r.pinia); const sStore = useSessionStore(r.pinia); const ui = useUIStore(r.pinia)
  pStore.projects = new Map((projects ?? [P('p1', 'Alpha', ['a', 'b'])]).map((p) => [p.project_id, p]))
  sStore.sessions = new Map((sessions ?? [sess('a', { last_completion_at: iso((T0 + 450) * 1000), read_through_at: iso((T0 + 250) * 1000) }), sess('b', { last_completion_at: iso((T0 + 450) * 1000), read_through_at: iso(Date.now()) })]).map((s) => [s.session_id, s]))
  ui.setAppDataStatus('loaded')
  usePollingStore(r.pinia).uiState = 'connected' // the page's live transport
  await flushPromises()
  // memory history can not be relied on for back(): it pops to wherever the shared test router started
  vi.spyOn(r.router, 'back').mockImplementation(() => { r.router.replace('/portfolio') })
  return { ...r, pStore, sStore, ui, turnsStore: usePortfolioTurnsStore(r.pinia) }
}
const settle = async () => { await vi.waitFor(() => expect(panel()).not.toBe(null)); await vi.waitFor(() => expect(tid('turn-panel').getAttribute('aria-busy')).toBe(null)); await flushPromises() }
const openRow = async (id = 'a') => { await click(row(id)); await settle() }


const bar = () => tid('turn-reply-bar')
const input = () => tid('turn-reply-input')
const type = async (text) => { const el = input(); el.value = text; await fireEvent.input(el); await flushPromises() }
const posts = (suffix) => api.post.mock.calls.filter((c) => String(c[0]).endsWith(suffix))


const png = (name = 'shot.png', type = 'image/png') => new File(['x'], name, { type })
const pasteItems = (...files) => ({ clipboardData: { items: files.map((f) => ({ type: f.type, kind: 'file', getAsFile: () => f })), files } })
const paste = async (el, init) => { await fireEvent.paste(el, init); await flushPromises() }
const pick = async (...files) => { const inp = tid('turn-attach-input'); Object.defineProperty(inp, 'files', { value: files, configurable: true }); await fireEvent.change(inp); await flushPromises() }
const chips = () => qa('[data-testid="turn-attachment"]')
const okUpload = (name) => ({ ok: true, status: 200, json: async () => ({ file: { id: 'f', original_name: name, stored_path: `/store/${name}`, size_bytes: 1024, resource_id: `res-${name}` } }) })
let fetchMock
beforeEach(() => {
  globalThis.URL.createObjectURL = vi.fn(() => 'blob:thumb'); globalThis.URL.revokeObjectURL = vi.fn()
  fetchMock = vi.fn(async (u, { body }) => okUpload(body.get('file').name))
  globalThis.fetch = fetchMock
})
afterEach(() => { delete globalThis.fetch })
const uploads = () => fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/files'))

describe('reply bar attachments (issue #2532)', () => {
  it('T1: pasting an image adds a thumbnail chip, keeps the text, and the chip is the session\'s shared list; send delivers text + metadata and clears', async () => {
    const r = await setup(); await openRow('a')
    await click(bar()); await type('see this')
    await paste(input(), pasteItems(png()))
    expect(chips()).toHaveLength(1)
    expect(tid('turn-attachment-thumb').getAttribute('src')).toBe('blob:thumb')
    expect(input().value).toBe('see this')
    expect(r.sStore.getAttachments('a')).toHaveLength(1) // the same slot the session message box reads (T5)
    await click(tid('turn-reply-send'))
    expect(uploads()).toHaveLength(1)
    expect(uploads()[0][0]).toBe('/api/sessions/a/files')
    const [url, body] = posts('/messages')[0]
    expect(url).toBe('/api/sessions/a/messages')
    expect(body.message).toContain('see this\n\n---\nAttached files')
    expect(body.metadata.attachments).toEqual([expect.objectContaining({ filename: expect.stringMatching(/^clipboard-\d+\.png$/), resource_id: expect.stringContaining('res-clipboard-'), type: 'image/png', stored_path: expect.stringContaining('/store/') })])
    expect(r.sStore.getAttachments('a')).toEqual([])
    expect(r.sStore.getInput('a')).toBe('')
  })
  it('AC8: plain-text paste is untouched; several pasted images add several chips', async () => {
    await setup(); await openRow('a')
    await click(bar())
    await paste(input(), { clipboardData: { items: [{ type: 'text/plain', kind: 'string', getAsFile: () => null }] } })
    expect(chips()).toHaveLength(0)
    await paste(input(), pasteItems(png('1.png'), png('2.png', 'image/jpeg')))
    expect(chips()).toHaveLength(2)
  })
  it('T3: an attachment-only message is sendable; with nothing at all Send stays disabled', async () => {
    await setup(); await openRow('a')
    await click(bar())
    expect(tid('turn-reply-send').disabled).toBe(true)
    await pick(png('doc.pdf', 'application/pdf'))
    expect(tid('turn-reply-send').disabled).toBe(false)
    await click(tid('turn-reply-send'))
    const [, body] = posts('/messages')[0]
    expect(body.message.startsWith('Please analyze these attached files:')).toBe(true)
    expect(body.metadata.attachments[0].filename).toBe('doc.pdf')
  })
  it('T2: oversize shows the session box message, is not sendable alone, and has a labelled remove button', async () => {
    await setup(); await openRow('a')
    await click(bar())
    const big = png('huge.png'); Object.defineProperty(big, 'size', { value: 6 * 1024 * 1024 })
    await pick(big)
    expect(tid('turn-attachment-error').textContent).toContain('File too large (max 5MB)')
    expect(tid('turn-reply-send').disabled).toBe(true)
    expect(tid('turn-attachment-status').textContent).toContain('1 attachment failed')
    expect(tid('turn-attachment-remove').getAttribute('aria-label')).toBe('Remove attachment: huge.png')
    await click(tid('turn-attachment-remove'))
    expect(chips()).toHaveLength(0)
  })
  it('any file type is accepted: no accept attribute, .zip / .exe / no extension are normal chips (issue #2536)', async () => {
    const r = await setup(); await openRow('a')
    await click(bar())
    expect(tid('turn-attach-input').hasAttribute('accept')).toBe(false)
    await pick(png('a.zip', 'application/zip'), png('b.exe', 'application/x-msdownload'), png('Makefile', ''))
    expect(chips()).toHaveLength(3)
    expect(qa('[data-testid="turn-attachment-error"]')).toHaveLength(0)
  })
  it('T4: a failed upload keeps text + chips and sends nothing; removing the failed one lets the rest go', async () => {
    const r = await setup(); await openRow('a')
    fetchMock.mockImplementation(async (u, { body }) => (body.get('file').name === 'bad.exe' ? { ok: false, status: 400, json: async () => ({ detail: 'File size (6.0MB) exceeds maximum allowed size (5MB).' }) } : okUpload(body.get('file').name)))
    await click(bar()); await type('hi')
    await pick(png('bad.exe', 'application/x-msdownload'), png('good.txt', 'text/plain'))
    await click(tid('turn-reply-send'))
    expect(posts('/messages')).toHaveLength(0)
    expect(input().value).toBe('hi')
    expect(chips()).toHaveLength(2)
    expect(tid('turn-attachment-error').textContent).toContain('File size (6.0MB) exceeds maximum allowed size (5MB).')
    expect(tid('turn-reply-error').textContent).toContain('Some attachments failed')
    await click(tid('turn-attachment-remove')) // the failed (first) chip
    await click(tid('turn-reply-send'))
    expect(posts('/messages')).toHaveLength(1)
    expect(posts('/messages')[0][1].metadata.attachments.map((a) => a.filename)).toEqual(['good.txt'])
    expect(r.sStore.getAttachments('a')).toEqual([])
  })
  it('Send is disabled while an upload is in flight', async () => {
    await setup(); await openRow('a')
    let release
    fetchMock.mockImplementation(() => new Promise((res) => { release = () => res(okUpload('slow.txt')) }))
    await click(bar()); await type('x'); await pick(png('slow.txt', 'text/plain'))
    await click(tid('turn-reply-send'))
    expect(tid('turn-reply-send').disabled).toBe(true)
    expect(tid('turn-reply-send').textContent.trim()).toBe('Uploading…')
    expect(tid('turn-attach').disabled).toBe(true)
    release(); await flushPromises()
    expect(posts('/messages')).toHaveLength(1)
  })
  it('AC5: "Send when idle" carries the attachments through the queue API (content + metadata, reset_session false)', async () => {
    const r = await setup({ sessions: [sess('a', { is_processing: true })] }); await openRow('a')
    await click(bar()); await type('later please'); await pick(png('later.png'))
    await click(tid('turn-reply-later'))
    expect(posts('/messages')).toHaveLength(0)
    const [url, body] = posts('/queue-message')[0]
    expect(url).toBe('/api/sessions/a/queue-message')
    expect(body).toMatchObject({ reset_session: false })
    expect(body.content).toContain('later please')
    expect(body.metadata.attachments[0].filename).toBe('later.png')
    expect(r.sStore.getAttachments('a')).toEqual([])
  })
  it('T5/AC6/AC7: attachments added from the session side show in the bar; "Add to chat" lands in the same list; both survive closing the panel', async () => {
    turns[4] = turn(4, { resources: [{ resource_id: 'r1', title: 'Report', original_name: 'report.md', format: 'md', mime_type: 'text/markdown', size_bytes: 10, marker: 'new', version_number: 1, version_count: 1, download_url: '/x' }] })
    const r = await setup(); await openRow('a')
    await click(tid('row-add'))
    await click(bar())
    expect(chips().map((c) => c.textContent)).toEqual([expect.stringContaining('report.md')])
    await pick(png('b.png'))
    expect(r.sStore.getAttachments('a').map((x) => x.name)).toEqual(['report.md', 'b.png'])
    await key('Escape'); await key('Escape')
    expect(panel()).toBe(null)
    expect(r.sStore.getAttachments('a')).toHaveLength(2)
    await openRow('a')
    expect(tid('turn-reply-att-count').textContent).toContain('2')
    expect(tid('turn-reply-draft')).not.toBe(null)
  })
  it('AC1: dropping files on the panel attaches them and expands the bar', async () => {
    await setup(); await openRow('a')
    const dt = { types: ['Files'], files: [png('drop.png')] }
    await fireEvent.dragOver(panel(), { dataTransfer: dt })
    expect(tid('turn-drop')).not.toBe(null)
    await fireEvent.drop(panel(), { dataTransfer: dt }); await flushPromises()
    expect(tid('turn-drop')).toBe(null)
    expect(chips()).toHaveLength(1)
    expect(input()).not.toBe(null)
  })
  it('AC10: a session the bar cannot send to shows no attach control', async () => {
    await setup({ sessions: [sess('a', { state: 'error' })] }); await openRow('a')
    expect(tid('turn-attach')).toBe(null)
    expect(bar().disabled).toBe(true)
  })
  it('the attach control is labelled', async () => {
    await setup(); await openRow('a'); await click(bar())
    expect(tid('turn-attach').getAttribute('aria-label')).toBe('Attach files')
  })
})
