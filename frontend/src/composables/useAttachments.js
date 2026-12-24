import { computed, reactive, unref } from 'vue'
import { useSessionStore } from '@/stores/session'
import { useResourceStore } from '@/stores/resource'
import { getAuthToken, triggerReauth } from '@/utils/api'
import { buildResourceAttachment, newAttachmentId } from '@/utils/resourceAttachment'

// Issue #2532: the ONE implementation of message attachments, shared by the session message box (InputArea.vue) and the
// Portfolio turn panel's reply bar. The per-session list lives in the session store's attachment slot
// (`sessionStore.getAttachments` / `setAttachments`, memory only), so both surfaces see the same chips for a session.
// Files are validated (size only: any file type is accepted, issue #2536) when added, uploaded (POST /api/sessions/{id}/files) when the message is sent, and the message
// text + structured `attachments` metadata are built here, so both surfaces send byte-identical payloads.

/** Maximum file size: 5MB (the backend enforces the same limit in backend/file_upload.py). */
export const MAX_FILE_SIZE = 5 * 1024 * 1024

// Sessions with an upload in flight, shared by every surface (module level on purpose).
const uploadingSessions = reactive(new Set())
export const isUploadingFor = (sessionId) => !!sessionId && uploadingSessions.has(sessionId)

/** Attachment object for a picked / dropped / pasted file; a too-large file becomes an error chip. */
export function fileToAttachment(file) {
  if (file.size > MAX_FILE_SIZE) {
    return {
      id: newAttachmentId(), name: file.name, size: file.size, type: file.type, file,
      error: `File too large (max ${MAX_FILE_SIZE / (1024 * 1024)}MB)`,
    }
  }
  return {
    id: newAttachmentId(), name: file.name, size: file.size, type: file.type, file,
    preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : null,
    uploading: false, progress: 0, uploaded: false, uploadedInfo: null, error: null,
  }
}

/**
 * Files in a paste event. Default (session box): clipboard images only, named `clipboard-<ts>.<ext>`.
 * `{files: true}` (turn panel, issue #2532 AC1) also takes other clipboard files under their own name.
 */
export function clipboardFiles(event, { files = false } = {}) {
  const items = event?.clipboardData?.items
  if (!items) return []
  const out = []
  for (const item of items) {
    const isImage = item.type.startsWith('image/')
    if (!isImage && !(files && item.kind === 'file')) continue
    const file = item.getAsFile()
    if (!file) continue
    if (isImage) {
      const ext = item.type.split('/')[1] || 'png'
      out.push(new File([file], `clipboard-${Date.now()}.${ext}`, { type: file.type }))
    } else {
      out.push(file)
    }
  }
  return out
}

/** Message text and structured metadata for the uploaded attachments (identical on every surface). */
export function buildAttachmentMessage(text, attachments) {
  const uploaded = attachments.filter((a) => a.uploaded && a.uploadedInfo)
  let content = text
  if (uploaded.length > 0) {
    // Issue #774: include resource metadata (ID + markdown URL) when available
    const fileSection = uploaded.map((a) => {
      const f = a.uploadedInfo
      const sizeKB = (f.size_bytes / 1024).toFixed(1)
      let line = `- ${f.original_name} (${sizeKB} KB): ${f.stored_path}`
      if (f.resource_id) line += `\n  Resource ID: ${f.resource_id}`
      if (f.markdown) line += `\n  Markdown: \`${f.markdown}\``
      return line
    }).join('\n')
    const head = 'Attached files (use Read tool to access, or embed via markdown URL):'
    content = content.trim()
      ? `${content}\n\n---\n${head}\n${fileSection}`
      : `Please analyze these attached files:\n\n---\n${head}\n${fileSection}`
  }
  const meta = uploaded.map((a) => ({
    filename: a.name,
    resource_id: a.uploadedInfo.resource_id ?? null,
    size: a.size,
    type: a.type,
    stored_path: a.uploadedInfo.stored_path ?? null,
  }))
  return { content, metadata: meta.length > 0 ? { attachments: meta } : undefined }
}

/** Upload one attachment (mutates it: uploading / progress / uploaded / uploadedInfo / error). Returns the file info or null. */
async function uploadFile(sessionId, attachment) {
  if (!sessionId) return null
  attachment.uploading = true
  attachment.progress = 0
  attachment.error = null
  try {
    const formData = new FormData()
    formData.append('file', attachment.file)
    const headers = {}
    const token = getAuthToken()
    if (token) headers['Authorization'] = `Bearer ${token}`
    const response = await fetch(`/api/sessions/${sessionId}/files`, { method: 'POST', headers, body: formData })
    if (response.status === 401) triggerReauth(401)
    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}))
      throw new Error(errorData.detail || `Upload failed: ${response.status}`)
    }
    const result = await response.json()
    attachment.uploaded = true
    attachment.uploadedInfo = result.file
    attachment.progress = 100
    return result.file
  } catch (error) {
    attachment.error = error.message
    return null
  } finally {
    attachment.uploading = false
  }
}

/**
 * Session-keyed attachment operations (no component needed). `sessionStore` / `resourceStore` are injectable for tests.
 * The portfolio controller uses this directly; components use `useSessionAttachments`.
 */
export function createAttachments({ sessionStore = useSessionStore(), resourceStore = useResourceStore() } = {}) {
  const list = (sid) => (sid ? sessionStore.getAttachments(sid) : [])
  const set = (sid, v) => { if (sid) sessionStore.setAttachments(sid, v) }
  /** Attachments that can still be sent (not failed). */
  const validCount = (sid) => list(sid).filter((a) => !a.error).length
  const hasFailed = (sid) => list(sid).some((a) => !!a.error)

  function addFiles(sid, files) {
    const added = Array.from(files || []).map(fileToAttachment)
    if (added.length > 0) set(sid, [...list(sid), ...added])
    return added.length
  }
  function remove(sid, index) {
    const a = list(sid)[index]
    if (!a) return
    if (a.preview) URL.revokeObjectURL(a.preview)
    set(sid, list(sid).filter((_, i) => i !== index))
  }
  function clear(sid) {
    for (const a of list(sid)) if (a.preview) URL.revokeObjectURL(a.preview)
    set(sid, [])
  }
  /** 'added' | 'duplicate' | 'invalid' (a registered resource is already uploaded: it is referenced, not copied) */
  function addResource(sid, resource) {
    if (!resource || !resource.resource_id || !sid) return 'invalid'
    if (list(sid).some((a) => a.resourceId === resource.resource_id)) return 'duplicate'
    set(sid, [...list(sid), buildResourceAttachment(resource, sid, resourceStore)])
    return 'added'
  }
  /** Upload every pending (not uploaded, not failed) file. true when none failed. */
  async function uploadAll(sid) {
    const pending = list(sid).filter((a) => !a.uploaded && !a.error)
    if (pending.length === 0) return true
    uploadingSessions.add(sid)
    try {
      const results = await Promise.all(pending.map((a) => uploadFile(sid, a)))
      return results.every((r) => r !== null)
    } finally {
      uploadingSessions.delete(sid)
    }
  }
  /**
   * Upload, then build `{content, metadata}` for `text`. `{ok: false}` when an upload failed (nothing is sent, the failed
   * chips keep their error so the owner can remove them and send the rest).
   */
  async function prepare(sid, text) {
    if (validCount(sid) > 0 && !(await uploadAll(sid))) return { ok: false, error: 'Some attachments failed to upload. Remove them to send the rest.' }
    return { ok: true, ...buildAttachmentMessage(text, list(sid)) }
  }

  return { list, validCount, hasFailed, isUploading: isUploadingFor, addFiles, remove, clear, addResource, uploadAll, prepare }
}

/** Component form: the same operations bound to a (ref / getter) session id. */
export function useSessionAttachments(sessionId, deps) {
  const api = createAttachments(deps)
  const sid = () => unref(sessionId)
  const attachments = computed(() => api.list(sid()))
  return {
    attachments,
    validCount: computed(() => api.validCount(sid())),
    isUploading: computed(() => api.isUploading(sid())),
    addFiles: (files) => api.addFiles(sid(), files),
    remove: (index) => api.remove(sid(), index),
    clear: () => api.clear(sid()),
    addResource: (resource) => api.addResource(sid(), resource),
    prepare: (text) => api.prepare(sid(), text),
    api,
  }
}
