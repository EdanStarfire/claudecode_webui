import { test, expect, Page } from '@playwright/test';

// Issue #2643: native notifications go through the service worker only.
const run = (page: Page, body: string) =>
  page.evaluate(`(async () => { ${body} })()`);

test.describe('Native notifications via service worker (#2643)', () => {
  test.use({ permissions: ['notifications'] });

  test('worker registers at root scope and Test shows a notification without the page constructor', async ({ page }) => {
    // Android-style: the page-level constructor refuses.
    await page.addInitScript(() => {
      const Orig = window.Notification;
      const Fake: any = function () {
        throw new TypeError("Failed to construct 'Notification': Illegal constructor.");
      };
      Fake.requestPermission = Orig.requestPermission.bind(Orig);
      Object.defineProperty(Fake, 'permission', { get: () => Orig.permission });
      (window as any).Notification = Fake;
    });
    await page.goto('/');
    await expect(page.getByTestId('app-root')).toBeVisible();

    const scope = await run(page, `const r = await navigator.serviceWorker.ready; return r.scope;`);
    expect(scope).toBe(new URL('/', page.url()).href);

    await run(page, `const m = await import('/src/composables/useNotifications.js'); await m.testNativeNotification();`);
    const tags = await run(
      page,
      `const r = await navigator.serviceWorker.ready; return (await r.getNotifications()).map(n => [n.title, n.body, n.tag, n.data && n.data.url]);`
    );
    expect(tags).toEqual([['Claude WebUI', 'This is a test notification', 'test', '/']]);

    // The worker script is not cached by the browser or an app cache.
    const res = await page.request.get('/sw.js');
    expect(res.headers()['content-type']).toContain('javascript');
    const caches = await run(page, `return await caches.keys();`);
    expect(caches).toEqual([]);
  });

  test('Test reports a failure when no worker can show notifications', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'serviceWorker', { value: undefined, configurable: true });
    });
    await page.goto('/');
    await expect(page.getByTestId('app-root')).toBeVisible();
    const msg = await run(
      page,
      `const m = await import('/src/composables/useNotifications.js'); try { await m.testNativeNotification(); return 'no error'; } catch (e) { return e.message; }`
    );
    expect(msg).toContain('service worker');
  });
});
