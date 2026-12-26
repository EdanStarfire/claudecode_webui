import { getAuthToken } from '@/utils/api'

// Issue #2593: pop-out URLs shared by the resource viewer and the resource rows. Same pattern as the viewer's
// original pop-out: the auth token rides in the page query (never inside the hash), the hash route reads the
// resource through a same-origin `/api/...` URL.
const appUrl = (hashPath, params) => {
  const token = getAuthToken()
  const tokenQuery = token ? `?token=${encodeURIComponent(token)}` : ''
  return `${window.location.pathname}${tokenQuery}#/${hashPath}?${new URLSearchParams(params).toString()}`
}

/** Open a resource in its own tab: html and images straight from the serving URL, the rest in `#/resource-view`. */
export function popoutResource({ url, title, direct }) {
  if (direct) {
    window.open(url, '_blank', 'noopener,noreferrer')
    return
  }
  window.open(appUrl('resource-view', { src: url, title: title || 'Resource' }), '_blank', 'noopener,noreferrer')
}

/** Open a version diff in its own tab (`#/resource-diff`); both texts are fetched there. */
export function popoutResourceDiff({ oldUrl, newUrl, label, oldTs, newTs }) {
  const params = { old: oldUrl, new: newUrl, title: label || 'Diff' }
  if (oldTs) params.oldTs = String(oldTs)
  if (newTs) params.newTs = String(newTs)
  window.open(appUrl('resource-diff', params), '_blank', 'noopener,noreferrer')
}

/** Only same-origin backend resource URLs may be read by the pop-out routes (never an open cross-origin loader). */
export const isSameOriginResourceUrl = (value) => /^\/api\/(sessions|projects)\//.test(value)
