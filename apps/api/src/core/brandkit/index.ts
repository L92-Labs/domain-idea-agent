import type { BrandColor, BrandKitResponse, BrandKitUsage, BrandPaletteOption } from "@domain-idea-agent/schemas";
import { emitMetric } from "../../lib/metrics.ts";
import { startTimer } from "../../lib/metrics.ts";
import {
  brandKitCacheKey,
  readBrandKit,
  writeBrandKit,
} from "./cache.ts";
import { createLlmBrandKitAdapter, DEFAULT_BRANDKIT_MODEL } from "./llm.ts";
import { buildDeterministicAssets } from "./exports.ts";
import { buildTokens } from "./tokens.ts";
import type { BrandKitInput } from "./types.ts";

export {
  createLlmBrandKitAdapter,
  DEFAULT_BRANDKIT_MODEL,
  isMalformedJsonError,
  parseJsonLoose,
  validateBrandKit,
} from "./llm.ts";
export { buildDeterministicAssets, isValidSvg } from "./exports.ts";
export { buildTokens, buildTokensCss, buildTokensJson } from "./tokens.ts";
export { buildBrandMd } from "./brandmd.ts";
export {
  brandKitCacheKey,
  readBrandKit,
  writeBrandKit,
  BRANDKIT_TTL_SECONDS,
  BRANDKIT_VERSION,
} from "./cache.ts";
export type {
  BrandKitAdapter,
  BrandKitInput,
  BrandKitResult,
  LlmAdapterOptions,
} from "./types.ts";

/**
 * Fixed usage guidance emitted with every kit (binding docs/branding.md §7).
 * These numbers are human-authored identity-spec rules, NOT model output, so
 * they are constant per release. `prohibited` is the stable list of mark-
 * misuse rules the spec calls out.
 */
export const BRANDKIT_USAGE: BrandKitUsage = {
  // Mark favicon floor (docs/branding.md §7: "Minimum size: mark 16 px").
  minSize: 16,
  // Generated marks use a geometry-independent rule: one quarter of the
  // mark's height on every side. (The product's own dotted mark has separate
  // fixed guidance in docs/branding.md.)
  clearSpace: 0.25,
  prohibited: [
    "Do not stretch, rotate, or skew the mark.",
    "Do not add shadows, glows, gradients, or 3D effects.",
    "Do not recombine, add, or remove shapes from the mark.",
    "Do not recolor individual elements outside the supplied color variants.",
    "Do not place the mark on photography or busy patterns.",
  ],
};

/**
 * Resolve the model id with env precedence (BRANDKIT_MODEL ?? NAMEGEN_MODEL ??
 * default). Centralized here so the route and any future caller share one
 * resolution rule.
 */
export function resolveBrandKitModel(env: {
  BRANDKIT_MODEL?: string;
  NAMEGEN_MODEL?: string;
}): string {
  return env.BRANDKIT_MODEL ?? env.NAMEGEN_MODEL ?? DEFAULT_BRANDKIT_MODEL;
}

/**
 * Brand-kit derivation orchestrator (binding: Notion "Logo Identity Spec — Jul
 * 19, 2026"; docs/branding.md; §14).
 *
 * Pipeline (all in one place so the cache + metric + log boundaries are
 * unambiguous):
 *   1. CACHE-FIRST: look up `brandkit:{version}:{sha}` in KV. On a hit, return
 *      the cached BrandKitResponse with `cached:true` — NO LLM call, NO spend.
 *      (Failures are never cached, so a hit is always safe to replay.)
 *   2. LLM DERIVE: call the LLM adapter (Kimi via Workers AI / AI Gateway). The
 *      adapter retries once on malformed JSON and throws on network ambiguity.
 *      On any throw, the orchestrator rethrows — the route surfaces a 503
 *      (fail-closed; no silent generic-kit fallback, per the product promise).
 *   3. DETERMINISTIC EXPORTS + TOKENS: run the no-model transforms
 *      (recoloredMark / mono / inverse / favicon + tokens.css/json) from the
 *      kit + optional markSvg. Pure functions of (kit, markSvg).
 *   4. ASSEMBLE + CACHE: build the BrandKitResponse, write it to KV (24h, best-
 *      effort), emit the canonical metric + structured log line, return.
 *
 * `markSvg` is OPTIONAL: when absent the response still carries the kit + tokens
 * + usage, but the `assets` object is empty (the four SVG variants are all
 * derived FROM the mark, so without one there is nothing to recolor).
 */
export async function deriveBrandKit(
  env: {
    CACHE: KVNamespace;
    AI?: import("@cloudflare/workers-types").Ai;
    AI_GATEWAY_ID?: string;
    BRANDKIT_MODEL?: string;
    NAMEGEN_MODEL?: string;
  },
  input: BrandKitInput & { markSvg?: string },
): Promise<BrandKitResponse> {
  const cacheKey = await brandKitCacheKey({
    name: input.name,
    // Conditional spread keeps exactOptionalPropertyTypes happy: `idea` is
    // omitted when undefined rather than passed as explicit `undefined`.
    ...(input.idea ? { idea: input.idea } : {}),
    paletteAnchor: input.paletteAnchor,
    fast: input.fast === true,
  });

  // (1) Cache-first. A hit short-circuits the LLM call entirely.
  const cachedRaw = await readBrandKit(env.CACHE, cacheKey);
  if (cachedRaw !== null) {
    try {
      const cached = JSON.parse(cachedRaw) as BrandKitResponse;
      // Defensive: a cached entry whose shape no longer matches the current
      // schema (e.g. after a deploy that changed the contract) is treated as a
      // miss rather than shipped broken. The BRANDKIT_VERSION bump in cache.ts
      // is the primary orphan signal; this is belt-and-suspenders.
      if (
        cached &&
        cached.kit &&
        Array.isArray(cached.kit.palette) &&
        cached.kit.palette.length >= 4 &&
        // Phase B: paletteOptions must also be present + well-formed for the
        // cached entry to satisfy the v2 contract. The BRANDKIT_VERSION bump to
        // v2 orphans any v1 entries, so this is belt-and-suspenders defense.
        Array.isArray(cached.paletteOptions) &&
        cached.paletteOptions.length >= 2 &&
        typeof cached.tokensCss === "string"
      ) {
        // A cached kit was authored for a PREVIOUS markSvg (or none). If the
        // caller now supplies a DIFFERENT mark, re-derive the deterministic
        // exports from the cached kit so the mark variants reflect the new
        // selection. The kit itself (palette/voice/tagline) is name-tailored
        // and stays cached. This keeps the cache hit cheap while honoring the
        // "exports follow the selected mark" product rule.
        if (input.markSvg && input.markSvg.trim().length > 0) {
          // P2 hardening: a malformed caller markSvg must NOT fail a cache hit.
          // Omit the deterministic exports on failure; the kit + tokens still
          // return (assets fields are all optional in the contract).
          try {
            cached.assets = buildDeterministicAssets(input.markSvg, cached.kit.palette);
          } catch {
            cached.assets = {};
          }
        }
        cached.cached = true;
        emitMetric("brandkit.derived", { cached: true, ok: true });
        console.log(
          JSON.stringify({
            prefix: "brandkit.call",
            name: input.name,
            cached: true,
          }),
        );
        return cached;
      }
    } catch {
      // Corrupt cache entry — fall through to a live derivation and overwrite.
    }
  }

  // (2) LLM derive. Fail-closed: a missing AI binding or an upstream/network
  // failure throws here and the route turns it into a 503. There is NO generic
  // fallback kit — the product promise is a TAILORED kit, and silently shipping
  // a default would break it.
  if (!env.AI) {
    throw new Error("brandkit: AI binding is missing (fail-closed, §14)");
  }
  const adapter = createLlmBrandKitAdapter({
    ai: env.AI,
    model: resolveBrandKitModel(env),
    ...(env.AI_GATEWAY_ID ? { gatewayId: env.AI_GATEWAY_ID } : {}),
  });

  const timer = startTimer();
  const result = await adapter.derive({
    name: input.name,
    ...(input.idea ? { idea: input.idea } : {}),
    paletteAnchor: input.paletteAnchor,
    ...(input.fast ? { fast: true } : {}),
  });
  const latencyMs = timer.elapsedMs();

  // (3) Deterministic exports + tokens. Pure functions of (kit, markSvg).
  const assets =
    input.markSvg && input.markSvg.trim().length > 0
      ? buildDeterministicAssets(input.markSvg, result.kit.palette)
      : {};
  const tokens = buildTokens(input.name, result.kit);

  // (4) Assemble response + cache + metric.
  const response: BrandKitResponse = {
    name: input.name,
    kit: result.kit,
    // Phase B: the LLM's distinct palette candidates travel in the response so
    // the UI can render them as selectable swatch rows. The cache key is
    // unchanged (still name|idea|anchor) — the options ride along in the
    // cached payload, so a cache hit returns the same option set.
    paletteOptions: result.paletteOptions as BrandPaletteOption[],
    tokensCss: tokens.css,
    tokensJson: tokens.json,
    assets,
    usage: BRANDKIT_USAGE,
    cached: false,
  };

  // Best-effort cache write. The cached payload is the response WITHOUT a
  // caller-specific markSvg (the exports are re-derived per-request from the
  // cached kit when a mark is present), so we strip the mark-derived assets
  // before storing to keep the entry mark-agnostic and stable.
  const cachePayload: BrandKitResponse = { ...response, assets: {} };
  await writeBrandKit(env.CACHE, cacheKey, JSON.stringify(cachePayload));

  emitMetric("brandkit.derived", {
    cached: false,
    ok: true,
    latencyMs,
    paletteRoles: response.kit.palette.map((c: BrandColor) => c.role).join(","),
  });
  console.log(
    JSON.stringify({
      prefix: "brandkit.call",
      name: input.name,
      cached: false,
      latencyMs,
      conceptName: response.kit.conceptName ?? null,
    }),
  );

  return response;
}
