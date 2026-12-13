import type { CSSProperties } from "react";
import type {
  BrandColor,
  BrandKitResponse,
} from "@/lib/api";

// ---------------------------------------------------------------------------
// Safe SVG rendering + downloads
// ---------------------------------------------------------------------------

/**
 * Convert an SVG string into a sandboxed data-URL suitable for an <img src>.
 * Uses base64 with a Unicode-safe pre-encode so non-ASCII attribute characters
 * (rare in our XML-validated marks) survive `btoa`'s Latin1 requirement. The
 * resulting URL renders as a static image — scripts inside the SVG cannot run.
 */
export function svgToDataUrl(svg: string): string {
  // btoa only accepts Latin1; encode UTF-8 bytes as Latin1 chars first.
  // `unescape` is deprecated but is the standard idiom and ships in every
  // browser engine; the alternative is a manual TextEncoder loop.
  const latin1 = unescape(encodeURIComponent(svg));
  return `data:image/svg+xml;base64,${btoa(latin1)}`;
}

/** Trigger a client-side file download for a text payload. Best-effort. */
export function downloadText(
  filename: string,
  content: string,
  mime = "text/plain;charset=utf-8",
): void {
  if (typeof window === "undefined") return;
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // Give the download a tick to start before releasing the object URL.
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** Sanitize a brand/display name into a filesystem-safe slug for downloads. */
export function slugifyName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "brand";
}

// ---------------------------------------------------------------------------
// Palette / typography helpers
// ---------------------------------------------------------------------------

/**
 * Sanitize a model-authored font family name for a Google Fonts css2 URL.
 *
 * Drops every char that is not A-Z / a-z / 0-9 / space, then collapses runs of
 * whitespace into single `+` separators (the css2 endpoint uses `+` for
 * spaces). Returns "" when nothing usable remains — the caller skips the link
 * in that case (the specimen falls back to the app's default font).
 *
 * Examples:
 *   "Inter"              -> "Inter"
 *   "Plus Jakarta Sans"  -> "Plus+Jakarta+Sans"
 *   "IBM Plex Mono"      -> "IBM+Plex+Mono"
 *   "Source Serif 4"     -> "Source+Serif+4"
 *   "" / "@#$"           -> ""
 */
export function sanitizeGoogleFontFamily(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9 ]/g, "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  return cleaned.split(" ").join("+");
}

/**
 * Find the palette color for a role, with a safe fallback so mockups ALWAYS
 * render even when the kit omits a slot (it never should — schema requires all
 * five — but the fallback means a contract change can never break the UI).
 */
export function paletteRole(
  palette: readonly BrandColor[],
  role: BrandColor["role"],
  fallback: string,
): string {
  return palette.find((c) => c.role === role)?.hex ?? fallback;
}

/**
 * Derive the { primary, accent? } refine palette from a derived brand kit. The
 * refine route applies these as Recraft controls.colors. Returns undefined when
 * no kit is available yet (the refine then runs monochrome, per the binding).
 */
export function refinePaletteFromKit(
  kit: BrandKitResponse["kit"] | undefined,
): { primary: string; accent?: string } | undefined {
  if (!kit || kit.palette.length === 0) return undefined;
  const primary = kit.palette.find((c) => c.role === "primary") ?? kit.palette[0];
  const accent = kit.palette.find((c) => c.role === "accent");
  if (!primary) return undefined;
  return {
    primary: primary.hex,
    ...(accent ? { accent: accent.hex } : {}),
  };
}

// ---------------------------------------------------------------------------
// Color math (preview mockups + voice-in-use card)
// ---------------------------------------------------------------------------

/**
 * Decide readable text color (dark ink or white) for a given hex ground.
 * Uses a luminance approximation; the threshold favors white text only on
 * genuinely dark grounds, so palette grounds are conservative.
 */
export function contrastTextOn(hex: string): string {
  const c = parseHex(hex);
  if (!c) return "#ffffff";
  // Perceived luminance (Rec. 709 weights) — values are 0..255.
  const lum = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
  return lum < 140 ? "#ffffff" : "#18201d";
}

/** WCAG 2.x contrast ratio for two #rrggbb colors (1–21). */
export function contrastRatio(first: string, second: string): number {
  const luminance = (hex: string): number | null => {
    const c = parseHex(hex);
    if (!c) return null;
    const channel = (value: number) => {
      const s = value / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
  };
  const a = luminance(first);
  const b = luminance(second);
  if (a === null || b === null) return 1;
  const lighter = Math.max(a, b);
  const darker = Math.min(a, b);
  return (lighter + 0.05) / (darker + 0.05);
}

/** True when the hex ground is light enough that dark ink reads on it. */
export function isLightHex(hex: string): boolean {
  const c = parseHex(hex);
  if (!c) return true;
  const lum = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
  return lum >= 140;
}

/** Parse #rrggbb / #rgb to {r,g,b} (0..255). Returns null on malformed input. */
export function parseHex(raw: string): { r: number; g: number; b: number } | null {
  const m = /^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(raw.trim());
  if (!m) return null;
  let h = m[1]!.toLowerCase();
  if (h.length === 3) {
    h = h
      .split("")
      .map((x) => x + x)
      .join("");
  }
  return {
    r: parseInt(h.slice(0, 2), 16),
    g: parseInt(h.slice(2, 4), 16),
    b: parseInt(h.slice(4, 6), 16),
  };
}

/** Truncate a string to `max` chars on a word boundary, with an ellipsis. */
export function truncate(s: string, max: number): string {
  const t = s.trim();
  if (t.length <= max) return t;
  const slice = t.slice(0, max - 1);
  const cut = slice.lastIndexOf(" ");
  return `${(cut > 0 ? slice.slice(0, cut) : slice).trim()}…`;
}

/** Convenience: build a CSS custom-property style object from a record. */
export function cssVars(vars: Record<string, string>): CSSProperties {
  return vars as CSSProperties;
}
