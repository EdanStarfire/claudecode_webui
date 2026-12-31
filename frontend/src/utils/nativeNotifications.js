/**
 * Native (OS) notifications through the app's service worker (issue #2643).
 *
 * Every native notification goes through ServiceWorkerRegistration.showNotification(): Chrome on
 * Android rejects the page-level `Notification` constructor. There is deliberately no
 * constructor fallback; when no worker is usable, `getNativeSupport()` / the thrown error carry
 * the reason so the settings UI can state it.
 */
import { ref } from 'vue'
import { notificationTargetUrl, openNotificationTarget } from '@/utils/notificationTarget'

const SW_URL = '/sw.js'
const READY_TIMEOUT_MS = 5000

/** Last failure while showing an event notification (null when the last attempt worked). */
export const nativeNotificationError = ref(null)

export class NativeNotificationError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'NativeNotificationError'
    this.code = code
  }
}

const MESSAGES = {
  'no-notification': 'This browser does not support notifications.',
  'insecure-context': 'Native notifications need a secure connection (HTTPS or localhost). This page is served over plain HTTP.',
  'no-service-worker': 'Native notifications need a service worker, which is unavailable (blocked by the browser or site settings, or registration failed). Reload the page and check the site settings.',
  'permission': 'Notification permission has not been granted.',
  'show-failed': 'The browser could not show the notification.'
}

function fail(code, detail) {
  return new NativeNotificationError(code, detail ? `${MESSAGES[code]} (${detail})` : MESSAGES[code])
}

/** @returns {{ok: boolean, code?: string, message?: string}} */
export function getNativeSupport() {
  if (typeof Notification === 'undefined') return { ok: false, code: 'no-notification', message: MESSAGES['no-notification'] }
  if (typeof window !== 'undefined' && window.isSecureContext === false) {
    return { ok: false, code: 'insecure-context', message: MESSAGES['insecure-context'] }
  }
  if (typeof navigator === 'undefined' || !navigator.serviceWorker) {
    return { ok: false, code: 'no-service-worker', message: MESSAGES['no-service-worker'] }
  }
  return { ok: true }
}

let registrationPromise = null

/** Register the notification worker (idempotent). Resolves to the registration or null. */
export function registerNotificationWorker() {
  if (!getNativeSupport().ok) return Promise.resolve(null)
  if (!registrationPromise) {
    registrationPromise = navigator.serviceWorker
      .register(SW_URL, { scope: '/' })
      .catch((e) => {
        registrationPromise = null
        console.warn('Notification service worker registration failed:', e)
        return null
      })
  }
  return registrationPromise
}

async function getActiveRegistration() {
  const support = getNativeSupport()
  if (!support.ok) throw fail(support.code)
  await registerNotificationWorker()
  let timer
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), READY_TIMEOUT_MS) })
  try {
    const reg = await Promise.race([navigator.serviceWorker.ready, timeout])
    if (!reg) throw fail('no-service-worker', 'worker not active')
    return reg
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Show a notification through the service worker. Throws NativeNotificationError.
 * @param {string} title
 * @param {{body?: string, tag?: string, url?: string, renotify?: boolean}} opts
 */
export async function showNativeNotification(title, { body = '', tag, url = '/', renotify = false } = {}) {
  if (typeof Notification !== 'undefined' && Notification.permission !== 'granted') throw fail('permission')
  const reg = await getActiveRegistration()
  try {
    await reg.showNotification(title, { body, tag, data: { url }, renotify: renotify && !!tag })
  } catch (e) {
    throw fail('show-failed', e && e.message)
  }
}

export { notificationTargetUrl }

/** Route an already-open tab when the worker reports a notification click. */
export function listenForNotificationClicks(router) {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker) return
  navigator.serviceWorker.addEventListener('message', (event) => {
    const data = event.data
    if (!data || data.type !== 'cc-notification-click') return
    const path = (data.hash || '').replace(/^#/, '') || '/'
    const { query } = router.resolve(path)
    if (typeof query.panel === 'string' && query.panel) {
      const { panel, turn, nrun } = query
      openNotificationTarget(router, { panel, ...(turn ? { turn, ...(nrun ? { nrun } : {}) } : {}) })
    } else {
      router.push(path).catch(() => {})
    }
  })
}
