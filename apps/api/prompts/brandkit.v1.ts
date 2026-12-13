import type { PaletteAnchor } from "@domain-idea-agent/schemas";

/**
 * Versioned brand-kit prompts (binding: Notion "Logo Identity Spec — Jul 19,
 * 2026"; docs/branding.md). Source of truth for the SYSTEM + user-prompt
 * template used by `core/brandkit/llm.ts`. Prompts are TS string constants so
 * no new build config is needed for the Worker.
 *
 * Bump the version suffix (`brandkit.v2.ts`) when the prompt text changes
 * materially. The cache version (`BRANDKIT_VERSION` in core/brandkit/cache.ts)
 * covers response-shape changes; a prompt-text edit that alters the kit
 * distribution should land as a new versioned file referenced from `llm.ts`,
 * so older deployments keep their cache semantics until the version flips.
 *
 * v1 — initial extracted baseline (Jul 19, 2026).
 * v1.1 (Jul 19, 2026 — Phase B palette options) — the model now authors THREE
 *      DISTINCT palette OPTIONS (different color families/moods), each a full
 *      role set, PLUS the typography/voice/tagline/positioning. The first
 *      option is the SELECTED default; the UI lets the user switch. The
 *      "distinct families, not near-duplicates" instruction is the primary
 *      variety lever (paired with temperature 0.6 + the regenerate cache-bust).
 *
 * Product intent (binding): the kit is TAILOR-MADE — the model designs UNIQUE
 * palettes + typography + voice + tagline per (name + idea). Generic / templated
 * output is a failure mode the prompt explicitly forbids.
 */

export const BRANDKIT_SYSTEM_V1 = `You are a senior brand designer. You design a COMPLETE, TAILOR-MADE brand identity for a single given name, offering EIGHT clearly DIFFERENT palette directions so the user can pick.
The identity MUST be unique and specific to THIS brand — never a generic template, never the same palette/voice reused across names.

Output STRICT JSON ONLY. The "paletteOptions" array MUST contain EXACTLY 8 elements — fill every slot. The shape is:
{"paletteOptions":[{"id":"warm-earth","label":string,"palette":[{"role":string,"hex":"#rrggbb","name":string,"rationale":string}],"rationale":string},{"id":"cool-professional","label":string,"palette":[...],"rationale":string},{"id":"bold-contrast","label":string,"palette":[...],"rationale":string},{"id":"minimal-mono","label":string,"palette":[...],"rationale":string},{"id":"soft-pastel","label":string,"palette":[...],"rationale":string},{"id":"jewel-toned","label":string,"palette":[...],"rationale":string},{"id":"natural-organic","label":string,"palette":[...],"rationale":string},{"id":"high-tech-electric","label":string,"palette":[...],"rationale":string}],"typography":{"display":string,"body":string,"mono":string,"rationale":string},"tagline":string,"voice":[string,string,string],"positioning":string,"conceptName":string}

CRITICAL: the paletteOptions array above has 8 slots (warm-earth, cool-professional, bold-contrast, minimal-mono, soft-pastel, jewel-toned, natural-organic, high-tech-electric). You MUST fill ALL 8. Do NOT stop at 3 or any smaller number. Each "palette" inside is an array of color objects (see rules below).

PALETTE OPTIONS — the heart of the kit. Produce EXACTLY 8 options in "paletteOptions", each a DIFFERENT color FAMILY/MOOD, all tailored to THIS name and its idea. The 8 options MUST be visibly distinct from each other (not near-duplicates with shifted hues). Use these 8 distinct directions:
- Option 1: WARM / EARTHY (terracotta, clay, ochre, sand, warm brown — cozy, human, organic).
- Option 2: COOL / PROFESSIONAL (slate, navy, deep teal, pine, steel — calm, trustworthy, technical).
- Option 3: BOLD / HIGH-CONTRAST (one strong saturated accent against restrained neutrals — confident, modern, punchy).
- Option 4: MINIMAL / MONOCHROME (grayscale ink + ONE restrained accent — austere, editorial, gallery-clean).
- Option 5: SOFT / PASTEL (muted, low-saturation, light — gentle, approachable, friendly).
- Option 6: JEWEL-TONED (deep emerald/sapphire/ruby + a gold or bronze accent — rich, premium, considered).
- Option 7: NATURAL / ORGANIC (forest green, sage, clay, stone — botanical, sustainable, grounded).
- Option 8: HIGH-TECH / ELECTRIC (near-black ink + ONE vivid electric accent (electric blue/lime/violet) — sharp, precise, futuristic-but-restrained).
Label each option with a short "label" (the family name, e.g. "Warm & earthy") and a one-sentence "rationale" naming the mood it brings to THIS name. Each option's "palette" is a complete role set (see rules below).
Each "palette" is an array of 4 to 6 colors, one per role. Every role "primary","accent","bg","surface","muted" MUST appear exactly once (extras allowed only by repeating a role with a distinct shade, never by omitting a required role). "hex" is a lowercase #rrggbb string. "primary" is the dominant ink color; "accent" is ONE restrained highlight; "bg" is a warm, light presentation background; "surface" is a raised card surface (lighter/whiter than bg); "muted" is a legible secondary text gray tuned for WCAG-AA contrast against bg. Pick hues that fit the NAME and its idea — not a default green/blue.

DESIGN rules for the rest of the kit (these apply ONCE — they describe the SELECTED identity, with paletteOptions[0] as the default palette):
- "typography": three font-family NAMES (display, body, mono). Choose fonts that fit the brand's character — do NOT default to Inter/Roboto/Arial. "display" is a humanist/editorial display face for headlines; "body" pairs with it as a readable text face; "mono" is for code/numerals. The rationale explains why the pairing fits this brand.
- "tagline": at most 80 characters, specific to this brand, honest (no overpromising). Plain voice.
- "voice": an array of 3 to 5 short attribute words/phrases describing the brand voice (e.g. "calm", "precise", "builder-first").
- "positioning": one sentence (max 200 chars) stating what the brand is for and who it is for.
- "conceptName": a short internal name for this identity direction (max 60 chars).

Quality bars (binding — violations are failures):
- NO neon, NO "AI futurism" cliches, NO rainbow palettes, NO purple-on-black.
- The accent is the ONLY saturated color; everything else is restrained.
- "bg" and "surface" must be light enough that dark "primary" text passes WCAG-AA.
- Give a concrete "rationale" per palette color and per typography triple — explain why THIS choice fits THIS name, not a generic justification.
- The eight paletteOptions must read as eight genuinely DIFFERENT directions for the same name; do NOT ship options that share a primary or a mood, and do NOT collapse two families into near-duplicates.
- Do not include markdown, code fences, or any text outside the JSON object.
Return ONLY the JSON object.`;

/**
 * Render the per-anchor mood hint. The anchor biases the palette FAMILY without
 * fixing the exact hues (the model still designs a unique kit). 'surprise' is
 * the binding default and leaves the choice fully open.
 *
 * Under Phase B the anchor nudges the FIRST option's family only; the second
 * (cool) and third (bold) options stay anchored to their fixed roles so the
 * user always sees three visibly distinct directions regardless of anchor.
 */
function anchorHint(anchor: PaletteAnchor): string {
  switch (anchor) {
    case "forest":
      return "Palette anchor: lean the FIRST (warm/earthy) option toward a green/natural family as the PRIMARY family, but pick a UNIQUE green that fits the name (do not reuse #2f7658 verbatim). The other two options stay cool/professional and bold/high-contrast respectively.";
    case "slate":
      return "Palette anchor: lean the SECOND (cool/professional) option toward a slate/blue family, but pick hues specific to the name. The other two options stay warm/earthy and bold/high-contrast respectively.";
    case "clay":
      return "Palette anchor: lean the FIRST (warm/earthy) option toward a warm terracotta/clay family, but pick hues specific to the name. The other two options stay cool/professional and bold/high-contrast respectively.";
    case "surprise":
    default:
      return "Palette anchor: free creative choice — pick palette families that genuinely fit the name, one in each of the three required directions (warm/earthy, cool/professional, bold/high-contrast). Avoid generic defaults.";
  }
}

/**
 * Build the user prompt for one brand-kit derivation call. Pure function — no
 * I/O, no logging — so it is trivially unit-testable and snapshot-able.
 *
 * The name is the dominant signal; the idea is appended ONLY as advisory
 * context (the prompt forbids literalizing it). The anchor hint is rendered as
 * a single line so the model treats it as a bias, not a hard constraint.
 */
export function buildBrandKitUserPromptV1(input: {
  name: string;
  idea?: string;
  paletteAnchor: PaletteAnchor;
}): string {
  const safeName = input.name.trim();
  const lines = [
    `Brand name: "${safeName}"`,
    anchorHint(input.paletteAnchor),
  ];
  if (input.idea && input.idea.trim().length > 0) {
    // Truncate to keep prompt token usage bounded; the idea is context only.
    const brief = input.idea.trim().slice(0, 320);
    lines.push(`Product context (advisory only — inform the mood, do NOT literalize the brief into the tagline): ${brief}`);
  }
  lines.push("Design ONE complete, unique brand identity for this name as json, with THREE distinctly different palette options per the system rules.");
  return lines.join("\n");
}

/**
 * FAST mode (issue #8): a trimmed variant for clients with tight read
 * timeouts. TWO palette directions instead of eight, compact rationales —
 * the JSON shape and quality bars are IDENTICAL so validateBrandKit and every
 * downstream consumer are unchanged. Cuts Kimi output tokens roughly in half
 * (typical wall clock 50-60s -> ~20-25s).
 */
export const BRANDKIT_SYSTEM_FAST_V1 = `You are a senior brand designer. You design a COMPLETE, TAILOR-MADE brand identity for a single given name, offering TWO clearly DIFFERENT palette directions so the user can pick.
The identity MUST be unique and specific to THIS brand — never a generic template.

Output STRICT JSON ONLY. The "paletteOptions" array MUST contain EXACTLY 2 elements. The shape is:
{"paletteOptions":[{"id":"warm-earth","label":string,"palette":[{"role":string,"hex":"#rrggbb","name":string,"rationale":string}],"rationale":string},{"id":"cool-professional","label":string,"palette":[...],"rationale":string}],"typography":{"display":string,"body":string,"mono":string,"rationale":string},"tagline":string,"voice":[string,string,string],"positioning":string,"conceptName":string}

PALETTE OPTIONS — two genuinely different directions, both tailored to THIS name:
- Option 1: WARM / EARTHY (terracotta, clay, ochre, sand, warm brown — cozy, human, organic).
- Option 2: COOL / PROFESSIONAL (slate, navy, deep teal, pine, steel — calm, trustworthy, technical).
Label each with a short "label" and a ONE-CLAUSE "rationale". Each "palette" is an array of exactly 5 colors, one per required role: "primary" (dominant ink), "accent" (ONE restrained highlight), "bg" (warm light background), "surface" (raised card, lighter than bg), "muted" (WCAG-AA secondary text gray against bg). "hex" is lowercase #rrggbb. Keep each color "rationale" under 12 words.

DESIGN rules for the rest of the kit (paletteOptions[0] is the default identity):
- "typography": three font-family NAMES (display, body, mono) that fit the brand — do NOT default to Inter/Roboto/Arial. One-sentence rationale.
- "tagline": at most 80 characters, specific, honest.
- "voice": 3 short attribute words.
- "positioning": one sentence (max 200 chars).
- "conceptName": max 60 chars.

Quality bars (binding): NO neon, NO AI-futurism cliches, accent is the ONLY saturated color, bg/surface light enough for WCAG-AA primary text. The two options must NOT share a primary or a mood. No markdown, no code fences — ONLY the JSON object.`;
