import type { BrandColor, BrandKit } from "@domain-idea-agent/schemas";

/**
 * DETERMINISTIC BRAND.md hand-off summary (binding: Notion "Logo Identity
 * Spec — Jul 19, 2026"; docs/branding.md §7 usage phrasing).
 *
 * `buildBrandMd(name, kit)` returns a single markdown string a designer can
 * paste next to the tokens.css / tokens.json + the SVG exports. It restates the
 * LLM-authored identity (tagline, positioning, voice, palette, typography) and
 * appends the binding usage rules (min size, clear space, prohibited
 * treatments) reused verbatim in phrasing from docs/branding.md §7.
 *
 * NO model call happens here — it is a pure function of (name, kit), so the
 * route regenerates it per request and never caches it (the cache stores the
 * kit; the markdown is always re-derived, exactly like the SVG exports are
 * re-derived from a cached kit when a mark is supplied).
 *
 * Sanitization: every model-authored string is run through `inline()` before it
 * lands in the document. That strips markdown-breaking characters (`|` would
 * rupture the palette table; backticks would let a value escape a code span;
 * newlines would inject extra rows/lines) so a hostile or verbose model output
 * cannot corrupt the document structure. The H1 title additionally loses a
 * leading `#` run so a name cannot forge a deeper heading.
 */

/**
 * Sanitize a model-authored inline value: drop the characters that could break
 * markdown structure (`|` splits table cells, `` ` `` opens/closes code spans,
 * `\r`/`\n` start new rows or block-level breaks) and collapse runs of
 * whitespace. `#` is intentionally preserved so hex values like `#1a3a5c`
 * survive — at inline positions a `#` cannot start a heading.
 */
function inline(s: string): string {
  return s.replace(/[|\r\n`]/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Sanitize a value used as a heading line: collapse newlines (a heading is a
 * single line) and strip a leading `#` run so the value cannot forge a
 * different heading level. `|` and backticks are harmless in a heading context,
 * so they are left in place.
 */
function heading(s: string): string {
  return s.replace(/[\r\n]/g, " ").replace(/^#+\s*/, "").replace(/\s+/g, " ").trim();
}

/** Canonical display order for palette roles (independent of model ordering). */
const ROLE_ORDER: BrandColor["role"][] = ["primary", "accent", "bg", "surface", "muted"];

/**
 * Build the BRAND.md markdown summary for a tailored kit. Always returns a
 * non-empty string; falls back to "(unnamed brand)" / "(none)" placeholders
 * for empty fields so the document shape is stable for parsers and copy/paste.
 */
export function buildBrandMd(name: string, kit: BrandKit): string {
  const lines: string[] = [];

  const title = heading(name) || "(unnamed brand)";
  lines.push(`# ${title}`, "");

  if (kit.tagline) {
    lines.push(`> ${inline(kit.tagline)}`, "");
  }
  if (kit.conceptName) {
    lines.push(`**Concept:** ${inline(kit.conceptName)}`, "");
  }

  // Direction — the strategic reason behind the identity, followed by the
  // concrete market frame and launch-ready copy from the same model call.
  lines.push("## Direction", "");
  lines.push(`**Name rationale:** ${inline(kit.nameRationale) || "(none)"}`, "");
  lines.push(`**Audience:** ${inline(kit.audience) || "(none)"}`, "");
  lines.push(`**Brand promise:** ${inline(kit.brandPromise) || "(none)"}`, "");

  lines.push("## Positioning", "");
  lines.push(inline(kit.positioning) || "(none)", "");

  lines.push("## Homepage messaging", "");
  lines.push(`**Headline:** ${inline(kit.messaging.headline) || "(none)"}`, "");
  lines.push(`**Subheadline:** ${inline(kit.messaging.subheadline) || "(none)"}`, "");
  lines.push(`- **Primary CTA:** ${inline(kit.messaging.primaryCta) || "(none)"}`);
  lines.push(`- **Secondary CTA:** ${inline(kit.messaging.secondaryCta) || "(none)"}`, "");

  // Voice attributes — 3–5 adjectives per the schema.
  lines.push("## Voice", "");
  for (const v of kit.voice) {
    const t = inline(v);
    if (t) lines.push(`- ${t}`);
  }
  lines.push("");

  // Palette table — role / hex / name / rationale, in canonical role order so
  // the table reads consistently regardless of how the model ordered roles.
  lines.push("## Palette", "");
  lines.push("| Role | Hex | Name | Rationale |");
  lines.push("|---|---|---|---|");
  const byRole = new Map<BrandColor["role"], BrandColor>(kit.palette.map((c) => [c.role, c]));
  for (const role of ROLE_ORDER) {
    const c = byRole.get(role);
    if (!c) continue;
    const hex = inline(c.hex);
    const nm = c.name ? inline(c.name) : "";
    const rat = c.rationale ? inline(c.rationale) : "";
    lines.push(`| ${role} | \`${hex}\` | ${nm} | ${rat} |`);
  }
  lines.push("");

  // Typography triple (+ optional rationale).
  lines.push("## Typography", "");
  lines.push(`- **Display:** ${inline(kit.typography.display) || "(unset)"}`);
  lines.push(`- **Body:** ${inline(kit.typography.body) || "(unset)"}`);
  lines.push(`- **Mono:** ${inline(kit.typography.mono) || "(unset)"}`);
  if (kit.typography.rationale) {
    lines.push(`- **Rationale:** ${inline(kit.typography.rationale)}`);
  }
  lines.push("");

  // Usage — binding phrasing reused from docs/branding.md §7. These are stable
  // identity-spec rules, not model output, so they are human-authored
  // constants here (mirroring BRANDKIT_USAGE in ./index.ts).
  lines.push("## Usage", "");
  lines.push(
    "- **Minimum size:** mark 16 px (favicon floor). Below 16 px, drop the wordmark and use the mark only.",
  );
  lines.push(
    "- **Clear space:** 0.25× the mark height on all sides; nothing encroaches.",
  );
  lines.push(
    "- **Backgrounds:** mark on the palette background, white, or primary ink (use the inverse variant on dark surfaces). Do not place on photography or busy patterns.",
  );
  lines.push(
    "- **Color:** use the supplied primary, monochrome, and inverse variants. Do not introduce non-palette hues or recolor individual elements.",
  );
  lines.push(
    "- **Prohibited:** stretching, rotating, or skewing; adding shadows, glows, gradients, or 3D effects; recombining, adding, or removing shapes; changing the viewBox or the intended color relationships.",
  );
  lines.push("");

  return lines.join("\n");
}
