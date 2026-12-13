import type { AvailabilityResult } from "@domain-idea-agent/schemas";

/**
 * KV key conventions + TTLs (spec §6).
 *   avail:{domain}  -> AvailabilityResult  (6h if taken, 10min if available)
 *   sugg:{sha256(normalize(idea)+json(constraints))} -> suggest response (24h)  [M1 /api/suggest]
 *
 * Available domains go fast: short TTL so we never serve a stale "available" positive.
 */
export const AVAIL_KEY = (domain: string) => `avail:${domain.toLowerCase()}`;
export const AVAIL_TTL_TAKEN_SECONDS = 6 * 60 * 60;
export const AVAIL_TTL_AVAILABLE_SECONDS = 10 * 60;

export function ttlForResult(r: AvailabilityResult): number {
  if (r.available === null) {
    throw new Error("unknown availability must not be cached");
  }
  return r.available ? AVAIL_TTL_AVAILABLE_SECONDS : AVAIL_TTL_TAKEN_SECONDS;
}

export async function readAvail(
  kv: KVNamespace,
  domain: string,
): Promise<AvailabilityResult | null> {
  const raw = await kv.get(AVAIL_KEY(domain), "json");
  return (raw as AvailabilityResult | null) ?? null;
}

export async function writeAvail(
  kv: KVNamespace,
  r: AvailabilityResult,
): Promise<void> {
  // Provider failures and unsupported TLDs must be retried on the next request.
  if (r.available === null) return;
  await kv.put(AVAIL_KEY(r.domain), JSON.stringify(r), {
    expirationTtl: ttlForResult(r),
  });
}

// --- name-generation cache (spec §6): 24h; never stores availability/enrichment ---
export const SUGG_TTL_SECONDS = 24 * 60 * 60;
// Bump when the response shape OR the name-gen prompt/contract changes to orphan
// stale entries. v8: namegen.v2 adds naming rationales, diverse devices, and
// a modern plain-language quality bar; older pools must not bypass the prompt.
const SUGG_VERSION = "v8";

export async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const buf = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function suggKey(idea: string, constraints: unknown): Promise<string> {
  const normalized = `${idea.trim().toLowerCase()}|${JSON.stringify(constraints)}`;
  return `sugg:${SUGG_VERSION}:${await sha256Hex(normalized)}`;
}

export async function readSugg<T = unknown>(kv: KVNamespace, key: string): Promise<T | null> {
  const raw = await kv.get(key, "json");
  return (raw as T | null) ?? null;
}

export async function writeSugg(kv: KVNamespace, key: string, value: unknown): Promise<void> {
  await kv.put(key, JSON.stringify(value), { expirationTtl: SUGG_TTL_SECONDS });
}
