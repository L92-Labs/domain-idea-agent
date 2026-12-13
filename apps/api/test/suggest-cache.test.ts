import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/index.ts";
import { suggestRoute } from "../src/routes/suggest.ts";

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

describe("POST /api/suggest cache layering", () => {
  afterEach(() => vi.restoreAllMocks());

  it("reuses name generation but refreshes availability and searchId", async () => {
    let rdapChecks = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("turnstile/v0/siteverify")) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (url === "https://data.iana.org/rdap/dns.json") {
        return new Response(
          JSON.stringify({ services: [[['com'], ['https://rdap.example/v1']]] }),
          { status: 200 },
        );
      }
      if (url.startsWith("https://rdap.example/v1/domain/")) {
        rdapChecks += 1;
        return new Response(null, { status: 404 });
      }
      // Enrichment is optional and fail-soft; quick non-success responses avoid
      // external traffic while still exercising the route's second phase.
      return new Response(null, { status: 503 });
    });

    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: [{ name: "namera", brandability: 8 }] }),
    }));
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;

    const call = (token: string) =>
      suggestRoute.request(
        "http://example.com/api/suggest",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            idea: "a naming assistant for independent software builders",
            constraints: { tlds: ["com"], count: 1 },
            turnstileToken: token,
          }),
        },
        env,
      );

    const first = await call("token-one");
    const second = await call("token-two");
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);

    interface Body {
      searchId: string;
      results: {
        name: string;
        score: number;
        crowding: string;
        tlds: { tld: string; domain: string; available: boolean | null; registerUrl: string | null }[];
      }[];
    }
    const firstBody = (await first.json()) as Body;
    const secondBody = (await second.json()) as Body;
    expect(firstBody.searchId).not.toBe(secondBody.searchId);
    expect(run).toHaveBeenCalledTimes(1);
    expect(rdapChecks).toBe(2);

    // Grouped shape (Jul 18 amendment): one row per name, TLDs nested.
    expect(firstBody.results).toHaveLength(1);
    const row = firstBody.results[0]!;
    expect(row.name).toBe("namera");
    expect(row.tlds).toEqual([
      expect.objectContaining({
        tld: "com",
        domain: "namera.com",
        available: true,
        score: 95, // per-TLD score: .com universal base
        // RDAP provider has no visitor-safe purchase deep-link (registerUrl null).
        registerUrl: null,
      }),
    ]);
    // All research probes 503 in this mock -> no crowding signal, never penalized.
    expect(row.crowding).toBe("unknown");
  });
});
