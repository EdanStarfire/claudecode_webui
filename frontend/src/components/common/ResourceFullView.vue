<template>
  <Teleport to="body">
    <Transition name="modal">
      <div
        v-if="isOpen"
        class="resource-full-view-overlay"
        data-testid="resource-fullview"
        @click="handleOverlayClick"
        @keydown="handleKeydown"
        tabindex="0"
        ref="overlayRef"
      >
        <!-- Close Button -->
        <button
          class="close-btn"
          @click.stop="closeFullView"
          title="Close (Escape)"
        >
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <line x1="18" y1="6" x2="6" y2="18"></line>
            <line x1="6" y1="6" x2="18" y2="18"></line>
          </svg>
        </button>

        <!-- Newer Version Banner (pinned older-version view, issue #1708) -->
        <button
          v-if="resourceStore.fullViewNewerVersionAvailable"
          class="newer-version-banner"
          @click.stop="jumpToNewerVersion"
        >
          A newer version is available &mdash; click to view
        </button>

        <!-- Viewing vX of N (a pinned version of a file that has several) -->
        <div v-if="versionInfo" class="version-bar" data-testid="viewer-version" role="status" @click.stop>
          <span>Viewing v{{ versionInfo.number }} of {{ versionInfo.count }}</span>
          <button v-if="versionInfo.latest" type="button" class="version-back" data-testid="viewer-back-latest" @click.stop="backToLatest">Back to latest</button>
        </div>

        <!-- Navigation - Previous -->
        <button
          v-if="!isDirectContent && !isDirectImage && totalResources > 1"
          class="nav-btn nav-prev"
          @click.stop="prevResource"
          title="Previous (Left Arrow)"
        >
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="15 18 9 12 15 6"></polyline>
          </svg>
        </button>

        <!-- Direct Image Container (e.g. Read tool image result) -->
        <div v-if="isDirectImage" class="image-container" @click.stop>
          <img
            :src="`data:${resourceStore.directImageMime};base64,${resourceStore.directImageData}`"
            :alt="resourceStore.directTitle || 'Image'"
            class="full-image"
            @error="handleImageError"
          />
          <div class="resource-info">
            <h5 v-if="resourceStore.directTitle" class="resource-title">
              {{ resourceStore.directTitle }}
            </h5>
            <div class="resource-meta">
              <span v-if="resourceStore.directImageMime" class="meta-item">
                {{ resourceStore.directImageMime.toUpperCase() }}
              </span>
            </div>
          </div>
        </div>

        <!-- Direct Content Container (for tool output full view) -->
        <div v-else-if="isDirectContent" class="text-container" @click.stop>
          <div class="text-header">
            <div class="text-header-info">
              <h5 class="text-filename">{{ resourceStore.directTitle || 'Full Content' }}</h5>
            </div>
            <div class="display-mode-toggle" v-if="directTextContent">
              <button
                class="toggle-btn"
                :class="{ active: displayMode === 'raw' }"
                @click.stop="displayMode = 'raw'"
                title="Raw text"
              >Raw</button>
              <button
                class="toggle-btn"
                :class="{ active: displayMode === 'markdown' }"
                @click.stop="displayMode = 'markdown'"
                title="Rendered markdown (M)"
              >Markdown</button>
            </div>
            <CopyButton
              :copied="copyFeedback"
              :disabled="!directTextContent"
              @click="copyDirectContent"
            />
            <ExportPdfButton
              :feedback="printFeedback"
              :display-mode="displayMode"
              @click="printContent"
            />
          </div>
          <div class="text-body">
            <pre v-if="directTextContent && displayMode === 'raw'" class="text-content">{{ directTextContent }}</pre>
            <MarkdownView v-else-if="directTextContent && displayMode === 'markdown'" class="markdown-content" ref="directMarkdownRef" :content="strippedDirectContent" />
            <div v-else class="text-unavailable">No content available.</div>
          </div>
        </div>

        <!-- Video Container (for video resources) -->
        <div v-else-if="isCurrentVideo" class="image-container" @click.stop>
          <video
            v-if="currentResource"
            :src="getResourceUrl(currentResource.resource_id)"
            controls
            preload="metadata"
            class="full-image"
          ></video>

          <!-- Video Info -->
          <div class="resource-info" v-if="currentResource">
            <h5 v-if="currentResource.title" class="resource-title">
              {{ currentResource.title }}
            </h5>
            <p v-if="currentResource.description" class="resource-description">
              {{ currentResource.description }}
            </p>
            <div class="resource-meta">
              <span class="meta-item">
                {{ formatSize(currentResource.size_bytes) }}
              </span>
              <span class="meta-item">
                {{ currentResource.format?.toUpperCase() }}
              </span>
              <span class="meta-item">
                {{ formatTimestamp(currentResource.timestamp) }}
              </span>
            </div>
          </div>
        </div>

        <!-- Image Container (for image resources) -->
        <div v-else-if="isCurrentImage" class="image-container" @click.stop>
          <img
            v-if="currentResource"
            :src="getResourceUrl(currentResource.resource_id || currentResource.image_id)"
            :alt="currentResource.title || 'Image'"
            class="full-image"
            @error="handleImageError"
          />

          <!-- Image Info -->
          <div class="resource-info" v-if="currentResource">
            <h5 v-if="currentResource.title" class="resource-title">
              {{ currentResource.title }}
            </h5>
            <p v-if="currentResource.description" class="resource-description">
              {{ currentResource.description }}
            </p>
            <div class="resource-meta">
              <span class="meta-item">
                {{ formatSize(currentResource.size_bytes) }}
              </span>
              <span class="meta-item">
                {{ currentResource.format?.toUpperCase() }}
              </span>
              <span class="meta-item">
                {{ formatTimestamp(currentResource.timestamp) }}
              </span>
            </div>
            <!-- Pop-out button -->
            <PopoutButton class="popout-btn-overlay" @click="popoutResource" />
          </div>
        </div>

        <!-- HTML Container (for HTML resources) -->
        <div v-else-if="isCurrentHtml" class="html-container" @click.stop>
          <!-- HTML Header -->
          <div class="text-header">
            <div class="text-header-info">
              <h5 class="text-filename">
                {{ currentResource?.title || currentResource?.original_filename || 'HTML Resource' }}
              </h5>
              <div class="resource-meta">
                <span v-if="currentResource?.size_bytes" class="meta-item">
                  {{ formatSize(currentResource.size_bytes) }}
                </span>
                <span v-if="currentResource?.format" class="meta-item">
                  {{ currentResource.format.toUpperCase() }}
                </span>
              </div>
            </div>
            <!-- Rendered / Source toggle -->
            <div class="display-mode-toggle">
              <button
                class="toggle-btn"
                :class="{ active: displayMode === 'rendered' }"
                @click.stop="displayMode = 'rendered'"
                title="Rendered HTML"
              >Rendered</button>
              <button
                class="toggle-btn"
                :class="{ active: displayMode === 'source' }"
                @click.stop="displayMode = 'source'"
                title="HTML source"
              >Source</button>
            </div>
            <!-- Pop-out button -->
            <PopoutButton @click="popoutResource" />
          </div>
          <!-- HTML Body -->
          <div class="html-body">
            <!-- Rendered mode: authenticated iframe -->
            <iframe
              v-if="displayMode === 'rendered' && currentResource"
              :src="getResourceUrl(currentResource.resource_id)"
              class="html-iframe"
              title="HTML resource preview"
            ></iframe>
            <!-- Source mode: raw HTML text -->
            <div v-else class="text-body">
              <div v-if="textLoading" class="text-loading">
                <div class="spinner-border spinner-border-sm text-secondary" role="status"></div>
                <span>Loading content...</span>
              </div>
              <div v-else-if="textError" class="text-error">
                Failed to load content: {{ textError }}
              </div>
              <pre v-else-if="textContent" class="text-content">{{ textContent }}</pre>
              <div v-else class="text-unavailable">No content available.</div>
            </div>
          </div>
        </div>

        <!-- Text Container (for text resources) -->
        <div v-else class="text-container" @click.stop>
          <!-- Text Header -->
          <div class="text-header">
            <div class="text-header-info">
              <h5 class="text-filename">
                {{ currentResource?.title || currentResource?.original_filename || 'Text Resource' }}
              </h5>
              <div class="resource-meta">
                <span v-if="currentResource?.size_bytes" class="meta-item">
                  {{ formatSize(currentResource.size_bytes) }}
                </span>
                <span v-if="currentResource?.format" class="meta-item">
                  {{ currentResource.format.toUpperCase() }}
                </span>
              </div>
            </div>
            <!-- Display Mode Toggle -->
            <div class="display-mode-toggle" v-if="textContent">
              <button
                class="toggle-btn"
                :class="{ active: displayMode === 'raw' }"
                @click.stop="displayMode = 'raw'"
                title="Raw text"
              >Raw</button>
              <button
                class="toggle-btn"
                :class="{ active: displayMode === 'markdown' }"
                @click.stop="displayMode = 'markdown'"
                title="Rendered markdown (M)"
              >Markdown</button>
            </div>
            <CopyButton
              :copied="copyFeedback"
              :disabled="!textContent"
              :label="displayMode === 'markdown' ? 'Copy raw' : 'Copy'"
              :title="displayMode === 'markdown' ? 'Copy raw text' : 'Copy to clipboard'"
              @click="copyToClipboard"
            />
            <ExportPdfButton
              :feedback="printFeedback"
              :display-mode="displayMode"
              @click="printContent"
            />
            <!-- Pop-out button -->
            <PopoutButton @click="popoutResource" />
          </div>

          <!-- Text Body -->
          <div class="text-body">
            <!-- Loading state -->
            <div v-if="textLoading" class="text-loading">
              <div class="spinner-border spinner-border-sm text-secondary" role="status"></div>
              <span>Loading content...</span>
            </div>
            <!-- Error state -->
            <div v-else-if="textError" class="text-error">
              Failed to load content: {{ textError }}
            </div>
            <!-- Content: Raw -->
            <pre v-else-if="textContent && displayMode === 'raw'" class="text-content">{{ textContent }}</pre>
            <!-- Content: Markdown -->
            <MarkdownView v-else-if="textContent && displayMode === 'markdown'" class="markdown-content" ref="resourceMarkdownRef" :content="textContent" />
            <!-- No content / unsupported -->
            <div v-else class="text-unavailable">
              Preview not available for this file type.
            </div>
          </div>
        </div>

        <!-- Navigation - Next -->
        <button
          v-if="!isDirectContent && !isDirectImage && totalResources > 1"
          class="nav-btn nav-next"
          @click.stop="nextResource"
          title="Next (Right Arrow)"
        >
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="9 18 15 12 9 6"></polyline>
          </svg>
        </button>

        <!-- Position Indicator -->
        <div v-if="!isDirectContent && !isDirectImage && totalResources > 1" class="position-indicator">
          {{ currentIndex + 1 }} / {{ totalResources }}
        </div>

        <!-- Thumbnail Strip (for multiple resources) -->
        <div v-if="!isDirectContent && !isDirectImage && totalResources > 1" class="thumbnail-strip">
          <div
            v-for="(resource, index) in resources"
            :key="resource.resource_id || resource.image_id"
            class="strip-thumbnail"
            :class="{
              active: index === currentIndex,
              'is-text': !resourceStore.isImageResource(resource)
            }"
            @click.stop="goToResource(index)"
          >
            <img
              v-if="resourceStore.isImageResource(resource)"
              :src="getResourceUrl(resource.resource_id || resource.image_id)"
              :alt="resource.title || 'Thumbnail'"
              loading="lazy"
            />
            <span v-else class="strip-text-icon">{{ resourceStore.getResourceIcon(resource) }}</span>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup>
import { computed, watch, ref, nextTick, onUnmounted } from 'vue'
import { useResourceStore } from '@/stores/resource'
import { usePortfolioTrayStore, trayKey } from '@/stores/portfolioTray'
import { findGroupFor, versionNumberIn } from '@/utils/portfolioTray'
import { popoutResource as popoutResourceTab } from '@/utils/resourcePopout'
import MarkdownView from './MarkdownView.vue'
import CopyButton from './CopyButton.vue'
import ExportPdfButton from './ExportPdfButton.vue'
import PopoutButton from './PopoutButton.vue'

const resourceStore = useResourceStore()
const overlayRef = ref(null)
const copyFeedback = ref(false)
const printFeedback = ref('')  // '', 'printing', 'done'
const displayMode = ref('raw')
const directMarkdownRef = ref(null)
const resourceMarkdownRef = ref(null)
let copyTimeout = null
let printIframe = null

// Computed properties
const isOpen = computed(() => resourceStore.fullViewOpen)
const currentResource = computed(() => resourceStore.currentFullViewResource)
const currentResourceId = computed(() => currentResource.value?.resource_id || null)
const currentIndex = computed(() => resourceStore.currentResourceIndex)
const totalResources = computed(() => resourceStore.fullViewTotalResources)
const resources = computed(() => {
  if (!resourceStore.fullViewSessionId) return []
  return resourceStore.resourcesForSession(resourceStore.fullViewSessionId)
})

const isDirectContent = computed(() => resourceStore.isDirectContentMode)
const isDirectImage = computed(() => resourceStore.isDirectImageMode)

const isCurrentImage = computed(() => {
  return !isDirectContent.value && !isDirectImage.value && resourceStore.isImageResource(currentResource.value)
})

const isCurrentVideo = computed(() => {
  return !isDirectContent.value && !isDirectImage.value && resourceStore.isVideoResource(currentResource.value)
})

const isCurrentHtml = computed(() => {
  return !isDirectContent.value && !isDirectImage.value && resourceStore.isHtmlResource(currentResource.value)
})

const isCurrentText = computed(() => {
  return resourceStore.isTextResource(currentResource.value)
})

// Text content from cache
const textCacheEntry = computed(() => {
  if (!currentResource.value) return null
  return resourceStore.getTextContent(currentResource.value.resource_id)
})

const textContent = computed(() => textCacheEntry.value?.content || null)
const textLoading = computed(() => textCacheEntry.value?.loading || false)
const textError = computed(() => textCacheEntry.value?.error || null)

// Direct content mode
const directTextContent = computed(() => resourceStore.directContent)

// Strip cat -n line number prefixes (e.g. "     1\t" or "     1→") for markdown rendering
function stripLineNumbers(text) {
  return text.replace(/^\s*\d+[\t\u2192]/gm, '')
}

const strippedDirectContent = computed(() => {
  if (!directTextContent.value) return ''
  return stripLineNumbers(directTextContent.value)
})

// Focus overlay when opened for keyboard events
watch(isOpen, (open) => {
  if (open) {
    nextTick(() => {
      overlayRef.value?.focus()
    })
    document.body.style.overflow = 'hidden'
    if (isCurrentHtml.value) {
      displayMode.value = 'rendered'
    } else if (displayMode.value === 'source') {
      // 'source' is HTML-only; reset to 'raw' when opening a non-HTML resource
      displayMode.value = 'raw'
    }
  } else {
    document.body.style.overflow = ''
  }
})

// Reset display mode when navigating between resources
watch(currentIndex, () => {
  displayMode.value = isCurrentHtml.value ? 'rendered' : 'raw'
})

// Fetch text content when navigating to a text resource. Depends on currentResourceId
// (not just currentIndex) so an in-place identity swap — e.g. a new version superseding
// the resource shown at an unchanged index (issue #1708) — still triggers a refetch.
watch([currentIndex, isOpen, currentResourceId], () => {
  if (isOpen.value && currentResource.value && !isCurrentImage.value && !isCurrentVideo.value) {
    const rid = currentResource.value.resource_id
    const cached = resourceStore.getTextContent(rid)
    if (!cached || cached.error) {
      resourceStore.fetchTextContent(resourceStore.fullViewSessionId, rid, resourceStore.fullViewArchive)
    }
  }
}, { immediate: true })

// Clean up on unmount
onUnmounted(() => {
  document.body.style.overflow = ''
  if (copyTimeout) clearTimeout(copyTimeout)
  if (printIframe && printIframe.parentNode) {
    printIframe.parentNode.removeChild(printIframe)
    printIframe = null
  }
})

function getResourceUrl(resourceId) {
  return resourceStore.getResourceUrl(resourceStore.fullViewSessionId, resourceId, resourceStore.fullViewArchive)
}

function closeFullView() {
  resourceStore.closeFullView()
}

function nextResource() {
  resourceStore.nextResource()
}

function prevResource() {
  resourceStore.prevResource()
}

function goToResource(index) {
  resourceStore.goToResource(index)
}

// Issue #2593: "Viewing vX of N" for a pinned version, from the session's tray list (numbers shift on removals);
// the entry's own numbers apply while that list is not loaded. `latest` is set only when an older version is shown.
const trayStore = usePortfolioTrayStore()
const versionInfo = computed(() => {
  const cur = resourceStore.fullViewPinnedResource
  const sid = resourceStore.fullViewSessionId
  if (!isOpen.value || !cur || !sid) return null
  const entry = trayStore.entryOf(trayKey(sid))
  const group = entry?.status === 'ready' ? findGroupFor(entry.groups, cur.resource_id) : null
  const count = group?.version_count ?? cur.version_count ?? 1
  if (count < 2) return null
  const number = versionNumberIn(group, cur)
  return { number, count, latest: group && group.resource_id !== cur.resource_id ? group : null }
})
function backToLatest() {
  const g = versionInfo.value?.latest
  if (g) resourceStore.openFullViewForResource(resourceStore.fullViewSessionId, g)
}

function jumpToNewerVersion() {
  const newer = resourceStore.fullViewNewerVersionAvailable
  if (!newer) return
  resourceStore.openFullViewById(newer.resource_id, resourceStore.fullViewSessionId)
}

function handleOverlayClick(event) {
  if (event.target === event.currentTarget) {
    closeFullView()
  }
}

function handleKeydown(event) {
  switch (event.key) {
    case 'Escape':
      closeFullView()
      break
    case 'ArrowLeft':
      prevResource()
      break
    case 'ArrowRight':
      nextResource()
      break
    case 'Home':
      goToResource(0)
      break
    case 'End':
      goToResource(totalResources.value - 1)
      break
    case 'm':
      if (isDirectContent.value && directTextContent.value) {
        displayMode.value = displayMode.value === 'raw' ? 'markdown' : 'raw'
      } else if (!isCurrentImage.value && !isCurrentVideo.value && !isCurrentHtml.value && !isDirectImage.value && textContent.value) {
        displayMode.value = displayMode.value === 'raw' ? 'markdown' : 'raw'
      }
      break
  }
}

function popoutResource() {
  if (!currentResource.value) return
  const id = currentResource.value.resource_id || currentResource.value.image_id
  const title = currentResource.value.title
    || currentResource.value.original_filename
    || currentResource.value.original_name
    || 'Resource'
  popoutResourceTab({ url: getResourceUrl(id), title, direct: isCurrentHtml.value || isCurrentImage.value })
}

async function copyDirectContent() {
  if (!directTextContent.value) return
  try {
    await navigator.clipboard.writeText(directTextContent.value)
    copyFeedback.value = true
    if (copyTimeout) clearTimeout(copyTimeout)
    copyTimeout = setTimeout(() => {
      copyFeedback.value = false
    }, 2000)
  } catch {
    console.error('Failed to copy to clipboard')
  }
}

async function copyToClipboard() {
  if (!textContent.value) return
  try {
    await navigator.clipboard.writeText(textContent.value)
    copyFeedback.value = true
    if (copyTimeout) clearTimeout(copyTimeout)
    copyTimeout = setTimeout(() => {
      copyFeedback.value = false
    }, 2000)
  } catch {
    console.error('Failed to copy to clipboard')
  }
}

function formatSize(bytes) {
  if (!bytes) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatTimestamp(timestamp) {
  if (!timestamp) return ''
  const date = new Date(timestamp * 1000)
  return date.toLocaleString()
}

function printContent() {
  if (printFeedback.value === 'printing') return

  const markdownRef = isDirectContent.value ? directMarkdownRef.value : resourceMarkdownRef.value
  if (!markdownRef) return

  printFeedback.value = 'printing'

  // markdownRef is a MarkdownView component instance; its $el is the wrapper div
  const html = (markdownRef.$el ?? markdownRef)?.innerHTML ?? ''

  let title = 'document'
  if (isDirectContent.value) {
    title = resourceStore.directTitle || 'document'
  } else if (currentResource.value) {
    title = currentResource.value.title
      || currentResource.value.original_filename
      || 'document'
  }
  const windowTitle = title.replace(/\.[^.]+$/, '')

  // Create hidden iframe to avoid popup blockers
  const iframe = document.createElement('iframe')
  iframe.style.position = 'fixed'
  iframe.style.right = '0'
  iframe.style.bottom = '0'
  iframe.style.width = '0'
  iframe.style.height = '0'
  iframe.style.border = 'none'
  document.body.appendChild(iframe)
  printIframe = iframe

  const doc = iframe.contentDocument || iframe.contentWindow.document
  doc.open()
  // Print stylesheet runs in an isolated iframe with no access to CSS variables.
  // Hex values here are intentional — print output is always paper/light regardless of theme.
  doc.write(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>${windowTitle}</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 0.9rem;
      line-height: 1.6;
      color: #212529;
      max-width: 860px;
      margin: 32px auto;
      padding: 0 24px;
      word-wrap: break-word;
    }
    h1, h2, h3, h4, h5, h6 {
      margin-top: 1.2em;
      margin-bottom: 0.6em;
      font-weight: 600;
      color: #1a1a1a;
    }
    h1 { font-size: 1.6rem; border-bottom: 1px solid #dee2e6; padding-bottom: 0.3em; }
    h2 { font-size: 1.35rem; border-bottom: 1px solid #dee2e6; padding-bottom: 0.3em; }
    h3 { font-size: 1.15rem; }
    p { margin-bottom: 0.8em; }
    ul, ol { padding-left: 2em; margin-bottom: 0.8em; }
    li { margin-bottom: 0.3em; }
    code {
      background: #e9ecef;
      padding: 0.15em 0.4em;
      border-radius: 3px;
      font-size: 0.85em;
      font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
    }
    pre {
      background: #282c34;
      color: #abb2bf;
      padding: 12px 16px;
      border-radius: 6px;
      overflow-x: auto;
      margin-bottom: 0.8em;
      white-space: pre-wrap;
      word-break: break-word;
    }
    pre code { background: none; padding: 0; color: inherit; }
    blockquote {
      border-left: 3px solid #ced4da;
      padding-left: 1em;
      margin-left: 0;
      margin-bottom: 0.8em;
      color: #6c757d;
    }
    a { color: #0d6efd; text-decoration: none; }
    a:hover { text-decoration: underline; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 0.8em; }
    th, td { border: 1px solid #dee2e6; padding: 6px 12px; text-align: left; }
    th { background: #f1f3f5; font-weight: 600; }
    hr { border: none; border-top: 1px solid #dee2e6; margin: 1.2em 0; }
    img { max-width: 100%; height: auto; }
    @media print {
      body { margin: 0; }
      pre, h1, h2, h3, table { page-break-inside: avoid; }
    }
  </style>
</head>
<body>${html}</body>
</html>`)
  doc.close()

  iframe.contentWindow.focus()
  iframe.contentWindow.print()

  printFeedback.value = 'done'
  setTimeout(() => {
    printFeedback.value = ''
    if (printIframe && printIframe.parentNode) {
      printIframe.parentNode.removeChild(printIframe)
    }
    printIframe = null
  }, 1500)
}

function handleImageError(event) {
  event.target.src = 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="200" height="200" viewBox="0 0 200 200"%3E%3Crect fill="%23333" width="200" height="200"/%3E%3Ctext fill="%23999" x="100" y="100" text-anchor="middle" dy=".3em"%3EFailed to load%3C/text%3E%3C/svg%3E'
}
</script>

<style scoped>
.resource-full-view-overlay {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background-color: rgba(0, 0, 0, 0.9);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 9999;
  outline: none;
}

.close-btn {
  position: absolute;
  top: 20px;
  right: 20px;
  background: rgba(255, 255, 255, 0.1);
  border: none;
  color: white;
  width: 44px;
  height: 44px;
  border-radius: 50%;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: background-color 0.2s;
  z-index: 10;
}

.close-btn:hover {
  background: rgba(255, 255, 255, 0.2);
}

.newer-version-banner {
  position: absolute;
  top: 20px;
  left: 50%;
  transform: translateX(-50%);
  background: var(--bs-primary, #0d6efd);
  color: #fff;
  border: none;
  padding: 8px 18px;
  border-radius: 20px;
  font-size: 0.85rem;
  font-weight: 500;
  cursor: pointer;
  z-index: 10;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.3);
  transition: background-color 0.2s;
}

.newer-version-banner:hover {
  background: var(--bs-primary-text-emphasis, #0b5ed7);
}

.nav-btn {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  background: rgba(255, 255, 255, 0.1);
  border: none;
  color: white;
  width: 48px;
  height: 80px;
  border-radius: 8px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: background-color 0.2s;
  z-index: 10;
}

.nav-btn:hover {
  background: rgba(255, 255, 255, 0.2);
}

.nav-prev {
  left: 20px;
}

.nav-next {
  right: 20px;
}

/* ===== Image View ===== */

.image-container {
  max-width: calc(100% - 160px);
  max-height: calc(100% - 160px);
  display: flex;
  flex-direction: column;
  align-items: center;
}

.full-image {
  max-width: 100%;
  max-height: calc(100vh - 200px);
  object-fit: contain;
  border-radius: 4px;
  box-shadow: 0 4px 20px rgba(0, 0, 0, 0.5);
}

.resource-info {
  margin-top: 16px;
  text-align: center;
  color: white;
  max-width: 600px;
}

.resource-title {
  margin: 0 0 8px 0;
  font-weight: 500;
}

.resource-description {
  margin: 0 0 8px 0;
  opacity: 0.8;
  font-size: 0.9rem;
}

.resource-meta {
  display: flex;
  gap: 16px;
  justify-content: center;
  opacity: 0.6;
  font-size: 0.8rem;
}

/* ===== Text View ===== */

.text-container {
  max-width: calc(100% - 160px);
  max-height: calc(100% - 120px);
  width: 900px;
  display: flex;
  flex-direction: column;
  background: var(--bs-body-bg);
  border-radius: 8px;
  box-shadow: 0 4px 24px rgba(0, 0, 0, 0.4);
  overflow: hidden;
}

.text-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  border-bottom: 1px solid var(--bs-border-color);
  background: var(--bs-secondary-bg);
  flex-shrink: 0;
}

.text-header-info {
  min-width: 0;
  flex: 1;
}

.text-filename {
  margin: 0;
  font-size: 0.95rem;
  font-weight: 600;
  color: var(--bs-emphasis-color);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.text-header .resource-meta {
  color: var(--bs-secondary-color, #6c757d);
  justify-content: flex-start;
  gap: 12px;
  margin-top: 2px;
}

:deep(.copy-btn) {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  background: var(--bs-secondary-bg);
  border: 1px solid var(--bs-border-color);
  border-radius: 6px;
  color: var(--bs-body-color);
  font-size: 0.8rem;
  cursor: pointer;
  transition: background-color 0.2s, color 0.2s;
  flex-shrink: 0;
  margin-left: 12px;
}

:deep(.copy-btn:hover:not(:disabled)) {
  background: var(--bs-tertiary-bg);
  color: var(--bs-emphasis-color);
}

:deep(.copy-btn:disabled) {
  opacity: 0.5;
  cursor: not-allowed;
}

:deep(.copy-label) {
  white-space: nowrap;
}

.text-body {
  flex: 1;
  overflow-y: auto;
  padding: 16px;
  min-height: 200px;
}

.text-content {
  margin: 0;
  padding: 0;
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
  font-size: 0.85rem;
  line-height: 1.5;
  color: var(--bs-body-color);
  white-space: pre-wrap;
  word-wrap: break-word;
  background: transparent;
  border: none;
}

.text-loading {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--bs-secondary-color, #6c757d);
  padding: 24px;
  justify-content: center;
}

.text-error {
  color: var(--bs-danger);
  padding: 24px;
  text-align: center;
}

.text-unavailable {
  color: var(--bs-secondary-color, #6c757d);
  padding: 24px;
  text-align: center;
  font-style: italic;
}

/* ===== Display Mode Toggle ===== */

.display-mode-toggle {
  display: flex;
  border: 1px solid var(--bs-border-color);
  border-radius: 6px;
  overflow: hidden;
  flex-shrink: 0;
  margin-left: 12px;
}

.toggle-btn {
  padding: 5px 12px;
  background: var(--bs-secondary-bg);
  border: none;
  color: var(--bs-body-color);
  font-size: 0.8rem;
  cursor: pointer;
  transition: background-color 0.15s, color 0.15s;
}

.toggle-btn:first-child {
  border-right: 1px solid var(--bs-border-color);
}

.toggle-btn:hover:not(.active) {
  background: var(--bs-tertiary-bg);
}

.toggle-btn.active {
  background: var(--bs-primary, var(--bs-link-color));
  color: #fff;
}

/* ===== Markdown Content ===== */

.markdown-content {
  font-size: 0.9rem;
  line-height: 1.6;
  color: var(--bs-body-color);
  word-wrap: break-word;
}

.markdown-content :deep(h1),
.markdown-content :deep(h2),
.markdown-content :deep(h3),
.markdown-content :deep(h4),
.markdown-content :deep(h5),
.markdown-content :deep(h6) {
  margin-top: 1.2em;
  margin-bottom: 0.6em;
  font-weight: 600;
  color: var(--bs-emphasis-color);
}

.markdown-content :deep(h1) { font-size: 1.6rem; border-bottom: 1px solid var(--bs-border-color); padding-bottom: 0.3em; }
.markdown-content :deep(h2) { font-size: 1.35rem; border-bottom: 1px solid var(--bs-border-color); padding-bottom: 0.3em; }
.markdown-content :deep(h3) { font-size: 1.15rem; }

.markdown-content :deep(p) {
  margin-bottom: 0.8em;
}

.markdown-content :deep(ul),
.markdown-content :deep(ol) {
  padding-left: 2em;
  margin-bottom: 0.8em;
}

.markdown-content :deep(li) {
  margin-bottom: 0.3em;
}

.markdown-content :deep(code) {
  background: var(--bs-tertiary-bg);
  color: var(--bs-code-color, var(--bs-body-color));
  padding: 0.15em 0.4em;
  border-radius: 3px;
  font-size: 0.85em;
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
}

/* OneDark code block — intentionally always-dark for syntax legibility; keep hardcoded */
.markdown-content :deep(pre) {
  background: #282c34;
  color: #abb2bf;
  padding: 12px 16px;
  border-radius: 6px;
  overflow-x: auto;
  margin-bottom: 0.8em;
}

.markdown-content :deep(pre code) {
  background: none;
  padding: 0;
  color: inherit;
}

.markdown-content :deep(blockquote) {
  border-left: 3px solid var(--bs-border-color);
  padding-left: 1em;
  margin-left: 0;
  margin-bottom: 0.8em;
  color: var(--bs-secondary-color, #6c757d);
}

.markdown-content :deep(a) {
  color: var(--bs-link-color);
  text-decoration: none;
}

.markdown-content :deep(a:hover) {
  text-decoration: underline;
}

.markdown-content :deep(table) {
  width: 100%;
  border-collapse: collapse;
  margin-bottom: 0.8em;
}

.markdown-content :deep(th),
.markdown-content :deep(td) {
  border: 1px solid var(--bs-border-color);
  padding: 6px 12px;
  text-align: left;
}

.markdown-content :deep(th) {
  background: var(--table-header-bg);
  font-weight: 600;
}

.markdown-content :deep(tr:nth-child(even)) {
  background: var(--table-stripe-bg);
}

.markdown-content :deep(hr) {
  border: none;
  border-top: 1px solid var(--bs-border-color);
  margin: 1.2em 0;
}

.markdown-content :deep(img) {
  max-width: 100%;
  height: auto;
}

/* ===== Position Indicator ===== */

.position-indicator {
  position: absolute;
  top: 24px;
  left: 50%;
  transform: translateX(-50%);
  color: white;
  background: rgba(0, 0, 0, 0.5);
  padding: 6px 16px;
  border-radius: 20px;
  font-size: 0.9rem;
}

/* ===== Thumbnail Strip ===== */

.thumbnail-strip {
  position: absolute;
  bottom: 20px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  gap: 8px;
  padding: 8px;
  background: rgba(0, 0, 0, 0.5);
  border-radius: 8px;
  max-width: calc(100% - 40px);
  overflow-x: auto;
}

.strip-thumbnail {
  width: 60px;
  height: 60px;
  border-radius: 4px;
  overflow: hidden;
  cursor: pointer;
  opacity: 0.6;
  transition: opacity 0.2s, transform 0.2s;
  flex-shrink: 0;
  border: 2px solid transparent;
  display: flex;
  align-items: center;
  justify-content: center;
}

.strip-thumbnail.is-text {
  background: rgba(255, 255, 255, 0.1);
}

.strip-thumbnail:hover {
  opacity: 0.9;
  transform: scale(1.05);
}

.strip-thumbnail.active {
  opacity: 1;
  border-color: white;
}

.strip-thumbnail img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.strip-text-icon {
  font-size: 1.5rem;
}

/* ===== HTML View ===== */

.html-container {
  max-width: calc(100% - 80px);
  max-height: calc(100% - 80px);
  width: 1200px;
  height: 800px;
  display: flex;
  flex-direction: column;
  background: var(--bs-body-bg);
  border-radius: 8px;
  box-shadow: 0 4px 24px rgba(0, 0, 0, 0.4);
  overflow: hidden;
}

.html-body {
  flex: 1;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.html-iframe {
  flex: 1;
  width: 100%;
  border: none;
  background: white;
  min-height: 0;
}

.version-bar {
  position: absolute;
  bottom: 16px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 11;
  display: flex;
  align-items: center;
  gap: 10px;
  max-width: calc(100% - 32px);
  padding: 6px 12px;
  border-radius: 6px;
  background: rgba(0, 0, 0, 0.65);
  color: white;
  font-size: 0.85rem;
}

.version-bar span { white-space: nowrap; }

.version-back {
  white-space: nowrap;
  padding: 2px 8px;
  border: 1px solid rgba(255, 255, 255, 0.6);
  border-radius: 4px;
  background: transparent;
  color: inherit;
  font-size: 0.8rem;
  cursor: pointer;
}

.version-back:hover,
.version-back:focus-visible {
  background: rgba(255, 255, 255, 0.2);
}

.popout-btn {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  background: var(--bs-secondary-bg);
  border: 1px solid var(--bs-border-color);
  border-radius: 6px;
  color: var(--bs-body-color);
  font-size: 0.8rem;
  cursor: pointer;
  transition: background-color 0.2s, color 0.2s;
  flex-shrink: 0;
  margin-left: 12px;
}

.popout-btn:hover {
  background: var(--bs-tertiary-bg);
  color: var(--bs-emphasis-color);
}

/* Image container sits on a dark overlay regardless of theme — override for contrast,
   same treatment .close-btn/.nav-btn already get via explicit rgba(...) values */
.popout-btn-overlay {
  display: inline-flex;
  margin: 12px auto 0;
  background: rgba(255, 255, 255, 0.1);
  border: none;
  color: white;
}

.popout-btn-overlay:hover {
  background: rgba(255, 255, 255, 0.2);
  color: white;
}

/* ===== Modal Transition ===== */

.modal-enter-active,
.modal-leave-active {
  transition: opacity 0.2s ease;
}

.modal-enter-from,
.modal-leave-to {
  opacity: 0;
}

/* ===== Mobile Adjustments ===== */

@media (max-width: 576px) {
  .nav-btn {
    width: 40px;
    height: 60px;
  }

  .nav-prev {
    left: 8px;
  }

  .nav-next {
    right: 8px;
  }

  .image-container {
    max-width: calc(100% - 100px);
    max-height: calc(100% - 120px);
  }

  .text-container {
    max-width: calc(100% - 20px);
    max-height: calc(100% - 80px);
    width: 100%;
  }

  .thumbnail-strip {
    display: none;
  }

  .close-btn {
    top: 10px;
    right: 10px;
  }

  .text-header {
    padding: 10px 12px;
  }

  .copy-label {
    display: none;
  }

  .toggle-btn {
    padding: 5px 8px;
    font-size: 0.75rem;
  }
}
</style>
