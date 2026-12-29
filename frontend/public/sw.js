// Notification-only service worker (issue #2643). Native notifications must be shown through
// ServiceWorkerRegistration.showNotification() (Chrome on Android refuses the page-level
// constructor). Deliberately no fetch handler and no caches: the app is never served from here.

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const target = new URL((event.notification.data && event.notification.data.url) || '/', self.registration.scope)
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const open = all.filter((c) => new URL(c.url).origin === target.origin)
    const client = open.find((c) => c.focused) || open.find((c) => c.visibilityState === 'visible') || open[0]
    if (client) {
      // Reuse the open tab: route it in-app instead of opening a duplicate.
      client.postMessage({ type: 'cc-notification-click', hash: target.hash })
      try {
        await client.focus()
        return
      } catch {
        // fall through to opening a window
      }
    }
    await self.clients.openWindow(target.href)
  })())
})
