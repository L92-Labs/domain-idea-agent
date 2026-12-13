import type { BrandKit, BrandPaletteOption, PaletteAnchor } from "@domain-idea-agent/schemas";
import type { Ai } from "@cloudflare/workers-types";

/**
 * Brand-kit adapter contract (binding: Notion "Logo Identity Spec — Jul 19,
 * 2026"; docs/branding.md; AGENTS.md §14; ADR-9).
 *
 * The brand kit is TAILOR-MADE: the LLM call (cheap Kimi via Workers AI / AI
 * Gateway — the same engine as name-gen) authors a UNIQUE palette / typography /
 * voice / tagline per (name + idea), so every brand gets a distinct identity.
 * ONLY the deterministic SVG exports (recolored mark / mono / inverse / favicon)
 * stay model-free — the Notion Identity Spec is binding that "recoloring/
 * exports = deterministic SVG transforms, not model calls".
 *
 * External LLM access is reached ONLY through this interface — never inline
 * from a route. The dispatcher (./llm.ts) selects the implementation; the
 * orchestrator (./index.ts) calls `derive(input)` once per request after the
 * cache check. This mirrors the logo (`core/logo`) anti-corruption-layer
 * pattern that already governs every external source in this Worker.
 *
 * §14 fail-closed + cheap-model rules (binding, non-negotiable):
 *   - The adapter MUST route through an authenticated AI Gateway when
 *     AI_GATEWAY_ID is set (so calls are observable + cached at the edge).
 *   - It MUST persist latency for every call (the orchestrator emits the
 *     metric + structured log line; the adapter returns the structured result).
 *   - It MUST NOT auto-retry on an ambiguous network failure (spec mirrors
 *     logo/recraft.ts — surface the error and let the caller decide). The ONE
 *     retry is reserved for malformed JSON only.
 *   - There is NO paid Recraft call on this surface. The LLM call uses Kimi via
 *     the Workers AI binding — the same engine the name-gen path already uses.
 */

/**
 * Inputs to a single brand-kit derivation call.
 *
 * `paletteAnchor` biases the model's palette choice without forcing it
 * ('surprise' = free creative choice, the binding default). `idea` is
 * product-brief context; the prompt tells the model to design a name-appropriate
 * kit, never to literalize the brief.
 */
export interface BrandKitInput {
  /** Brand name (already validated 1..64 chars). */
  readonly name: string;
  /** Optional product brief (advisory context for palette/voice/tagline). */
  readonly idea?: string;
  /** Palette family bias. Defaults to 'surprise' upstream. */
  readonly paletteAnchor: PaletteAnchor;
  /**
   * Issue #8 — fast mode: trimmed system prompt (2 palette directions instead
   * of 8) for clients with tight read timeouts. Halves output tokens; the JSON
   * shape and validation are unchanged. Part of the cache key.
   */
  readonly fast?: boolean;
}

/**
 * Result of one brand-kit LLM derivation. The adapter does NOT log — it returns
 * the structured result so the orchestrator can emit the canonical metric +
 * structured console line for wrangler tail, then run the deterministic
 * exports/tokens transforms.
 *
 * Phase B: `paletteOptions` carries the LLM's DISTINCT palette candidates (>=2,
 * typically 3). `kit.palette` is always paletteOptions[0].palette (the
 * SELECTED default) so legacy consumers keep working.
 */
export interface BrandKitResult {
  /** The LLM-authored kit core (palette / typography / tagline / voice / ...). */
  readonly kit: BrandKit;
  /**
   * Distinct palette options the model authored (>=2). The orchestrator threads
   * these into `BrandKitResponse.paletteOptions` so the UI can render them as
   * selectable swatch rows.
   */
  readonly paletteOptions: readonly BrandPaletteOption[];
  /** Wall-clock latency of the upstream LLM call (ms), excluding cache lookup. */
  readonly latencyMs: number;
}

/**
 * Anti-corruption layer. Implementations reach the LLM via `env.AI.run(...)`
 * ONLY — there is no direct HTTP path on this surface (external OpenAI-
 * compatible providers would go through the AI Gateway URL, but the binding
 * spec pins brand-kit to the Workers AI binding + AI Gateway option).
 */
export interface BrandKitAdapter {
  /** Identifier for logging / healthz. */
  readonly name: "llm";
  /** Derive ONE tailored kit. Throws on ambiguous failure (no network retry). */
  derive(input: BrandKitInput): Promise<BrandKitResult>;
}

/** Constructor options shared by the LLM adapter implementation. */
export interface LlmAdapterOptions {
  /** Workers AI binding (env.AI). */
  readonly ai: Ai;
  /** Model id (BRANDKIT_MODEL ?? NAMEGEN_MODEL ?? '@cf/moonshotai/kimi-k2.6'). */
  readonly model: string;
  /** AI Gateway id; when set, the call routes through the authenticated gateway. */
  readonly gatewayId?: string;
}

