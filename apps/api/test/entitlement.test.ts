import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { env as cfEnv, SELF } from "cloudflare:test";
import type { Env } from "../src/index.ts";
import { createUser } from "../src/core/db.ts";
import { generateApiKey } from "../src/core/identity.ts";
import { suggestRoute } from "../src/routes/suggest.ts";

/**
 * M3 Phase 2 — Entitlement (M3.4 tier-derived rate buckets + M3.5 Pro gating).
 *
 * Two surfaces, both driven through the REAL mounted Worker (SELF.fetch) so the
 * full authMiddleware → rateLimit → requirePro → handler chain runs end-to-end
 * against miniflare D1:
 *
 *   M3.4 — a verified Pro key gets PRO_LIMITS (60/1000/200/300) reported via
 *          `X-RateLimit-Limit`; anon gets ANON_LIMITS (10/100/50/30). We send
 *          intentionally-invalid bodies so the request dies at validation with
 *          a 400 AFTER the rate-limit middleware has already stamped the header
 *          — the limit is observable without exercising the full pipeline.
 *
 *   M3.5 — /api/deepcheck and Professional-ready /api/suggest are Pro-only. A
 *          non-Pro caller (anon OR free tier) gets 403 `forbidden` — never 429.
 *          Explore mode stays free for everyone. Pro callers reach the handler.
 *
 * Pro/free keys are minted once in beforeAll (real generateApiKey + D1 insert),
 * mirroring auth.test.ts. Raw keys never leave this file.
 */

const env = cfEnv as unknown as Env;
const NOW = 1_700_000_000_000;

let proKey = "";
let freeKey = "";

beforeAll(async () => {
  let mat = await generateApiKey();
  await createUser(env.DB, {
    id: "u_pro_ent",
    email: "pro@entitlement.example",
    api_key_hash: mat.keyHash,
    api_key_prefix: mat.keyPrefix,
    tier: "pro",
    created_at: NOW,
  });
  proKey = mat.rawKey;

  mat = await generateApiKey();
  await createUser(env.DB, {
    id: "u_free_ent",
    email: "free@entitlement.example",
    api_key_hash: mat.keyHash,
    api_key_prefix: mat.keyPrefix,
    tier: "free",
    created_at: NOW,
  });
  freeKey = mat.rawKey;
});

const PROFESSIONAL_FORBIDDEN = {
  error: { code: "forbidden", message: "This feature requires a Pro API key." },
} as const;

const IDEA = "an invoicing tool that finds and follows up on unpaid bills";

// ---------------------------------------------------------------------------
// M3.4 — tier-derived rate buckets
// ---------------------------------------------------------------------------
describe("M3.4 tier-derived rate buckets (X-RateLimit-Limit reflects verified tier)", () => {
  it("anon /api/suggest -> anon bucket (limit 10)", async () => {
    const res = await SELF.fetch("http://example.com/api/suggest", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.10",
      },
      // Invalid body -> 400 at validation; rate-limit middleware has already
      // stamped X-RateLimit-Limit by then.
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("x-ratelimit-limit")).toBe("10");
    // First request on a fresh IP -> exactly one token consumed. Asserting
    // remaining guards against accidental double-registration of the
    // rate-limit middleware (which would consume two tokens per request).
    expect(res.headers.get("x-ratelimit-remaining")).toBe("9");
  });

  it("verified Pro key /api/suggest -> pro bucket (limit 60)", async () => {
    const res = await SELF.fetch("http://example.com/api/suggest", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.11",
        authorization: `Bearer ${proKey}`,
      },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("x-ratelimit-limit")).toBe("60");
    expect(res.headers.get("x-ratelimit-remaining")).toBe("59");
  });

  it("anon /api/check -> anon bucket (limit 100)", async () => {
    const res = await SELF.fetch("http://example.com/api/check", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.12",
      },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("x-ratelimit-limit")).toBe("100");
  });

  it("verified Pro key /api/check -> pro bucket (limit 1000)", async () => {
    const res = await SELF.fetch("http://example.com/api/check", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.13",
        authorization: `Bearer ${proKey}`,
      },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("x-ratelimit-limit")).toBe("1000");
  });

  it("an UNKNOWN key is NOT elevated — falls through to the anon bucket (no bypass)", async () => {
    const stranger = await generateApiKey(); // well-formed but not in D1
    const res = await SELF.fetch("http://example.com/api/suggest", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.14",
        authorization: `Bearer ${stranger.rawKey}`,
      },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    // authMiddleware downgrades an unknown key to anon (non-blocking) -> anon bucket.
    expect(res.headers.get("x-ratelimit-limit")).toBe("10");
  });
});

// ---------------------------------------------------------------------------
// M3.5 — Pro gating (403 forbidden, NOT 429)
// ---------------------------------------------------------------------------
describe("M3.5 Pro gating: /api/deepcheck + Professional-ready /api/suggest", () => {
  afterEach(() => vi.restoreAllMocks());

  it("anon POST /api/deepcheck -> 403 forbidden", async () => {
    const res = await SELF.fetch("http://example.com/api/deepcheck", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.20",
      },
      body: JSON.stringify({ name: "domainagent" }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(PROFESSIONAL_FORBIDDEN);
  });

  it("free-tier POST /api/deepcheck -> 403 forbidden (not 429, not elevated)", async () => {
    const res = await SELF.fetch("http://example.com/api/deepcheck", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.21",
        authorization: `Bearer ${freeKey}`,
      },
      body: JSON.stringify({ name: "domainagent" }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(PROFESSIONAL_FORBIDDEN);
    // free tier is not Pro -> still the anon deepcheck bucket.
    expect(res.headers.get("x-ratelimit-limit")).toBe("50");
  });

  it("verified Pro POST /api/deepcheck -> 200 (reaches the handler, pro bucket)", async () => {
    const res = await SELF.fetch("http://example.com/api/deepcheck", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.22",
        authorization: `Bearer ${proKey}`,
      },
      body: JSON.stringify({ name: "domainagent" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-ratelimit-limit")).toBe("200");
    // BRAVE_API_KEY is unset in the test env -> web is null (fail-soft, not 5xx).
    const body = (await res.json()) as { web: unknown };
    expect(body.web).toBeNull();
  });

  it("anon Professional-ready /api/suggest -> 403 forbidden (gate fires before Turnstile)", async () => {
    const res = await SELF.fetch("http://example.com/api/suggest", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.23",
      },
      body: JSON.stringify({
        idea: IDEA,
        constraints: { tlds: ["com"], count: 1, searchMode: "professional" },
      }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(PROFESSIONAL_FORBIDDEN);
  });

  it("free-tier Professional-ready /api/suggest -> 403 forbidden", async () => {
    const res = await SELF.fetch("http://example.com/api/suggest", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.24",
        authorization: `Bearer ${freeKey}`,
      },
      body: JSON.stringify({
        idea: IDEA,
        constraints: { tlds: ["com"], count: 1, searchMode: "professional" },
      }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(PROFESSIONAL_FORBIDDEN);
  });

  it("anon EXPLORE /api/suggest is NOT Pro-gated (reaches Turnstile, not the gate)", async () => {
    // Explore mode must skip the Pro gate entirely. With no turnstileToken the
    // request reaches the Turnstile check and returns TURNSTILE_REQUIRED — a
    // 403, but a DIFFERENT 403 than the Pro gate's `forbidden`. Asserting the
    // code proves explore traffic is not entitled-gated.
    const res = await SELF.fetch("http://example.com/api/suggest", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.25",
      },
      body: JSON.stringify({
        idea: IDEA,
        constraints: { tlds: ["com"], count: 1, searchMode: "explore" },
      }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("TURNSTILE_REQUIRED");
  });

  it("anon EXPLORE /api/suggest returns 200 when Turnstile passes (route-level, mocked fetch)", async () => {
    // Restores the explicit anon-explore 200 assertion (the M2 explore tests
    // now route through a Pro identity for the professional-mode siblings).
    // Uses the established in-process pattern: suggestRoute.request() with
    // mocked fetch + AI, no identity middleware -> genuine anonymous caller.
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("turnstile/v0/siteverify")) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (url === "https://data.iana.org/rdap/dns.json") {
        return new Response(
          JSON.stringify({ services: [[["com"], ["https://rdap.example/v1"]]] }),
          { status: 200 },
        );
      }
      if (url.startsWith("https://rdap.example/v1/domain/")) {
        return new Response(null, { status: 404 }); // free
      }
      if (url.includes("wikidata.org/w/api.php")) {
        return new Response(JSON.stringify({ search: [] }), { status: 200 });
      }
      if (
        url.startsWith("https://api.github.com/users/") ||
        url.startsWith("https://registry.npmjs.org/") ||
        url.startsWith("https://pypi.org/pypi/") ||
        url.startsWith("https://hub.docker.com/v2/users/")
      ) {
        return new Response(null, { status: 404 });
      }
      return new Response(null, { status: 503 });
    });
    const run = vi.fn(async () => ({
      response: JSON.stringify({
        names: [{ name: "explorefield", brandability: 9 }],
      }),
    }));
    const res = await suggestRoute.request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: IDEA,
          constraints: { tlds: ["com"], count: 1 },
          turnstileToken: "verified-token",
        }),
      },
      {
        AVAILABILITY_PROVIDER: "rdap",
        TURNSTILE_SECRET: "secret",
        CACHE: makeKv(),
        AI: { run },
      } as unknown as Env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { mode: string };
    expect(body.mode).toBe("explore");
  });
});

function makeKv(): KVNamespace {
  const values = new Map<string, string>();
  return {
    get: vi.fn(async (key: string, type?: string) => {
      const value = values.get(key) ?? null;
      return type === "json" && value !== null ? JSON.parse(value) : value;
    }),
    put: vi.fn(async (key: string, value: string) => {
      values.set(key, value);
    }),
  } as unknown as KVNamespace;
}
