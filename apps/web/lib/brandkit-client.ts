import {
  buildDeterministicAssets,
  buildTokens,
} from "@domain-idea-agent/brandkit";
import type {
  BrandColor,
  BrandKit,
  BrandKitAssets,
  BrandPaletteOption,
  BrandTypography,
} from "@domain-idea-agent/schemas";

/**
 * Client-side brand-kit palette re-derive (Phase B — palette options).
 *
 * The server's POST /api/brand-kit returns MULTIPLE DISTINCT palette options.
 * When the user picks one, we re-derive `tokensCss` + `tokensJson` + the
 * deterministic SVG `assets` for the SELECTED palette CLIENT-SIDE — no server
 * round-trip, no LLM, free and instant.
 *
 * This is possible because `buildTokens` and `buildDeterministicAssets` are
 * pure functions of (name, kit, markSvg). They live in the shared
 * `@domain-idea-agent/brandkit` package so the server and the web use the SAME
 * implementation (no drift).
 *
 * Failures degrade gracefully: a malformed caller markSvg (or any unexpected
 * throw from buildDeterministicAssets) returns empty assets — the tokens still
 * recompute so the kit always reflects the selected palette even if the mark
 * exports drop out. This mirrors the server's P2 hardening (a broken mark must
 * not fail the whole kit).
 */

/**
 * Build a NEW kit object with `palette` swapped for the chosen option's
 * palette. Returns a fresh object (no mutation of the input).
 */
export function kitWithPalette(kit: BrandKit, option: BrandPaletteOption): BrandKit {
  return {
    ...kit,
    palette: option.palette as BrandColor[],
  };
}

/**
 * Re-derive tokens + assets for a chosen palette option, given the LLM-authored
 * kit and the caller's markSvg. Pure function of its inputs.
 *
 *   name      — brand name (used by tokens.css/json headers + brand.md).
 *   kit       — the LLM-authored kit (the SELECTED palette is overridden by
 *               `option.palette` before tokens/assets are built).
 *   option    — the palette option the user picked.
 *   markSvg   — the selected logo mark (optional — when absent the assets
 *               object is empty, matching the server's behavior).
 *
 * Returns `{ tokensCss, tokensJson, assets }`. Never throws — a malformed mark
 * yields empty assets so the caller can always render the recomputed tokens.
 */
export function rederiveForPalette(input: {
  name: string;
  kit: BrandKit;
  option: BrandPaletteOption;
  markSvg?: string;
}): {
  tokensCss: string;
  tokensJson: string;
  assets: BrandKitAssets;
} {
  const effectiveKit = kitWithPalette(input.kit, input.option);
  return rederive({ name: input.name, kit: effectiveKit, ...(input.markSvg ? { markSvg: input.markSvg } : {}) });
}

/**
 * Build a NEW kit object with `typography` swapped for a user edit. Returns a
 * fresh object (no mutation of the input). Used by the editable TypographyBlock
 * (PHASE 2 — editable typography): when the user types a new font family or
 * picks one from the curated suggestions, the panel swaps the kit's typography
 * triple and re-derives tokens + brand.md CLIENT-SIDE.
 */
export function kitWithTypography(kit: BrandKit, typography: BrandTypography): BrandKit {
  return { ...kit, typography };
}

/**
 * Re-derive tokens + assets for ANY locally-edited kit (palette option AND/OR
 * typography edits). Pure function of its inputs — the caller composes the
 * effective kit (palette swapped via `kitWithPalette`, typography swapped via
 * `kitWithTypography`) and this helper rebuilds the tokens + deterministic SVG
 * exports the same way the server would. No LLM, no round-trip.
 *
 * Never throws — a malformed mark yields empty assets so the caller can always
 * render the recomputed tokens. Mirrors `rederiveForPalette`'s hardening.
 */
export function rederive(input: {
  name: string;
  kit: BrandKit;
  markSvg?: string;
}): {
  tokensCss: string;
  tokensJson: string;
  assets: BrandKitAssets;
} {
  const tokens = buildTokens(input.name, input.kit);
  let assets: BrandKitAssets = {};
  if (input.markSvg && input.markSvg.trim().length > 0) {
    try {
      assets = buildDeterministicAssets(input.markSvg, input.kit.palette);
    } catch {
      // Match the server's P2 hardening: a malformed mark must not break the
      // recomputed tokens. Surface the empty assets and let the caller render
      // the swatches + tokens without the mark variants.
      assets = {};
    }
  }
  return { tokensCss: tokens.css, tokensJson: tokens.json, assets };
}

/** Replace the deterministic palette table after a local colorway selection. */
export function patchBrandMdPalette(brandMd: string, palette: BrandColor[]): string {
  if (!brandMd) return brandMd;
  const inline = (s: string) => s.replace(/[|\r\n`]/g, " ").replace(/\s+/g, " ").trim();
  const byRole = new Map(palette.map((color) => [color.role, color]));
  const rows = ["| Role | Hex | Name | Rationale |", "|---|---|---|---|"];
  for (const role of ["primary", "accent", "bg", "surface", "muted"] as const) {
    const color = byRole.get(role);
    if (!color) continue;
    rows.push(
      `| ${role} | \`${inline(color.hex)}\` | ${inline(color.name ?? "")} | ${inline(color.rationale ?? "")} |`,
    );
  }
  const replacement = `## Palette\n\n${rows.join("\n")}`;
  return brandMd.replace(
    /## Palette[^]*?(?=\n## |\n*$)/,
    replacement,
  );
}

/**
 * Patch the Typography section of an existing brand.md markdown string to
 * reflect an edited typography triple. Used by the editable TypographyBlock so
 * the ZIP download stays in sync with user font edits without a server
 * round-trip (the brand.md is otherwise a server-rendered artifact).
 *
 * Replaces everything between the `## Typography` heading and the next `## `
 * heading (or end-of-document). Falls back to the original string verbatim if
 * the section is missing — never throws, never produces malformed markdown.
 */
export function patchBrandMdTypography(brandMd: string, typography: BrandTypography): string {
  if (!brandMd) return brandMd;
  // Drop characters that could break markdown inline structure (mirroring the
  // server-side `inline()` sanitizer in apps/api/src/core/brandkit/brandmd.ts).
  const inline = (s: string) => s.replace(/[|\r\n`]/g, " ").replace(/\s+/g, " ").trim();
  const display = inline(typography.display) || "(unset)";
  const body = inline(typography.body) || "(unset)";
  const mono = inline(typography.mono) || "(unset)";
  const rationaleLine = typography.rationale
    ? `- **Rationale:** ${inline(typography.rationale)}\n`
    : "";
  const replacement = `## Typography\n\n- **Display:** ${display}\n- **Body:** ${body}\n- **Mono:** ${mono}\n${rationaleLine}`;
  // Match `## Typography` through to (but not including) the next `## ` heading
  // or end of string. DOTALL + MULTILINE via [^] (any char incl. newlines).
  const replaced = brandMd.replace(
    /## Typography[^]*?(?=\n## |\n*$)/,
    replacement.trimEnd(),
  );
  return replaced === brandMd ? brandMd : replaced;
}
