export type Rgba = readonly [r: number, g: number, b: number, a: number];

/** Parse `#rgb`, `#rgba`, `#rrggbb`, or `#rrggbbaa` into normalized RGBA channels. */
export function parseHexColor(value: unknown): Rgba | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith("#")) return null;
  const hex = trimmed.slice(1);
  if (!/^[0-9a-f]+$/i.test(hex)) return null;
  if (hex.length === 3 || hex.length === 4) {
    const r = Number.parseInt(hex[0] + hex[0], 16);
    const g = Number.parseInt(hex[1] + hex[1], 16);
    const b = Number.parseInt(hex[2] + hex[2], 16);
    const a = hex.length === 4 ? Number.parseInt(hex[3] + hex[3], 16) / 255 : 1;
    return [r, g, b, a];
  }
  if (hex.length === 6 || hex.length === 8) {
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    const a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1;
    return [r, g, b, a];
  }
  return null;
}

export function clampByte(n: number): number {
  return Math.round(Math.max(0, Math.min(255, n)));
}

export function formatHex(rgba: Rgba, includeAlpha = false): string {
  const r = clampByte(rgba[0]).toString(16).padStart(2, "0");
  const g = clampByte(rgba[1]).toString(16).padStart(2, "0");
  const b = clampByte(rgba[2]).toString(16).padStart(2, "0");
  if (!includeAlpha && rgba[3] >= 0.996) return `#${r}${g}${b}`;
  const a = clampByte(rgba[3] * 255).toString(16).padStart(2, "0");
  return `#${r}${g}${b}${a}`;
}

/** Alpha-composite `fg` over opaque `bg`. */
export function compositeOver(fg: Rgba, bg: Rgba): Rgba {
  const a = Math.max(0, Math.min(1, fg[3]));
  return [
    fg[0] * a + bg[0] * (1 - a),
    fg[1] * a + bg[1] * (1 - a),
    fg[2] * a + bg[2] * (1 - a),
    1,
  ];
}

export function mixRgba(a: Rgba, b: Rgba, t: number): Rgba {
  const ratio = Math.max(0, Math.min(1, t));
  return [
    a[0] + (b[0] - a[0]) * ratio,
    a[1] + (b[1] - a[1]) * ratio,
    a[2] + (b[2] - a[2]) * ratio,
    a[3] + (b[3] - a[3]) * ratio,
  ];
}

export function withAlpha(color: Rgba, alpha: number): Rgba {
  return [color[0], color[1], color[2], Math.max(0, Math.min(1, alpha))];
}

function channelLuminance(c: number): number {
  const s = clampByte(c) / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(color: Rgba): number {
  return 0.2126 * channelLuminance(color[0]) + 0.7152 * channelLuminance(color[1]) + 0.0722 * channelLuminance(color[2]);
}

export function contrastRatio(fg: Rgba, bg: Rgba): number {
  const opaqueBg: Rgba = [bg[0], bg[1], bg[2], 1];
  const resolvedFg = fg[3] < 1 ? compositeOver(fg, opaqueBg) : fg;
  const l1 = relativeLuminance(resolvedFg);
  const l2 = relativeLuminance(opaqueBg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}
