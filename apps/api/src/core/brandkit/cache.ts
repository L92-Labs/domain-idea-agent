import { sha256Hex } from "../cache.ts";

/**
 * Brand-kit KV cache (binding spec §implementation: identical (name|idea|anchor)
 * tuples must be free on repeat — the LLM call is cheap but not free, and a
 * user iterating on exports should not re-spend on the same kit).
 *
 *   brandkit:{BRANDKIT_VERSION}:{sha256(name|idea|paletteAnchor)} -> serialized
 *   BrandKitResponse JSON   (TTL 24h)
 *
 *   - Cache HIT returns the cached response with `cached:true` and skips the
 *     LLM call entirely (no AI.run, no metric for a live call).
 *   - Failures are NEVER cached. The orchestrator only calls `writeBrandKit`
 *     after a successful LLM derivation + export/token build.
 *   - The cache key is content-addressed by the exact request inputs (name +
 *     idea + paletteAnchor) — the deterministic exports/tokens are pure
 *     functions of (kit, markSvg), so caching the assembled response keeps the
 *     markSvg out of the key (a different mark re-derives exports from the SAME
 *     cached kit, which is the desired behavior: the kit is name-tailored, the
 *     mark is independently selectable).
 *
 * Mirrors the read/write helpers in core/logo/cache.ts (logo namespace) — same
 * shape, different namespace + cache-version tag.
 */

export const BRANDKIT_TTL_SECONDS = 24 * 60 * 60;

/**
 * Bump when the response SHAPE changes to orphan stale entries (no manual flush
 * needed).
 *
 * v1 — initial brand-kit API (Jul 19, 2026).
 * v2 — Phase B palette options (Jul 19, 2026): the response now carries a
 *      `paletteOptions: [{id,label,palette,rationale}...]` array (>=2 distinct
 *      candidates). Old v1 entries lack this field and would fail the new
 *      contract on cache hit, so the version flips to orphan them.
 * v5 — direction-first strategy + messaging fields and three intentional
 *      colorways (brandkit.v2). Older kits are missing required content.
 * v6 — deterministic palette accessibility normalization (raised surfaces,
 *      primary/muted text, and accent contrast); v5 entries may fail the floor.
 */
export const BRANDKIT_VERSION = "v6";

/**
 * Build the deterministic cache key from the exact inputs that drive the LLM
 * derivation. The mark is intentionally EXCLUDED — the kit is name-tailored, so
 * a repeat with a different selected mark reuses the cached kit and just
 * re-runs the deterministic exports.
 */
export async function brandKitCacheKey(input: {
  name: string;
  idea?: string;
  paletteAnchor: string;
  fast?: boolean;
}): Promise<string> {
  // Unicode-normalize (NFKC) before lowercasing so visually-identical names
  // (compatibility/homoglyph forms) collapse to one key — prevents cache
  // fragmentation and any homoglyph-driven key confusion.
  const norm = (s: string) => s.trim().toLowerCase().normalize("NFKC");
  const canonical = `${norm(input.name)}|${norm(input.idea ?? "")}|${input.paletteAnchor}|${input.fast ? "fast" : "full"}`;
  return `brandkit:${BRANDKIT_VERSION}:${await sha256Hex(canonical)}`;
}

/** Read a cached brand-kit response. Returns null on miss or any read failure (never throws). */
export async function readBrandKit(
  kv: KVNamespace,
  key: string,
): Promise<string | null> {
  try {
    const raw = await kv.get(key);
    return typeof raw === "string" && raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Write a validated brand-kit response to the cache. Caller MUST guarantee the
 * payload is a successful, schema-valid BrandKitResponse JSON (we never cache
 * failures). Never throws — a write failure is observable via wrangler tail
 * but does not fail the request.
 */
export async function writeBrandKit(
  kv: KVNamespace,
  key: string,
  payload: string,
): Promise<void> {
  try {
    await kv.put(key, payload, { expirationTtl: BRANDKIT_TTL_SECONDS });
  } catch (e) {
    console.error(
      "brandkit cache write failed",
      key,
      (e as Error | undefined)?.message,
    );
  }
}
