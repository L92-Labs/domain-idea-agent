import { sha256Hex } from "../cache.ts";

/**
 * Logo SVG cache (binding spec §implementation: identical prompts must be free
 * on repeat).
 *
 *   logo:{sha256(model|prompt|size|palette)} -> raw SVG text   (TTL 7d)
 *
 *   - Cache HIT returns the SVG with `cached:true` and `costUsd:0` (no spend).
 *   - Failures are NEVER cached. The route only calls `writeLogo` after the
 *     adapter returned a validated SVG.
 *   - The cache key is content-addressed by EVERYTHING that influences the
 *     model output (model + prompt + size + palette), so bumping any of those
 *     naturally orphans old entries (no manual version bump needed).
 *
 * Mirrors the read/write helpers in core/cache.ts (avail / sugg) and
 * core/enrich/namespace.ts (ns) — same shape, different namespace.
 */

export const LOGO_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * Build the deterministic cache key from the exact inputs that produce the
 * image. Palette is canonicalized (ink/forest/bg) so equal palettes hit the
 * same key regardless of field order. A missing palette (model chooses colors)
 * is represented as the literal string "auto" — distinct from any explicit
 * palette hash, so a request that lets the model choose never collides with a
 * request that forced one.
 *
 * `salt` (optional): an extra discriminant appended ONLY when present, so the
 * Pro refine route can fold its distinct inputs (the source markSvg + the
 * primary/accent palette) into the key without changing existing keys. Callers
 * that omit `salt` get byte-identical keys to before this field was added.
 */
export async function logoCacheKey(input: {
  model: string;
  prompt: string;
  size: string;
  palette?: { ink: string; forest?: string; bg?: string };
  salt?: string;
}): Promise<string> {
  const paletteCanon = input.palette
    ? JSON.stringify({
        ink: input.palette.ink.toLowerCase(),
        forest: (input.palette.forest ?? "").toLowerCase(),
        bg: (input.palette.bg ?? "").toLowerCase(),
      })
    : "auto";
  const canonical = input.salt
    ? `${input.model}|${input.prompt}|${input.size}|${paletteCanon}|${input.salt}`
    : `${input.model}|${input.prompt}|${input.size}|${paletteCanon}`;
  return `logo:${await sha256Hex(canonical)}`;
}

/** Read a cached SVG. Returns null on miss or any read failure (never throws). */
export async function readLogo(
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
 * Write a validated SVG to the cache. Caller MUST guarantee `svg` is a valid
 * SVG that was returned by the adapter (we never cache failures). Never
 * throws — a write failure is observable via wrangler tail but does not fail
 * the request.
 */
export async function writeLogo(
  kv: KVNamespace,
  key: string,
  svg: string,
): Promise<void> {
  try {
    await kv.put(key, svg, { expirationTtl: LOGO_TTL_SECONDS });
  } catch (e) {
    console.error(
      "logo cache write failed",
      key,
      (e as Error | undefined)?.message,
    );
  }
}
