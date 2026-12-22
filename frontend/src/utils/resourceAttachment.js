// Pre-uploaded attachment object for a registered resource (shared by InputArea's "Add to chat" and the
// Portfolio turn panel, issue #2460). `resourceStore` supplies isImageResource / getResourceUrl.
// Accepts the resources list shape (`original_filename`) and the turns API shape (`original_name`).
export function newAttachmentId() {
  return `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`
}

export function buildResourceAttachment(resource, sessionId, resourceStore) {
  const name = resource.original_filename || resource.original_name || resource.title || 'Resource'
  const preview = resourceStore.isImageResource(resource) ? resourceStore.getResourceUrl(sessionId, resource.resource_id) : null
  return {
    id: newAttachmentId(),
    resourceId: resource.resource_id,
    name,
    size: resource.size_bytes || 0,
    type: resource.format || 'application/octet-stream',
    file: null, // No file object - already uploaded
    preview,
    uploading: false,
    progress: 100,
    uploaded: true,
    uploadedInfo: {
      id: resource.resource_id,
      original_name: resource.original_filename || resource.original_name || resource.title,
      stored_path: resource.file_path || `/api/sessions/${sessionId}/resources/${resource.resource_id}`,
      size_bytes: resource.size_bytes || 0,
    },
    error: null,
    isResourceReference: true, // Mark as resource reference
  }
}
