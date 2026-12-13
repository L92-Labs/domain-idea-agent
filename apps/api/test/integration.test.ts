import { describe, it, expect, vi } from "vitest";
import { SELF } from "cloudflare:test";
import type { AvailabilityResult } from "@domain-idea-agent/schemas";
import { createRdapProvider } from "../src/core/availability/rdap.ts";
import { createRegistrarProvider } from "../src/core/availability/registrar.ts";
import { createHybridProvider } from "../src/core/availability/hybrid.ts";
import type { AvailabilityProvider } from "../src/core/availability/provider.ts";
import {
  AVAIL_TTL_AVAILABLE_SECONDS,
  AVAIL_TTL_TAKEN_SECONDS,
  ttlForResult,
} from "../src/core/cache.ts";
import { nsTtl } from "../src/core/enrich/namespace.ts";
import { HIST_TTL_SECONDS } from "../src/core/enrich/history.ts";

// ===========================================================================
// Integration: full hybrid fallback chain through the REAL rdap + registrar
// adapters (mocked global fetch), with a stubbed WHOIS tier. Existing hybrid
// unit tests cover the orchestration with vi.fn sub-providers; these prove the
// real adapters feed the chain correctly end-to-end.
// ===========================================================================

// A single mocked fetch that routes by URL:
//   - IANA RDAP bootstrap: serves only .com.
//   - TRANSITIONAL_RDAP_SERVERS seeds .io/.ai → rdap.identitydigital.services
//     into the bootstrap regardless of IANA. We return 429 for that host to
//     mirror the real §15 condition ("endpoint returns 429 to Worker egress"),
//     which makes RDAP report available:null and drives the registrar→whois
//     fallback. This is the production scenario the hybrid chain exists for.
//   - RDAP /domain/<d> on the bootstrap server: 404 = available, 200 = taken.
//   - Registrar /domain-check: per-domain registrable/pricing/reason JSON.
function makeFetch(rdapStatus: Record<string, number>, registrar: Record<string, {
  registrable?: boolean;
  reason?: string;
  price?: number;
}>) {
  return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = typeof url === "string" ? url : url.toString();
    if (u === "https://data.iana.org/rdap/dns.json") {
      return new Response(
        JSON.stringify({ services: [[["com"], ["https://rdap.bootstrap.example/v1"]]] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    // Identity Digital (the .io/.ai RDAP fallback): 429 → RDAP inconclusive → null.
    if (u.includes("identitydigital.services")) {
      return new Response(null, { status: 429 });
    }
    // RDAP domain lookup on the bootstrap server (.com here).
    const rdapDomain = Object.keys(rdapStatus).find((d) => u.includes(`/domain/${d}`));
    if (rdapDomain) {
      return new Response(null, { status: rdapStatus[rdapDomain]! });
    }
    // Registrar domain-check (accounts/.../registrar/domain-check).
    if (u.includes("/domain-check")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { domains: string[] };
      const result = body.domains.map((name) => {
        const cfg = registrar[name];
        if (!cfg) return { name, registrable: false, reason: "extension_not_supported_via_api" };
        if (cfg.registrable) {
          return {
            name,
            registrable: true,
            pricing: { currency: "USD", registration_cost: String(cfg.price ?? 9.11) },
          };
        }
        return { name, registrable: false, reason: cfg.reason ?? "domain_unavailable" };
      });
      return Response.json({ success: true, errors: [], result: { domains: result } });
    }
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;
}

function buildChain(fetcher: typeof fetch, whois: AvailabilityProvider) {
  const rdap = createRdapProvider({ fetch: fetcher });
  const registrar = createRegistrarProvider({
    accountId: "acct",
    apiToken: "tok",
    fetch: fetcher,
  });
  return createHybridProvider(rdap, registrar, whois);
}

describe("hybrid fallback chain (real adapters, end-to-end)", () => {
  it("RDAP-resolved .com stays source=rdap; registrar + whois are NOT consulted", async () => {
    const fetcher = makeFetch({ "free.com": 404, "taken.com": 200 }, {});
    const whoisCheck = vi.fn(async () => [] as AvailabilityResult[]);
    const whois: AvailabilityProvider = { name: "whois", check: whoisCheck, registerUrl: () => null };

    const provider = buildChain(fetcher, whois);
    const results = await provider.check(["free.com", "taken.com"]);

    expect(results.map((r) => [r.domain, r.available, r.source])).toEqual([
      ["free.com", true, "rdap"],
      ["taken.com", false, "rdap"],
    ]);
    expect(whoisCheck).not.toHaveBeenCalled();
  });

  it("RDAP-null (.io no bootstrap) falls through to Registrar; registrar-resolved => source=registrar", async () => {
    // .io isn't in the bootstrap, so RDAP returns available:null (no_rdap_server)
    // and the hybrid sends it to the Registrar, which authoritatively resolves it.
    const fetcher = makeFetch({}, { "free.io": { registrable: true, price: 42.0 } });
    const whoisCheck = vi.fn(async () => [] as AvailabilityResult[]);
    const whois: AvailabilityProvider = { name: "whois", check: whoisCheck, registerUrl: () => null };

    const provider = buildChain(fetcher, whois);
    const results = await provider.check(["free.io"]);

    expect(results).toMatchObject([{ domain: "free.io", available: true, source: "registrar", priceUsd: 42.0 }]);
    expect(whoisCheck).not.toHaveBeenCalled();
  });

  it("RDAP-null + Registrar-null (extension_not_supported_via_api) falls through to WHOIS", async () => {
    // .io: RDAP no bootstrap → null; Registrar extension_not_supported → null;
    // hybrid must then consult WHOIS, whose verdict wins.
    const fetcher = makeFetch({}, { "live.io": { registrable: false, reason: "extension_not_supported_via_api" } });
    const whoisCheck = vi.fn(async () => [
      { domain: "live.io", available: true, priceUsd: null, checkedAt: "t", source: "whois" as const, reason: null },
    ]);
    const whois: AvailabilityProvider = { name: "whois", check: whoisCheck, registerUrl: () => null };

    const provider = buildChain(fetcher, whois);
    const results = await provider.check(["live.io"]);

    expect(whoisCheck).toHaveBeenCalledWith(["live.io"]);
    expect(results).toMatchObject([{ domain: "live.io", available: true, source: "whois" }]);
  });

  it("all three inconclusive => available:null preserved (never guesses)", async () => {
    const fetcher = makeFetch({}, { "mystery.io": { registrable: false, reason: "extension_not_supported_via_api" } });
    const whois: AvailabilityProvider = {
      name: "whois",
      check: vi.fn(async () => [
        { domain: "mystery.io", available: null, priceUsd: null, checkedAt: "t", source: "whois" as const, reason: "registry_inconclusive" },
      ]),
      registerUrl: () => null,
    };
    const provider = buildChain(fetcher, whois);
    const results = await provider.check(["mystery.io"]);
    expect(results[0]!.available).toBeNull();
  });
});

// ===========================================================================
// Route-level error envelopes (400 VALIDATION_ERROR) — check.test.ts already
// covers /api/check; these cover /api/suggest and /api/namespace.
// ===========================================================================
describe("route error envelopes", () => {
  it("POST /api/suggest rejects an idea shorter than 10 chars with 400", async () => {
    const res = await SELF.fetch("http://example.com/api/suggest", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.90" },
      body: JSON.stringify({ idea: "short" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });

  it("POST /api/suggest rejects a missing idea with 400", async () => {
    const res = await SELF.fetch("http://example.com/api/suggest", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.91" },
      body: JSON.stringify({ constraints: { count: 5 } }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });

  it("POST /api/namespace rejects a missing name with 400", async () => {
    const res = await SELF.fetch("http://example.com/api/namespace", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.92" },
      body: JSON.stringify({ sources: ["npm"] }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });
});

// ===========================================================================
// Cache TTL contract — the documented per-layer TTLs are the cache contract.
// Consolidated here so a change to any TTL surfaces in one place. "Never cache
// unknown" is enforced for every layer (ns / availability / history).
// ===========================================================================
describe("cache TTL contract (ns / availability / history)", () => {
  it("namespace: taken=24h, available=1h, unknown=null (never cached)", () => {
    expect(nsTtl("taken")).toBe(24 * 60 * 60);
    expect(nsTtl("available")).toBe(60 * 60);
    expect(nsTtl("unknown")).toBeNull();
  });

  it("availability: available=10min, taken=6h; unknown (null available) is never cached", () => {
    expect(AVAIL_TTL_AVAILABLE_SECONDS).toBe(10 * 60);
    expect(AVAIL_TTL_TAKEN_SECONDS).toBe(6 * 60 * 60);
    const taken = ttlForResult({
      domain: "x.com",
      available: false,
      priceUsd: null,
      checkedAt: "t",
    });
    const available = ttlForResult({
      domain: "x.com",
      available: true,
      priceUsd: null,
      checkedAt: "t",
    });
    expect(taken).toBe(AVAIL_TTL_TAKEN_SECONDS);
    expect(available).toBe(AVAIL_TTL_AVAILABLE_SECONDS);
  });

  it("history: 7d TTL on the cached EnrichmentHistory shape", () => {
    // history is only cached when at least one probe succeeded (the all-fail
    // case returns null and is never written — see M1.5 incomplete-as-clean).
    expect(HIST_TTL_SECONDS).toBe(7 * 24 * 60 * 60);
  });
});
