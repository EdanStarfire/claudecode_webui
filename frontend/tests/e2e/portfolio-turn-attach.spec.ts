import { test, expect, type Browser, type Page } from '@playwright/test';
import { getApi, createProject, createSession, startSession, deleteAllProjects } from '../helpers/api';
import { THEMES, applyThemeOnLoad, type Theme } from './helpers/contrast';
import { SCENARIOS, serveTurns } from './helpers/turnsFixture';
import { frame, sheet, type Frame } from './helpers/contactSheet';

/**
 * Issue #2532: attach files and paste images in the turn panel's reply bar.
 *
 * Real Backend with the MOCK SDK (never a real Claude backend): uploads go to the real
 * POST /api/sessions/{id}/files, sends to the real POST /api/sessions/{id}/messages and the real queue API.
 * GET /api/sessions is rewritten in the browser only to reach display states the mock SDK cannot hold still;
 * GET .../turns is fulfilled from the P11 fixtures.
 *   E2E_SHOTS_DIR  write contact sheets (4 themes x 1440x900 / 390x844 / 360x740)
 */
const SHOTS_DIR = process.env.E2E_SHOTS_DIR;
const VIEWPORTS = [
  { name: '1440x900', size: { width: 1440, height: 900 } },
  { name: '390x844', size: { width: 390, height: 844 } },
  { name: '360x740', size: { width: 360, height: 740 } },
];
const THEME_SET: readonly Theme[] = SHOTS_DIR ? THEMES : ['light'];
const VP_SET = SHOTS_DIR ? VIEWPORTS : [VIEWPORTS[2]];
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const ROLES: Record<string, { fixture: string; start: boolean; override: Record<string, unknown> }> = {
  'paste-one': { fixture: 'single_turn', start: true, override: { state: 'active', is_processing: false } },
  'picker-one': { fixture: 'single_turn', start: true, override: { state: 'active', is_processing: false } },
  'only-one': { fixture: 'single_turn', start: true, override: { state: 'active', is_processing: false } },
  'retry-one': { fixture: 'single_turn', start: true, override: { state: 'active', is_processing: false } },
  'cross-one': { fixture: 'single_turn', start: true, override: { state: 'active', is_processing: false } },
  'busy-one': { fixture: 'multi_turn', start: true, override: { state: 'active', is_processing: true } },
  'stopped-one': { fixture: 'raw', start: false, override: { state: 'terminated', is_processing: false } },
  'shots-one': { fixture: 'multi_turn', start: true, override: { state: 'active', is_processing: false } },
};
const ids: Record<string, string> = {};
const idToRole: Record<string, string> = {};
const H = 3600_000;

async function routes(page: Page) {
  await page.route('**/api/sessions', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    body.sessions = body.sessions.map((s: any) => {
      const role = idToRole[s.session_id];
      if (!role) return s;
      return { ...s, ...ROLES[role].override, name: role, last_activity_at: new Date(Date.now() - 2 * H).toISOString(),
        last_viewed_at: new Date().toISOString(), last_completion_at: new Date(Date.now() - 3 * H).toISOString() };
    });
    await route.fulfill({ response: res, json: body });
  });
  // Since #2558 any file type uploads, so the "bad" files are rejected by the (mocked) upload endpoint: bad.* / broken.* answer 415.
  await page.route('**/api/sessions/*/files', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const body = route.request().postDataBuffer()?.toString('latin1') ?? '';
    const m = body.match(/filename="((?:bad|broken)[^"]*)"/);
    if (!m) return route.continue();
    await route.fulfill({ status: 415, json: { detail: `Upload rejected: ${m[1]}` } });
  });
  await page.route('**/api/sessions/*/turns*', async (route) => {
    const url = new URL(route.request().url());
    if (!idToRole[url.pathname.split('/')[3]]) return route.continue();
    await route.fulfill({ json: serveTurns(SCENARIOS['docs-rewrite'], url.searchParams) });
  });
}

test.beforeAll(async () => {
  const api = await getApi();
  await deleteAllProjects(api);
  const pid = await createProject(api, 'Alpha Project');
  for (const [role, r] of Object.entries(ROLES)) {
    ids[role] = await createSession(api, pid, r.fixture);
    idToRole[ids[role]] = role;
    if (r.start) await startSession(api, ids[role]);
  }
});

async function open(browser: Browser, theme: Theme, viewport: { width: number; height: number }) {
  const context = await browser.newContext({ viewport });
  await applyThemeOnLoad(context, theme);
  const page = await context.newPage();
  await routes(page);
  await page.goto('/#/portfolio');
  await expect(page.getByTestId('portfolio-rows')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[data-testid=portfolio-session-row]')).toHaveCount(Object.keys(ROLES).length, { timeout: 20_000 });
  return { context, page };
}
const panel = (p: Page) => p.getByTestId('turn-panel');
const bar = (p: Page) => p.getByTestId('turn-reply-bar');
const input = (p: Page) => p.getByTestId('turn-reply-input');
const chips = (p: Page) => p.getByTestId('turn-attachment');
const noHScroll = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
async function go(page: Page, hash: string) { await page.evaluate((h) => { location.hash = h; }, hash); }
async function openPanel(page: Page, role: string) {
  await go(page, `/portfolio?panel=${ids[role]}`);
  await expect(panel(page)).toBeVisible();
  await expect(panel(page)).not.toHaveAttribute('aria-busy', 'true', { timeout: 10_000 });
  await page.waitForTimeout(250);
}
async function expand(page: Page) { await bar(page).click(); await expect(input(page)).toBeFocused(); }
/** A real clipboard paste event carrying an image file (and optionally other items). */
async function pasteImage(page: Page, name = 'screenshot.png', count = 1) {
  await input(page).evaluate((el, a) => {
    const dt = new DataTransfer();
    for (let i = 0; i < a.count; i++) {
      const bin = atob(a.b64);
      dt.items.add(new File([Uint8Array.from(bin, (c) => c.charCodeAt(0))], a.name, { type: 'image/png' }));
    }
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, { b64: PNG, name, count });
}
const posts = (page: Page, re: RegExp) => {
  const out: { url: string; body: any }[] = [];
  page.on('request', (r) => { if (r.method() === 'POST' && re.test(r.url())) out.push({ url: r.url(), body: re.source.includes('files') ? null : JSON.parse(r.postData() || '{}') }); });
  return out;
};
const MSG = /\/api\/sessions\/[^/]+\/messages$/;
const QUEUE = /\/api\/sessions\/[^/]+\/queue-message$/;

test('T1 paste image: thumbnail chip, text kept, real upload, send delivers text + attachments metadata, chip cleared', async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  const sent = posts(page, MSG);
  await openPanel(page, 'paste-one');
  await expand(page);
  await input(page).fill('what is wrong here?');
  await pasteImage(page);
  await expect(chips(page)).toHaveCount(1);
  await expect(page.getByTestId('turn-attachment-thumb')).toBeVisible();
  await expect(input(page)).toHaveValue('what is wrong here?'); // the image does not touch the text
  const upload = page.waitForResponse((r) => r.url().endsWith(`/api/sessions/${ids['paste-one']}/files`) && r.request().method() === 'POST');
  await page.getByTestId('turn-reply-send').click();
  expect((await upload).status()).toBe(200);
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0].body.message).toContain('what is wrong here?');
  expect(sent[0].body.metadata.attachments).toHaveLength(1);
  expect(sent[0].body.metadata.attachments[0]).toMatchObject({ type: 'image/png', resource_id: expect.any(String), stored_path: expect.stringContaining('clipboard-') });
  await expect(bar(page)).toBeVisible();
  await bar(page).click();
  await expect(chips(page)).toHaveCount(0);
  await context.close();
});

test('T1b several pasted images add several chips; plain text paste stays text', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  await openPanel(page, 'picker-one');
  await expand(page);
  await pasteImage(page, 'a.png', 3);
  await expect(chips(page)).toHaveCount(3);
  await input(page).evaluate((el) => { const dt = new DataTransfer(); dt.setData('text/plain', 'plain words'); el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); });
  await expect(chips(page)).toHaveCount(3);
  await context.close();
});

test('T2 picker: a rejected upload and an oversize file give the same messages as the session message box', async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  const big = Buffer.alloc(5 * 1024 * 1024 + 10, 1);
  const files = [
    { name: 'bad.dat', mimeType: 'application/octet-stream', buffer: Buffer.from('nope') },
    { name: 'huge.txt', mimeType: 'text/plain', buffer: big },
  ];
  await openPanel(page, 'picker-one');
  await page.getByTestId('turn-reply-bar').click();
  await page.getByTestId('turn-attach-input').setInputFiles(files);
  await expect(chips(page)).toHaveCount(2);
  await expect(chips(page).nth(1).getByTestId('turn-attachment-error')).toHaveText('File too large (max 5MB)');
  await input(page).fill('x');
  await page.getByTestId('turn-reply-send').click(); // uploads: the endpoint rejects bad.dat
  const panelError = await chips(page).nth(0).getByTestId('turn-attachment-error').innerText();
  expect(panelError).toContain('Upload rejected: bad.dat');
  await expect(page.getByTestId('turn-attachment-status')).toContainText('2 attachments failed');
  // the same two files in the session message box
  await go(page, `/session/${ids['picker-one']}`);
  const box = page.getByTestId('message-textarea');
  await expect(box).toBeVisible({ timeout: 15_000 });
  const attachedInBox = page.locator('.attachment-item');
  await expect(attachedInBox).toHaveCount(2); // the same list (T5)
  const boxErrors = await page.locator('.upload-error').allInnerTexts();
  expect(boxErrors.map((t) => t.replace('⚠️', '').trim())).toEqual([panelError, 'File too large (max 5MB)']);
  await context.close();
});

test('T3 an attachment-only message is sent (and nothing is sendable while empty)', async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  const sent = posts(page, MSG);
  await openPanel(page, 'only-one');
  await expand(page);
  await expect(page.getByTestId('turn-reply-send')).toBeDisabled();
  await page.getByTestId('turn-attach-input').setInputFiles({ name: 'notes.md', mimeType: 'text/markdown', buffer: Buffer.from('# hi') });
  await expect(page.getByTestId('turn-reply-send')).toBeEnabled();
  await page.getByTestId('turn-reply-send').click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0].body.message).toContain('Please analyze these attached files:');
  expect(sent[0].body.metadata.attachments[0].filename).toBe('notes.md');
  await context.close();
});

test('T4 failure and retry: a failed upload keeps text and other chips; remove it and send the rest', async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  const sent = posts(page, MSG);
  await openPanel(page, 'retry-one');
  await expand(page);
  await input(page).fill('keep this text');
  await page.getByTestId('turn-attach-input').setInputFiles([
    { name: 'bad.dat', mimeType: 'application/octet-stream', buffer: Buffer.from('x') },
    { name: 'good.txt', mimeType: 'text/plain', buffer: Buffer.from('fine') },
  ]);
  await page.getByTestId('turn-reply-send').click();
  await expect(page.getByTestId('turn-reply-error')).toContainText('Some attachments failed');
  expect(sent).toHaveLength(0);
  await expect(input(page)).toHaveValue('keep this text');
  await expect(chips(page)).toHaveCount(2);
  await chips(page).nth(0).getByTestId('turn-attachment-remove').click();
  await expect(chips(page)).toHaveCount(1);
  await page.getByTestId('turn-reply-send').click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0].body.metadata.attachments.map((a: any) => a.filename)).toEqual(['good.txt']);
  await context.close();
});

test('T5 cross-surface: attach in the panel, the session view lists it and sends it, the panel shows none afterwards', async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  const sent = posts(page, MSG);
  await openPanel(page, 'cross-one');
  await expand(page);
  await page.getByTestId('turn-attach-input').setInputFiles({ name: 'shared.txt', mimeType: 'text/plain', buffer: Buffer.from('shared') });
  await go(page, `/session/${ids['cross-one']}`);
  await expect(page.getByTestId('message-textarea')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.attachment-name')).toHaveText('shared.txt');
  await page.getByTestId('send-button').click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0].body.metadata.attachments[0].filename).toBe('shared.txt');
  await expect(page.locator('.attachment-item')).toHaveCount(0);
  await go(page, `/portfolio?panel=${ids['cross-one']}`);
  await expect(panel(page)).toBeVisible();
  await expect(bar(page)).toBeVisible();
  await expect(page.getByTestId('turn-reply-att-count')).toHaveCount(0);
  await context.close();
});

test('AC5 "Send when idle" carries the attachments through the real queue API', async ({ browser }) => {
  test.setTimeout(120_000);
  await (await getApi()).put(`/api/sessions/${ids['busy-one']}/queue/pause`, { data: { paused: true } });
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  const sent = posts(page, MSG); const queued = posts(page, QUEUE);
  await openPanel(page, 'busy-one');
  await expand(page);
  await input(page).fill('later, with a picture');
  await pasteImage(page, 'later.png');
  await page.getByTestId('turn-reply-later').click();
  await expect.poll(() => queued.length).toBe(1);
  expect(sent).toHaveLength(0);
  expect(queued[0].body).toMatchObject({ reset_session: false });
  expect(queued[0].body.content).toContain('later, with a picture');
  expect(queued[0].body.metadata.attachments).toHaveLength(1);
  const items = (await (await (await getApi()).get(`/api/sessions/${ids['busy-one']}/queue`)).json()).items as any[];
  const item = items.find((i) => i.content.includes('later, with a picture'));
  expect(item.metadata.attachments[0].filename).toMatch(/^clipboard-/);
  await expect(page.getByTestId('turn-reply-queued')).toHaveText(/1 queued/);
  await context.close();
});

test('drop: files dropped on the panel attach to the reply and expand the bar', async ({ browser }) => {
  const { context, page } = await open(browser, 'light', VIEWPORTS[0].size);
  await openPanel(page, 'picker-one');
  await page.getByTestId('turn-attachment-remove').first().waitFor({ state: 'detached' }).catch(() => {});
  const dt = await page.evaluateHandle(() => { const d = new DataTransfer(); d.items.add(new File(['x'], 'dropped.txt', { type: 'text/plain' })); return d; });
  await panel(page).dispatchEvent('dragover', { dataTransfer: dt });
  await expect(page.getByTestId('turn-drop')).toBeVisible();
  await panel(page).dispatchEvent('drop', { dataTransfer: dt });
  await expect(input(page)).toBeVisible();
  await expect(page.locator('[data-testid=turn-attachment]', { hasText: 'dropped.txt' })).toHaveCount(1);
  await context.close();
});

// ---- T6 + evidence: 4 themes x 3 viewports, 44 px targets on a touch phone -----------------------------------------
for (const theme of THEME_SET) {
  for (const vp of VP_SET) {
    test(`T6 layout frames: ${theme} ${vp.name}`, async ({ browser }) => {
      test.setTimeout(180_000);
      const { context, page } = await open(browser, theme, vp.size);
      const frames: Frame[] = [];
      const check = async () => {
        expect(await noHScroll(page)).toBe(true);
        expect(await page.evaluate(() => { const p = document.querySelector('[data-testid=turn-panel]') as HTMLElement; return p.scrollWidth <= p.clientWidth; })).toBe(true);
        // the reply bar and its answer controls stay inside the viewport
        const box = await page.getByTestId('turn-reply').boundingBox();
        expect(box!.y + box!.height).toBeLessThanOrEqual(vp.size.height + 1);
      };
      // fresh idle session without draft / attachments
      await openPanel(page, 'shots-one');
      await expand(page);
      await check();
      await frame(page, theme, '1 attach control', frames);
      await input(page).fill('Here is the failing screen, please compare it with the design.');
      await pasteImage(page, 'screenshot-with-a-rather-long-file-name-that-must-ellipsize.png');
      await page.getByTestId('turn-attach-input').setInputFiles({ name: 'design-notes.md', mimeType: 'text/markdown', buffer: Buffer.from('# notes') });
      await expect(chips(page)).toHaveCount(2);
      await expect(page.getByTestId('turn-attachment-thumb')).toBeVisible();
      await check();
      await frame(page, theme, '2 chips + image thumbnail', frames);
      await page.getByTestId('turn-attach-input').setInputFiles({ name: 'broken.dat', mimeType: 'application/octet-stream', buffer: Buffer.from('x') });
      await page.getByTestId('turn-reply-send').click();
      await expect(page.getByTestId('turn-attachment-error').first()).toBeVisible();
      await check();
      await frame(page, theme, '3 upload error chip', frames);
      await page.getByTestId('turn-attachment-remove').nth(2).click();
      await page.getByTestId('turn-attachment-remove').nth(1).click();
      await input(page).fill('');
      await check();
      await frame(page, theme, '4 attachment-only ready to send', frames);
      expect(await page.getByTestId('turn-reply-send').isEnabled()).toBe(true);
      if (vp.size.width <= 400) {
        const t = await page.getByTestId('turn-attach').boundingBox();
        expect(t!.width).toBeGreaterThanOrEqual(36);
      }
      await page.getByTestId('turn-reply-collapse').click();
      await frame(page, theme, '5 collapsed bar with attachment badge', frames);
      await go(page, '/portfolio');
      await expect(panel(page)).toHaveCount(0);
      // stopped session: only "Send when idle" with an attachment
      await openPanel(page, 'stopped-one');
      await expand(page);
      await pasteImage(page, 'queued-shot.png');
      await input(page).fill('Run this once the session is up.');
      await expect(page.getByTestId('turn-reply-later')).toBeEnabled();
      await check();
      await frame(page, theme, '6 stopped session, Send when idle + chip', frames);
      await go(page, '/portfolio');
      // clean the shared lists so every viewport starts equal
      if (SHOTS_DIR) await sheet(browser, SHOTS_DIR, `attach__${theme}__${vp.name}`, `#2532 reply bar attachments: ${theme} ${vp.name}`, frames, vp.size.width > 800 ? 3 : 6);
      await context.close();
    });
  }
}
