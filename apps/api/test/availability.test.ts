import { describe, it, expect, vi } from "vitest";
import { createRdapProvider } from "../src/core/availability/rdap.ts";
import {
  createRegistrarProvider,
  CF_REGISTRAR_HANDOFF_URL,
} from "../src/core/availability/registrar.ts";
import { createHybridProvider } from "../src/core/availability/hybrid.ts";
import { createWhoisProvider } from "../src/core/availability/whois.ts";
import { getProvider } from "../src/core/availability/index.ts";
import type { AvailabilityProvider } from "../src/core/availability/provider.ts";
import { normalizeDomain } from "../src/core/availability/provider.ts";
import {
  AVAIL_TTL_AVAILABLE_SECONDS,
  AVAIL_TTL_TAKEN_SECONDS,
  ttlForResult,
  writeAvail,
} from "../src/core/cache.ts";

// Build a mocked fetch that serves the IANA bootstrap + per-domain RDAP responses.
function mockFetch(map: Record<string, number>) {
  const bootstrap = {
    services: [
      [["com"], ["https://rdap.example.com/v1"]],
      [["io"], ["https://rdap.example.io/v1"]],
    ],
  };
  return vi.fn(async (url: string | URL | Request) => {
    const u = typeof url === "string" ? url : url.toString();
    if (u === "https://data.iana.org/rdap/dns.json") {
      return new Response(JSON.stringify(bootstrap), { status: 200 });
    }
    const domain = Object.keys(map).find((d) => u.includes(`/domain/${d}`));
    if (!domain) return new Response(null, { status: 404 });
    return new Response(null, { status: map[domain]! });
  }) as unknown as typeof fetch;
}

describe("normalizeDomain", () => {
  it("trims, lowercases, strips dots", () => {
    expect(normalizeDomain("  Example.COM ")).toBe("example.com");
    expect(normalizeDomain(".root.")).toBe("root");
  });
});

describe("rdap provider", () => {
  it("404 => available, 200 => taken", async () => {
    const p = createRdapProvider({
      fetch: mockFetch({ "free.com": 404, "taken.com": 200 }),
    });
    const res = await p.check(["free.com", "taken.com"]);
    expect(res).toHaveLength(2);
    expect(res[0]!.available).toBe(true);
    expect(res[0]!.priceUsd).toBeNull();
    expect(res[0]!.source).toBe("rdap");
    expect(res[0]!.reason).toBeNull();
    expect(res[1]!.available).toBe(false);
  });

  it("preserves input order", async () => {
    const p = createRdapProvider({
      fetch: mockFetch({ "a.com": 404, "b.com": 200 }),
    });
    const res = await p.check(["b.com", "a.com"]);
    expect(res.map((r) => r.domain)).toEqual(["b.com", "a.com"]);
  });

  it("returns available:null when the TLD has no RDAP server (honest unknown)", async () => {
    const p = createRdapProvider({ fetch: mockFetch({ "free.com": 404 }) });
    const res = await p.check(["mystery.xyz"]); // .xyz not in the mock bootstrap
    expect(res[0]!.available).toBeNull();
    expect(res[0]!.reason).toBe("no_rdap_server");
  });

  it("refreshes the IANA bootstrap instead of pinning stale TLD coverage forever", async () => {
    let now = 0;
    let bootstrapCalls = 0;
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      const u = typeof url === "string" ? url : url.toString();
      if (u === "https://data.iana.org/rdap/dns.json") {
        bootstrapCalls += 1;
        const services =
          bootstrapCalls === 1
            ? []
            : [[["test"], ["https://rdap.example.test/v1"]]];
        return new Response(JSON.stringify({ services }), { status: 200 });
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;
    const p = createRdapProvider({
      fetch: fetcher,
      bootstrapTtlMs: 100,
      now: () => now,
    });

    expect((await p.check(["fresh.test"]))[0]!.available).toBeNull();
    now = 101;
    expect((await p.check(["fresh.test"]))[0]!.available).toBe(true);
    expect(bootstrapCalls).toBe(2);
  });

  it("uses the verified registry fallback when IANA omits transitional ccTLDs", async () => {
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      const u = typeof url === "string" ? url : url.toString();
      if (u === "https://data.iana.org/rdap/dns.json") {
        return Response.json({ services: [] });
      }
      expect(u).toBe(
        "https://rdap.identitydigital.services/rdap/domain/available.io",
      );
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;

    const result = await createRdapProvider({ fetch: fetcher }).check([
      "available.io",
    ]);
    expect(result[0]).toMatchObject({
      domain: "available.io",
      available: true,
      source: "rdap",
      reason: null,
    });
  });

  it("does not expose an operator-account registration link in RDAP mode", () => {
    const p = createRdapProvider();
    expect(p.registerUrl("free.com")).toBeNull();
    expect(p.registerUrl("free.gg")).toBeNull();
  });
});

describe("registrar provider", () => {
  it("maps authoritative availability, pricing, and non-availability reasons", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { domains: string[] };
      const domains = body.domains.map((name) => {
        if (name === "free.com") {
          return {
            name,
            registrable: true,
            pricing: { currency: "USD", registration_cost: "8.57" },
          };
        }
        if (name === "taken.com") {
          return { name, registrable: false, reason: "domain_unavailable" };
        }
        return {
          name,
          registrable: false,
          reason: "extension_not_supported_via_api",
        };
      });
      return Response.json({ success: true, errors: [], result: { domains } });
    }) as unknown as typeof fetch;
    const provider = createRegistrarProvider({
      accountId: "account-id",
      apiToken: "registrar-token",
      fetch: fetcher,
    });

    const results = await provider.check(["free.com", "taken.com", "maybe.io"]);
    expect(results).toMatchObject([
      {
        domain: "free.com",
        available: true,
        priceUsd: 8.57,
        source: "registrar",
        reason: null,
      },
      {
        domain: "taken.com",
        available: false,
        priceUsd: null,
        reason: "domain_unavailable",
      },
      {
        domain: "maybe.io",
        available: null,
        priceUsd: null,
        reason: "extension_not_supported_via_api",
      },
    ]);
  });

  it("batches at 20 domains per authoritative request", async () => {
    const batchSizes: number[] = [];
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { domains: string[] };
      batchSizes.push(body.domains.length);
      return Response.json({
        success: true,
        errors: [],
        result: {
          domains: body.domains.map((name) => ({
            name,
            registrable: false,
            reason: "domain_unavailable",
          })),
        },
      });
    }) as unknown as typeof fetch;
    const provider = createRegistrarProvider({
      accountId: "account-id",
      apiToken: "registrar-token",
      fetch: fetcher,
    });

    await provider.check(Array.from({ length: 21 }, (_, i) => `name-${i}.com`));
    expect(batchSizes).toEqual([20, 1]);
  });

  it("fails closed on invalid Registrar credentials", async () => {
    const provider = createRegistrarProvider({
      accountId: "account-id",
      apiToken: "bad-token",
      fetch: vi.fn(async () =>
        Response.json(
          { success: false, errors: [{ message: "Authentication error" }] },
          { status: 403 },
        ),
      ) as unknown as typeof fetch,
    });

    await expect(provider.check(["x.com"])).rejects.toThrow(/authentication failed/i);
  });

  describe("registerUrl — account-neutral handoff (M2.11)", () => {
    // The registrar provider is the only place a real purchase deep-link is
    // synthesized. The handoff MUST be account-neutral (no operator account ID
    // in the URL or any public field) and MUST be gated by the M1.8 catalog so
    // non-purchasable endings (.ai/.io/…) return null instead of a dead link.
    const provider = createRegistrarProvider({
      accountId: "operator-account-id",
      apiToken: "registrar-token",
      fetch: vi.fn(async () =>
        Response.json({ success: true, errors: [], result: { domains: [] } }),
      ) as unknown as typeof fetch,
    });

    it("returns the account-neutral Cloudflare Registrar URL for purchasable TLDs", () => {
      const url = provider.registerUrl("example.com");
      expect(url).toBe(CF_REGISTRAR_HANDOFF_URL);
      // Account-neutral: the URL MUST NOT carry the operator account ID and
      // MUST NOT embed the domain (we hand off via clipboard in the web UI).
      expect(url).toMatch(/^https:\/\/dash\.cloudflare\.com\//);
      expect(url).not.toContain("operator-account-id");
      expect(url).not.toContain("example.com");
    });

    it("covers commonly-sold TLDs (.com/.dev/.app/.co/.xyz/.tech)", () => {
      for (const tld of ["com", "dev", "app", "co", "xyz", "tech"]) {
        expect(provider.registerUrl(`name.${tld}`)).toBe(CF_REGISTRAR_HANDOFF_URL);
      }
    });

    it("returns null for non-purchasable endings (.ai/.io/.gg/.sh/.so/.to/.fr/.eu)", () => {
      // These TLDs cannot be sold through Cloudflare Registrar today (§15);
      // null makes the UI surface the honest "availability confirmed;
      // purchase via external registrar" note instead of a dead link.
      for (const tld of ["ai", "io", "gg", "sh", "so", "to", "fr", "eu"]) {
        expect(provider.registerUrl(`name.${tld}`)).toBeNull();
      }
    });

    it("normalizes the input before extracting the TLD (leading dots, case)", () => {
      expect(provider.registerUrl(".Example.COM")).toBe(CF_REGISTRAR_HANDOFF_URL);
      expect(provider.registerUrl("EXAMPLE.IO")).toBeNull();
    });

    it("the account-neutral URL never leaks an account id segment or query", () => {
      // Regression guard for the prior unsafe operator-account deep-link that
      // was reverted in `fix(registerUrl)`.
      expect(CF_REGISTRAR_HANDOFF_URL).not.toMatch(/\/\d{10,}\//);
      expect(CF_REGISTRAR_HANDOFF_URL).not.toContain(":account");
    });
  });

  it("invokes fetch without an arbitrary receiver (Workers global-fetch contract)", async () => {
    const receiverSensitiveFetch = function (
      this: unknown,
      _url: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> {
      if (this !== undefined) {
        throw new TypeError("Illegal invocation");
      }
      const body = JSON.parse(String(init?.body)) as { domains: string[] };
      return Promise.resolve(
        Response.json({
          success: true,
          errors: [],
          result: {
            domains: body.domains.map((name) => ({
              name,
              registrable: true,
              pricing: { currency: "USD", registration_cost: "10.00" },
            })),
          },
        }),
      );
    } as typeof fetch;
    const provider = createRegistrarProvider({
      accountId: "account-id",
      apiToken: "registrar-token",
      fetch: receiverSensitiveFetch,
    });

    await expect(provider.check(["receiver-safe.com"])).resolves.toMatchObject([
      { domain: "receiver-safe.com", available: true, priceUsd: 10 },
    ]);
  });
});

describe("registry WHOIS provider", () => {
  it("accepts only explicit registered and not-found registry responses", async () => {
    const query = vi.fn(async (server: string, domain: string) => {
      expect(server).toBe(domain.endsWith(".io") ? "whois.nic.io" : "whois.nic.ai");
      if (domain === "free.io") return "Domain not found.\r\n>>> Last update <<<\r\n";
      if (domain === "taken.ai") return "Domain Name: taken.ai\r\nRegistrar: Example\r\n";
      if (domain === "contradictory.io") {
        return "Domain Name: contradictory.io\r\nDomain not found.\r\n";
      }
      return "Temporary service response\r\n";
    });
    const provider = createWhoisProvider({ query });

    await expect(
      provider.check(["free.io", "taken.ai", "unclear.io", "contradictory.io"]),
    ).resolves.toMatchObject([
      { domain: "free.io", available: true, source: "whois", reason: null },
      { domain: "taken.ai", available: false, source: "whois", reason: null },
      {
        domain: "unclear.io",
        available: null,
        source: "whois",
        reason: "whois_inconclusive",
      },
      {
        domain: "contradictory.io",
        available: null,
        source: "whois",
        reason: "whois_inconclusive",
      },
    ]);
  });

  it("does not query unsupported TLDs or guess after a transport failure", async () => {
    const query = vi.fn(async () => {
      throw new Error("socket unavailable");
    });
    const provider = createWhoisProvider({ query });

    const results = await provider.check(["maybe.com", "maybe.io"]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(results).toMatchObject([
      {
        domain: "maybe.com",
        available: null,
        reason: "whois_unsupported_tld",
      },
      { domain: "maybe.io", available: null, reason: "whois_inconclusive" },
    ]);
  });
});

describe("hybrid provider", () => {
  it("checks RDAP first and sends only unresolved domains to Registrar", async () => {
    const rdapCheck = vi.fn(async () => [
      { domain: "known.com", available: true, priceUsd: null, checkedAt: "t", source: "rdap" as const },
      {
        domain: "unknown.io",
        available: null,
        priceUsd: null,
        checkedAt: "t",
        source: "rdap" as const,
        reason: "no_rdap_server",
      },
    ]);
    const registrarCheck = vi.fn(async () => [
      {
        domain: "unknown.io",
        available: false,
        priceUsd: null,
        checkedAt: "t2",
        source: "registrar" as const,
        reason: "domain_unavailable",
      },
    ]);
    const rdap: AvailabilityProvider = {
      name: "rdap",
      check: rdapCheck,
      registerUrl: () => null,
    };
    const registrar: AvailabilityProvider = {
      name: "registrar",
      check: registrarCheck,
      registerUrl: () => null,
    };
    const whoisCheck = vi.fn(async () => []);
    const whois: AvailabilityProvider = {
      name: "whois",
      check: whoisCheck,
      registerUrl: () => null,
    };

    const results = await createHybridProvider(rdap, registrar, whois).check([
      "known.com",
      "unknown.io",
    ]);
    expect(registrarCheck).toHaveBeenCalledWith(["unknown.io"]);
    expect(whoisCheck).not.toHaveBeenCalled();
    expect(results.map((result) => [result.domain, result.available, result.source])).toEqual([
      ["known.com", true, "rdap"],
      ["unknown.io", false, "registrar"],
    ]);
  });

  it("uses WHOIS only for names unresolved by both HTTP providers", async () => {
    const rdap: AvailabilityProvider = {
      name: "rdap",
      check: vi.fn(async () => [
        {
          domain: "available.io",
          available: null,
          priceUsd: null,
          checkedAt: "t1",
          source: "rdap" as const,
          reason: "rdap_inconclusive",
        },
      ]),
      registerUrl: () => null,
    };
    const registrar: AvailabilityProvider = {
      name: "registrar",
      check: vi.fn(async () => [
        {
          domain: "available.io",
          available: null,
          priceUsd: null,
          checkedAt: "t2",
          source: "registrar" as const,
          reason: "extension_not_supported_via_api",
        },
      ]),
      registerUrl: () => null,
    };
    const whoisCheck = vi.fn(async () => [
      {
        domain: "available.io",
        available: true,
        priceUsd: null,
        checkedAt: "t3",
        source: "whois" as const,
        reason: null,
      },
    ]);
    const whois: AvailabilityProvider = {
      name: "whois",
      check: whoisCheck,
      registerUrl: () => null,
    };

    const results = await createHybridProvider(rdap, registrar, whois).check([
      "available.io",
    ]);
    expect(whoisCheck).toHaveBeenCalledWith(["available.io"]);
    expect(results).toMatchObject([
      { domain: "available.io", available: true, source: "whois" },
    ]);
  });
});

describe("provider factory", () => {
  it("defaults to rdap", () => {
    expect(getProvider({ AVAILABILITY_PROVIDER: "rdap" }).name).toBe("rdap");
    expect(getProvider({}).name).toBe("rdap");
  });

  it("registrar and hybrid fail closed without their dedicated runtime secrets", () => {
    expect(() => getProvider({ AVAILABILITY_PROVIDER: "registrar" })).toThrow(
      /CLOUDFLARE_ACCOUNT_ID/,
    );
    expect(() => getProvider({ AVAILABILITY_PROVIDER: "hybrid" })).toThrow(
      /CLOUDFLARE_ACCOUNT_ID/,
    );
  });

  it("builds the hybrid provider when Registrar runtime secrets are configured", () => {
    const p = getProvider({
      AVAILABILITY_PROVIDER: "hybrid",
      CLOUDFLARE_ACCOUNT_ID: "account-id",
      CLOUDFLARE_REGISTRAR_API_TOKEN: "registrar-token",
    });
    expect(p.name).toBe("hybrid");
  });

  it("rejects unknown provider", () => {
    expect(() => getProvider({ AVAILABILITY_PROVIDER: "whois" })).toThrow(/unknown/);
  });
});

describe("cache TTL (§6)", () => {
  it("available → 10min, taken → 6h", () => {
    expect(
      ttlForResult({ domain: "x", available: true, priceUsd: null, checkedAt: "t" }),
    ).toBe(AVAIL_TTL_AVAILABLE_SECONDS);
    expect(
      ttlForResult({ domain: "x", available: false, priceUsd: null, checkedAt: "t" }),
    ).toBe(AVAIL_TTL_TAKEN_SECONDS);
  });

  it("rejects an unknown TTL and never writes unknown availability to KV", async () => {
    const unknown = { domain: "x.ai", available: null, priceUsd: null, checkedAt: "t" };
    expect(() => ttlForResult(unknown)).toThrow(/must not be cached/);

    const put = vi.fn();
    await writeAvail({ put } as unknown as KVNamespace, unknown);
    expect(put).not.toHaveBeenCalled();
  });
});
