import type { EnrichmentHistory } from "@domain-idea-agent/schemas";

/**
 * §8b — history + liability probes for a single FQDN.
 *
 *   wayback (archive.org)  → hadWaybackSnapshots, firstSeenYear
 *   crt.sh                 → hadTlsCert
 *   Cloudflare DoH (A/MX)  → resolvesNow, hasMx
 *
 * Liability derivation (spec §8b): "clean" = no wayback, no certs, no DNS;
 * "prior_use" = any present; "unknown" = sources errored.
 *
 * KV cache: key `hist:{domain}`, TTL 7d. Cached shape is EnrichmentHistory (no
 * liability — liability is derived from history + is stable enough to recompute).
 *
 * Per-source hard timeout 1500ms (spec §8b). Every probe is fail-soft: a flaky
 * source contributes false flags rather than throwing.
 */

const HISTORY_TIMEOUT_MS = 1500;
/** Exported so the cache-TTL contract test can assert the documented 7d window. */
export const HIST_TTL_SECONDS = 7 * 24 * 60 * 60;

const DOH_URL = "https://cloudflare-dns.com/dns-query";
const DOH_HEADERS = { Accept: "application/dns-json" } as const;

function timeoutSignal(): AbortSignal {
  return AbortSignal.timeout(HISTORY_TIMEOUT_MS);
}

// --- Wayback ---------------------------------------------------------------------

type WaybackResult = { snapshots: boolean; firstYear: number | null };

async function probeWayback(domain: string): Promise<WaybackResult | null> {
  // archive.org/wayback/available returns the closest snapshot, plus the full
  // list of years via the timeline only when present. We treat any snapshot as
  // "had snapshots = true" and derive firstSeenYear from the earliest timestamp.
  // Returns null when the probe errored (so the orchestrator can mark liability
  // "unknown" rather than falsely "clean").
  const url = `https://archive.org/wayback/available?url=${encodeURIComponent(domain)}`;
  try {
    const res = await fetch(url, { signal: timeoutSignal(), headers: { Accept: "application/json" } });
    if (!res.ok) return { snapshots: false, firstYear: null };
    const data = (await res.json()) as {
      archived_snapshots?: {
        closest?: { available?: boolean; timestamp?: string };
      };
    };
    const snap = data.archived_snapshots?.closest;
    if (!snap?.available || !snap.timestamp) {
      return { snapshots: false, firstYear: null };
    }
    const ts = snap.timestamp; // YYYYMMDDhhmmss
    const year = Number.parseInt(ts.slice(0, 4), 10);
    return { snapshots: true, firstYear: Number.isNaN(year) ? null : year };
  } catch {
    return null;
  }
}

// --- crt.sh ----------------------------------------------------------------------

async function probeCrt(domain: string): Promise<boolean | null> {
  // crt.sh is flaky and sometimes returns 502 under load; null means the probe
  // errored (no evidence either way).
  const url = `https://crt.sh/?q=${encodeURIComponent(domain)}&output=json`;
  try {
    const res = await fetch(url, { signal: timeoutSignal(), headers: { Accept: "application/json" } });
    if (!res.ok) return false;
    const data = (await res.json()) as unknown;
    return Array.isArray(data) && data.length > 0;
  } catch {
    return null;
  }
}

// --- DoH (Cloudflare) ------------------------------------------------------------

async function dohQuery(name: string, type: "A" | "MX"): Promise<boolean | null> {
  const url = `${DOH_URL}?name=${encodeURIComponent(name)}&type=${type}`;
  try {
    const res = await fetch(url, { signal: timeoutSignal(), headers: DOH_HEADERS });
    if (!res.ok) return false;
    const data = (await res.json()) as { Answer?: { type?: number }[] };
    // DNS JSON wire types: A=1, MX=15. An empty Answer array also means "no record".
    const want = type === "A" ? 1 : 15;
    const ans = data.Answer ?? [];
    return ans.some((a) => a?.type === want);
  } catch {
    return null;
  }
}

async function probeDns(domain: string): Promise<{ resolvesNow: boolean; hasMx: boolean } | null> {
  // Run both queries in parallel; if BOTH error, we treat the whole DNS probe
  // as failed (so liability stays "unknown"). One leg failing is fine.
  const [a, mx] = await Promise.all([dohQuery(domain, "A"), dohQuery(domain, "MX")]);
  if (a === null && mx === null) return null;
  return {
    resolvesNow: a ?? false,
    hasMx: mx ?? false,
  };
}

// --- public entry ----------------------------------------------------------------

/**
 * Run every history probe concurrently (each has its own 1500ms timeout) and
 * return the EnrichmentHistory shape, or `null` if EVERY probe errored (so the
 * orchestrator can mark liability "unknown" rather than falsely "clean").
 * Never throws.
 */
export async function probeHistory(domain: string): Promise<EnrichmentHistory | null> {
  const [wayback, tls, dns] = await Promise.all([
    probeWayback(domain),
    probeCrt(domain),
    probeDns(domain),
  ]);
  if (wayback === null && tls === null && dns === null) {
    return null; // no signal at all → caller marks liability "unknown"
  }
  const w: WaybackResult = wayback ?? { snapshots: false, firstYear: null };
  return {
    hadWaybackSnapshots: w.snapshots,
    firstSeenYear: w.firstYear,
    hadTlsCert: tls ?? false,
    resolvesNow: dns?.resolvesNow ?? false,
    hasMx: dns?.hasMx ?? false,
    // M1.5: per-probe success state. null probe result ⇒ 'fail' (its boolean
    // flag above is a conservative false, not a confirmed absence).
    probes: {
      wayback: wayback === null ? "fail" : "ok",
      crt: tls === null ? "fail" : "ok",
      dns: dns === null ? "fail" : "ok",
    },
  };
}

/**
 * Derive the liability badge from history (spec §8b).
 *   prior_use  = any positive signal present (wayback / cert / DNS / MX)
 *   clean      = no signal present AND every required probe returned a
 *                definitive answer (we have complete negative evidence)
 *   unknown    = no signal present AND at least one required probe errored
 *                (the missing evidence — crt.sh / DoH — might have shown prior
 *                use, so we cannot honestly claim "clean")
 *
 * The per-probe `probes` map (M1.5) is consulted only on the no-signal path,
 * where it distinguishes "really clean" (all probes 'ok' with empty answers)
 * from "incomplete" (some probe 'fail'). A positive signal always wins: even if
 * crt.sh errored, a Wayback snapshot is definitive evidence of prior use, so we
 * return "prior_use" rather than downgrading to "unknown". Legacy cached
 * entries written before M1.5 have no `probes` field — absence leaves the
 * historical behavior unchanged (all-false ⇒ clean) so old cache reads don't
 * suddenly degrade. Spec §8b: "never cache an incomplete result as clean".
 */
export function deriveLiability(h: EnrichmentHistory): "clean" | "prior_use" | "unknown" {
  const anyPresent = h.hadWaybackSnapshots || h.hadTlsCert || h.resolvesNow || h.hasMx;
  if (anyPresent) return "prior_use";
  // No positive signal — only claim "clean" when every required history probe
  // ran successfully. Any 'fail' means required evidence (crt.sh / DoH) is
  // missing and the domain might actually have prior use we couldn't see.
  if (h.probes && Object.values(h.probes).some((p) => p === "fail")) {
    return "unknown";
  }
  return "clean";
}

// --- KV cache --------------------------------------------------------------------

export function histKey(domain: string): string {
  return `hist:${domain.toLowerCase()}`;
}

export async function readHistory(
  kv: KVNamespace,
  domain: string,
): Promise<EnrichmentHistory | null> {
  const raw = await kv.get(histKey(domain), "json");
  return (raw as EnrichmentHistory | null) ?? null;
}

export async function writeHistory(
  kv: KVNamespace,
  domain: string,
  h: EnrichmentHistory,
): Promise<void> {
  await kv.put(histKey(domain), JSON.stringify(h), { expirationTtl: HIST_TTL_SECONDS });
}
