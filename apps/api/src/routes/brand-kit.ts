import { Hono } from "hono";
import {
  brandKitRequestSchema,
  type BrandKitResponse,
} from "@domain-idea-agent/schemas";
import type { Env } from "../index.ts";
import { parseBody } from "../lib/validate.ts";
import { errorResponse } from "../lib/errors.ts";
import { deriveBrandKit } from "../core/brandkit/index.ts";
import { buildBrandMd } from "../core/brandkit/brandmd.ts";

/**
 * POST /api/brand-kit (binding: Notion "Logo Identity Spec — Jul 19, 2026";
 * docs/branding.md; §14 + ADR-9).
 *
 *   req: brandKitRequestSchema  ({ name, idea?, markSvg?, paletteAnchor? })
 *   res: brandKitResponseSchema ({ name, kit, tokensCss, tokensJson, brandMd,
 *                                  assets, usage, cached })
 *
 * NOT Pro-gated (the LLM call is cheap Kimi via Workers AI / AI Gateway — the
 * same engine as /api/suggest), but IS rate-limited (anon 20/h, pro 60/h) so
 * the per-IP LLM spend stays bounded. Rate limiting is mounted in app.ts; this
 * handler runs only after the bucket stamp succeeds.
 *
 * Product intent (binding): the kit is TAILOR-MADE — the LLM authors a unique
 * palette / typography / voice / tagline per (name + idea). Only the SVG
 * exports (recolored mark / mono / inverse / favicon) + the token strings are
 * DETERMINISTIC transforms (docs/branding.md §implementation).
 *
 * Fail-closed (§14): on any LLM failure (missing AI binding, network ambiguity,
 * or persistent malformed JSON after the adapter's single retry) the route
 * returns 503 SERVICE_UNAVAILABLE with a clear message. There is NO silent
 * generic-kit fallback — shipping a default menu of the same options for every
 * brand would break the "tailored" product promise.
 *
 * Cache-first: identical (name|idea|paletteAnchor) tuples hit KV (24h) and skip
 * the LLM call entirely. The deterministic exports are re-derived per-request
 * from the cached kit when a markSvg is supplied, so iterating on a mark with
 * the same name stays free.
 */
export const brandKitRoute = new Hono<{ Bindings: Env }>();

brandKitRoute.post("/api/brand-kit", async (c) => {
  const parsed = await parseBody(c, brandKitRequestSchema);
  if (!parsed.ok) return errorResponse(c, "VALIDATION_ERROR", parsed.error, 400);

  const req = parsed.data;
  // zod `.default("surprise")` on paletteAnchor guarantees it is defined at
  // runtime; the non-null assertion papers over TS's exactOptionalPropertyTypes
  // inference of the defaulted optional (same idiom as routes/logo.ts).
  const paletteAnchor = req.paletteAnchor!;

  try {
    const response: BrandKitResponse = await deriveBrandKit(c.env, {
      name: req.name,
      ...(req.idea ? { idea: req.idea } : {}),
      paletteAnchor,
      ...(req.markSvg ? { markSvg: req.markSvg } : {}),
      ...(req.fast ? { fast: true } : {}),
    });
    // brandMd is a deterministic function of (name, kit) — regenerate it per
    // request (works for both live and cache-hit responses) and keep it OUT of
    // the KV cache payload, exactly like the mark-derived SVG exports.
    return c.json({ ...response, brandMd: buildBrandMd(response.name, response.kit) });
  } catch (err) {
    const message = (err as Error | undefined)?.message ?? "unknown";
    console.error(
      JSON.stringify({
        prefix: "brandkit.call.failed",
        name: req.name,
        error: message,
      }),
    );
    // Fail-closed (§14): surface the failure as 503. The product promise is a
    // tailored kit; we do NOT fall back to a generic/default kit silently.
    return errorResponse(
      c,
      "SERVICE_UNAVAILABLE",
      "Brand-kit generation is temporarily unavailable. Please try again shortly.",
      503,
    );
  }
});
