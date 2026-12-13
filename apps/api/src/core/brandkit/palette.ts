import type { BrandColor } from "@domain-idea-agent/schemas";

/** Deterministic color utility for the brand-kit accessibility floor. */
type Rgb = { r: number; g: number; b: number };

function rgb(hex: string): Rgb {
  return {
    r: parseInt(hex.slice(1, 3), 16),
    g: parseInt(hex.slice(3, 5), 16),
    b: parseInt(hex.slice(5, 7), 16),
  };
}

function hex({ r, g, b }: Rgb): string {
  const channel = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${channel(r)}${channel(g)}${channel(b)}`;
}

function luminance(color: string): number {
  const c = rgb(color);
  const convert = (value: number) => {
    const s = value / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * convert(c.r) + 0.7152 * convert(c.g) + 0.0722 * convert(c.b);
}

export function brandContrastRatio(first: string, second: string): number {
  const a = luminance(first);
  const b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function darken(color: string): string {
  const c = rgb(color);
  return hex({ r: c.r * 0.9, g: c.g * 0.9, b: c.b * 0.9 });
}

function lighten(color: string): string {
  const c = rgb(color);
  const move = (value: number) => value + (255 - value) * 0.12;
  return hex({ r: move(c.r), g: move(c.g), b: move(c.b) });
}

function ensureDarkContrast(color: string, backgrounds: string[], target: number): string {
  let current = color;
  for (let i = 0; i < 24; i++) {
    if (backgrounds.every((bg) => brandContrastRatio(current, bg) >= target)) return current;
    current = darken(current);
  }
  return "#000000";
}

function ensureLightSurface(color: string, bg: string): string {
  let current = color;
  for (let i = 0; i < 24; i++) {
    if (luminance(current) > luminance(bg) && brandContrastRatio(current, bg) > 1.03) return current;
    current = lighten(current);
  }
  return "#ffffff";
}

function ensureLightBackground(color: string): string {
  let current = color;
  // Keep the presentation canvas light enough for the dark-ink identity model.
  for (let i = 0; i < 24 && luminance(current) < 0.78; i++) current = lighten(current);
  return current;
}

/**
 * Preserve the model's hues while enforcing the usable-identity contract:
 * light bg/surface, a visibly raised surface, 7:1 primary ink, 4.5:1 muted
 * text, and 3:1 accent graphics. Only out-of-spec colors are adjusted.
 */
export function normalizeBrandPalette(palette: BrandColor[]): BrandColor[] {
  const normalized = palette.map((color) => ({ ...color, hex: color.hex.toLowerCase() }));
  const byRole = new Map(normalized.map((color) => [color.role, color.hex]));
  const originalBg = byRole.get("bg");
  const originalSurface = byRole.get("surface");
  if (!originalBg || !originalSurface) return normalized;

  const bg = ensureLightBackground(originalBg);
  const surface = ensureLightSurface(originalSurface, bg);
  byRole.set("bg", bg);
  byRole.set("surface", surface);

  const primary = byRole.get("primary");
  if (primary) byRole.set("primary", ensureDarkContrast(primary, [bg, surface], 7));
  const muted = byRole.get("muted");
  if (muted) byRole.set("muted", ensureDarkContrast(muted, [bg, surface], 4.5));
  const accent = byRole.get("accent");
  if (accent) byRole.set("accent", ensureDarkContrast(accent, [bg, surface], 3));

  return normalized.map((color) => ({ ...color, hex: byRole.get(color.role) ?? color.hex }));
}
