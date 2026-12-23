import { expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { currentTheme, type Theme } from './contrast';

/**
 * Issue #2487 (Portfolio P14): shared contact-sheet helpers for the visual QA matrix. One labelled
 * frame is a viewport screenshot; a sheet lays the frames of one surface out in a grid
 * (E2E_SHOTS_DIR; never written when unset).
 */
export type Frame = { label: string; buf: Buffer; w: number };

export async function frame(page: Page, theme: Theme, label: string, frames: Frame[], clipH?: number): Promise<void> {
  expect(await currentTheme(page)).toBe(theme);
  const vp = page.viewportSize()!;
  // wide frames are shown at 45 % so a 3 x 4 sheet stays readable; phone frames at native size
  frames.push({ label, w: vp.width > 800 ? Math.round(vp.width * 0.45) : vp.width, buf: await page.screenshot({ clip: { x: 0, y: 0, width: vp.width, height: Math.min(clipH ?? vp.height, vp.height) } }) });
}

export async function sheet(browser: Browser, dir: string, name: string, title: string, frames: Frame[], cols: number): Promise<void> {
  const colW = Math.max(...frames.map((f) => f.w));
  const ctx = await browser.newContext({ viewport: { width: cols * (colW + 16) + 16, height: 600 } });
  const p = await ctx.newPage();
  const cells = frames
    .map((f) => `<figure style="margin:0"><figcaption>${f.label}</figcaption><img src="data:image/png;base64,${f.buf.toString('base64')}" width="${f.w}"></figure>`)
    .join('');
  await p.setContent(`<body style="margin:0;padding:16px;background:#888;font:600 14px sans-serif;color:#fff"><div style="font-size:18px;margin-bottom:8px">${title}</div><div style="display:grid;grid-template-columns:repeat(${cols},auto);gap:16px">${cells}</div></body>`);
  mkdirSync(dir, { recursive: true });
  await p.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
  await ctx.close();
}
