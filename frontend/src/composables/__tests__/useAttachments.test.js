import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useSessionStore } from '@/stores/session'
import {
  createAttachments, buildAttachmentMessage, clipboardFiles, fileToAttachment, isUploadingFor, MAX_FILE_SIZE,
} from '../useAttachments'

vi.mock('@/utils/api', async (orig) => ({ ...(await orig()), getAuthToken: () => 'tok', triggerReauth: vi.fn() }))

// Issue #2532: the shared attachment logic of the session message box and the Portfolio reply bar.
const file = (name, type = 'text/plain', size = 3) => { const f = new File(['x'], name, { type }); Object.defineProperty(f, 'size', { value: size }); return f }
const ok = (name) => ({ ok: true, status: 200, json: async () => ({ file: { id: 'f1', original_name: name, stored_path: `/s/${name}`, size_bytes: 2048, resource_id: 'r-' + name } }) })

let att, store
beforeEach(() => {
  setActivePinia(createPinia())
  store = useSessionStore()
  att = createAttachments({ sessionStore: store, resourceStore: { isImageResource: () => false, getResourceUrl: () => '' } })
  globalThis.URL.createObjectURL = vi.fn(() => 'blob:x'); globalThis.URL.revokeObjectURL = vi.fn()
})
afterEach(() => { vi.restoreAllMocks(); delete globalThis.fetch })

describe('validation', () => {
  it('any file type is a normal chip: only the size is checked (issue #2536)', () => {
    att.addFiles('s1', [file('a.zip', 'application/zip'), file('b.exe', 'application/x-msdownload'), file('Makefile', ''), file('x.weird', '')])
    const items = att.list('s1')
    expect(items).toHaveLength(4)
    expect(items.every((a) => a.error === null && a.preview === null)).toBe(true)
    expect(att.validCount('s1')).toBe(4)
  })
  it('any file type is uploaded, and the server message is shown verbatim on a failure', async () => {
    globalThis.fetch = vi.fn(async (_u, { body }) => ok(body.get('file').name))
    att.addFiles('s1', [file('a.zip', 'application/zip'), file('Makefile', '')])
    expect((await att.prepare('s1', 'hi')).ok).toBe(true)
    expect(fetch).toHaveBeenCalledTimes(2)
  })
  it('an oversize file becomes an error chip (same message as the session box) and does not count as sendable', () => {
    att.addFiles('s1', [file('big.png', 'image/png', MAX_FILE_SIZE + 1), file('ok.txt')])
    const [big, small] = att.list('s1')
    expect(big.error).toBe('File too large (max 5MB)')
    expect(small.error).toBeNull()
    expect(att.validCount('s1')).toBe(1)
    expect(att.hasFailed('s1')).toBe(true)
  })
  it('images get a preview URL, remove revokes it, the slot is the session store slot', () => {
    att.addFiles('s1', [file('a.png', 'image/png')])
    expect(store.getAttachments('s1')[0].preview).toBe('blob:x')
    att.remove('s1', 0)
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:x')
    expect(store.getAttachments('s1')).toEqual([])
  })
  it('the same file added twice gives two chips (as in the session box)', () => {
    const f = file('a.txt')
    att.addFiles('s1', [f]); att.addFiles('s1', [f])
    expect(att.list('s1')).toHaveLength(2)
  })
})

describe('paste', () => {
  const ev = (items) => ({ clipboardData: { items } })
  const item = (type, kind, f) => ({ type, kind, getAsFile: () => f })
  it('images only by default; named clipboard-<ts>.<ext>', () => {
    const out = clipboardFiles(ev([item('image/png', 'file', file('image.png', 'image/png')), item('text/plain', 'string', null), item('application/pdf', 'file', file('d.pdf', 'application/pdf'))]))
    expect(out).toHaveLength(1)
    expect(out[0].name).toMatch(/^clipboard-\d+\.png$/)
  })
  it('{files: true} also takes other clipboard files under their own name; several images give several files', () => {
    const out = clipboardFiles(ev([item('image/png', 'file', file('a', 'image/png')), item('image/jpeg', 'file', file('b', 'image/jpeg')), item('application/pdf', 'file', file('d.pdf'))]), { files: true })
    expect(out.map((f) => f.name.replace(/\d+/, 'N'))).toEqual(['clipboard-N.png', 'clipboard-N.jpeg', 'd.pdf'])
  })
  it('plain text paste yields nothing', () => {
    expect(clipboardFiles(ev([item('text/plain', 'string', null)]), { files: true })).toEqual([])
    expect(clipboardFiles({})).toEqual([])
  })
})

describe('message building', () => {
  const uploaded = (name) => ({ name, size: 2048, type: 'image/png', uploaded: true, uploadedInfo: { original_name: name, stored_path: `/s/${name}`, size_bytes: 2048, resource_id: 'r1', markdown: '![a](/x)' } })
  it('text + file section + structured metadata (shape pinned: same as the session box)', () => {
    const { content, metadata } = buildAttachmentMessage('look', [uploaded('a.png')])
    expect(content).toBe('look\n\n---\nAttached files (use Read tool to access, or embed via markdown URL):\n- a.png (2.0 KB): /s/a.png\n  Resource ID: r1\n  Markdown: `![a](/x)`')
    expect(metadata).toEqual({ attachments: [{ filename: 'a.png', resource_id: 'r1', size: 2048, type: 'image/png', stored_path: '/s/a.png' }] })
  })
  it('attachment-only message gets the "Please analyze" lead; no attachments = plain text and no metadata', () => {
    expect(buildAttachmentMessage('  ', [uploaded('a.png')]).content.startsWith('Please analyze these attached files:')).toBe(true)
    expect(buildAttachmentMessage('hi', [])).toEqual({ content: 'hi', metadata: undefined })
  })
})

describe('upload', () => {
  it('prepare uploads pending files to the session endpoint with the auth header and builds the payload', async () => {
    globalThis.fetch = vi.fn(async () => ok('a.txt'))
    att.addFiles('s1', [file('a.txt')])
    const p = att.prepare('s1', 'hi')
    expect(isUploadingFor('s1')).toBe(true)
    const r = await p
    expect(isUploadingFor('s1')).toBe(false)
    expect(fetch).toHaveBeenCalledWith('/api/sessions/s1/files', expect.objectContaining({ method: 'POST', headers: { Authorization: 'Bearer tok' } }))
    expect(r.ok).toBe(true)
    expect(r.metadata.attachments[0]).toMatchObject({ filename: 'a.txt', resource_id: 'r-a.txt' })
  })
  it('a failed upload keeps the chip with the server message, sends nothing; remove it and the rest is sendable (T4)', async () => {
    globalThis.fetch = vi.fn(async (_u, { body }) => (body.get('file').name === 'bad.exe' ? { ok: false, status: 400, json: async () => ({ detail: 'File size (6.0MB) exceeds maximum allowed size (5MB).' }) } : ok('good.txt')))
    att.addFiles('s1', [file('bad.exe'), file('good.txt')])
    expect((await att.prepare('s1', 'hi')).ok).toBe(false)
    const [bad, good] = att.list('s1')
    expect(bad.error).toBe('File size (6.0MB) exceeds maximum allowed size (5MB).')
    expect(good.uploaded).toBe(true)
    att.remove('s1', 0)
    const r = await att.prepare('s1', 'hi')
    expect(r.ok).toBe(true)
    expect(r.metadata.attachments).toHaveLength(1)
    expect(fetch).toHaveBeenCalledTimes(2) // the good file is not uploaded twice
  })
  it('an upload belongs to the session it started in, whatever the caller does afterwards', async () => {
    let release
    globalThis.fetch = vi.fn(() => new Promise((res) => { release = () => res(ok('a.txt')) }))
    att.addFiles('s1', [file('a.txt')])
    const p = att.prepare('s1', 'x')
    att.addFiles('s2', [file('b.txt')])
    expect(isUploadingFor('s2')).toBe(false)
    release(); await p
    expect(att.list('s1')[0].uploaded).toBe(true)
    expect(att.list('s2')[0].uploaded).toBe(false)
  })
  it('only counts failed chips: validCount 0 means nothing to send', () => {
    att.addFiles('s1', [file('big.bin', 'x', MAX_FILE_SIZE + 5)])
    expect(att.validCount('s1')).toBe(0)
  })
})

describe('resources (Add to chat)', () => {
  it('adds once per resource id; the entry is the shared slot', () => {
    const r = { resource_id: 'r1', original_name: 'x.md', size_bytes: 4 }
    expect(att.addResource('s1', r)).toBe('added')
    expect(att.addResource('s1', r)).toBe('duplicate')
    expect(att.addResource('s1', {})).toBe('invalid')
    expect(store.getAttachments('s1')[0]).toMatchObject({ resourceId: 'r1', uploaded: true })
  })
})

describe('fileToAttachment', () => {
  it('shape of a fresh chip', () => {
    expect(fileToAttachment(file('a.txt'))).toMatchObject({ name: 'a.txt', uploaded: false, uploading: false, progress: 0, error: null, preview: null })
  })
})
