import { nextTick, onBeforeUnmount, watch } from 'vue'
import { useResourceStore } from '@/stores/resource'
import { usePortfolioTrayStore, trayKey } from '@/stores/portfolioTray'
import { useDiffStore } from '@/stores/diff'
import { buildEditDiff, resolveVersionDiffPair } from '@/utils/diffRender'
import { fallbackAfterRemoval } from '@/utils/portfolioTray'
import { popoutResource, popoutResourceDiff } from '@/utils/resourcePopout'

// Issue #2593: the actions of a resource row (open the viewer, pop out, download, delete, diff), shared by the tray,
// the per-turn block and the version rows so every surface behaves the same. `sessionId` is a getter.
export function usePortfolioResourceActions(sessionId, archive = () => null) {
  const resources = useResourceStore()
  const tray = usePortfolioTrayStore()
  const diffs = useDiffStore()

  // Focus returns to the control that opened the viewer once it closes.
  let opener = null
  const stop = watch(() => resources.fullViewOpen, (isOpen) => {
    if (isOpen || !opener) return
    const el = opener
    opener = null
    nextTick(() => { if (el.isConnected) el.focus({ preventScroll: true }) })
  })
  onBeforeUnmount(() => { stop(); if (opener && resources.fullViewOpen) resources.closeFullView() })

  const isHtml = (r) => resources.isHtmlResource(r)
  const isImage = (r) => resources.isImageResource(r)
  const viewUrl = (r) => resources.getResourceUrl(sessionId(), r.resource_id, archive())
  // an archived run has no download route: the serving URL with the download attribute saves the file
  const downloadUrl = (r) => (archive() ? viewUrl(r) : resources.getDownloadUrl(sessionId(), r.resource_id))
  const isText = (r) => resources.isTextResource(r)

  function open(r, e) {
    opener = e?.currentTarget || null
    resources.openFullViewForResource(sessionId(), r, archive())
  }
  function popout(r) {
    popoutResource({ url: viewUrl(r), title: r.title || r.original_name, direct: isHtml(r) || isImage(r) })
  }
  async function remove(r) {
    const sid = sessionId()
    const entry = tray.entryOf(trayKey(sid))
    const fallback = fallbackAfterRemoval(entry?.groups, r.resource_id)
    await tray.removeResource(sid, r.resource_id)
    resources.repinPinned(sid, r.resource_id, fallback)
  }

  /** Diff an older text version against the latest version of its group (null when there is nothing to diff). */
  function diffPairFor(group, version) {
    if (!group || !version || !isText(version)) return null
    return resolveVersionDiffPair({ ...group, original_filename: group.original_name }, version, 'latest')
  }
  async function diff(group, version, e) {
    const pair = diffPairFor(group, version)
    if (!pair) return
    const sid = sessionId()
    const [oldText, newText] = await Promise.all([
      resources.fetchTextContent(sid, pair.oldResourceId, archive()),
      resources.fetchTextContent(sid, pair.newResourceId, archive()),
    ])
    if (resources.getTextContent(pair.oldResourceId)?.error || resources.getTextContent(pair.newResourceId)?.error) return false
    opener = e?.currentTarget || null
    const { text, added, removed } = buildEditDiff(pair.label, oldText || '', newText || '')
    const byId = (id) => (group.versions || []).find((v) => v.resource_id === id)
    diffs.openFullViewForResourceDiff(sid, pair.label, text, {
      oldResourceId: pair.oldResourceId, newResourceId: pair.newResourceId, added, removed,
      oldTimestamp: byId(pair.oldResourceId)?.timestamp, newTimestamp: byId(pair.newResourceId)?.timestamp,
      oldUrl: resources.getResourceUrl(sid, pair.oldResourceId, archive()), newUrl: resources.getResourceUrl(sid, pair.newResourceId, archive()),
    })
    return true
  }
  function popoutDiff(meta, label) {
    popoutResourceDiff({ oldUrl: meta.oldUrl, newUrl: meta.newUrl, label, oldTs: meta.oldTimestamp, newTs: meta.newTimestamp })
  }

  return { open, popout, remove, diff, diffPairFor, popoutDiff, viewUrl, downloadUrl, isText }
}
