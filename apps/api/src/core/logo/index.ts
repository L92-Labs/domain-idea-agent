import type { Ai } from "@cloudflare/workers-types";
import type { LogoAdapter } from "./types.ts";
import { createRecraftLogoAdapter } from "./recraft.ts";

export {
  createRecraftLogoAdapter,
  RECRAFT_PRO_COST_USD,
  RECRAFT_STANDARD_COST_USD,
  RECRAFT_TIMEOUT_MS,
} from "./recraft.ts";
export type {
  LogoAdapter,
  LogoInput,
  LogoModelId,
  LogoProModelId,
  LogoRefineInput,
  LogoResult,
} from "./types.ts";
// LogoQualityError is a CLASS (runtime value needed for `instanceof`); export
// it as a value, not just a type.
export { LogoQualityError } from "./types.ts";

/**
 * Logo dispatcher (binding spec §implementation: route through an authenticated
 * AI Gateway; mirror the availability + email adapter pattern).
 *
 * The factory is called once per request from the route so the env (gateway id,
 * AI binding) is read at REQUEST TIME, not module load. This keeps tests free
 * to flip env per-case and matches `getEmailProvider` / `getProvider`.
 *
 * FAIL CLOSED (§14): if the Recraft adapter is selected but `AI` is missing the
 * constructor throws — callers MUST let that propagate. There is currently only
 * one impl (recraft) on this surface; the binding policy explicitly excludes
 * Pro (recraftv4-1-pro-vector) which is targeted refinement ONLY. The route
 * fans out to BOTH Standard models.
 */
export function getLogoAdapter(env: {
  AI?: Ai;
  AI_GATEWAY_ID?: string;
}): LogoAdapter {
  if (!env.AI) {
    throw new Error(
      "logo adapter selected but AI binding is missing (fail-closed, §14)",
    );
  }
  // Use the SAME gateway as Kimi / brand-kit (single gateway for all models,
  // per operator decision). NOTE: Recraft (third-party) additionally requires
  // the model to be enabled on the account (Workers AI terms + unified billing);
  // without it the gateway returns `2021: Invalid User Credentials`. That is an
  // account-level enablement step, not a gateway-choice issue.
  return createRecraftLogoAdapter({
    ai: env.AI,
    ...(env.AI_GATEWAY_ID ? { gatewayId: env.AI_GATEWAY_ID } : {}),
  });
}

/**
 * NAME-DRIVEN, COLOR-FREE creative directions for the logo generator.
 *
 * Replaces the legacy `buildLogoPrompt` which hard-coded a single
 * lowercase-"d" orbit concept for every brand. `buildLogoConcepts` derives N
 * DISTINCT directions from the ACTUAL brand name (monogram from the initials,
 * abstract symbol from the name's meaning, geometric mark from the name) so
 * candidates for "cargocheck" no longer look like candidates for "domainagent".
 *
 * Each direction's prompt:
 *   - Uses the brand name MEANINGFULLY (initials / meaning / shape), never a
 *     fixed letter.
 *   - Forbids gradients, shadows, glow, photorealism, and (except for the
 *     monogram direction, which IS a letterform) any text/lettering inside
 *     the mark.
 *   - Demands an ORIGINAL, confident 1–3 color palette OF THE MODEL'S
 *     choosing. It deliberately does NOT mention ink, forest, black, or green
 *     so Recraft is free to author its own palette per name.
 *   - Caps at <=5 primitive shapes, requires a transparent background, and
 *     asks for a clean standalone <svg> document.
 *   - Appends the product brief (truncated to 220 chars) as ADVISORY context.
 */
export interface LogoConcept {
  /** Short human-readable label (e.g. "Monogram"). Surfaced in the UI. */
  readonly label: string;
  /** The fully-built prompt text handed to the Recraft adapter. */
  readonly prompt: string;
}

/** Compute a brand's initials from its name (e.g. "North Path" -> "NP"). */
function computeInitials(name: string): string {
  // Split on whitespace, hyphens, and camelCase boundaries; keep the first
  // letter of each token, uppercased. Fall back to the first two letters of
  // the name when no tokens surface.
  const tokens = name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .split(/[\s\-_+.]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  const initials = tokens
    .map((t) => t[0]!.toUpperCase())
    .join("")
    .slice(0, 3);
  return initials.length >= 1
    ? initials
    : name.slice(0, 2).toUpperCase() || "N";
}

/**
 * Aesthetic style hint (mirrors `logoStyleSchema` in @domain-idea-agent/schemas).
 * Threaded into every concept's prompt so a caller can steer the look WITHOUT
 * taking over color (logos stay monochrome; brand color is applied later).
 */
export type LogoStyle = "minimal" | "playful" | "techy" | "editorial" | "organic" | "architectural";

/**
 * Map a style hint to a short prompt clause. Falls back to the neutral default
 * ("modern editorial") when no hint is supplied so the prior behavior is kept.
 */
function styleClause(style?: LogoStyle): string {
  switch (style) {
    case "minimal":
      return "Aesthetic: extremely restrained — confident economy of form, generous negative space, every shape earns its place";
    case "playful":
      return "Aesthetic: friendly and approachable — rounded forms, a touch of wit, warm and human, inviting";
    case "techy":
      return "Aesthetic: precise and technical — geometric confidence, sharp engineering feel, deliberate rigor, contemporary rather than sci-fi";
    case "editorial":
      return "Aesthetic: refined humanist — serif-like elegance, considered proportions, editorial polish, timeless";
    case "organic":
      return "Aesthetic: natural and flowing — organic curves, botanical or biological inspiration, soft asymmetry, alive";
    case "architectural":
      return "Aesthetic: structural and monumental — bold geometric forms, architectural proportion, monumental confidence";
    default:
      return "Modern editorial vector aesthetic — distinctive, memorable, ownable";
  }
}

/**
 * Shared constraint block appended to every direction. Color-free so the model
 * authors its own palette; restrictive on shape/texture so the output stays
 * modern/editorial and amenable to deterministic recolor later.
 */
function sharedConstraints(
  name: string,
  brief: string | undefined,
  style: LogoStyle | undefined,
): string {
  const lines = [
    `No gradients, no drop shadows, no outer glow, no photorealism, no raster textures, no clipart look.`,
    `Use at most TWO solid colors: a primary ink (#000000 or a very dark near-black) and ONE accent color of your choosing. The mark MUST read clearly even in one color (the accent enhances but is not load-bearing — the form carries the identity). Brand palette is applied later, deterministically.`,
    `Transparent background. At most 8 shapes — enough for a rich, distinctive composition without clutter. Make the mark memorable, confident, and OWNABLE — it should feel specifically designed for THIS brand, not a generic template. Strong silhouette, balanced negative space, and a form that stays legible at 16px and recognizable at a glance. Avoid generic SaaS clichés: no sparkles, brains, circuits, globes, infinity loops, shields, rocket ships, or a plain initial inside a rounded square. ${styleClause(style)}.`,
    `Output a clean, well-structured standalone <svg> document with crisp paths, a square viewBox, optical centering, and balanced proportions. Use solid filled geometry wherever possible so the mark survives one-color, favicon, and app-icon use.`,
  ];
  if (brief && brief.trim().length > 0) {
    const ctx = brief.trim().slice(0, 220);
    lines.push(`Product context for "${name}" (advisory only — inform the mark's character, do not literalize it): ${ctx}`);
  }
  return lines.join(" ");
}

/**
 * Build N distinct, name-driven, color-free creative directions for the brand.
 * Six directions are available (in order): monogram, abstract symbol, geometric
 * mark, negative-space mark, container emblem, stacked layers. `n` defaults to
 * 3 (the first three); callers may request up to 6 — the Phase 2 UI exposes a
 * 3/4/6 selector. The optional `style` hint steers the aesthetic of every
 * direction without touching color.
 */
export function buildLogoConcepts(
  name: string,
  brief?: string,
  n = 3,
  style?: LogoStyle,
): LogoConcept[] {
  const safeName = name.trim();
  const initials = computeInitials(safeName);

  const directions: LogoConcept[] = [
    {
      label: "Monogram",
      prompt: [
        `Vector logo mark for the brand "${safeName}".`,
        `Concept: a monogram / letterform mark built from the brand's initials "${initials}", designed as a confident, distinctive glyph specific to this brand.`,
        `The letters "${initials}" MAY appear inside the mark (this is the one direction that permits lettering).`,
        `No words, no tagline — only the monogram letterform.`,
        sharedConstraints(safeName, brief, style),
      ].join(" "),
    },
    {
      label: "Abstract symbol",
      prompt: [
        `Vector logo mark for the brand "${safeName}".`,
        `Concept: an ABSTRACT symbol that evokes what the name "${safeName}" suggests${brief ? " and the product it stands for" : ""} — translate the meaning into pure form, not a literal picture.`,
        `No text, no letters, no numerals inside the mark; the symbol must communicate on its own.`,
        sharedConstraints(safeName, brief, style),
      ].join(" "),
    },
    {
      label: "Geometric mark",
      prompt: [
        `Vector logo mark for the brand "${safeName}".`,
        `Concept: a simple geometric mark inspired by the structure of the name "${safeName}" — interlocking or stacked primitives (circles, triangles, squares, bars) that read as a confident emblem.`,
        `No text, no letters, no numerals inside the mark.`,
        sharedConstraints(safeName, brief, style),
      ].join(" "),
    },
    {
      label: "Negative-space mark",
      prompt: [
        `Vector logo mark for the brand "${safeName}".`,
        `Concept: a negative-space mark — two solid shapes overlap or interlock, and the CUT-OUT between them forms a distinctive glyph that evokes what the name "${safeName}" suggests. The negative space must carry the meaning, not the positive shapes.`,
        `No text, no letters, no numerals inside the mark.`,
        sharedConstraints(safeName, brief, style),
      ].join(" "),
    },
    {
      label: "Container emblem",
      prompt: [
        `Vector logo mark for the brand "${safeName}".`,
        `Concept: a container emblem — a confident symbol that evokes "${safeName}" enclosed inside a strong container shape (a circle, rounded square, shield, or hexagon badge). The container is part of the mark, not a decorative frame.`,
        `No text, no letters, no numerals inside the mark.`,
        sharedConstraints(safeName, brief, style),
      ].join(" "),
    },
    {
      label: "Stacked layers",
      prompt: [
        `Vector logo mark for the brand "${safeName}".`,
        `Concept: a layered/stacked mark — two or three flat planes, bars, or leaf-like shapes stacked or offset to suggest depth, growth, or structure related to what the name "${safeName}" evokes. Reads as a single confident emblem, not a busy stack.`,
        `No text, no letters, no numerals inside the mark.`,
        sharedConstraints(safeName, brief, style),
      ].join(" "),
    },
  ];

  return directions.slice(0, Math.max(1, n));
}
