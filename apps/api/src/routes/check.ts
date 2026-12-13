import { Hono } from "hono";
import { checkRequestSchema, type AvailabilityResult } from "@domain-idea-agent/schemas";
import type { Env } from "../index.ts";
import { getProvider } from "../core/availability/index.ts";
import { validateDomain } from "../core/availability/provider.ts";
import { readAvail, writeAvail } from "../core/cache.ts";
import { parseBody } from "../lib/validate.ts";
import { errorResponse } from "../lib/errors.ts";
import { emitMetric } from "../lib/metrics.ts";

/**
 * POST /api/check (spec §4)
 *   req: { names: string[] (1–100 FQDNs) }
 *   res: { results: AvailabilityResult[] }   (input order preserved)
 *
 * Cache-first per domain (spec §6); uncached domains go to the provider in one batch.
 * Rate limiting (§10) is layered on in a later M1 step.
 */
export const checkRoute = new Hono<{ Bindings: Env }>();

checkRoute.post("/api/check", async (c) => {
  const parsed = await parseBody(c, checkRequestSchema);
  if (!parsed.ok) return errorResponse(c, "VALIDATION_ERROR", parsed.error, 400);

  // Normalize + validate (SSRF guard); drop invalid, dedupe, preserve order.
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const raw of parsed.data.names) {
    const d = validateDomain(raw);
    if (d && !seen.has(d)) {
      seen.add(d);
      cleaned.push(d);
    }
  }
  if (cleaned.length === 0) {
    return errorResponse(c, "VALIDATION_ERROR", "no valid domain names", 400);
  }

  // 1) Cache read
  const cached = new Map<string, AvailabilityResult>();
  const uncached: string[] = [];
  for (const d of cleaned) {
    const hit = await readAvail(c.env.CACHE, d);
    if (hit) cached.set(d, hit);
    else uncached.push(d);
  }

  // 2) Provider check for the misses
  if (uncached.length > 0) {
    const provider = getProvider(c.env);
    const fresh = await provider.check(uncached);
    await Promise.all(fresh.map((r) => writeAvail(c.env.CACHE, r)));
    for (const r of fresh) cached.set(r.domain, r);
    // M3.8 — cache + source.unknown rollup for /api/check. Emitted only when a
    // provider call actually ran (the cached-only path emits nothing because
    // there is no new information). `unknownCount` is the number of fresh
    // domains that came back `available: null` after the full hybrid chain.
    const unknownCount = fresh.filter((r) => r.available === null).length;
    emitMetric("cache", { surface: "avail", hit: cached.size - fresh.length, miss: fresh.length });
    if (unknownCount > 0) {
      emitMetric("source.unknown", { surface: "avail", count: unknownCount });
    }
  }

  // 3) Assemble in input order (already deduped above)
  const results: AvailabilityResult[] = [];
  for (const d of cleaned) {
    const r = cached.get(d);
    if (r) results.push(r);
  }

  return c.json({ results });
});
