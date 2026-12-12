// Protocol, security policy, width-breakpoint height resolver, LRU measured-height cache,
// WCAG 3:1 contrast solver, and standalone HTML/PNG helpers for Threebot's `html_render` engine.
import {
  type Rgba as RgbaColor, parseHexColor, clampByte, formatHex as rgbaToHex,
  compositeOver as compositeRgbaOver, mixRgba as mixRgbaColors,
  relativeLuminance as relativeLuminanceRgba, contrastRatio as contrastRatioRgba,
} from "./color";
import { injectBotPageHead } from "./workspacePage";
export { type RgbaColor, rgbaToHex, compositeRgbaOver, mixRgbaColors, relativeLuminanceRgba, contrastRatioRgba };

export const HTML_RENDER_SANDBOX = "allow-scripts" as const;

export const HTML_RENDER_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'" as const;

export const HTML_RENDER_MIN_HEIGHT = 64;
export const HTML_RENDER_DEFAULT_HEIGHT = 480;
export const HTML_RENDER_MAX_FIT_HEIGHT = 20_000;
export const HTML_RENDER_HEIGHT_CACHE_MAX = 200;
export const HTML_RENDER_WIDTH_BUCKET_PX = 8;

export const HTML_RENDER_DIALOG_MAX_WIDTH = 1144;
export const HTML_RENDER_ZOOM_MIN = 0.5;
export const HTML_RENDER_ZOOM_MAX = 2;
export const HTML_RENDER_ZOOM_STEP = 0.25;

export const HTML_RENDER_THEME_MESSAGE_TYPE = "t3-html-render-theme" as const;
export const HTML_RENDER_RESIZE_MESSAGE_TYPE = "t3-html-render-resize" as const;
export const HTML_RENDER_SHORTCUT_MESSAGE_TYPE = "t3-html-render-shortcut" as const;
export const HTML_RENDER_READY_MESSAGE_TYPE = "t3-html-render-ready" as const;

export type WidthHeightBreakpoint = readonly [width: number, height: number];

export type HtmlRenderChartPalette = readonly [string, string, string, string, string, string];

export type HtmlRenderThemeTokens = {
  colorScheme: "dark" | "light";
  dark: boolean;
  palette: string;
  themeId: string;
  background: string;
  surface: string;
  elevated: string;
  foreground: string;
  mutedForeground: string;
  border: string;
  borderStrong: string;
  accent: string;
  accentForeground: string;
  danger: string;
  warning: string;
  success: string;
  info: string;
  charts: HtmlRenderChartPalette;
  fontSans: string;
  fontMono: string;
  radius: string;
  cssVariables: Readonly<Record<string, string>>;
};

export type HtmlPreviewThemePayload = {
  mode: "dark" | "light";
  colorScheme: "dark" | "light";
  palette: string;
  themeId: string;
  background: string;
  surface: string;
  foreground: string;
  mutedForeground: string;
  border: string;
  accent: string;
  accentForeground: string;
  charts: HtmlRenderChartPalette;
  fontSans: string;
  fontMono: string;
  cssVariables: Readonly<Record<string, string>>;
  css: string;
};

export type HtmlRenderThemeMessage = {
  type: typeof HTML_RENDER_THEME_MESSAGE_TYPE;
  colorScheme: "dark" | "light";
  css: string;
  variables: Readonly<Record<string, string>>;
  theme: HtmlPreviewThemePayload;
  forwardCommandPaletteShortcut?: boolean;
};

export type HtmlRenderInboundMessage =
  | { kind: "resize"; height: number; instanceId?: string }
  | { kind: "ready"; instanceId?: string }
  | {
      kind: "shortcut";
      key: "Escape" | "k";
      metaKey: boolean;
      ctrlKey: boolean;
      shiftKey: boolean;
      altKey: boolean;
      instanceId?: string;
    };

// ---------- Color parsing & WCAG contrast math ----------

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function parseAlphaToken(raw: string | undefined): number | null {
  if (raw === undefined || raw === "") return 1;
  const trimmed = raw.trim();
  if (trimmed.endsWith("%")) {
    const n = Number.parseFloat(trimmed.slice(0, -1));
    return Number.isFinite(n) ? clamp01(n / 100) : null;
  }
  const n = Number.parseFloat(trimmed);
  return Number.isFinite(n) ? clamp01(n) : null;
}

function parseAngleDegrees(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "none") return 0;
  if (trimmed.endsWith("deg")) {
    const n = Number.parseFloat(trimmed.slice(0, -3));
    return Number.isFinite(n) ? n : null;
  }
  if (trimmed.endsWith("rad")) {
    const n = Number.parseFloat(trimmed.slice(0, -3));
    return Number.isFinite(n) ? (n * 180) / Math.PI : null;
  }
  if (trimmed.endsWith("grad")) {
    const n = Number.parseFloat(trimmed.slice(0, -4));
    return Number.isFinite(n) ? n * 0.9 : null;
  }
  if (trimmed.endsWith("turn")) {
    const n = Number.parseFloat(trimmed.slice(0, -4));
    return Number.isFinite(n) ? n * 360 : null;
  }
  const n = Number.parseFloat(trimmed);
  return Number.isFinite(n) ? n : null;
}

function linearToSrgbByte(linear: number): number {
  const clamped = clamp01(linear);
  const encoded = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
  return clampByte(encoded * 255);
}

/** Convert OKLCH (L in 0..1, C >= 0, H in degrees) to sRGB RGBA. */
export function oklchToRgba(L: number, C: number, H: number, alpha = 1): RgbaColor {
  const hRad = (H * Math.PI) / 180;
  const a = C * Math.cos(hRad);
  const b = C * Math.sin(hRad);

  // OKLab -> LMS (Björn Ottosson exact matrices)
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const rLin = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

  return [linearToSrgbByte(rLin), linearToSrgbByte(gLin), linearToSrgbByte(bLin), clamp01(alpha)];
}

function hslToRgba(hDeg: number, sPct: number, lPct: number, alpha = 1): RgbaColor {
  const h = ((hDeg % 360) + 360) % 360;
  const s = clamp01(sPct / 100);
  const l = clamp01(lPct / 100);
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [clampByte((r + m) * 255), clampByte((g + m) * 255), clampByte((b + m) * 255), clamp01(alpha)];
}

function parseRgbChannel(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.endsWith("%")) {
    const n = Number.parseFloat(trimmed.slice(0, -1));
    return Number.isFinite(n) ? clampByte((n / 100) * 255) : null;
  }
  const n = Number.parseFloat(trimmed);
  return Number.isFinite(n) ? clampByte(n) : null;
}

/**
 * Parse CSS color values (`#hex`, `rgb()`, `rgba()`, `hsl()`, `hsla()`, `oklch()`,
 * `color(srgb ...)`, `transparent`) into normalized `[r, g, b, a]` channels.
 */
export function parseCssColor(input: string | null | undefined): RgbaColor | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === "transparent") return [0, 0, 0, 0];
  if (trimmed === "black") return [0, 0, 0, 1];
  if (trimmed === "white") return [255, 255, 255, 1];

  if (trimmed.startsWith("#")) return parseHexColor(trimmed);

  // rgb(...) / rgba(...)
  const rgbMatch = /^rgba?\(([^)]+)\)$/.exec(trimmed);
  if (rgbMatch) {
    const body = rgbMatch[1].trim();
    let channels: string[];
    let alphaRaw: string | undefined;
    if (body.includes(",")) {
      const parts = body.split(",").map((s) => s.trim());
      if (parts.length !== 3 && parts.length !== 4) return null;
      channels = parts.slice(0, 3);
      alphaRaw = parts[3];
    } else {
      const [left, right] = body.split("/").map((s) => s.trim());
      channels = left.split(/\s+/).filter(Boolean);
      if (channels.length !== 3) return null;
      alphaRaw = right;
    }
    const r = parseRgbChannel(channels[0]);
    const g = parseRgbChannel(channels[1]);
    const b = parseRgbChannel(channels[2]);
    const a = parseAlphaToken(alphaRaw);
    if (r === null || g === null || b === null || a === null) return null;
    return [r, g, b, a];
  }

  // oklch(L C H [/ a])
  const oklchMatch = /^oklch\(([^)]+)\)$/.exec(trimmed);
  if (oklchMatch) {
    const [left, right] = oklchMatch[1].trim().split("/").map((s) => s.trim());
    const parts = left.split(/\s+/).filter(Boolean);
    if (parts.length !== 3) return null;
    const rawL = parts[0];
    const L = rawL.endsWith("%") ? Number.parseFloat(rawL.slice(0, -1)) / 100 : Number.parseFloat(rawL);
    const rawC = parts[1];
    const C = rawC.endsWith("%") ? (Number.parseFloat(rawC.slice(0, -1)) / 100) * 0.4 : Number.parseFloat(rawC);
    const H = parseAngleDegrees(parts[2]);
    const alpha = parseAlphaToken(right);
    if (!Number.isFinite(L) || !Number.isFinite(C) || H === null || alpha === null) return null;
    return oklchToRgba(clamp01(L), Math.max(0, C), H, alpha);
  }

  // hsl(...) / hsla(...)
  const hslMatch = /^hsla?\(([^)]+)\)$/.exec(trimmed);
  if (hslMatch) {
    const body = hslMatch[1].trim();
    let channels: string[];
    let alphaRaw: string | undefined;
    if (body.includes(",")) {
      const parts = body.split(",").map((s) => s.trim());
      if (parts.length !== 3 && parts.length !== 4) return null;
      channels = parts.slice(0, 3);
      alphaRaw = parts[3];
    } else {
      const [left, right] = body.split("/").map((s) => s.trim());
      channels = left.split(/\s+/).filter(Boolean);
      if (channels.length !== 3) return null;
      alphaRaw = right;
    }
    const h = parseAngleDegrees(channels[0]);
    const s = Number.parseFloat(channels[1].replace(/%$/, ""));
    const l = Number.parseFloat(channels[2].replace(/%$/, ""));
    const a = parseAlphaToken(alphaRaw);
    if (h === null || !Number.isFinite(s) || !Number.isFinite(l) || a === null) return null;
    return hslToRgba(h, s, l, a);
  }

  // color(srgb r g b [/ a])
  const srgbMatch = /^color\(\s*srgb\s+([^)]+)\)$/.exec(trimmed);
  if (srgbMatch) {
    const [left, right] = srgbMatch[1].trim().split("/").map((s) => s.trim());
    const parts = left.split(/\s+/).filter(Boolean);
    if (parts.length !== 3) return null;
    const nums = parts.map((token) =>
      token.endsWith("%") ? Number.parseFloat(token.slice(0, -1)) / 100 : Number.parseFloat(token),
    );
    const a = parseAlphaToken(right);
    if (nums.some((n) => !Number.isFinite(n)) || a === null) return null;
    return [clampByte(nums[0] * 255), clampByte(nums[1] * 255), clampByte(nums[2] * 255), a];
  }

  return null;
}

export function contrastRatioCss(fg: string, bg: string): number | null {
  const parsedFg = parseCssColor(fg);
  const parsedBg = parseCssColor(bg);
  if (!parsedFg || !parsedBg) return null;
  return contrastRatioRgba(parsedFg, parsedBg);
}

/**
 * Guarantee WCAG 1.4.11 Non-text Contrast (>= 3:1 by default) for a graphic/accent color `fg`
 * rendered on background `bg`. Preserves hue while finding the minimal lightness adjustment
 * toward white or near-black that satisfies `minContrast`.
 */
export function graphicColorOn(fg: string, bg: string, minContrast = 3): string {
  const parsedBg = parseCssColor(bg);
  const parsedFg = parseCssColor(fg);
  if (!parsedBg || !parsedFg) return fg;

  const opaqueBg: RgbaColor = [parsedBg[0], parsedBg[1], parsedBg[2], 1];
  const resolvedFg: RgbaColor =
    parsedFg[3] < 1 ? compositeRgbaOver(parsedFg, opaqueBg) : [parsedFg[0], parsedFg[1], parsedFg[2], 1];

  if (contrastRatioRgba(resolvedFg, opaqueBg) >= minContrast) {
    return rgbaToHex(resolvedFg);
  }

  const bgLum = relativeLuminanceRgba(opaqueBg);
  const white: RgbaColor = [255, 255, 255, 1];
  const black: RgbaColor = [0, 0, 0, 1];
  const primaryTarget = bgLum < 0.18 ? white : black;
  const secondaryTarget = bgLum < 0.18 ? black : white;

  for (const target of [primaryTarget, secondaryTarget]) {
    if (contrastRatioRgba(target, opaqueBg) < minContrast) continue;
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 16; i++) {
      const mid = (lo + hi) / 2;
      const candidate = mixRgbaColors(resolvedFg, target, mid);
      if (contrastRatioRgba(candidate, opaqueBg) >= minContrast) {
        hi = mid;
      } else {
        lo = mid;
      }
    }
    const solved = mixRgbaColors(resolvedFg, target, hi);
    if (contrastRatioRgba(solved, opaqueBg) >= minContrast) {
      return rgbaToHex(solved);
    }
  }

  return contrastRatioRgba(white, opaqueBg) >= contrastRatioRgba(black, opaqueBg) ? "#ffffff" : "#000000";
}

/** Pick white or dark ink text that clears WCAG AA 4.5:1 on `bg`. */
export function readableTextOn(bg: string): string {
  const parsed = parseCssColor(bg);
  if (!parsed) return "#ffffff";
  const white: RgbaColor = [255, 255, 255, 1];
  const ink: RgbaColor = [15, 17, 23, 1];
  return contrastRatioRgba(white, parsed) >= contrastRatioRgba(ink, parsed) ? "#ffffff" : "#0f1117";
}

function rgbToHueSaturation(rgba: RgbaColor): { hue: number; saturation: number } {
  const r = rgba[0] / 255;
  const g = rgba[1] / 255;
  const b = rgba[2] / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  if (delta < 0.001) return { hue: 0, saturation: 0 };
  const l = (max + min) / 2;
  const saturation = delta / (1 - Math.abs(2 * l - 1));
  let hue = 0;
  if (max === r) hue = 60 * (((g - b) / delta) % 6);
  else if (max === g) hue = 60 * ((b - r) / delta + 2);
  else hue = 60 * ((r - g) / delta + 4);
  return { hue: (hue + 360) % 360, saturation };
}

function circularHueDistance(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

const CHART_CANDIDATE_ANCHORS_DARK: readonly string[] = [
  "#60a5fa", // sky blue (213°)
  "#34d399", // emerald (160°)
  "#fbbf24", // amber (43°)
  "#c084fc", // violet (270°)
  "#f472b6", // rose/pink (330°)
  "#fb923c", // orange (27°)
  "#22d3ee", // cyan (189°)
  "#a3e635", // lime (83°)
];

const CHART_CANDIDATE_ANCHORS_LIGHT: readonly string[] = [
  "#2563eb", // cobalt blue
  "#059669", // emerald
  "#d97706", // amber
  "#7c3aed", // violet
  "#db2777", // rose
  "#ea580c", // orange
  "#0891b2", // cyan
  "#65a30d", // olive/lime
];

/**
 * Derive 6 visually distinct, WCAG 3:1 accessible chart series colors (`--chart-1`..`--chart-6`)
 * anchored on the active theme's accent color and guaranteed readable against `bg`.
 */
export function buildAccessibleChartPalette(
  accent: string,
  bg: string,
  dark: boolean,
): HtmlRenderChartPalette {
  const parsedAccent = parseCssColor(accent);
  const anchors = dark ? CHART_CANDIDATE_ANCHORS_DARK : CHART_CANDIDATE_ANCHORS_LIGHT;
  const chosen: string[] = [];
  const chosenHues: number[] = [];

  if (parsedAccent) {
    const hs = rgbToHueSaturation(parsedAccent);
    // Use the active theme's accent as --chart-1 whenever it has real chromatic hue.
    if (hs.saturation >= 0.18) {
      const safeAccent = graphicColorOn(accent, bg, 3);
      chosen.push(safeAccent);
      const parsedSafe = parseCssColor(safeAccent);
      chosenHues.push(parsedSafe ? rgbToHueSaturation(parsedSafe).hue : hs.hue);
    }
  }

  for (const candidate of anchors) {
    if (chosen.length >= 6) break;
    const safe = graphicColorOn(candidate, bg, 3);
    if (chosen.includes(safe)) continue;
    const parsed = parseCssColor(safe);
    const hue = parsed ? rgbToHueSaturation(parsed).hue : 0;
    const tooClose = chosenHues.some((existing) => circularHueDistance(existing, hue) < 28);
    if (tooClose) continue;
    chosen.push(safe);
    chosenHues.push(hue);
  }

  // Fill any remaining slots without hue distance restriction if anchors collided tightly.
  for (const candidate of anchors) {
    if (chosen.length >= 6) break;
    const safe = graphicColorOn(candidate, bg, 3);
    if (!chosen.includes(safe)) chosen.push(safe);
  }

  while (chosen.length < 6) {
    const fallbackHue = (chosen.length * 60 + 20) % 360;
    const raw = rgbaToHex(hslToRgba(fallbackHue, 70, dark ? 62 : 44, 1));
    chosen.push(graphicColorOn(raw, bg, 3));
  }

  return [chosen[0], chosen[1], chosen[2], chosen[3], chosen[4], chosen[5]];
}

// ---------- Width-breakpoint height resolution & LRU cache ----------

export function clampHtmlRenderHeight(
  height: number,
  maxHeight = HTML_RENDER_MAX_FIT_HEIGHT,
  minHeight = HTML_RENDER_MIN_HEIGHT,
): number {
  const upper = Math.max(minHeight, Math.min(HTML_RENDER_MAX_FIT_HEIGHT, Math.round(maxHeight)));
  if (!Number.isFinite(height) || height <= 0) {
    return Math.min(upper, Math.max(minHeight, HTML_RENDER_DEFAULT_HEIGHT));
  }
  return Math.min(upper, Math.max(minHeight, Math.ceil(height)));
}

/**
 * Resolve the expected rendered height for `containerWidth` from T3 Code's width-breakpoint array
 * (e.g. `[[320, 920], [640, 620], [1144, 480]]`) via piecewise linear interpolation, clamped to
 * `[HTML_RENDER_MIN_HEIGHT, maxHeight]`.
 */
export function resolveBreakpointHeight(
  heights: ReadonlyArray<WidthHeightBreakpoint> | undefined,
  containerWidth: number,
  fallbackHeight = HTML_RENDER_DEFAULT_HEIGHT,
  maxHeight = HTML_RENDER_MAX_FIT_HEIGHT,
): number {
  const valid = (heights ?? [])
    .filter(
      (pair): pair is WidthHeightBreakpoint =>
        Array.isArray(pair) &&
        pair.length >= 2 &&
        typeof pair[0] === "number" &&
        typeof pair[1] === "number" &&
        Number.isFinite(pair[0]) &&
        Number.isFinite(pair[1]) &&
        pair[0] > 0 &&
        pair[1] > 0,
    )
    .map(([w, h]): WidthHeightBreakpoint => [w, h])
    .sort((a, b) => a[0] - b[0]);

  if (valid.length === 0) {
    return clampHtmlRenderHeight(fallbackHeight, maxHeight);
  }

  // Deduplicate identical widths (latest wins for deterministic sorting).
  const points: WidthHeightBreakpoint[] = [];
  for (const pt of valid) {
    const prev = points[points.length - 1];
    if (prev && prev[0] === pt[0]) points[points.length - 1] = pt;
    else points.push(pt);
  }

  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return clampHtmlRenderHeight(
      Number.isFinite(fallbackHeight) && fallbackHeight > 0 ? fallbackHeight : points[points.length - 1][1],
      maxHeight,
    );
  }

  if (containerWidth <= points[0][0]) {
    return clampHtmlRenderHeight(points[0][1], maxHeight);
  }
  const last = points[points.length - 1];
  if (containerWidth >= last[0]) {
    return clampHtmlRenderHeight(last[1], maxHeight);
  }

  for (let i = 0; i < points.length - 1; i++) {
    const [w0, h0] = points[i];
    const [w1, h1] = points[i + 1];
    if (containerWidth === w0) return clampHtmlRenderHeight(h0, maxHeight);
    if (containerWidth === w1) return clampHtmlRenderHeight(h1, maxHeight);
    if (containerWidth > w0 && containerWidth < w1) {
      const ratio = (containerWidth - w0) / (w1 - w0);
      const interpolated = h0 + (h1 - h0) * ratio;
      return clampHtmlRenderHeight(interpolated, maxHeight);
    }
  }

  return clampHtmlRenderHeight(fallbackHeight, maxHeight);
}

/** Build a stable width-bucketed cache key so 1–3px scrollbar jitters reuse measured heights. */
export function heightCacheKey(
  artifactKey: string,
  containerWidth: number,
  bucketPx = HTML_RENDER_WIDTH_BUCKET_PX,
): string {
  const safeBucket = Math.max(1, Math.round(bucketPx));
  const width =
    Number.isFinite(containerWidth) && containerWidth > 0
      ? Math.max(safeBucket, Math.round(containerWidth / safeBucket) * safeBucket)
      : 0;
  return `${artifactKey}@${width}`;
}

/** Fixed-capacity Least Recently Used (LRU) cache for measured `html_render` heights. */
export class LruHeightCache {
  readonly capacity: number;
  private readonly entries = new Map<string, number>();

  constructor(capacity = HTML_RENDER_HEIGHT_CACHE_MAX) {
    this.capacity = Math.max(1, Math.floor(capacity));
  }

  get size(): number {
    return this.entries.size;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  get(key: string): number | undefined {
    const value = this.entries.get(key);
    if (value === undefined) return undefined;
    // Refresh recency (move to MRU tail).
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(key: string, height: number, maxHeight = HTML_RENDER_MAX_FIT_HEIGHT): number | undefined {
    if (!key || !Number.isFinite(height) || height <= 0) return undefined;
    const clamped = clampHtmlRenderHeight(height, maxHeight);
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    this.entries.set(key, clamped);
    while (this.entries.size > this.capacity) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
    return clamped;
  }

  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  keys(): string[] {
    return [...this.entries.keys()];
  }
}

/** Shared 200-entry LRU cache of measured iframe content heights across remounts & resizes. */
export const measuredContentHeights = new LruHeightCache(HTML_RENDER_HEIGHT_CACHE_MAX);

export function resolveInitialRenderHeight(options: {
  cacheKey: string;
  containerWidth: number;
  heights?: ReadonlyArray<WidthHeightBreakpoint>;
  fallbackHeight?: number;
  maxHeight?: number;
  cache?: LruHeightCache;
}): number {
  const {
    cacheKey,
    containerWidth,
    heights,
    fallbackHeight = HTML_RENDER_DEFAULT_HEIGHT,
    maxHeight = HTML_RENDER_MAX_FIT_HEIGHT,
    cache = measuredContentHeights,
  } = options;
  const cached = cache.get(heightCacheKey(cacheKey, containerWidth));
  if (cached !== undefined) {
    return clampHtmlRenderHeight(cached, maxHeight);
  }
  return resolveBreakpointHeight(heights, containerWidth, fallbackHeight, maxHeight);
}

// ---------- Zoom reflow math ----------

export function clampHtmlRenderZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  const clamped = Math.min(HTML_RENDER_ZOOM_MAX, Math.max(HTML_RENDER_ZOOM_MIN, zoom));
  return Math.round(clamped * 100) / 100;
}

export function stepHtmlRenderZoom(currentZoom: number, deltaSteps: number): number {
  const next = currentZoom + deltaSteps * HTML_RENDER_ZOOM_STEP;
  return clampHtmlRenderZoom(Math.round(next * 100) / 100);
}

/**
 * Compute the reflowed inner layout width for zoomed dialog viewing (`width / zoom`),
 * matching T3 Code's `HtmlRenderDialog` so zooming reflows responsive layouts cleanly.
 */
export function computeZoomedLayoutWidth(containerWidth: number, zoom: number): number {
  const safeZoom = clampHtmlRenderZoom(zoom);
  const safeWidth = Number.isFinite(containerWidth) && containerWidth > 0 ? containerWidth : HTML_RENDER_DIALOG_MAX_WIDTH;
  return Math.round((safeWidth / safeZoom) * 100) / 100;
}

// ---------- Theme CSS, bridge script, CSP & standalone HTML ----------

function sanitizeCssValue(value: string): string {
  return value.replace(/<\/style/gi, "<\\/style").replace(/[;{}\r\n\0]/g, "");
}

export function buildThemeCss(theme: HtmlRenderThemeTokens, options?: { opaqueBackground?: boolean }): string {
  const declarations = [
    `color-scheme:${theme.colorScheme}`,
    ...Object.entries(theme.cssVariables).map(([key, value]) => `${key}:${sanitizeCssValue(value)}`),
  ];
  const bgRule = options?.opaqueBackground
    ? `html,body{background:${sanitizeCssValue(theme.background)}!important;color:var(--foreground)}`
    : `html,body{background:transparent!important;color:var(--foreground)}`;
  return `:root{${declarations.join(";")}}${bgRule}html{height:auto}body{margin:0;height:auto;font-family:var(--font-sans);-webkit-font-smoothing:antialiased}`;
}

export function buildHtmlPreviewThemeFromTokens(theme: HtmlRenderThemeTokens): HtmlPreviewThemePayload {
  return {
    mode: theme.colorScheme,
    colorScheme: theme.colorScheme,
    palette: theme.palette,
    themeId: theme.themeId,
    background: theme.background,
    surface: theme.surface,
    foreground: theme.foreground,
    mutedForeground: theme.mutedForeground,
    border: theme.border,
    accent: theme.accent,
    accentForeground: theme.accentForeground,
    charts: theme.charts,
    fontSans: theme.fontSans,
    fontMono: theme.fontMono,
    cssVariables: theme.cssVariables,
    css: buildThemeCss(theme),
  };
}

export function buildThemeMessage(
  theme: HtmlRenderThemeTokens,
  options?: { forwardCommandPaletteShortcut?: boolean },
): HtmlRenderThemeMessage {
  const payload = buildHtmlPreviewThemeFromTokens(theme);
  return {
    type: HTML_RENDER_THEME_MESSAGE_TYPE,
    colorScheme: theme.colorScheme,
    css: payload.css,
    variables: theme.cssVariables,
    theme: payload,
    ...(typeof options?.forwardCommandPaletteShortcut === "boolean"
      ? { forwardCommandPaletteShortcut: options.forwardCommandPaletteShortcut }
      : {}),
  };
}

function escapeInlineScript(value: string): string {
  return JSON.stringify(value).replace(/<\//g, "<\\/");
}

function buildBridgeScript(instanceId: string, forwardCommandPaletteShortcut = true): string {
  const idLiteral = escapeInlineScript(instanceId);
  const themeType = escapeInlineScript(HTML_RENDER_THEME_MESSAGE_TYPE);
  const resizeType = escapeInlineScript(HTML_RENDER_RESIZE_MESSAGE_TYPE);
  const shortcutType = escapeInlineScript(HTML_RENDER_SHORTCUT_MESSAGE_TYPE);
  const readyType = escapeInlineScript(HTML_RENDER_READY_MESSAGE_TYPE);
  const maxHeight = String(HTML_RENDER_MAX_FIT_HEIGHT);
  const fwdKInit = forwardCommandPaletteShortcut ? "true" : "false";

  return `<script data-t3-html-render-bridge>(()=>{const ID=${idLiteral};let fwdK=${fwdKInit};let lastH=0;let raf=0;const measure=()=>{const b=document.body;const d=document.documentElement;const h=Math.ceil(Math.max(b?b.scrollHeight:0,b?b.offsetHeight:0,d?d.scrollHeight:0));return Math.min(${maxHeight},Math.max(0,h));};const postHeight=()=>{if(raf)return;raf=requestAnimationFrame(()=>{raf=0;const h=measure();if(h>0&&h!==lastH){lastH=h;parent.postMessage({type:${resizeType},instanceId:ID,height:h,botPageHeight:h},"*");}});};addEventListener("message",(e)=>{const d=e.data;if(!d||typeof d!=="object"||d.type!==${themeType})return;if(typeof d.forwardCommandPaletteShortcut==="boolean"){fwdK=d.forwardCommandPaletteShortcut;}let tag=document.getElementById("t3-theme");if(!tag){tag=document.createElement("style");tag.id="t3-theme";(document.head||document.documentElement).appendChild(tag);}if(typeof d.css==="string"){tag.textContent=d.css;}if(d.colorScheme==="dark"||d.colorScheme==="light"){document.documentElement.style.colorScheme=d.colorScheme;}try{window.dispatchEvent(new CustomEvent("t3-theme-change",{detail:{colorScheme:d.colorScheme,variables:d.variables||null,theme:d.theme||null}}));}catch{}});addEventListener("keydown",(e)=>{if(e.key==="Escape"&&!e.defaultPrevented){parent.postMessage({type:${shortcutType},instanceId:ID,key:"Escape",metaKey:false,ctrlKey:false,shiftKey:false,altKey:false},"*");return;}if(fwdK&&(e.metaKey||e.ctrlKey)&&!e.altKey&&!e.shiftKey&&String(e.key).toLowerCase()==="k"){e.preventDefault();parent.postMessage({type:${shortcutType},instanceId:ID,key:"k",metaKey:!!e.metaKey,ctrlKey:!!e.ctrlKey,shiftKey:!!e.shiftKey,altKey:!!e.altKey},"*");}},true);if(typeof ResizeObserver==="function"){const ro=new ResizeObserver(postHeight);if(document.documentElement)ro.observe(document.documentElement);if(document.body)ro.observe(document.body);}if(typeof MutationObserver==="function"&&document.body){new MutationObserver(postHeight).observe(document.body,{childList:true,subtree:true,attributes:true});}addEventListener("load",postHeight);parent.postMessage({type:${readyType},instanceId:ID},"*");postHeight();})();</script>`;
}

/**
 * Wrap raw `html_render` HTML with a strict CSP `<meta>` tag, Threebot's live active theme
 * `<style id="t3-theme">`, and the lightweight postMessage bridge (live theme updates without
 * `srcDoc` reload, ResizeObserver height reporting, and Escape / Cmd+K shortcut forwarding).
 */
export function buildHtmlRenderSrcDoc(
  html: string,
  theme: HtmlRenderThemeTokens,
  options?: { instanceId?: string; opaqueBackground?: boolean; forwardCommandPaletteShortcut?: boolean },
): string {
  const instanceId = options?.instanceId ?? "html-render";
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${HTML_RENDER_CSP}">`;
  const styleTag = `<style id="t3-theme">${buildThemeCss(theme, { opaqueBackground: options?.opaqueBackground })}</style>`;
  const bridge = buildBridgeScript(instanceId, options?.forwardCommandPaletteShortcut ?? true);

  // Strip any untrusted <base> or duplicate CSP tags before injecting our authoritative CSP.
  let out = html
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, "")
    .replace(/<base\b[^>]*>/gi, "")
    .replace(/<script\b[^>]*data-t3-html-render-bridge[^>]*>[\s\S]*?<\/script>/gi, "");

  const hasThemeTag = /<style\b[^>]*id\s*=\s*["']t3-theme["'][^>]*>[\s\S]*?<\/style>/i.test(out);
  if (hasThemeTag) {
    out = out.replace(/<style\b[^>]*id\s*=\s*["']t3-theme["'][^>]*>[\s\S]*?<\/style>/i, styleTag);
  }

  const headInject = hasThemeTag ? cspMeta : `${cspMeta}${styleTag}`;
  out = injectBotPageHead(out, headInject);

  const closeBody = out.toLowerCase().lastIndexOf("</body>");
  if (closeBody >= 0) {
    out = out.slice(0, closeBody) + bridge + out.slice(closeBody);
  } else {
    out += bridge;
  }
  return out;
}

/**
 * Produce a clean, sanitized, self-contained standalone `.html` file for download:
 * keeps interactive inline scripts inside a strict CSP, embeds the active Threebot theme
 * with an opaque background, and strips internal Threebot bridge scripts / `<base>` tags.
 */
export function buildStandaloneDownloadHtml(
  html: string,
  theme: HtmlRenderThemeTokens,
  title = "Visual",
): string {
  const safeTitle = title.replace(/[<>&"]/g, (ch) =>
    ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch === "&" ? "&amp;" : "&quot;",
  );
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${HTML_RENDER_CSP}">`;
  const charsetMeta = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`;
  const titleTag = `<title>${safeTitle}</title>`;
  const styleTag = `<style id="t3-theme">${buildThemeCss(theme, { opaqueBackground: true })}</style>`;

  let out = html
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, "")
    .replace(/<base\b[^>]*>/gi, "")
    .replace(/<script\b[^>]*data-t3-html-render-bridge[^>]*>[\s\S]*?<\/script>/gi, "");

  const hasTitle = /<title\b[^>]*>[\s\S]*?<\/title>/i.test(out);
  const hasThemeTag = /<style\b[^>]*id\s*=\s*["']t3-theme["'][^>]*>[\s\S]*?<\/style>/i.test(out);
  if (hasThemeTag) {
    out = out.replace(/<style\b[^>]*id\s*=\s*["']t3-theme["'][^>]*>[\s\S]*?<\/style>/i, styleTag);
  }

  const headInject = `${charsetMeta}${cspMeta}${hasTitle ? "" : titleTag}${hasThemeTag ? "" : styleTag}`;
  return injectBotPageHead(out, headInject);
}

/** Validate and parse a `postMessage` event sent by an `html_render` iframe. */
export function parseHtmlRenderMessage(
  event: Pick<MessageEvent<unknown>, "source" | "data">,
  expectedSource: Window | null | undefined,
  expectedInstanceId?: string,
): HtmlRenderInboundMessage | null {
  if (!expectedSource || event.source !== expectedSource) return null;
  const data = event.data;
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  const instanceId = typeof record.instanceId === "string" ? record.instanceId : undefined;
  if (expectedInstanceId && instanceId && instanceId !== expectedInstanceId) return null;

  if (record.type === HTML_RENDER_READY_MESSAGE_TYPE) {
    return { kind: "ready", instanceId };
  }

  if (record.type === HTML_RENDER_SHORTCUT_MESSAGE_TYPE) {
    const key = record.key === "Escape" ? "Escape" : record.key === "k" ? "k" : null;
    if (!key) return null;
    return {
      kind: "shortcut",
      key,
      metaKey: Boolean(record.metaKey),
      ctrlKey: Boolean(record.ctrlKey),
      shiftKey: Boolean(record.shiftKey),
      altKey: Boolean(record.altKey),
      instanceId,
    };
  }

  if (record.type === HTML_RENDER_RESIZE_MESSAGE_TYPE && typeof record.height === "number") {
    if (!Number.isFinite(record.height) || record.height <= 0) return null;
    return { kind: "resize", height: record.height, instanceId };
  }

  // Legacy Threebot `botPageHeight` protocol compatibility.
  if (typeof record.botPageHeight === "number" && Number.isFinite(record.botPageHeight) && record.botPageHeight > 0) {
    return { kind: "resize", height: record.botPageHeight, instanceId };
  }

  return null;
}

export function safeDownloadFilename(title: string, ext: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  const cleanExt = ext.replace(/^\.+/, "");
  return `${slug || "visual"}.${cleanExt}`;
}

/**
 * Render an `html_render` page to a high-DPI PNG `Blob` via a sanitized SVG `<foreignObject>`
 * snapshot with active theme tokens embedded. Falls back cleanly if canvas export is unavailable.
 */
export async function renderHtmlToPngBlob(
  html: string,
  theme: HtmlRenderThemeTokens,
  options: { width?: number; height?: number; scale?: number; title?: string } = {},
): Promise<Blob> {
  if (typeof document === "undefined") {
    throw new Error("PNG export requires a browser document.");
  }
  const width = Math.max(320, Math.min(2048, Math.round(options.width ?? 960)));
  const height = Math.max(200, Math.min(4096, Math.round(options.height ?? 640)));
  const maxScale = 4096 / Math.max(width, height);
  const scale = Math.max(1, Math.min(options.scale ?? 2, maxScale));

  const { default: DOMPurify } = await import("dompurify");
  const parsedDoc = new DOMParser().parseFromString(html, "text/html");
  const inlineStyles = Array.from(parsedDoc.querySelectorAll("style"))
    .map((el) => el.textContent ?? "")
    .join("\n")
    .replace(/@import\b[^;]*;?/gi, "")
    .replace(/url\s*\(\s*["']?(?:https?:|\/\/)/gi, "none(");
  const cleanBody = DOMPurify.sanitize(parsedDoc.body?.innerHTML || html, {
    RETURN_TRUSTED_TYPE: false,
    FORBID_TAGS: ["script", "iframe", "object", "embed", "base", "meta", "link"],
  });

  // Re-serialize sanitized HTML inside an inert document (no browsing context -> never triggers
  // detached <img>/media fetches on the live app document), and drop non-data/blob external URIs.
  const inertDoc = document.implementation.createHTMLDocument("");
  const container = inertDoc.createElement("div");
  container.innerHTML = cleanBody;
  const isSafeLocalUri = (value: string) => /^(?:data:|blob:|#)/i.test(value.trim());
  for (const el of container.querySelectorAll("*")) {
    for (const attr of ["src", "poster", "href", "xlink:href"]) {
      const value = el.getAttribute(attr);
      if (value !== null && !isSafeLocalUri(value)) {
        el.removeAttribute(attr);
      }
    }
    const srcset = el.getAttribute("srcset");
    if (srcset !== null) {
      const kept = srcset
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry && isSafeLocalUri(entry.split(/\s+/)[0] ?? ""));
      if (kept.length > 0) el.setAttribute("srcset", kept.join(", "));
      else el.removeAttribute("srcset");
    }
    const inlineStyle = el.getAttribute("style");
    if (inlineStyle && /url\s*\(/i.test(inlineStyle)) {
      el.setAttribute("style", inlineStyle.replace(/url\s*\(\s*["']?(?!data:|blob:)[^)]*\)/gi, "none"));
    }
  }
  const xhtmlBody = new XMLSerializer().serializeToString(container);
  const themeCss = buildThemeCss(theme, { opaqueBackground: true });

  const svgMarkup = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="100%" height="100%" fill="${theme.background}" />`,
    `<foreignObject x="0" y="0" width="${width}" height="${height}">`,
    `<div xmlns="http://www.w3.org/1999/xhtml" style="width:${width}px;min-height:${height}px;box-sizing:border-box;background:${theme.background};color:${theme.foreground};font-family:${theme.fontSans.replace(/"/g, "'")};overflow:hidden;">`,
    `<style>${themeCss}\n${inlineStyles}</style>`,
    xhtmlBody,
    `</div>`,
    `</foreignObject>`,
    `</svg>`,
  ].join("");

  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D context unavailable.");
  ctx.scale(scale, scale);
  ctx.fillStyle = theme.background;
  ctx.fillRect(0, 0, width, height);

  let svgUrl: string | null = null;
  try {
    svgUrl = URL.createObjectURL(new Blob([svgMarkup], { type: "image/svg+xml;charset=utf-8" }));
    const img = document.createElement("img");
    img.src = svgUrl;
    await img.decode();
    ctx.drawImage(img, 0, 0, width, height);
  } catch {
    // Fallback: paint a crisp titled card if SVG foreignObject decode isn't supported in this runtime.
    ctx.fillStyle = theme.surface;
    ctx.fillRect(24, 24, width - 48, height - 48);
    ctx.strokeStyle = theme.border;
    ctx.lineWidth = 1;
    ctx.strokeRect(24.5, 24.5, width - 49, height - 49);
    ctx.fillStyle = theme.foreground;
    ctx.font = `600 18px ${theme.fontSans}`;
    ctx.fillText(options.title?.trim() || "Visual", 44, 64);
    const plainText = (parsedDoc.body?.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 400);
    if (plainText) {
      ctx.fillStyle = theme.mutedForeground;
      ctx.font = `14px ${theme.fontSans}`;
      ctx.fillText(plainText.slice(0, 96), 44, 98);
    }
  } finally {
    if (svgUrl) URL.revokeObjectURL(svgUrl);
  }

  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("Could not encode PNG."))),
      "image/png",
    );
  });
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.hidden = true;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
