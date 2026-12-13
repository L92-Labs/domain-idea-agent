import type { AvailabilityResult } from "@domain-idea-agent/schemas";
import type { AvailabilityProvider } from "./provider.ts";
import { normalizeDomain } from "./provider.ts";

/**
 * RDAP availability provider (ADR-4 fallback).
 *
 * - Per-TLD RDAP server is resolved via the IANA bootstrap (data.iana.org/rdap/dns.json).
 * - A 200 from `{server}/domain/{domain}` => registered (taken).
 * - A 404 => available. Anything else => unknown (reported as taken=false conservatively
 *   only on 404; other statuses throw so the caller can retry / not cache a lie).
 *
 * No auth required. RDAP cannot produce a visitor-safe transactional handoff,
 * so registerUrl() deliberately returns null until an account-agnostic URL exists.
 */

const IANA_RDAP_BOOTSTRAP = "https://data.iana.org/rdap/dns.json";
const RDAP_FETCH_TIMEOUT_MS = 8000;
const RDAP_BOOTSTRAP_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CONCURRENCY = 8;

// Narrow, verified registry fallbacks for ccTLD transitions not yet reliably
// represented by the IANA bootstrap at every edge. Identity Digital's official
// RDAP service currently answers both zones. IANA data still wins if it provides
// a different server later.
const TRANSITIONAL_RDAP_SERVERS: Readonly<Record<string, string>> = {
  ai: "https://rdap.identitydigital.services/rdap",
  io: "https://rdap.identitydigital.services/rdap",
};

type RdapBootstrap = { services: [string[], string[]][] };

async function loadBootstrap(
  fetcher: typeof fetch,
): Promise<Map<string, string>> {
  const res = await fetcher(IANA_RDAP_BOOTSTRAP, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(RDAP_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`rdap bootstrap fetch failed: ${res.status}`);
  }
  const data = (await res.json()) as RdapBootstrap;
  const map = new Map<string, string>(Object.entries(TRANSITIONAL_RDAP_SERVERS));
  for (const [tlds, servers] of data.services ?? []) {
    const server = servers[0];
    if (!server) continue;
    for (const tld of tlds) map.set(tld.toLowerCase(), server.replace(/\/$/, ""));
  }
  return map;
}

function tldOf(domain: string): string | null {
  const parts = domain.split(".");
  // treat the last label as the TLD (good enough for v1; multi-part TLDs like .co.uk
  // are handled at the registry-RDAP level anyway since the registry knows its zone).
  const last = parts[parts.length - 1];
  return last ? last.toLowerCase() : null;
}

async function checkOne(
  domain: string,
  server: string,
  fetcher: typeof fetch,
): Promise<AvailabilityResult> {
  const url = `${server}/domain/${encodeURIComponent(domain)}`;
  let status: number;
  let res: Response;
  try {
    res = await fetcher(url, {
      headers: { Accept: "application/rdap+json" },
      signal: AbortSignal.timeout(RDAP_FETCH_TIMEOUT_MS),
    });
    status = res.status;
  } catch (error) {
    // Network/timeout — surface as unknown rather than guessing. Caller won't cache.
    console.warn("RDAP request failed", {
      tld: domain.split(".").at(-1) ?? "unknown",
      name: error instanceof Error ? error.name : "unknown",
      message: error instanceof Error ? error.message : String(error),
    });
    throw new Error(`rdap check failed for ${domain}`, { cause: error });
  }
  if (status === 404) {
    return result(domain, true, null);
  }
  if (status >= 200 && status < 300) {
    // P3 — drop-date intel: a registered domain's RDAP document carries an
    // `events` array; the `expiration` entry is the registry-reported expiry.
    // Best-effort parse: any failure leaves expiresAt null and the taken
    // verdict unchanged.
    let expiresAt: string | null = null;
    try {
      const data = (await res.json()) as {
        events?: { eventAction?: string; eventDate?: string }[];
      };
      const raw = data.events?.find((e) => e.eventAction === "expiration")?.eventDate;
      if (raw && !Number.isNaN(Date.parse(raw))) {
        expiresAt = new Date(raw).toISOString();
      }
    } catch {
      // Body unparsable — expiry unknown, availability still taken.
    }
    return result(domain, false, null, expiresAt);
  }
  // 429/5xx/etc — don't lie about availability.
  console.warn("RDAP request was inconclusive", {
    tld: domain.split(".").at(-1) ?? "unknown",
    status,
  });
  throw new Error(`rdap check inconclusive for ${domain}: ${status}`);
}

function result(
  domain: string,
  available: boolean | null,
  reason: string | null,
  expiresAt: string | null = null,
): AvailabilityResult {
  return {
    domain,
    available,
    priceUsd: null, // RDAP can't price; Registrar provider fills this in.
    checkedAt: new Date().toISOString(),
    source: "rdap",
    reason,
    ...(expiresAt ? { expiresAt } : {}),
  };
}

export interface RdapOptions {
  /** Inject a fetch impl (tests). Defaults to global fetch. */
  fetch?: typeof fetch;
  /** Refresh the IANA bootstrap instead of pinning it for the isolate lifetime. */
  bootstrapTtlMs?: number;
  /** Inject a clock for bootstrap-cache tests. */
  now?: () => number;
}

export function createRdapProvider(opts: RdapOptions = {}): AvailabilityProvider {
  const fetcher = opts.fetch ?? fetch;
  const bootstrapTtlMs = opts.bootstrapTtlMs ?? RDAP_BOOTSTRAP_TTL_MS;
  const now = opts.now ?? Date.now;
  // Cache per isolate, but refresh daily: TLDs can gain/change RDAP service while
  // a warm Worker isolate remains alive. A rejected fetch is never retained.
  let bootstrapCache: {
    loadedAt: number;
    promise: Promise<Map<string, string>>;
  } | null = null;
  const getBootstrap = () => {
    const timestamp = now();
    if (!bootstrapCache || timestamp - bootstrapCache.loadedAt >= bootstrapTtlMs) {
      const promise = loadBootstrap(fetcher).catch((error: unknown) => {
        if (bootstrapCache?.promise === promise) bootstrapCache = null;
        throw error;
      });
      bootstrapCache = { loadedAt: timestamp, promise };
    }
    return bootstrapCache.promise;
  };

  return {
    name: "rdap",

    async check(domains: string[]): Promise<AvailabilityResult[]> {
      const cleaned = domains.map(normalizeDomain);
      const bootstrap = await getBootstrap();

      // Build (domain, server) pairs; skip domains whose TLD has no RDAP server.
      const queue: { domain: string; server: string }[] = [];
      const out = new Map<string, AvailabilityResult>();
      for (const domain of cleaned) {
        const tld = tldOf(domain);
        const server = tld ? (bootstrap.get(tld) ?? null) : null;
        if (!server) {
          // No RDAP server for this TLD → honest "unknown" (null), never guess.
          // Open Question §15: .ai / .gg / .to / .sh may need a WHOIS fallback.
          out.set(domain, result(domain, null, "no_rdap_server"));
          continue;
        }
        queue.push({ domain, server });
      }

      // Limited-concurrency batch.
      for (let i = 0; i < queue.length; i += MAX_CONCURRENCY) {
        const batch = queue.slice(i, i + MAX_CONCURRENCY);
        const settled = await Promise.allSettled(
          batch.map((b) => checkOne(b.domain, b.server, fetcher)),
        );
        settled.forEach((s, idx) => {
          const domain = batch[idx]!.domain;
          if (s.status === "fulfilled") out.set(domain, s.value);
          else out.set(domain, result(domain, null, "rdap_inconclusive"));
        });
      }

      // Preserve input order.
      return cleaned.map((d) => out.get(d)!).filter(Boolean);
    },

    registerUrl(_domain: string): string | null {
      return null;
    },
  };
}
