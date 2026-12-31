import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const showNotification = vi.fn()
let swContainer
let originalNotification

function setup({ secure = true, sw = true, permission = 'granted' } = {}) {
  showNotification.mockReset().mockResolvedValue(undefined)
  const reg = { showNotification }
  swContainer = {
    register: vi.fn().mockResolvedValue(reg),
    ready: Promise.resolve(reg),
    addEventListener: vi.fn()
  }
  if (sw) Object.defineProperty(navigator, 'serviceWorker', { value: swContainer, configurable: true })
  else delete navigator.serviceWorker
  Object.defineProperty(window, 'isSecureContext', { value: secure, configurable: true })
  // Android-style: the page-level constructor throws.
  const Ctor = vi.fn(() => { throw new TypeError("Failed to construct 'Notification': Illegal constructor.") })
  Ctor.permission = permission
  globalThis.Notification = Ctor
  return Ctor
}

beforeEach(() => {
  vi.resetModules()
  originalNotification = globalThis.Notification
  localStorage.clear()
})

afterEach(() => {
  globalThis.Notification = originalNotification
})

describe('nativeNotifications (#2643)', () => {
  it('shows through the service worker and never calls the page constructor', async () => {
    const Ctor = setup()
    const { showNativeNotification, testNativeNotification } = await import('@/composables/useNotifications').then(async (m) => ({
      ...m, ...(await import('@/utils/nativeNotifications'))
    }))
    await showNativeNotification('T', { body: 'b', tag: 'x', url: '/#/session/s1' })
    expect(showNotification).toHaveBeenCalledWith('T', { body: 'b', tag: 'x', data: { url: '/#/session/s1' }, renotify: false })
    await testNativeNotification()
    expect(showNotification).toHaveBeenLastCalledWith('Claude WebUI', expect.objectContaining({ body: 'This is a test notification', tag: 'test', renotify: true }))
    expect(Ctor).not.toHaveBeenCalled()
  })

  it('events keep title, body and tag, and target the session', async () => {
    const Ctor = setup()
    const { notify, updateSettings } = await import('@/composables/useNotifications')
    updateSettings({ nativeEnabled: true, trayEnabled: false })
    notify('task_complete', { sessionName: 'Alpha', sessionId: 'abc' })
    await vi.waitFor(() => expect(showNotification).toHaveBeenCalled())
    expect(showNotification).toHaveBeenCalledWith('Task Complete', {
      body: 'Alpha has completed processing', tag: 'task_complete', data: { url: '/#/?panel=abc' }, renotify: false
    })
    expect(Ctor).not.toHaveBeenCalled()
  })

  it('events without a session open At a Glance', async () => {
    const { notificationTargetUrl } = await import('@/utils/nativeNotifications')
    expect(notificationTargetUrl({})).toBe('/#/')
  })

  it('cross-tab suppression still applies', async () => {
    setup()
    const { notify, updateSettings } = await import('@/composables/useNotifications')
    updateSettings({ nativeEnabled: true, trayEnabled: false })
    localStorage.setItem('webui-native-notif-lastfired', JSON.stringify({ session_error: Date.now() }))
    notify('session_error', { sessionName: 'A' })
    await new Promise(r => setTimeout(r, 10))
    expect(showNotification).not.toHaveBeenCalled()
  })

  it('reports insecure context and missing service worker', async () => {
    setup({ secure: false })
    let m = await import('@/utils/nativeNotifications')
    expect(m.getNativeSupport().code).toBe('insecure-context')
    await expect(m.showNativeNotification('t')).rejects.toMatchObject({ code: 'insecure-context' })

    vi.resetModules()
    setup({ sw: false })
    m = await import('@/utils/nativeNotifications')
    expect(m.getNativeSupport().code).toBe('no-service-worker')
    await expect(m.showNativeNotification('t')).rejects.toMatchObject({ code: 'no-service-worker' })
  })

  it('rejects the Test when showNotification fails and records event failures', async () => {
    setup()
    const m = await import('@/composables/useNotifications')
    showNotification.mockRejectedValue(new Error('boom'))
    await expect(m.testNativeNotification()).rejects.toMatchObject({ code: 'show-failed' })
    m.updateSettings({ nativeEnabled: true, trayEnabled: false })
    m.notify('session_error', {})
    await vi.waitFor(() => expect(m.nativeNotificationError.value).toContain('boom'))
  })

  it('rejects without permission', async () => {
    setup({ permission: 'denied' })
    const m = await import('@/utils/nativeNotifications')
    await expect(m.showNativeNotification('t')).rejects.toMatchObject({ code: 'permission' })
  })

  it('registers the worker at root scope once and routes click messages', async () => {
    setup()
    const m = await import('@/utils/nativeNotifications')
    await m.registerNotificationWorker()
    await m.registerNotificationWorker()
    expect(swContainer.register).toHaveBeenCalledTimes(1)
    expect(swContainer.register).toHaveBeenCalledWith('/sw.js', { scope: '/' })
    const router = {
      push: vi.fn().mockResolvedValue(),
      replace: vi.fn().mockResolvedValue(),
      resolve: (path) => ({ query: Object.fromEntries(new URLSearchParams(path.split('?')[1] || '')) }),
      currentRoute: { value: { name: 'settings-features', query: {} } },
    }
    m.listenForNotificationClicks(router)
    const handler = swContainer.addEventListener.mock.calls[0][1]
    handler({ data: { type: 'cc-notification-click', hash: '#/?panel=s1&turn=4&nrun=2' } })
    handler({ data: { type: 'other', hash: '#/x' } })
    expect(router.push).toHaveBeenCalledTimes(1)
    expect(router.push).toHaveBeenCalledWith({ name: 'at-a-glance', query: { panel: 's1', turn: '4', nrun: '2' } })
    handler({ data: { type: 'cc-notification-click', hash: '#/' } })
    expect(router.push).toHaveBeenLastCalledWith('/')
  })
})
