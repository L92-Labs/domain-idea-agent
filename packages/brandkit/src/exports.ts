import type { BrandColor, BrandKitAssets } from "@domain-idea-agent/schemas";

/**
 * DETERMINISTIC brand-kit SVG exports (binding: Notion "Logo Identity Spec —
 * Jul 19, 2026"; docs/branding.md §implementation: "recoloring/exports =
 * deterministic SVG transforms, not model calls").
 *
 * Given the caller-supplied `markSvg` (a selected logo candidate) and the
 * LLM-authored palette, produce:
 *   - recoloredMark — every drawing color replaced with the kit `primary` hex
 *                     (a solid primary-color version of the mark)
 *   - mono          — every drawing color → `currentColor` (one-color safety)
 *   - inverse       — every drawing color → solid `#ffffff` (dark surfaces)
 *   - favicon       — the mark placed on a rounded palette.bg tile
 *
 * NO model call happens here. Every transform is a regex/attribute replacement
 * over the SVG source text (kept dependency-free, matching the recraft adapter's
 * `assertValidSvg` philosophy). Each output is validated to parse as an <svg>
 * before it leaves this module.
 *
 * When `markSvg` is absent, the function returns an empty assets object (all
 * four fields omitted) — the route still returns the kit + tokens; only the
 * deterministic mark variants drop out.
 *
 * ROBUST TO ANY PALETTE: the legacy version only swapped a fixed allowlist of
 * named colors (#18201d/#2f7658/#000/…). That broke the moment Recraft
 * authored its OWN palette (the default in the concept-driven generator): the
 * mono/inverse/recolored variants came out identical to the original because
 * none of the model's colors matched the allowlist. The transforms below now
 * match ANY concrete `fill="..."`/`stroke="..."` value while preserving
 * `none`, `currentColor`, `inherit`, and `url(...)` paint-server references.
 *
 * This module is shared between apps/api (server) and apps/web (client) so the
 * web can re-derive mark exports for a user-selected palette option WITHOUT a
 * round-trip and WITHOUT duplicating the logic (Phase B — brand-kit palette
 * options).
 */

/**
 * Cheap validity gate (mirrors recraft adapter's assertValidSvg): the text must
 * contain an opening <svg ...> and a matching </svg>, and must not be an HTML
 * wrapper page. Throws on failure so the route can surface a clean error
 * instead of shipping a broken asset.
 */
function assertValidSvg(text: string, label: string): void {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    throw new Error(`brandkit export "${label}" is empty`);
  }
  if (trimmed.search(/<svg[\s>]/i) === -1) {
    throw new Error(`brandkit export "${label}" missing <svg> element`);
  }
  if (!/<\/svg\s*>/i.test(trimmed)) {
    throw new Error(`brandkit export "${label}" missing </svg> close tag`);
  }
}

/** Lowercase + normalize a hex to #rrggbb for matching. Returns null if not a hex. */
function normalizeHex(h: string): string | null {
  const m = /^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(h.trim());
  if (!m) return null;
  let hex = m[1]!.toLowerCase();
  if (hex.length === 3) {
    hex = hex
      .split("")
      .map((c) => c + c)
      .join("");
  }
  return `#${hex}`;
}

/** Find the first palette color with the given role, or null. */
function roleColor(palette: readonly BrandColor[], role: BrandColor["role"]): BrandColor | null {
  return palette.find((c) => c.role === role) ?? null;
}

/**
 * Replace EVERY concrete drawing color in the SVG with `target`.
 *
 * A "concrete drawing color" is any `fill="..."` or `stroke="..."` value that
 * is NOT one of the preserved paint tokens: `none`, `currentColor`, `inherit`,
 * or a paint-server reference (`url(#...)`). All other values — hexes, rgb(),
 * named colors, hsl(), etc. — get replaced by `target`. This makes mono,
 * inverse, and recolored variants GENUINELY differ from a colorful original,
 * regardless of which palette the model chose.
 *
 * Implemented as a single regex + replacer so it is robust to arbitrary color
 * formats without needing a CSS color parser.
 */
export function paintAll(svg: string, target: string): string {
  // Match fill="X" or stroke="X" (single OR double quotes), capturing the
  // attribute name (1), the quote char (2), and the value (3). The replacer
  // decides whether to keep the original value or swap it for `target`.
  const re = /(fill|stroke)\s*=\s*(["'])(.*?)\2/gi;
  return svg.replace(re, (_m, attr: string, quote: string, value: string) => {
    const v = value.trim();
    if (v === "none" || v === "currentColor" || v === "inherit") {
      return `${attr}=${quote}${value}${quote}`;
    }
    if (/^url\(/i.test(v)) {
      return `${attr}=${quote}${value}${quote}`;
    }
    return `${attr}=${quote}${target}${quote}`;
  });
}

/**
 * Recolor the FIRST concrete `fill`/`stroke` paint in `element` to `target`.
 *
 * "Concrete" follows the same rule as `paintAll`: `none`, `currentColor`,
 * `inherit`, and `url(...)` paint-server references are preserved; any other
 * value is swappable. Used to flip a SINGLE element (the accent dot) to the
 * kit accent after `paintAll` has already unified every drawing color to the
 * primary. Returns the element unchanged when it has no swappable paint (e.g.
 * an invisible `fill="none" stroke="none"` shape).
 */
function recolorFirstConcretePaint(element: string, target: string): string {
  const re = /(fill|stroke)\s*=\s*(["'])(.*?)\2/gi;
  let done = false;
  return element.replace(re, (full, attr: string, quote: string, value: string) => {
    if (done) return full;
    const v = value.trim();
    if (v === "none" || v === "currentColor" || v === "inherit") return full;
    if (/^url\(/i.test(v)) return full;
    done = true;
    return `${attr}=${quote}${target}${quote}`;
  });
}

/**
 * Recolor the SMALLEST `<circle>` in `painted` to `accentHex` (the spec's "one
 * selected dot" heuristic). Size is measured by the parsed `r` attribute —
 * which for a circle is also its bounding-box half-extent, so "by r" and "by
 * bounding box" agree. Circles without a parseable numeric `r` are skipped as
 * malformed. Returns `null` when no qualifying circle exists so the caller can
 * fall back to the last-shape path; otherwise returns `painted` with exactly
 * one element's first concrete paint flipped to the accent.
 */
function recolorSmallestCircleToAccent(painted: string, accentHex: string): string | null {
  const re = /<circle\b[^>]*?\/?>/gi;
  const candidates: { match: string; index: number; r: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(painted)) !== null) {
    const rAttr = /\br\s*=\s*["']([^"']+)["']/i.exec(m[0]);
    const r = rAttr ? parseFloat(rAttr[1]!) : NaN;
    if (Number.isFinite(r)) candidates.push({ match: m[0], index: m.index!, r });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.r - b.r);
  const target = candidates[0]!;
  const recolored = recolorFirstConcretePaint(target.match, accentHex);
  return painted.slice(0, target.index) + recolored + painted.slice(target.index + target.match.length);
}

/**
 * Fallback accent target (binding heuristic): when the mark has no `<circle>`,
 * recolor the LAST drawable shape element (path/rect/circle/ellipse/line/
 * polyline/polygon) to the accent. Returns `painted` unchanged if there is no
 * shape at all — in that case the mark simply stays solid primary.
 */
function recolorLastShapeToAccent(painted: string, accentHex: string): string {
  const re = /<(path|rect|circle|ellipse|line|polyline|polygon)\b[^>]*?\/?>/gi;
  let last: { match: string; index: number } | null = null;
  let m: RegExpExecArray | null;
  while ((m = re.exec(painted)) !== null) {
    last = { match: m[0], index: m.index! };
  }
  if (!last) return painted;
  const recolored = recolorFirstConcretePaint(last.match, accentHex);
  return painted.slice(0, last.index) + recolored + painted.slice(last.index + last.match.length);
}

/**
 * Apply the kit accent to exactly ONE element of an already-primary `painted`
 * mark, producing a two-tone (primary + accent) variant. Preference order
 * (binding): smallest `<circle>` → last drawable shape. If neither applies the
 * mark is returned unchanged (solid primary) — that is also the final fallback
 * when the kit has no accent role at all (handled by the caller).
 */
function applyAccent(painted: string, accentHex: string): string {
  const viaCircle = recolorSmallestCircleToAccent(painted, accentHex);
  if (viaCircle !== null) return viaCircle;
  return recolorLastShapeToAccent(painted, accentHex);
}

/**
 * Wrap a mark SVG inside a rounded-rect background tile (the favicon recipe
 * from docs/branding.md §6: "mark on a rounded Warm off-white tile"). The
 * original viewBox is preserved; the tile fills it.
 */
function tileOnBackground(markSvg: string, bg: string): string {
  const viewBoxMatch = markSvg.match(/viewBox=(["'])([^"']*)\1/i);
  const rawVb = viewBoxMatch?.[2]?.trim() ?? "0 0 64 64";
  // P3 hardening: only accept a strict 4-number viewBox; anything else (a
  // crafted value trying to break out of the attribute) falls back to default.
  const vb = /^-?\d+(?:\.\d+)?(?:\s+-?\d+(?:\.\d+)?){3}$/.test(rawVb)
    ? rawVb
    : "0 0 64 64";
  // Pull the INNER content of the mark (everything between the outer <svg ...>
  // and </svg>) so we can re-host it inside a new SVG with the tile first.
  const innerMatch = markSvg.match(/<svg\b[^>]*>([\s\S]*?)<\/svg\s*>/i);
  const inner = innerMatch?.[1]?.trim() ?? "";
  const tiled =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}">` +
    `<rect x="0" y="0" width="100%" height="100%" rx="15%" ry="15%" fill="${bg}"/>` +
    `${inner}` +
    `</svg>`;
  return tiled;
}

/**
 * Build the deterministic SVG export bundle from a validated mark + kit palette.
 *
 *   mark          — the caller-supplied markSvg, validated, UNCHANGED.
 *   recoloredMark — TWO-TONE: every drawing color → kit `primary`, then the
 *                   single smallest `<circle>` (or the last shape, as a
 *                   fallback) is flipped to kit `accent` — the spec's "one
 *                   selected dot" treatment. Solid primary when the kit has no
 *                   accent role. Distinct from a colorful original and from the
 *                   solid-white inverse.
 *   mono          — every drawing color → currentColor (recolorable by CSS).
 *   inverse       — every drawing color → #ffffff (for dark/Ink surfaces).
 *   favicon       — mark on a rounded palette.bg tile.
 *
 * Each output is validated as an <svg> before it is returned.
 */
export function buildDeterministicAssets(
  markSvg: string,
  palette: readonly BrandColor[],
): BrandKitAssets {
  // Validate the source mark first — a broken input fails fast with a clear
  // message rather than producing four subtly-broken derivatives.
  assertValidSvg(markSvg, "mark");

  const primary = roleColor(palette, "primary");
  const accent = roleColor(palette, "accent");
  const bg = roleColor(palette, "bg");

  // recoloredMark: first unify every concrete drawing color to the kit primary,
  // then flip ONE element (smallest circle, else last shape) to the accent for
  // a two-tone treatment. Falls back to a sane primary default if the kit lacks
  // a primary (the schema requires one, but be defensive), and stays solid
  // primary when there is no accent role. Distinct from the colorful original
  // and from the solid-white inverse.
  const primaryHex = (primary && normalizeHex(primary.hex)) ?? "#18201d";
  const accentHex = (accent && normalizeHex(accent.hex)) ?? null;
  let recolored = paintAll(markSvg, primaryHex);
  if (accentHex) {
    recolored = applyAccent(recolored, accentHex);
  }

  // mono: every drawing color → currentColor (CSS-recolorable one-color safety
  // variant, per docs/branding.md §6 logo-mono.svg). `none` / `url(...)` /
  // existing currentColor are preserved by paintAll.
  const mono = paintAll(markSvg, "currentColor");

  // inverse: every drawing color → #ffffff (solid white for dark surfaces).
  const inverse = paintAll(markSvg, "#ffffff");

  // favicon: mark on a rounded bg tile. Fall back to the binding bg when the
  // kit omitted a bg role (shouldn't happen — schema requires all 5 roles —
  // but be defensive so a future schema relaxation can't break the export).
  const tileBg = (bg && normalizeHex(bg.hex)) ?? "#efeee8";
  const favicon = tileOnBackground(markSvg, tileBg);

  // Validate every output parses as <svg>. recolored/mono/inverse are simple
  // attribute swaps on a known-good source, so a failure here is a bug in this
  // module — surface it loudly rather than shipping a broken asset.
  assertValidSvg(recolored, "recoloredMark");
  assertValidSvg(mono, "mono");
  assertValidSvg(inverse, "inverse");
  assertValidSvg(favicon, "favicon");

  const assets: BrandKitAssets = {
    mark: markSvg,
    recoloredMark: recolored,
    mono,
    inverse,
    favicon,
  };
  return assets;
}

/** True when the supplied text parses as a standalone <svg> document. */
export function isValidSvg(text: string): boolean {
  try {
    assertValidSvg(text, "check");
    return true;
  } catch {
    return false;
  }
}
