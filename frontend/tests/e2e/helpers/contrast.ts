import type { BrowserContext, Page } from '@playwright/test';

/**
 * Reusable WCAG 2.x contrast harness (issue #2419).
 *
 * A component supplies only a list of {name, selector} targets; the harness applies each theme
 * through localStorage `webui-theme` (the app's real mechanism, NOT prefers-color-scheme), reads the
 * computed text colour of every target, composites the effective background over the ancestor
 * chain up to the page and reports the ratio. rgb()/color(srgb) computed values (what color-mix yields) are parsed exactly, with a canvas
 * fallback for anything else.
 */

export const THEMES = ['light', 'dark', 'sensitive-light', 'sensitive-dark'] as const;
export type Theme = (typeof THEMES)[number];

export interface ContrastTarget {
  /** Human label used in the report. */
  name: string;
  /** CSS selector; the first match is measured. */
  selector: string;
  /** Required ratio (default 4.5, normal text). */
  threshold?: number;
  /** Measured and reported but never fails (e.g. components out of scope of the current change). */
  reportOnly?: boolean;
  /** A missing element is not a failure (state that only exists in some fixtures). */
  optional?: boolean;
}

export interface ContrastRow {
  theme: string;
  name: string;
  selector: string;
  fg: string;
  bg: string;
  ratio: number | null;
  threshold: number;
  reportOnly: boolean;
  status: 'pass' | 'fail' | 'missing' | 'info';
}

/** Make the app boot in `theme` (before any page script runs). */
export async function applyThemeOnLoad(context: BrowserContext, theme: Theme): Promise<void> {
  await context.addInitScript((t) => {
    try {
      localStorage.setItem('webui-theme', t);
    } catch {
      /* storage unavailable */
    }
  }, theme);
}

/** Switch theme on a live page without navigating (what the theme toggle does). */
export async function setThemeLive(page: Page, theme: Theme): Promise<void> {
  await page.evaluate(async (t) => {
    document.documentElement.setAttribute('data-bs-theme', t);
    // let colour transitions settle (infinite animations such as spinners are not transitions)
    await Promise.all(
      document
        .getAnimations()
        .filter((a) => a instanceof CSSTransition)
        .map((a) => a.finished.catch(() => undefined)),
    );
  }, theme);
}

export async function currentTheme(page: Page): Promise<string | null> {
  return page.evaluate(() => document.documentElement.getAttribute('data-bs-theme'));
}

/** Measure every target on the current page. */
export async function measureContrast(page: Page, theme: string, targets: ContrastTarget[]): Promise<ContrastRow[]> {
  const raw = await page.evaluate((list) => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    type RGBA = [number, number, number, number];
    const parse = (css: string): RGBA => {
      // Computed colours arrive as rgb()/rgba() or color(srgb r g b / a): read them exactly (a canvas
      // read-back of a low-alpha colour is premultiplied and loses precision).
      let m = css.match(/^rgba?\(\s*([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/);
      if (m) {
        const a = m[4] === undefined ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
        return [+m[1], +m[2], +m[3], a];
      }
      m = css.match(/^color\(srgb\s+([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/);
      if (m) {
        const a = m[4] === undefined ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
        return [+m[1] * 255, +m[2] * 255, +m[3] * 255, a];
      }
      // anything else: normalise through the canvas (opaque colours only are exact)
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      const a = d[3] / 255;
      return a === 0 ? [0, 0, 0, 0] : [Math.min(255, d[0] / a), Math.min(255, d[1] / a), Math.min(255, d[2] / a), a];
    };
    const over = (top: RGBA, bottom: RGBA): RGBA => {
      const a = top[3] + bottom[3] * (1 - top[3]);
      if (a === 0) return [0, 0, 0, 0];
      const c = (i: number) => (top[i] * top[3] + bottom[i] * bottom[3] * (1 - top[3])) / a;
      return [c(0), c(1), c(2), a];
    };
    const lin = (v: number) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    const lum = (c: RGBA) => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
    const hex = (c: RGBA) => '#' + c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');

    return list.map((t) => {
      const el = document.querySelector(t.selector) as HTMLElement | null;
      if (!el) return { ...t, missing: true };
      let bg: RGBA = [255, 255, 255, 1]; // canvas default if the whole chain is transparent
      const chain: HTMLElement[] = [];
      for (let n: HTMLElement | null = el; n; n = n.parentElement) chain.push(n);
      // opacity of a node applies to its own layer and to everything painted inside it
      const opacities = chain.map((n) => parseFloat(getComputedStyle(n).opacity) || 0);
      // composite from the outermost ancestor down to the element (chain[0] is the element)
      for (let i = chain.length - 1; i >= 0; i--) {
        const layer = parse(getComputedStyle(chain[i]).backgroundColor);
        const inherited = opacities.slice(0, i + 1).reduce((a, b) => a * b, 1);
        layer[3] *= inherited;
        if (layer[3] > 0) bg = over(layer, bg);
      }
      const fgRaw = parse(getComputedStyle(el).color);
      fgRaw[3] *= opacities.reduce((a, b) => a * b, 1);
      const fg = over(fgRaw, bg);
      const l1 = lum(fg);
      const l2 = lum(bg);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      return { ...t, missing: false, fg: hex(fg), bg: hex(bg), ratio };
    });
  }, targets as unknown as ContrastTarget[]);

  return raw.map((r: any) => {
    const threshold = r.threshold ?? 4.5;
    const reportOnly = !!r.reportOnly;
    if (r.missing) {
      return { theme, name: r.name, selector: r.selector, fg: '-', bg: '-', ratio: null, threshold, reportOnly, status: r.optional || reportOnly ? 'info' : 'missing' } as ContrastRow;
    }
    const ratio = Math.round(r.ratio * 100) / 100; // display only
    const status = reportOnly ? 'info' : r.ratio >= threshold ? 'pass' : 'fail';
    return { theme, name: r.name, selector: r.selector, fg: r.fg, bg: r.bg, ratio, threshold, reportOnly, status } as ContrastRow;
  });
}

export function failures(rows: ContrastRow[]): ContrastRow[] {
  return rows.filter((r) => r.status === 'fail' || r.status === 'missing');
}

/** Markdown table (theme x element x fg x bg x ratio x threshold), pasted into the PR. */
export function formatReport(rows: ContrastRow[], title = 'Contrast report'): string {
  const lines = [
    `### ${title}`,
    '',
    '| Theme | Element | fg | bg | Ratio | Min | Result |',
    '|---|---|---|---|---|---|---|',
  ];
  for (const r of rows) {
    const result = r.status === 'info' ? (r.ratio == null ? 'n/a' : r.ratio >= r.threshold ? 'info (ok)' : 'info (below)') : r.status;
    lines.push(`| ${r.theme} | ${r.name}${r.reportOnly ? ' (report-only)' : ''} | ${r.fg} | ${r.bg} | ${r.ratio ?? '-'} | ${r.threshold} | ${result} |`);
  }
  return lines.join('\n') + '\n';
}
